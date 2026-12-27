// 大语料版：10 个 LoCoMo 会话全部塞进一个库（190 个"文件"、约 6000 个块），
// 再问 300 道跨会话的题。
//
// 为什么要这一步：19 个文件的库太小，摊平 top-k 几乎覆盖全库，分层没有发挥空间。
// 分层真正的假设是"库大到 top-k 会稀释"，所以必须在 190 个文件的规模上测。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const BUDGET = Number(process.env.BUDGET ?? 1200)
const TOP_FILES = Number(process.env.TOP_FILES ?? 3)
const NQ = Number(process.env.NQ ?? 300)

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

const all = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const { dir, file } = makeEvalDb('loom-big')
const db = openDb(file)

const files = []            // { fileId, sampleId, session, when, summary, turns:[{dia,text}] }
const chunkOf = new Map()   // memory id -> { fileId, dia }
const summaryOf = new Map() // memory id -> fileId

for (const conv of all) {
  for (const [key, value] of Object.entries(conv.conversation)) {
    if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
    const when = String(conv.conversation[`${key}_date_time`] ?? '').trim()
    const summary = String(conv.session_summary?.[`${key}_summary`] ?? '').trim()
    const turns = value.filter((t) => t?.dia_id && t?.text)
      .map((t) => ({ dia: t.dia_id, speaker: t.speaker ?? '', text: String(t.text) }))
    if (!turns.length) continue
    files.push({ fileId: `${conv.sample_id}/${key}`, sampleId: conv.sample_id, session: key, when, summary, turns })
  }
}

for (const f of files) {
  if (f.summary) {
    const row = makeRow({ kind: 'note', category: 'topic', title: `[摘要]${f.fileId}`, text: f.summary }, { scope: 'global' })
    repo.insertMemory(db, row)
    summaryOf.set(row.id, f.fileId)
  }
  for (const t of f.turns) {
    const row = makeRow({ category: 'fact', title: `${f.fileId} ${t.speaker}`, text: `${t.speaker} said, "${t.text}"` }, { scope: 'global' })
    repo.insertMemory(db, row)
    chunkOf.set(row.id, { fileId: f.fileId, dia: t.dia })
  }
}
const rows = db.prepare('SELECT id, text FROM memory').all()
console.log(`建库：${files.length} 个文件 / ${chunkOf.size} 个块 / ${summaryOf.size} 条摘要，正在编码…`)
for (let i = 0; i < rows.length; i += 64) {
  const slice = rows.slice(i, i + 64)
  const vecs = await embedder.embed(slice.map((r) => r.text))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
  if (i % 1280 === 0) console.log(`  ${i}/${rows.length}`)
}

// 题：按会话分层抽样，保证覆盖所有 sample
const qa = []
const perSample = Math.ceil(NQ / all.length)
for (const conv of all) {
  const list = conv.qa.filter((q) => (q.evidence ?? []).length)
  for (const q of list.slice(0, perSample)) qa.push({ ...q, sampleId: conv.sample_id })
}
const useQa = qa.slice(0, NQ)
console.log(`题数：${useQa.length}`)

const tok = (s) => Math.ceil(String(s).length / 3.2)

async function ranked(question, pool = 300) {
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
  return mmr(r, pool)
}

const ARM = process.env.ARM ?? 'A'
const out = []
const stat = { tokens: 0, hit: 0 }
const WINDOW = 4

for (const [qi, q] of useQa.entries()) {
  const rl = await ranked(q.question)
  const ev = new Set(q.evidence ?? [])
  const parts = []
  let used = 0

  if (ARM === 'A') {
    for (const c of rl) {
      if (summaryOf.has(c.row.id)) continue
      const t = tok(c.row.text)
      if (used + t > BUDGET) break
      parts.push({ text: c.row.text, dia: chunkOf.get(c.row.id)?.dia })
      used += t
    }
  } else {
    // B2：摘要/最高分块 → 选文件 → 围绕锚点做窗口展开
    const fileRank = []
    const seen = new Set()
    const anchorOf = new Map()
    for (const c of rl) {
      const fid = summaryOf.get(c.row.id) ?? chunkOf.get(c.row.id)?.fileId
      if (!fid) continue
      if (!anchorOf.has(fid)) anchorOf.set(fid, chunkOf.get(c.row.id)?.dia ?? null)
      if (seen.has(fid)) continue
      seen.add(fid)
      fileRank.push(fid)
      if (fileRank.length >= TOP_FILES) break
    }
    for (const fid of fileRank) {
      const f = files.find((x) => x.fileId === fid)
      const i0 = f.turns.findIndex((t) => t.dia === anchorOf.get(fid))
      const from = Math.max(0, (i0 < 0 ? 0 : i0) - WINDOW)
      const to = Math.min(f.turns.length, (i0 < 0 ? WINDOW * 2 : i0 + WINDOW + 1))
      for (let i = from; i < to; i++) {
        const t = f.turns[i]
        const text = `${t.speaker} said, "${t.text}"`
        const tt = tok(text)
        if (used + tt > BUDGET) break
        parts.push({ text, dia: t.dia })
        used += tt
      }
      if (used >= BUDGET) break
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
    sample_id: q.sampleId,
    context_texts: parts.map((p) => p.text),
  })
  if ((qi + 1) % 50 === 0) console.error(`  ${qi + 1}/${useQa.length}`)
}

console.log(`ARM ${ARM}: 平均 ${(stat.tokens / useQa.length).toFixed(0)} tokens/题，证据命中 ${(stat.hit / useQa.length).toFixed(3)}`)
fs.writeFileSync(path.join(import.meta.dirname, `preds.big-${ARM}.json`), JSON.stringify(out))

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()