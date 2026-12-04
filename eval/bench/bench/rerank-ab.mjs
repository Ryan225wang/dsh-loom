// 交叉编码器重排实验：候选池 20 → 重排 → 取 5。
//
// 依据：
//  - 池深 R@10 0.588 → R@50 0.774，完美重排的 R@5 上限约 +28pp；
//  - 但注入条数实验显示"给更多上下文反而掉分"，所以目标不是"给更多"，
//    而是"在同样的 5 条里换掉错的"。
// 选型：ms-marco-MiniLM-L-6-v2（22.7M）。不用 jina-reranker-v2（CC-BY-NC 禁商用），
//      不用 bge-reranker-base（1.04GB 里 69% 是多语言词表，对精度无益）。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { pathToFileURL as _p2u } from 'node:url'
// 脚本在 eval/ 下，@huggingface/transformers 只装在 src/ —— ESM 按脚本位置解析，得用绝对路径导入
const { pipeline, env } = await import(_p2u(path.resolve(import.meta.dirname, '../../../src/node_modules/@huggingface/transformers/dist/transformers.node.mjs')).href)

env.remoteHost = process.env.HF_MIRROR ?? 'https://hf-mirror.com'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const POOL = 50
const CAND = Number(process.env.CAND ?? 20)
const KEEP = Number(process.env.KEEP ?? 5)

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

const { dir, file } = makeEvalDb('loom-rr')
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
const whenOf = new Map()
for (const t of turns) {
  const row = makeRow({ category: 'fact', title: t.text.slice(0, 60), text: t.text }, { scope: 'global' })
  repo.insertMemory(db, row)
  diaOf.set(row.id, t.dia)
  whenOf.set(t.dia, t.when)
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

console.log('加载重排模型…')
const reranker = await pipeline('text-classification', process.env.RERANKER ?? 'Xenova/ms-marco-MiniLM-L-6-v2', { dtype: 'q8' })
console.log('就绪')

async function topN(question, n) {
  const q = buildQuery([{ role: 'user', content: question }])
  const mk = (hits, name) => ({ name, hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
  const exact = [...searchStrong(db, q.ftsQuery, POOL), ...searchWeak(db, q.ftsQuery, POOL)]
  const channels = [mk(exact, 'exact')]
  try {
    const [e] = await embedder.embed([q.text])
    channels.push(mk(searchVectors(db, e.dense, POOL), 'dense'))
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, POOL, { withScore: true }).filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) channels.push(mk(kept.map((h, i) => ({ ...h, rank: i + 1 })), 'sparse'))
    }
  } catch {}
  const fused = rrf(channels.filter((c) => c.hits.length))
  const r = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(r, n)
}

const base = []
const rr = []
let hitBase = 0, hitRr = 0
const n = conv.qa.length
const t0 = Date.now()

for (const q of conv.qa) {
  const cands = await topN(q.question, CAND)
  const plain = cands.slice(0, KEEP)
  const ev = new Set(q.evidence ?? [])

  const pairs = cands.map((c) => ({ text: q.question, text_pair: String(c.row.text).slice(0, 400) }))
  const scores = await reranker(pairs, { top_k: 1 })
  const ranked = cands
    .map((c, i) => ({ c, s: Number(scores?.[i]?.[0]?.score ?? 0) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, KEEP)
    .map((x) => x.c)

  if (plain.some((c) => ev.has(diaOf.get(c.row.id)))) hitBase++
  if (ranked.some((c) => ev.has(diaOf.get(c.row.id)))) hitRr++

  const pack = (list) => ({
    question: q.question,
    answer: q.answer ?? q.adversarial_answer ?? '',
    category: Number(q.category),
    evidence: q.evidence ?? [],
    prediction: list[0] ? String(list[0].row.text).slice(0, 200) : 'no information available',
    prediction_context: list.map((c) => diaOf.get(c.row.id)).filter(Boolean),
    sample_id: SAMPLE,
    context_texts: list.map((c) => {
      const d = diaOf.get(c.row.id)
      const w = whenOf.get(d)
      return w ? `${w}: ${c.row.text}` : c.row.text
    }),
  })
  base.push(pack(plain))
  rr.push(pack(ranked))
}

console.log(`样本 ${SAMPLE}，${n} 题，候选 ${CAND} → 保留 ${KEEP}，耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`)
console.log(`  recall@5 无重排  ${(hitBase / n).toFixed(3)}`)
console.log(`  recall@5 重排后  ${(hitRr / n).toFixed(3)}`)

fs.writeFileSync(path.join(import.meta.dirname, 'preds.rr-none.json'), JSON.stringify(base))
fs.writeFileSync(path.join(import.meta.dirname, 'preds.rr-msmarco.json'), JSON.stringify(rr))

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()