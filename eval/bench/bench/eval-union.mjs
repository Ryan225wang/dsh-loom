// 跨层取并集：chunk（轮）/ summary（会话摘要）/ fact（observation）三层同场竞争，
// 命中后再**按各自的粒度展开**回原文。
//
// 依据：
//  - RAPTOR 附录表 8：单层 57.9，三层并集 73.68 —— 收益来自"候选里同时有多种粒度"
//  - LoCoMo 表 3：summary recall@10 90.7（定位强）但 F1 31.5（答不出）→ 适合当"候选生成器"
//  - 我们自己的实测：整篇展开会把证据淹没（0.739→0.492），所以展开必须带锚点
//
// 三臂（同一 1200 token 预算）：
//   A  只用 chunk，摊平（基线）
//   C  三层并集 + 展开（本方案）
//   D  三层并集 + 不展开（隔离"并集"和"展开"各自的贡献）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const BUDGET = Number(process.env.BUDGET ?? 1200)
const ARM = process.env.ARM ?? 'A'
const WINDOW = Number(process.env.WINDOW ?? 4)
const POOL = Number(process.env.POOL ?? 300)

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

const { dir, file } = makeEvalDb('loom-union')
const db = openDb(file)

// ---- 建三层 ----
const sessions = []
for (const [key, value] of Object.entries(conv.conversation)) {
  if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
  const turns = value.filter((t) => t?.dia_id && t?.text)
    .map((t) => ({ dia: t.dia_id, speaker: t.speaker ?? '', text: String(t.text) }))
  sessions.push({
    key,
    when: String(conv.conversation[`${key}_date_time`] ?? '').trim(),
    summary: String(conv.session_summary?.[`${key}_summary`] ?? '').trim(),
    turns,
  })
}
sessions.sort((a, b) => Number(a.key.split('_')[1]) - Number(b.key.split('_')[1]))

const meta = new Map()   // memory id -> { layer, session, dia }
const rows = []
for (const s of sessions) {
  if (s.summary) {
    const row = makeRow({ kind: 'note', category: 'topic', title: `[摘要]${s.key}`, text: s.summary }, { scope: 'global' })
    repo.insertMemory(db, row)
    meta.set(row.id, { layer: 'summary', session: s.key, dia: null })
    rows.push(row)
  }
  for (const t of s.turns) {
    const row = makeRow({ category: 'fact', title: `${s.key} ${t.speaker}`, text: `${t.speaker} said, "${t.text}"` }, { scope: 'global' })
    repo.insertMemory(db, row)
    meta.set(row.id, { layer: 'chunk', session: s.key, dia: t.dia })
    rows.push(row)
  }
}
// L3 事实：可用数据集自带的 observation，也可换成我们自己抽的（mem0 风格）
let factCount = 0
const FACTS_SRC = process.env.FACTS_SRC ?? 'locomo'
if (FACTS_SRC === 'ours') {
  const ours = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, process.env.OBS ?? 'obs-mem0.json'), 'utf8'))
  for (const s of ours.observations ?? []) {
    for (const o of s.observations ?? []) {
      const row = makeRow({ category: 'fact', title: `${s.session} ${o.speaker}`, text: String(o.fact) }, { scope: 'global' })
      repo.insertMemory(db, row)
      meta.set(row.id, { layer: 'fact', session: s.session, dia: String(o.dia) })
      rows.push(row)
      factCount++
    }
  }
}
for (const [key, value] of FACTS_SRC === 'ours' ? [] : Object.entries(conv.observation ?? {})) {
  const sess = key.replace('_observation', '')       // session_1_observation -> session_1
  for (const [speaker, list] of Object.entries(value ?? {})) {
    for (const item of Array.isArray(list) ? list : []) {
      const [fact, dia] = item
      if (!fact || !dia) continue
      const row = makeRow({ category: 'fact', title: `${sess} ${speaker}`, text: String(fact) }, { scope: 'global' })
      repo.insertMemory(db, row)
      meta.set(row.id, { layer: 'fact', session: sess, dia: String(dia).split(',')[0].trim() })
      rows.push(row)
      factCount++
    }
  }
}

const all = db.prepare('SELECT id, text FROM memory').all()
console.log(`三层建库：${sessions.length} 会话 / chunk ${rows.filter((r) => meta.get(r.id).layer === 'chunk').length} / summary ${sessions.length} / fact ${factCount}`)
for (let i = 0; i < all.length; i += 64) {
  const slice = all.slice(i, i + 64)
  const vecs = await embedder.embed(slice.map((r) => r.text))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

const tok = (s) => Math.ceil(String(s).length / 3.2)

async function pool(question) {
  const q = buildQuery([{ role: 'user', content: question }])
  const mk = (hits, name) => ({ name, hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
  const exact = [...searchStrong(db, q.ftsQuery, 20), ...searchWeak(db, q.ftsQuery, 20)]
  const channels = [mk(exact, 'exact')]
  try {
    const [e] = await embedder.embed([q.text])
    channels.push(mk(searchVectors(db, e.dense, 300), 'dense'))
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, 100, { withScore: true }).filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) channels.push(mk(kept.map((h, i) => ({ ...h, rank: i + 1 })), 'sparse'))
    }
  } catch {}
  const fused = rrf(channels.filter((c) => c.hits.length))
  const r = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(r, POOL)
}

/** 把某条命中展开成对话轮顺序（锚点窗口） */
function expandTurns(hit, seen) {
  const info = meta.get(hit)
  if (!info) return []
  const s = sessions.find((x) => x.key === info.session)
  if (!s) return []
  const out = []
  if (info.layer === 'summary') {
    // 摘要没有锚点：取会话开头（这部分就是要验证的代价）
    for (const t of s.turns.slice(0, WINDOW * 2 + 1)) out.push(t)
  } else {
    const i0 = s.turns.findIndex((t) => t.dia === info.dia)
    const from = Math.max(0, (i0 < 0 ? 0 : i0) - WINDOW)
    const to = Math.min(s.turns.length, (i0 < 0 ? WINDOW * 2 : i0 + WINDOW + 1))
    for (let i = from; i < to; i++) out.push(s.turns[i])
  }
  return out
}

const out = []
const stat = { tokens: 0, hit: 0, layers: { chunk: 0, summary: 0, fact: 0 } }
const n = conv.qa.length

for (const [qi, q] of conv.qa.entries()) {
  const rl = await pool(q.question)
  const ev = new Set(q.evidence ?? [])
  const parts = []
  let used = 0
  const usedDia = new Set()

  if (ARM === 'A') {
    for (const c of rl) {
      if (meta.get(c.row.id)?.layer !== 'chunk') continue
      const t = tok(c.row.text)
      if (used + t > BUDGET) break
      parts.push({ text: c.row.text, dia: meta.get(c.row.id).dia })
      used += t
    }
  } else {
    // 跨层取并集：每层各取前 N，再按层权重 RRF 合并
    const PER = 20
    const WEIGHT = process.env.WEIGHTS
    ? Object.fromEntries(process.env.WEIGHTS.split(',').map((kv) => {
        const [k, v] = kv.split(':')
        return [k.trim(), Number(v)]
      }))
    : { chunk: 1.0, fact: 1.2, summary: 0.6 }
    const byLayer = { chunk: [], summary: [], fact: [] }
    for (const c of rl) {
      const l = meta.get(c.row.id)?.layer
      if (l && byLayer[l].length < PER) byLayer[l].push(c.row.id)
    }
    const merged = rrf(
      Object.entries(byLayer).filter(([, ids]) => ids.length)
        .map(([layer, ids]) => ({ name: layer, hits: ids.map((id, i) => ({ id, rank: i + 1 })) })),
      { weights: WEIGHT },
    ).map((x) => x.id)
    for (const id of merged) for (const k of Object.keys(byLayer)) if (byLayer[k].includes(id)) stat.layers[k]++

    if (ARM === 'D') {
      // 不展开：直接把命中条目本身塞进上下文
      for (const id of merged) {
        const row = db.prepare('SELECT text FROM memory WHERE id = ?').get(id)
        const t = tok(row.text)
        if (used + t > BUDGET) break
        parts.push({ text: row.text, dia: meta.get(id)?.dia })
        used += t
      }
    } else {
      // 展开：按合并顺序把命中变成对话轮，去重后填预算
      for (const id of merged) {
        for (const t of expandTurns(id, usedDia)) {
          if (usedDia.has(t.dia)) continue
          const text = `${t.speaker} said, "${t.text}"`
          const tt = tok(text)
          if (used + tt > BUDGET) break
          parts.push({ text, dia: t.dia })
          usedDia.add(t.dia)
          used += tt
        }
        if (used >= BUDGET) break
      }
    }
  }

  stat.tokens += used
  if (parts.some((p) => ev.has(p.dia))) stat.hit++
  out.push({
    question: q.question,
    answer: q.answer ?? q.adversarial_answer ?? '',
    category: Number(q.category),
    evidence: q.evidence ?? [],
    prediction: parts[0]?.text ? String(parts[0].text).slice(0, 200) : 'no information available',
    prediction_context: parts.map((p) => p.dia).filter(Boolean),
    sample_id: SAMPLE,
    context_texts: parts.map((p) => p.text),
  })
  if ((qi + 1) % 50 === 0) console.error(`  ${qi + 1}/${n}`)
}

console.log(`ARM ${ARM}: 平均 ${(stat.tokens / n).toFixed(0)} tokens/题，证据命中 ${(stat.hit / n).toFixed(3)}`)
fs.writeFileSync(path.join(import.meta.dirname, `preds.union-${ARM}.json`), JSON.stringify(out))

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()