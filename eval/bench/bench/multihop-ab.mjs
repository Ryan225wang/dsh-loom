// 多跳实验：单查询 vs 子问题分解（multi-query），同一批多跳题。
//
// 背景：多跳是我们最弱的一类（0.131）。要判断"是否需要图数据库"，
// 先要分清失败是**检索拿不到两段证据**，还是**图遍历拿不到**。
// 这里只改检索策略（不建图、不换模型），看能补回多少。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const OBS = process.env.OBS ?? 'obs-conv26.json'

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

const key = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'

const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)
const obsDoc = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, OBS), 'utf8'))

const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mh-'))
const db = openDb(path.join(tmp, 'loom.db'))

// 入库 observation（日期进 embedding，与 P1 口径一致）
const diaOf = new Map()
const whenOf = new Map()
for (const s of obsDoc.observations) {
  for (const o of s.observations) {
    const row = makeRow({ category: 'fact', title: `${o.speaker}: ${o.fact.slice(0, 60)}`, text: o.fact }, { scope: 'global' })
    repo.insertMemory(db, row)
    diaOf.set(row.id, o.dia)
    whenOf.set(o.dia, s.when ?? '')
  }
}
const rows = db.prepare('SELECT id, text FROM memory').all()
for (let i = 0; i < rows.length; i += 32) {
  const slice = rows.slice(i, i + 32)
  const vecs = await embedder.embed(slice.map((r) => {
    const w = whenOf.get(diaOf.get(r.id))
    return w ? `${w}. ${r.text}` : r.text
  }))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

/** 单次检索：三通道 + RRF，返回 [{id, dia, text}] */
async function retrieveOnce(question, k = 5) {
  const q = buildQuery([{ role: 'user', content: question }])
  const channels = [{
    name: 'exact',
    hits: [...searchStrong(db, q.ftsQuery, K.OVERSAMPLE.exact), ...searchWeak(db, q.ftsQuery, K.OVERSAMPLE.exact)],
  }]
  try {
    const [e] = await embedder.embed([q.text])
    channels.push({ name: 'dense', hits: searchVectors(db, e.dense, K.OVERSAMPLE.dense) })
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, K.OVERSAMPLE.sparse, { withScore: true })
          .filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) channels.push({ name: 'sparse', hits: kept.map((h, i) => ({ id: h.id, rank: i + 1 })) })
    }
  } catch {}
  const fused = rrf(channels)
  const ranked = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(ranked, k).map((c) => ({ id: c.row.id, dia: diaOf.get(c.row.id), text: c.row.text }))
}

/** LLM 把问题拆成 2–3 个子查询（多跳需要分别命中不同事实） */
async function decompose(question) {
  const body = {
    model: MODEL,
    messages: [
      { role: 'system', content: 'Split the question into 2-3 short standalone search queries, one per fact needed. Output ONLY a JSON array of strings.' },
      { role: 'user', content: question },
    ],
    max_tokens: 300,
    temperature: 0,
  }
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) return []
  const j = await r.json()
  const text = (j.choices?.[0]?.message?.content ?? '').trim()
  const m = text.match(/\[[\s\S]*\]/)
  if (!m) return []
  try {
    const arr = JSON.parse(m[0])
    return Array.isArray(arr) ? arr.filter((s) => typeof s === 'string' && s.trim()).slice(0, 3) : []
  } catch { return [] }
}

const covered = new Set(obsDoc.observations.map((x) => x.session))
const inCovered = (q) => (q.evidence ?? []).every((d) => covered.has(`session_${String(d).replace(/^D/, '').split(':')[0]}`))
const allCat1 = conv.qa.filter((q) => Number(q.category) === 1 && (q.evidence ?? []).length)
const qa = allCat1.filter(inCovered)
console.log(`多跳题: 全部 ${allCat1.length}，其中证据落在已抽取 session 内的 ${qa.length}`)

const stat = { single: 0, multi: 0, n: 0, improved: 0, hurt: 0 }
for (const q of qa) {
  const ev = new Set(q.evidence)

  const single = await retrieveOnce(q.question, 5)
  const sHit = single.some((r) => ev.has(r.dia))

  const subs = await decompose(q.question)
  const lists = [single]
  for (const s of subs) lists.push(await retrieveOnce(s, 5))
  // 多查询融合：把各次结果的首位拼起来，按 RRf 重排
  const merged = rrf(lists.map((l, i) => ({ name: 'q' + i, hits: l.map((r) => ({ id: r.id })) })))
  const byId = new Map(lists.flat().map((r) => [r.id, r]))
  const multi = merged.slice(0, 5).map((x) => byId.get(x.id)).filter(Boolean)
  const mHit = multi.some((r) => ev.has(r.dia))

  stat.n++
  if (sHit) stat.single++
  if (mHit) stat.multi++
  if (mHit && !sHit) stat.improved++
  if (sHit && !mHit) stat.hurt++
  console.log(`  ${sHit ? '✓' : '·'}${mHit ? '✓' : '·'} subs=${subs.length}  ${q.question.slice(0, 60)}`)
}

const pct = (x) => +(x / stat.n).toFixed(3)
console.log('\n多跳 any-hit@5：')
console.log(`  单查询        ${stat.single}/${stat.n} = ${pct(stat.single)}`)
console.log(`  子问题分解    ${stat.multi}/${stat.n} = ${pct(stat.multi)}`)
console.log(`  新救回 ${stat.improved} 条，新弄丢 ${stat.hurt} 条`)

db.close()
try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
embedder.release()