// LoCoMo 记忆检索评测
console.error('[env] ENTITY=', process.env.ENTITY, 'HOP2=', process.env.HOP2)
//
// 为什么选 LoCoMo：它是长期对话记忆最通用的基准（Mem0、Zep、多数 DSH 记忆插件都用它），
// 且每条 QA 带 evidence（对话轮 id），可以直接评"检索阶段"而不需要 LLM reader。
//
// 评测范围（诚实声明）：
//   只评 **检索命中**——问题检索到的记忆里有没有包含 evidence 轮。
//   不评端到端 QA 正确率：那需要一个 LLM reader，本机没有可用凭据，硬编码会失真。
//
// 与插件主路径的关系：这里复刻 index.js 的 retrieve() 管线（同一批模块、同样参数），
// 因为主路径没导出该函数。若 index.js 的检索逻辑变了，这个 harness 要一起改。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const DATA = process.env.LOCOMO ?? path.join(import.meta.dirname, 'data/locomo10.json')
const ARMS = (process.env.ARMS ?? 'B,C').split(',').map((s) => s.trim().toUpperCase())
const BACKEND = process.env.BACKEND ?? 'dml'
const MODEL_DIR = process.env.LOOM_MODEL_DIR ?? ''
const LIMIT = Number(process.env.LIMIT ?? 0)
const EMIT = process.env.EMIT ?? ''   // 0 = 全部；>0 只跑前 N 条 QA（冒烟）

const { openDb } = await import(`${SRC}/store/db.js`)
const repo = await import(`${SRC}/store/repo.js`)
const { makeRow, K, toBrief } = await import(`${SRC}/core.js`)
const { buildQuery } = await import(`${SRC}/retrieve/query.js`)
const { searchStrong, searchWeak } = await import(`${SRC}/index/exact.js`)
const { searchVectors, upsertVector } = await import(`${SRC}/index/dense.js`)
const { searchSparse, upsertSparse } = await import(`${SRC}/index/sparse.js`)
const { rrf } = await import(`${SRC}/retrieve/fuse.js`)
const { expand } = await import(`${SRC}/retrieve/expand.js`)
const { rank, admit, mmr, pruneWeakSparse } = await import(`${SRC}/retrieve/rank.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

const raw = JSON.parse(fs.readFileSync(DATA, 'utf8'))

/** 把一条会话摊平成对话轮（保留 dia_id 以便对照 evidence）。 */
function turnsOf(conv) {
  const out = []
  for (const [key, value] of Object.entries(conv.conversation)) {
    if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
    // 时间锚点：LoCoMo 的时序题 gold 是绝对日期，而对话轮原文只说 "yesterday"，
    // 日期只在 session_N_date_time 里。丢了它，时序类 F1 会掉到 0.06。
    const when = String(conv.conversation[`${key}_date_time`] ?? '').trim()
    for (const turn of value) {
      if (!turn?.dia_id || !turn?.text) continue
      out.push({ diaId: turn.dia_id, speaker: turn.speaker ?? '', text: String(turn.text), when })
    }
  }
  return out
}

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-locomo-'))
  return { db: openDb(path.join(dir, 'loom.db')), dir }
}

function dedupe(hits) {
  const seen = new Set()
  return hits.filter((h) => (seen.has(h.id) ? false : seen.add(h.id)))
}

async function ingest(db, embedder, turns) {
  const idOf = new Map()   // memory id -> dia_id
  const textOf = new Map() // memory id -> 原文
  const rows = []
  for (const t of turns) {
    const row = makeRow(
      {
        category: 'fact',
        title: `${t.speaker}: ${t.text.slice(0, 60)}`,
        // 入库文本保持原样：把日期塞进正文会稀释检索（实测 R@5 0.369→0.320）。
        // 日期只在"送给 reader 的上下文"里补（见 textOf），这对应生产里 render 应带时间戳的缺口。
        text: t.text,
      },
      { scope: 'global' },
    )
    repo.insertMemory(db, row)
    // 实体关联：只在 ENTITY=1 时建（不影响基线跑法）
    if (process.env.ENTITY === '1') {
      try { linkEntities(db, row.id, `${row.title}\n${row.text}`) } catch {}
    }
    rows.push(row)
    idOf.set(row.id, t.diaId)
    // memory id -> 送给 reader 的文本（带绝对日期；正文保持原样不污染检索）
    textOf.set(row.id, t.when ? `[${t.when}] ${t.text}` : t.text)
  }
  if (embedder) {
    const batch = 32
    for (let i = 0; i < rows.length; i += batch) {
      const slice = rows.slice(i, i + batch)
      const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
      for (let j = 0; j < slice.length; j++) {
        upsertVector(db, slice[j].id, vecs[j].dense)
        if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
      }
    }
  }
  return { idOf, textOf }
}

/**
 * 官方格式的一条预测。
 * prediction 用**抽取式 reader**：从 top-1 记忆里挑与问题词重叠最多的那句（不引入 LLM）。
 * prediction_context 给官方 recall 用（轮级 dia_id 列表）。
 */
function makeRecord(qa, ids, idOf, textOf, sampleId) {
  const ctx = ids.map((id) => idOf.get(id)).filter(Boolean)
  const topText = ids.length ? (textOf.get(ids[0]) ?? '') : ''
  return {
    question: qa.question,
    // 官方 scorer 无条件读 line['answer']；LoCoMo 的对抗题只有 adversarial_answer
    answer: qa.answer ?? qa.adversarial_answer ?? '',
    category: Number(qa.category),
    evidence: qa.evidence ?? [],
    prediction: extractiveAnswer(topText, qa.question),
    prediction_context: ctx,
    sample_id: sampleId ?? null,
    context_texts: ids.map((id) => textOf.get(id) ?? ''),
  }
}

function extractiveAnswer(text, question) {
  const q = new Set(String(question).toLowerCase().split(/[^a-z0-9]+/i).filter(Boolean))
  const sentences = String(text).split(/(?<=[.!?])\s+/).filter(Boolean)
  let best = String(text)
  let bestScore = -1
  for (const s of sentences) {
    const words = s.toLowerCase().split(/[^a-z0-9]+/i).filter(Boolean)
    const score = words.filter((w) => q.has(w)).length
    if (score > bestScore) { bestScore = score; best = s }
  }
  return best.slice(0, 200)
}

async function retrieve(db, embedder, question, k) {
  const q = buildQuery([{ role: 'user', content: question }])
  const channels = [{
    name: 'exact',
    hits: dedupe([
      ...searchStrong(db, q.ftsQuery, K.OVERSAMPLE.exact),
      ...searchWeak(db, q.ftsQuery, K.OVERSAMPLE.exact),
    ]),
  }]
  if (embedder) {
    try {
      const [e] = await embedder.embed([q.text])
      channels.push({ name: 'dense', hits: searchVectors(db, e.dense, K.OVERSAMPLE.dense) })
      if (e.sparse?.length) {
        const kept = pruneWeakSparse(
          searchSparse(db, e.sparse, K.OVERSAMPLE.sparse, { withScore: true }).filter(
            (h) => Number(h.score) >= K.SPARSE_ABS_FLOOR,
          ),
        )
        if (kept.length) channels.push({ name: 'sparse', hits: kept.map((h, i) => ({ id: h.id, rank: i + 1 })) })
      }
    } catch { /* 编码失败就当没有向量通道 */ }
  }
  // 实体通道（ENTITY=1 时启用）：问题里的实体 → 挂在它下面的记忆 → 再走一跳。
  // 这是多跳的主要抓手：同一实体的不同方面，往往就是那两段证据。
  if (process.env.ENTITY === '1') {
    try {
      const eids = queryEntities(db, q.text)
      if (eids.length) {
        const hits = process.env.HOP2 === '1'
          ? searchByEntity2Hop(db, eids, K.OVERSAMPLE.entity, {
              decay: K.HOP2_DECAY, maxSeeds: K.HOP2_MAX_SEEDS, maxEntities: K.HOP2_MAX_ENTITIES,
            })
          : searchByEntity2Hop(db, eids, K.OVERSAMPLE.entity, { decay: 0 })
        if (hits.length) channels.push({ name: 'entity', hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
      }
    } catch { /* 实体通道失败不影响其他通道 */ }
  }

  if (process.env.ENTDBG) {
    const ent = channels.find((c) => c.name === 'entity')
    globalThis.__entStat ??= { q: 0, withEids: 0, withHits: 0 }
    globalThis.__entStat.q++
    if (ent) { globalThis.__entStat.withHits++ }
  }
  const fused = rrf(channels)
  const expanded = expand(db, fused, { max: K.HOP_MAX }).slice(0, fused.length + K.HOP_MAX)
  const ranked = rank({ db, candidates: expanded, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  if (process.env.ENTDBG && globalThis.__entStat && globalThis.__entStat.q <= 3) {
    const _eids = queryEntities(db, question)
    const _ent = db.prepare('SELECT count(*) c FROM entity').get().c
    const _me = db.prepare('SELECT count(*) c FROM memory_entity').get().c
    console.error('ENTDBG ch:', channels.map((c) => `${c.name}=${c.hits.length}`).join(' '),
      `| entities=${_ent} links=${_me} eids=${_eids.length}`, '| q:', question.slice(0, 36))
  }
  return mmr(ranked, k).map((c) => c.row.id)
}

const CAT_NAME = { 1: '多跳', 2: '时序', 3: '开放域', 4: '单跳', 5: '对抗' }

async function runArm(arm) {
  const embedder = arm === 'C'
    ? createEmbedder({ embedBackend: BACKEND, embedModelPath: MODEL_DIR })
    : null
  if (embedder) await embedder.load()

  const records = []
  const perCat = {}
  let n = 0, r5 = 0, r10 = 0, mrr = 0
  const t0 = Date.now()

  for (const conv of raw) {
    const turns = turnsOf(conv)
    const { db, dir } = freshDb()
    const { idOf, textOf } = await ingest(db, embedder, turns)

    for (const qa of conv.qa) {
      if (LIMIT && n >= LIMIT) break
      const cat = Number(qa.category)
      perCat[cat] ??= { n: 0, hit5: 0, hit10: 0, mrr: 0 }
      const ids = await retrieve(db, embedder, qa.question, 10)
      if (EMIT) records.push(makeRecord(qa, ids, idOf, textOf, conv.sample_id))
      const dialogs = ids.map((id) => idOf.get(id)).filter(Boolean)
      const evidence = new Set(qa.evidence ?? [])
      const rankOfFirst = dialogs.findIndex((d) => evidence.has(d))
      const hit5 = rankOfFirst >= 0 && rankOfFirst < 5
      const hit10 = rankOfFirst >= 0
      const rr = hit10 ? 1 / (rankOfFirst + 1) : 0

      n++; if (hit5) r5++; if (hit10) r10++; mrr += rr
      perCat[cat].n++; if (hit5) perCat[cat].hit5++; if (hit10) perCat[cat].hit10++
      perCat[cat].mrr += rr
    }
    db.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }

  if (embedder) { try { embedder.release() } catch {} }
  if (EMIT) fs.writeFileSync(`${EMIT}.${arm}.json`, JSON.stringify(records))

  const pct = (x, y) => (y ? +(x / y).toFixed(3) : 0)
  return {
    arm,
    n,
    recall5: pct(r5, n),
    recall10: pct(r10, n),
    mrr: +(mrr / n).toFixed(3),
    byCat: Object.fromEntries(
      Object.entries(perCat).map(([c, v]) => [CAT_NAME[c] ?? c, {
        n: v.n, recall5: pct(v.hit5, v.n), recall10: pct(v.hit10, v.n), mrr: +(v.mrr / v.n).toFixed(3),
      }]),
    ),
    sec: +((Date.now() - t0) / 1000).toFixed(1),
  }
}

const out = []
for (const arm of ARMS) {
  console.error(`\n=== 臂 ${arm}${arm === 'C' ? `（${BACKEND}）` : '（纯词法）'} ===`)
  const r = await runArm(arm)
  out.push(r)
  console.error(`  n=${r.n}  Recall@5=${r.recall5}  Recall@10=${r.recall10}  MRR=${r.mrr}  ${r.sec}s`)
  for (const [c, v] of Object.entries(r.byCat)) {
    console.error(`  ${c.padEnd(6)} n=${String(v.n).padStart(4)}  R@5=${v.recall5}  R@10=${v.recall10}  MRR=${v.mrr}`)
  }
}

const by = Object.fromEntries(out.map((r) => [r.arm, r]))
const file = path.join(import.meta.dirname, `locomo-${Date.now()}.json`)
fs.writeFileSync(file, JSON.stringify({ ts: new Date().toISOString(), backend: BACKEND, results: out }, null, 2))
console.log(JSON.stringify({ results: out, deltaRecall5: by.C && by.B ? +(by.C.recall5 - by.B.recall5).toFixed(3) : null, file }, null, 2))