// 实体通道 + 2-hop 的验证：只在多跳题（cat 1）上看。
//
// 三组：
//   base    三通道（exact + dense + sparse）
//   +entity 加实体锚定通道
//   +2hop   实体通道再走一跳（通过"共同实体"到达第二段证据）
//
// 2-hop 的定义（关键）：不是 memory→memory 的相似边，而是
//   查询实体 E → 记忆 M1 → M1 上的其他实体 E2 → 挂在 E2 上的记忆 M2
// 相似边找回来的是"本来就相似"的记忆，实体二跳找的是"同一个东西的另一面"。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const CAT = Number(process.env.CAT ?? 1)
const MODE = process.env.MODE ?? 'base'   // base | entity | 2hop

const { makeEvalDb } = await import('./eval-guard.mjs')
const { openDb } = await import(`${SRC}/store/db.js`)
const repo = await import(`${SRC}/store/repo.js`)
const { makeRow, K } = await import(`${SRC}/core.js`)
const { buildQuery } = await import(`${SRC}/retrieve/query.js`)
const { searchStrong, searchWeak } = await import(`${SRC}/index/exact.js`)
const { searchVectors, upsertVector } = await import(`${SRC}/index/dense.js`)
const { searchSparse, upsertSparse } = await import(`${SRC}/index/sparse.js`)
const { rrf } = await import(`${SRC}/retrieve/fuse.js`)
const { rank, mmr, pruneWeakSparse } = await import(`${SRC}/retrieve/rank.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const { linkEntities, queryEntities, searchByEntity, extractEntities } = await import(`${SRC}/index/entity.js`)

const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const { dir, file } = makeEvalDb('loom-ent-eval')
const db = openDb(file)

// 建库：对话轮 + 实体关联
const sessions = []
for (const [key, value] of Object.entries(conv.conversation)) {
  if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
  const turns = value.filter((t) => t?.dia_id && t?.text)
    .map((t) => ({ dia: t.dia_id, speaker: t.speaker ?? '', text: String(t.text) }))
  sessions.push({ key, turns })
}
const diaOf = new Map()
const rows = []
for (const s of sessions) {
  for (const t of s.turns) {
    const row = makeRow({ category: 'fact', title: `${s.key} ${t.speaker}`, text: `${t.speaker} said, "${t.text}"` }, { scope: 'global' })
    repo.insertMemory(db, row)
    diaOf.set(row.id, t.dia)
    rows.push(row)
  }
}
// 实体：从"说话人 + 正文"抽（说话人本身是强实体）
for (const r of rows) linkEntities(db, r.id, `${r.title}\n${r.text}`)

const all = db.prepare('SELECT id, text FROM memory').all()
console.log(`语料 ${rows.length} 轮，实体关联 ${db.prepare('SELECT count(*) c FROM memory_entity').get().c} 条，正在编码…`)
for (let i = 0; i < all.length; i += 64) {
  const slice = all.slice(i, i + 64)
  const vecs = await embedder.embed(slice.map((r) => r.text))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

/** 实体 2-hop：E → M1 → E2 → M2 */
function searchByEntity2Hop(entityIds, limit = 30) {
  const m1 = searchByEntity(db, entityIds, limit)
  const e2 = new Set()
  const stmt = db.prepare('SELECT entity_id FROM memory_entity WHERE memory_id = ?')
  for (const h of m1.slice(0, 5)) for (const r of stmt.all(h.id)) if (!entityIds.includes(r.entity_id)) e2.add(r.entity_id)
  if (!e2.size) return m1
  const m2 = searchByEntity(db, [...e2].slice(0, 10), limit)
  const seen = new Set(m1.map((h) => h.id))
  const extra = m2.filter((h) => !seen.has(h.id)).map((h) => ({ ...h, weight: h.weight * 0.5 }))
  return [...m1, ...extra].slice(0, limit)
}

async function retrieve(question, k = 5) {
  const q = buildQuery([{ role: 'user', content: question }])
  const mk = (hits, name) => ({ name, hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
  const exact = [...searchStrong(db, q.ftsQuery, 20), ...searchWeak(db, q.ftsQuery, 20)]
  const channels = [mk(exact, 'exact')]
  try {
    const [e] = await embedder.embed([q.text])
    channels.push(mk(searchVectors(db, e.dense, 150), 'dense'))
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, 50, { withScore: true }).filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) channels.push(mk(kept.map((h, i) => ({ ...h, rank: i + 1 })), 'sparse'))
    }
  } catch {}

  if (MODE !== 'base') {
    const eids = queryEntities(db, q.text)
    if (eids.length) {
      const hits = MODE === '2hop' ? searchByEntity2Hop(eids, 30) : searchByEntity(db, eids, 30)
      if (hits.length) channels.push(mk(hits, 'entity'))
    }
  }

  if (process.env.CHANNELS) {
    console.log('  channels:', channels.map((c) => `${c.name}=${c.hits.length}`).join(' '),
      '| first ids:', channels.map((c) => `${c.name}:${c.hits[0]?.id?.slice(-6)}`).join(' '))
  }
  if (process.env.FTSQ) console.log('  ftsQuery:', JSON.stringify(q.ftsQuery), '| q.text:', JSON.stringify(String(q.text).slice(0, 60)))
  const fused = rrf(channels.filter((c) => c.hits.length))
  const r = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(r, k)
}

const qa = conv.qa.filter((q) => Number(q.category) === CAT && (q.evidence ?? []).length)
let hit = 0
const missing = []
for (const q of qa) {
  const picked = await retrieve(q.question, 5)
  const dialogs = picked.map((c) => diaOf.get(c.row.id)).filter(Boolean)
  const ev = new Set(q.evidence)
  if (process.env.DEBUG && hit < 3) {
    console.log('Q:', q.question.slice(0, 50), '| evidence', JSON.stringify(q.evidence))
    console.log('   top5 dialogs:', JSON.stringify(dialogs))
  }
  if (dialogs.some((d) => ev.has(d))) hit++
  else missing.push(q.question)
}

console.log(`MODE=${MODE} cat=${CAT} n=${qa.length} recall@5 = ${(hit / qa.length).toFixed(3)}`)
if (missing.length) console.log('  未命中示例:', missing.slice(0, 2).map((s) => s.slice(0, 50)).join(' | '))

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()