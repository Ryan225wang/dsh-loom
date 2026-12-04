// 机制 B：证据引导的第二轮检索。
//
// 为什么补这个：块 K=5 → K=8，证据命中 0.767→0.819，F1 反而降（0.5616→0.5572）。
// 说明差距不是"给得不够"，是"没排上来"。文献里 SAG-Mem 去掉这一步 −4.93。
//
// 做法（不引入外部模型，纯本地）：
//   ① 第一轮：三通道取 top-50（块 + 事实混排）
//   ② 种子：第一轮 top-10
//   ③ 从种子正文里抽"稀有词项"（专名/数字/日期/低文档频词），取 top-20
//   ④ 第二轮：用这些词项再跑一次 FTS（OR 组合）
//   ⑤ 合并：保护第一轮 top-5，与第二轮结果做 RRF，再按配额取 3 块 + 5 事实
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const NB = Number(process.env.NB ?? 3)
const NF = Number(process.env.NF ?? 5)
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const TERMS = Number(process.env.TERMS ?? 20)
// 第二轮要求命中的词项数。OR 拼 20 个稀有词几乎能匹配一切，必须加下限。
const MINMATCH = Number(process.env.MINMATCH ?? 2)
const NSAMPLE = Number(process.env.N ?? 0)
const SEEDS = Number(process.env.SEEDS ?? 10)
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
const { extractEntities } = await import(`${SRC}/index/entity.js`)

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
const obs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, process.env.OBS ?? 'obs-mem0-full.json'), 'utf8'))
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

const { dir, file } = makeEvalDb('loom-expand')
const db = openDb(file)
const kindOf = new Map()
const metaOf = new Map()
const allText = []
let nB = 0, nF = 0

for (const conv of convs) {
  for (const b of blocksOf(conv)) {
    const row = makeRow({ category: 'topic', title: `块 ${b.session} ${b.when}`.trim(), text: b.text }, { scope: 'global' })
    repo.insertMemory(db, row)
    kindOf.set(row.id, 'block'); metaOf.set(row.id, b); allText.push(b.text); nB++
  }
}
for (const s of obs.observations ?? []) {
  for (const o of s.observations ?? []) {
    const text = `${s.when ?? ''} ${o.fact}`.trim()
    const row = makeRow({ category: 'fact', title: `${s.session} ${o.speaker}`.trim(), text }, { scope: 'global' })
    repo.insertMemory(db, row)
    kindOf.set(row.id, 'fact'); metaOf.set(row.id, { diaIds: [String(o.dia)], text }); allText.push(text); nF++
  }
}
console.log(`建库：${nB} 块 + ${nF} 事实，编码中…`)

const all = db.prepare('SELECT id, title, text FROM memory').all()
for (let i = 0; i < all.length; i += 64) {
  const slice = all.slice(i, i + 64)
  const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

// ---- 文档频：用来判断"这个词稀有吗" ----
const df = new Map()
for (const t of allText) {
  const seen = new Set()
  for (const w of String(t).toLowerCase().match(/[a-z][a-z'-]{2,}|\d{1,4}/g) ?? []) seen.add(w)
  for (const w of seen) df.set(w, (df.get(w) ?? 0) + 1)
}
const STOP = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'have', 'was', 'were', 'you', 'your', 'but', 'not', 'are', 'they', 'she', 'her', 'his', 'him', 'what', 'when', 'where', 'how', 'why', 'who', 'did', 'does', 'been', 'from', 'about', 'just', 'like', 'really'])

/** 从种子文本里抽稀有词项（专名/数字/低 df 词），按稀有度排序。 */
function rareTerms(texts, limit) {
  const score = new Map()
  for (const t of texts) {
    for (const w of String(t).toLowerCase().match(/[a-z][a-z'-]{2,}|\d{1,4}/g) ?? []) {
      if (STOP.has(w) || w.length < 3) continue
      const d = df.get(w) ?? 1
      // 越稀有越值钱；出现太多（停用词级）直接丢
      if (d > 40) continue
      score.set(w, (score.get(w) ?? 0) + 1 / Math.sqrt(d))
    }
  }
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([w]) => w)
}

function ftsOf(terms) {
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ')
}

async function round1(question, k = 50) {
  const q = buildQuery([{ role: 'user', content: question }])
  const channels = [{
    name: 'exact',
    hits: [...searchStrong(db, q.ftsQuery, 10), ...searchWeak(db, q.ftsQuery, 10)].map((h, i) => ({ id: h.id, rank: i + 1 })),
  }]
  let dense = null
  try {
    const [e] = await embedder.embed([q.text])
    dense = e.dense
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
  return mmr(ranked, k).map((c) => c.row.id)
}

const out = []
let tokens = 0, expanded = 0
const t0 = Date.now()

// 抽样：按题数上限切（用于快速迭代）
let seen = 0
const LIMIT = NSAMPLE || Infinity
for (const conv of convs) {
  for (const qa of conv.qa) {
    if (seen >= LIMIT) break
    seen++
    // ① 第一轮
    const r1 = await round1(qa.question, 50)
    // ② 种子 = top-10；③ 抽稀有词项
    const seedTexts = r1.slice(0, SEEDS).map((id) => metaOf.get(id)?.text ?? '')
    const terms = rareTerms(seedTexts, TERMS)
    // ④ 第二轮
    let r2 = []
    if (terms.length >= 2) {
      expanded++
      const fq = ftsOf(terms)
      const cand = [...searchStrong(db, fq, 40), ...searchWeak(db, fq, 40)]
      const uniq = [...new Map(cand.map((h) => [h.id, h])).values()]
      // 只有同时命中 ≥MINMATCH 个词项的才算第二轮证据
      r2 = uniq.filter((h) => {
        const t = String(metaOf.get(h.id)?.text ?? '').toLowerCase()
        let m = 0
        for (const w of terms) if (t.includes(w)) m++
        return m >= MINMATCH
      }).map((h) => h.id)
    }
    // ⑤ 合并：保护第一轮 top-5，其余按 RRF 融合
    const protect = r1.slice(0, 5)
    const fused = rrf([
      { name: 'r1', hits: r1.map((id, i) => ({ id, rank: i + 1 })) },
      r2.length ? { name: 'r2', hits: r2.map((id, i) => ({ id, rank: i + 1 })) } : null,
    ].filter(Boolean))
    const order = [...protect, ...fused.map((x) => x.id).filter((id) => !protect.includes(id))]

    const blocks = []
    const facts = []
    for (const id of order) {
      const kind = kindOf.get(id)
      if (kind === 'block' && blocks.length < NB) blocks.push(metaOf.get(id))
      else if (kind === 'fact' && facts.length < NF) facts.push(metaOf.get(id))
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
  if (seen >= LIMIT) break
}

console.log(`机制 B：${out.length} 题 | 触发扩展 ${expanded} 次 | 平均 ${Math.round(tokens / out.length)} token/题 | ${((Date.now() - t0) / 1000).toFixed(0)}s`)
fs.writeFileSync(path.join(import.meta.dirname, `preds.expand-b${NB}f${NF}.json`), JSON.stringify(out))
db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()