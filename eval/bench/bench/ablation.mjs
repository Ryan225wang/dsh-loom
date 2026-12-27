// 检索层消融：融合方式 × 候选池深度。
//
// 动机（来自研究）：
//  1) RRF 的 k 是"排名衰减"，k=60 下第 1 名只比第 10 名值钱 14.8%，k=1 下 450%。
//     Graphiti 用的是 k=1，我们用的是 k=60 —— 从没测过别的。
//  2) Fusion Tax：RRF 常常不如"只用最强一路"，尤其当弱通道与强通道相关时。
//  3) 我们只知道 R@5=0.437、R@10=0.555，**没有 R@20/R@50**。
//     而 11.8pp 只是"完美重排 top-10"的上界，不是预期值；先要看池子里到底有没有。
//
// 本脚本不跑 LLM、不换模型，只测检索召回，所以很快。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const POOL = Number(process.env.POOL ?? 50)

const { assertEvalDb } = await import('./eval-guard.mjs')
const { openDb } = await import(`${SRC}/store/db.js`)
const repo = await import(`${SRC}/store/repo.js`)
const { makeRow, K } = await import(`${SRC}/core.js`)
const { buildQuery } = await import(`${SRC}/retrieve/query.js`)
const { searchStrong, searchWeak } = await import(`${SRC}/index/exact.js`)
const { searchVectors, upsertVector } = await import(`${SRC}/index/dense.js`)
const { searchSparse, upsertSparse } = await import(`${SRC}/index/sparse.js`)
const { rrf } = await import(`${SRC}/retrieve/fuse.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-abl-'))
const db = openDb(assertEvalDb(path.join(dir, 'loom.db')))

// 对话轮入库（产品基线）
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
console.log(`样本 ${SAMPLE}：${turns.length} 轮，${conv.qa.length} 题`)

/** 取三路候选（每路固定 POOL 条） */
async function channelsFor(question) {
  const q = buildQuery([{ role: 'user', content: question }])
  const exact = [...searchStrong(db, q.ftsQuery, POOL), ...searchWeak(db, q.ftsQuery, POOL)]
  const ch = { exact }
  try {
    const [e] = await embedder.embed([q.text])
    ch.dense = searchVectors(db, e.dense, POOL)
    if (e.sparse?.length) ch.sparse = searchSparse(db, e.sparse, POOL).map((h, i) => ({ id: h.id, rank: i + 1 }))
  } catch {}
  return ch
}

/** 融合策略 → 有序 id 列表 */
function fuse(strategy, ch) {
  const mk = (hits, name) => ({ name, hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
  if (strategy === 'exact') return (ch.exact ?? []).map((h) => h.id)
  if (strategy === 'dense') return (ch.dense ?? []).map((h) => h.id)
  if (strategy === 'dense+exact') return rrf([mk(ch.exact ?? [], 'exact'), mk(ch.dense ?? [], 'dense')], { k: 10 }).map((x) => x.id)
  if (strategy === 'all-k1') return rrf([mk(ch.exact ?? [], 'exact'), mk(ch.dense ?? [], 'dense'), mk(ch.sparse ?? [], 'sparse')].filter((c) => c.hits.length), { k: 1 }).map((x) => x.id)
  if (strategy === 'all-k10') return rrf([mk(ch.exact ?? [], 'exact'), mk(ch.dense ?? [], 'dense'), mk(ch.sparse ?? [], 'sparse')].filter((c) => c.hits.length), { k: 10 }).map((x) => x.id)
  return rrf([mk(ch.exact ?? [], 'exact'), mk(ch.dense ?? [], 'dense'), mk(ch.sparse ?? [], 'sparse')].filter((c) => c.hits.length)).map((x) => x.id) // all-k60（现状）
}

const STRATEGIES = ['exact', 'dense', 'dense+exact', 'all-k60', 'all-k10', 'all-k1']
const KS = [5, 10, 20, 50]
const result = Object.fromEntries(STRATEGIES.map((s) => [s, Object.fromEntries(KS.map((k) => [k, 0]))]))

for (const q of conv.qa) {
  const ch = await channelsFor(q.question)
  const ev = new Set(q.evidence ?? [])
  for (const s of STRATEGIES) {
    const ids = fuse(s, ch)
    for (const k of KS) {
      if (ids.slice(0, k).some((id) => ev.has(diaOf.get(id)))) result[s][k]++
    }
  }
}

const n = conv.qa.length
console.log('\n召回率（n=' + n + '）：')
console.log('策略'.padEnd(14) + KS.map((k) => `R@${k}`.padStart(8)).join(''))
for (const s of STRATEGIES) {
  console.log(s.padEnd(14) + KS.map((k) => (result[s][k] / n).toFixed(3).padStart(8)).join(''))
}

// 关键判据：池子扩到 50 后还有多少没被 top-10 拿到
const all = result['all-k60']
console.log(`\n现状 all-k60：R@10=${(all[10] / n).toFixed(3)}  R@50=${(all[50] / n).toFixed(3)}  ` +
  `差 ${((all[50] - all[10]) / n * 100).toFixed(1)}pp`)
console.log('（差 ≥20pp → 值得上 reranker；<10pp → 是召回问题，reranker 救不了）')

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()