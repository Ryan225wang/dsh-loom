// 机制 A 完整形态：**块 + 事实双单元并行**。
//
// 单独块的成绩：K=5 时非对抗 0.4897，比现有管线（0.4488）高 4 分，但离 full-context（0.6074）还差 12。
// 差距来自哪：块的覆盖率靠"多给"，而事实的精度靠"抽得准"。两者缺一不可。
//
// 双单元：
//   块（~512 token 原文）—— 负责覆盖：指代、时间、跨话题桥接
//   事实（mem0 风格观察）—— 负责精度：直接可答的结论
// 检索时同场竞争，注入时按配额分开给（默认 3 块 + 5 条事实）。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const NB = Number(process.env.NB ?? 3)     // 注入几个块
const NF = Number(process.env.NF ?? 5)     // 注入几条事实
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const CPT = 3.2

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

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
const obsFile = path.join(import.meta.dirname, process.env.OBS ?? 'obs-mem0-full.json')
const obs = JSON.parse(fs.readFileSync(obsFile, 'utf8'))
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

function blocksOf(conv) {
  const out = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    const turns = conv.conversation[k].filter((t) => t?.text)
    let cur = [], curTok = 0
    const flush = () => {
      if (!cur.length) return
      out.push({
        session: k, when,
        diaIds: cur.map((t) => t.dia_id).filter(Boolean),
        text: `${when ? `[${when}] ` : ''}${k}\n${cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n')}`,
      })
      cur = []; curTok = 0
    }
    for (const t of turns) {
      const tk = Math.ceil(String(t.text).length / CPT) + 3
      if (curTok + tk > BLOCK_TOKENS && cur.length) flush()
      cur.push(t); curTok += tk
    }
    flush()
  }
  return out
}

const { dir, file } = makeEvalDb('loom-dual')
const db = openDb(file)

// 两套单元进同一个库：用 category 区分（block 用 topic、fact 用 fact）
const kindOf = new Map()
const metaOf = new Map()
const perConv = []
let nBlocks = 0, nFacts = 0

for (const conv of convs) {
  const blocks = blocksOf(conv)
  const blockIds = []
  for (const b of blocks) {
    const row = makeRow({ category: 'topic', title: `块 ${b.session} ${b.when}`.trim(), text: b.text }, { scope: 'global' })
    repo.insertMemory(db, row)
    kindOf.set(row.id, 'block'); metaOf.set(row.id, b)
    blockIds.push(row.id); nBlocks++
  }
  perConv.push({ conv, blockIds })
}
for (const s of obs.observations ?? []) {
  for (const o of s.observations ?? []) {
    const row = makeRow({ category: 'fact', title: `${s.session} ${o.speaker}`.trim(), text: `${s.when ?? ''} ${o.fact}`.trim() }, { scope: 'global' })
    repo.insertMemory(db, row)
    kindOf.set(row.id, 'fact'); metaOf.set(row.id, { diaIds: [String(o.dia)], text: row.text })
    nFacts++
  }
}
console.log(`双单元建库：${nBlocks} 块 + ${nFacts} 事实，编码中…`)

const all = db.prepare('SELECT id, title, text FROM memory').all()
for (let i = 0; i < all.length; i += 64) {
  const slice = all.slice(i, i + 64)
  const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

async function retrieve(question, k) {
  const q = buildQuery([{ role: 'user', content: question }])
  const channels = [{
    name: 'exact',
    hits: [...searchStrong(db, q.ftsQuery, 10), ...searchWeak(db, q.ftsQuery, 10)].map((h, i) => ({ id: h.id, rank: i + 1 })),
  }]
  try {
    const [e] = await embedder.embed([q.text])
    channels.push({ name: 'dense', hits: searchVectors(db, e.dense, 120).map((h, i) => ({ id: h.id, rank: i + 1 })) })
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, 60, { withScore: true }).filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) channels.push({ name: 'sparse', hits: kept.map((h, i) => ({ id: h.id, rank: i + 1 })) })
    }
  } catch {}
  const fused = rrf(channels.filter((c) => c.hits.length))
  const ranked = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(ranked, k)
}

const out = []
let tokens = 0
for (const { conv } of perConv) {
  for (const qa of conv.qa) {
    const picked = await retrieve(qa.question, 40)
    const blocks = []
    const facts = []
    for (const c of picked) {
      const kind = kindOf.get(c.row.id)
      if (kind === 'block' && blocks.length < NB) blocks.push(metaOf.get(c.row.id))
      else if (kind === 'fact' && facts.length < NF) facts.push(metaOf.get(c.row.id))
      if (blocks.length >= NB && facts.length >= NF) break
    }
    const contexts = [...blocks.map((b) => b.text), ...facts.map((f) => f.text)]
    const dias = [...blocks.flatMap((b) => b.diaIds), ...facts.flatMap((f) => f.diaIds)]
    tokens += contexts.reduce((a, t) => a + Math.ceil(String(t).length / CPT), 0)
    out.push({
      question: qa.question,
      answer: qa.answer ?? qa.adversarial_answer ?? '',
      category: Number(qa.category),
      evidence: qa.evidence ?? [],
      sample_id: conv.sample_id,
      prediction_context: dias.filter(Boolean).length ? dias.filter(Boolean) : ['D0:0'],
      context_texts: contexts,
    })
  }
}

console.log(`NB=${NB} NF=${NF}: ${out.length} 题 | 平均 ${Math.round(tokens / out.length)} token/题`)
fs.writeFileSync(path.join(import.meta.dirname, `preds.dual-b${NB}f${NF}.json`), JSON.stringify(out))
db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()