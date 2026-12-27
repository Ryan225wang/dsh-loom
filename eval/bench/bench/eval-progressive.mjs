// 小 eval：分层展开 vs 一次性全检索（等 token 预算）
//
// 这是整个分层方案的前置验证。调研里没有任何公开工作给出这个对照，
// 所以必须自己测：如果分层在等预算下没有优势，后面的投入就不值得。
//
// 语料：LoCoMo conv-26 的 19 个 session（每个 session 当"一个文件"）
//   文件层 = session_summary（数据集自带，零生成成本）
//   块层   = 每条对话轮
//
// 两臂（**同一个 token 预算**）：
//   A 一次性：三通道检索 top-K 块，按分数顺序灌到预算
//   B 渐进：  先用 summary 选 top-3 文件 → 打开文件按顺序灌块 → 溢出的文件用检索补
//
// 指标：官方 F1 + 实际消耗 token + 命中证据的比例
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const BUDGET = Number(process.env.BUDGET ?? 3000)   // 检索内容的 token 预算
const TOP_FILES = Number(process.env.TOP_FILES ?? 3)

const { assertEvalDb } = await import('./eval-guard.mjs')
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

const { dir, file } = (await import('./eval-guard.mjs')).makeEvalDb('loom-prog')
const db = openDb(assertEvalDb(file))

// ---- 建库：块 = 对话轮；另外把 summary 也当一条"文件卡片"存进同一个库（多粒度同场竞争）----
const sessions = []
for (const [key, value] of Object.entries(conv.conversation)) {
  if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
  const when = String(conv.conversation[`${key}_date_time`] ?? '').trim()
  const summary = String(conv.session_summary?.[`${key}_summary`] ?? '').trim()
  const turns = value.filter((t) => t?.dia_id && t?.text)
    .map((t) => ({ dia: t.dia_id, speaker: t.speaker ?? '', text: String(t.text) }))
  sessions.push({ key, when, summary, turns })
}
sessions.sort((a, b) => Number(a.key.split('_')[1]) - Number(b.key.split('_')[1]))

const chunkOf = new Map()   // memory id -> { session, dia }
const summaryOf = new Map() // memory id -> session key
const rows = []
for (const s of sessions) {
  if (s.summary) {
    const row = makeRow({ kind: 'note', category: 'topic', title: `[摘要]${s.key}`, text: s.summary }, { scope: 'global' })
    repo.insertMemory(db, row)
    summaryOf.set(row.id, s.key)
    rows.push(row)
  }
  for (const t of s.turns) {
    const row = makeRow({ category: 'fact', title: `${s.key} ${t.speaker}: ${t.text.slice(0, 40)}`, text: `${t.speaker} said, "${t.text}"` }, { scope: 'global' })
    repo.insertMemory(db, row)
    chunkOf.set(row.id, { session: s.key, dia: t.dia })
    rows.push(row)
  }
}
const all = db.prepare('SELECT id, text FROM memory').all()
for (let i = 0; i < all.length; i += 32) {
  const slice = all.slice(i, i + 32)
  const vecs = await embedder.embed(slice.map((r) => r.text))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}
console.log(`语料：${sessions.length} 个 session 文件 / ${chunkOf.size} 个块 / ${summaryOf.size} 条摘要，预算 ${BUDGET} tokens`)

const tok = (s) => Math.ceil(String(s).length / 3.2)   // 粗估：中文约 1 token ≈ 3.2 字符

async function ranked(question, pool = 200) {
  const q = buildQuery([{ role: 'user', content: question }])
  const mk = (hits, name) => ({ name, hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
  const exact = [...searchStrong(db, q.ftsQuery, 10), ...searchWeak(db, q.ftsQuery, 10)]
  const channels = [mk(exact, 'exact')]
  try {
    const [e] = await embedder.embed([q.text])
    channels.push(mk(searchVectors(db, e.dense, 150), 'dense'))
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, pool, { withScore: true }).filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) channels.push(mk(kept.map((h, i) => ({ ...h, rank: i + 1 })), 'sparse'))
    }
  } catch {}
  const fused = rrf(channels.filter((c) => c.hits.length))
  const r = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(r, pool)
}

const out = { A: [], B: [] }
const stat = { A: { tokens: 0, hit: 0 }, B: { tokens: 0, hit: 0 } }
const n = conv.qa.length
let t0 = Date.now()

for (const q of conv.qa) {
  const rankedList = await ranked(q.question, 200)   // 候选必须足够多，否则 A 臂填不满预算
  const ev = new Set(q.evidence ?? [])

  // ---------- A：一次性，按分数顺序灌到预算 ----------
  const aParts = []
  let aTok = 0
  for (const c of rankedList) {
    if (summaryOf.has(c.row.id)) continue          // A 不用摘要
    const t = tok(c.row.text)
    if (aTok + t > BUDGET) break
    aParts.push({ id: c.row.id, text: c.row.text, dia: chunkOf.get(c.row.id)?.dia })
    aTok += t
  }
  stat.A.tokens += aTok
  const aHit = aParts.some((p) => ev.has(p.dia))
  if (aHit) stat.A.hit++

  // ---------- B：先用摘要选文件，再打开文件 ----------
  const fileRank = []
  const seenFile = new Set()
  for (const c of rankedList) {
    const sid = summaryOf.get(c.row.id) ?? chunkOf.get(c.row.id)?.session
    if (!sid || seenFile.has(sid)) continue
    seenFile.add(sid)
    fileRank.push(sid)
    if (fileRank.length >= TOP_FILES) break
  }
  const bParts = []
  let bTok = 0
  // 打开文件：整篇按顺序灌（这就是"展开"），放不下就截断
  for (const sid of fileRank) {
    const s = sessions.find((x) => x.key === sid)
    for (const t of s.turns) {
      const text = `${t.speaker} said, "${t.text}"`
      const tt = tok(text)
      if (bTok + tt > BUDGET) break
      bParts.push({ id: null, text, dia: t.dia })
      bTok += tt
    }
    if (bTok >= BUDGET) break
  }
  stat.B.tokens += bTok
  const bHit = bParts.some((p) => ev.has(p.dia))
  if (bHit) stat.B.hit++

  // ---------- B2：锚点窗口展开（围绕命中的块取 ±WINDOW 轮）----------
  const WINDOW = 4
  const b2Parts = []
  let b2Tok = 0
  const bestChunkPerFile = new Map()
  for (const c of rankedList) {
    const info = chunkOf.get(c.row.id)
    if (!info) continue
    if (!bestChunkPerFile.has(info.session)) bestChunkPerFile.set(info.session, info.dia)
  }
  for (const sid of fileRank) {
    const s = sessions.find((x) => x.key === sid)
    const anchorDia = bestChunkPerFile.get(sid)
    const idx = s.turns.findIndex((t) => t.dia === anchorDia)
    const from = Math.max(0, (idx < 0 ? 0 : idx) - WINDOW)
    const to = Math.min(s.turns.length, (idx < 0 ? WINDOW * 2 : idx + WINDOW + 1))
    for (let i = from; i < to; i++) {
      const t = s.turns[i]
      const text = `${t.speaker} said, "${t.text}"`
      const tt = tok(text)
      if (b2Tok + tt > BUDGET) break
      b2Parts.push({ id: null, text, dia: t.dia })
      b2Tok += tt
    }
    if (b2Tok >= BUDGET) break
  }
  stat.B2 ??= { tokens: 0, hit: 0 }
  stat.B2.tokens += b2Tok
  if (b2Parts.some((p) => ev.has(p.dia))) stat.B2.hit++

  const pack = (parts, tag) => ({
    question: q.question,
    answer: q.answer ?? q.adversarial_answer ?? '',
    category: Number(q.category),
    evidence: q.evidence ?? [],
    prediction: parts[0]?.text ? String(parts[0].text).slice(0, 200) : 'no information available',
    prediction_context: parts.map((p) => p.dia).filter(Boolean),
    sample_id: SAMPLE,
    context_texts: parts.map((p) => p.text),
  })
  out.A.push(pack(aParts, 'A'))
  out.B.push(pack(bParts, 'B'))
  out.B2 ??= []
  out.B2.push(pack(b2Parts, 'B2'))
}

console.log(`示例耗时 ${((Date.now() - t0) / 1000).toFixed(0)}s`)
for (const arm of ['A', 'B', 'B2']) {
  console.log(`  ${arm}: 平均 ${(stat[arm].tokens / n).toFixed(0)} tokens/题，证据命中 ${(stat[arm].hit / n).toFixed(3)}`)
  fs.writeFileSync(path.join(import.meta.dirname, arm === 'B2' ? 'preds.prog-B2.json' : `preds.prog-${arm}.json`), JSON.stringify(out[arm]))
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()
console.log('已写 preds.prog-A.json / preds.prog-B.json（接下来跑 reader + 官方判分）')