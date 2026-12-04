// 定位召回损失：融合后 → rank() 后 → mmr() 后，各阶段的证据命中率。
// 消融里纯 RRF 的 R@5 是 0.523，而走完整管线只有 0.367，中间差 15pp。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import os from 'node:os'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const K5 = 5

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

const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const { dir, file } = makeEvalDb('loom-stage')
const db = openDb(file)

const turns = []
for (const [key, value] of Object.entries(conv.conversation)) {
  if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
  const when = String(conv.conversation[`${key}_date_time`] ?? '').trim()
  for (const t of value) {
    if (!t?.dia_id || !t?.text) continue
    turns.push({ dia: t.dia_id, text: `${t.speaker ?? ''} said, "${t.text}"`, when })
  }
}
const diaOf = new Map()
for (const t of turns) {
  const row = makeRow({ category: 'fact', title: t.text.slice(0, 60), text: t.text }, { scope: 'global' })
  repo.insertMemory(db, row)
  diaOf.set(row.id, t.dia)
}
const rows = db.prepare('SELECT id, text FROM memory').all()
for (let i = 0; i < rows.length; i += 32) {
  const slice = rows.slice(i, i + 32)
  const vecs = await embedder.embed(slice.map((r) => r.text))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

const POOL = 50
const stat = { fused: 0, ranked: 0, mmred: 0, n: 0 }
const drops = { rankDrop: 0, mmrDrop: 0 }

for (const q of conv.qa) {
  const query = buildQuery([{ role: 'user', content: q.question }])
  const mk = (hits, name) => ({ name, hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
  const exact = [...searchStrong(db, query.ftsQuery, POOL), ...searchWeak(db, query.ftsQuery, POOL)]
  const channels = [mk(exact, 'exact')]
  try {
    const [e] = await embedder.embed([query.text])
    channels.push(mk(searchVectors(db, e.dense, POOL), 'dense'))
    if (e.sparse?.length) {
      const raw = searchSparse(db, e.sparse, POOL, { withScore: true }).filter((h) => Number(h.score) >= FLOOR)
      const kept = SPARSE_RAW ? raw : pruneWeakSparse(raw)
      if (kept.length) channels.push(mk(kept.map((h, i) => ({ ...h, rank: i + 1 })), 'sparse'))
    }
  } catch {}

  const fused = rrf(channels.filter((c) => c.hits.length))
  const ranked = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  const mmred = mmr(ranked, K5)

  const ev = new Set(q.evidence ?? [])
  const hitFused = fused.slice(0, K5).some((c) => ev.has(diaOf.get(c.id)))
  const hitRanked = ranked.slice(0, K5).some((c) => ev.has(diaOf.get(c.row.id)))
  const hitMmr = mmred.some((c) => ev.has(diaOf.get(c.row.id)))

  stat.n++
  if (hitFused) stat.fused++
  if (hitRanked) stat.ranked++
  if (hitMmr) stat.mmred++
  if (hitFused && !hitRanked) drops.rankDrop++
  if (hitRanked && !hitMmr) drops.mmrDrop++
}

console.log(`样本 ${SAMPLE}，${stat.n} 题，R@5：`)
console.log(`  融合后（纯 RRF）  ${(stat.fused / stat.n).toFixed(3)}`)
console.log(`  过 rank() 之后    ${(stat.ranked / stat.n).toFixed(3)}   （掉 ${drops.rankDrop} 题）`)
console.log(`  过 mmr() 之后     ${(stat.mmred / stat.n).toFixed(3)}   （掉 ${drops.mmrDrop} 题）`)

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()