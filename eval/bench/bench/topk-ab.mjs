// 注入条数对照：top-5 / top-10 / top-20，同一批题、同一 reader、官方判分。
//
// 动机：mem0 评测用 top_200，Zep 的注入单元是 20 条边+实体（1.6k tokens），
// 我们一直注入 5 条。这个 k 可能本身就是主要约束。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const KRRF = Number(process.env.KRRF ?? 0)
const KS = (process.env.KS ?? '5,10,20').split(',').map(Number)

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

const { dir, file } = (await import('./eval-guard.mjs')).makeEvalDb('loom-topk')
const db = openDb(assertEvalDb(file))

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

const POOL = 50
async function ranked(question) {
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
  const fused = rrf(channels.filter((c) => c.hits.length), KRRF > 0 ? { k: KRRF } : {})
  const r = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return r // 已按 final 降序
}

const out = Object.fromEntries(KS.map((k) => [k, []]))
const hits = Object.fromEntries(KS.map((k) => [k, 0]))

for (const q of conv.qa) {
  const r = await ranked(q.question)
  const ev = new Set(q.evidence ?? [])
  for (const k of KS) {
    const top = mmr(r, k)
    const dialogs = top.map((c) => diaOf.get(c.row.id)).filter(Boolean)
    if (dialogs.some((d) => ev.has(d))) hits[k]++
    out[k].push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      prediction: top[0] ? String(top[0].row.text).slice(0, 200) : 'no information available',
      prediction_context: dialogs,
      sample_id: SAMPLE,
      context_texts: top.map((c) => {
        const d = diaOf.get(c.row.id)
        const w = whenOf.get(d)
        return w ? `${w}: ${c.row.text}` : c.row.text
      }),
    })
  }
}

const n = conv.qa.length
console.log(`样本 ${SAMPLE}，${n} 题，每路候选 ${POOL}`)
for (const k of KS) {
  console.log(`  top-${String(k).padEnd(3)} recall ${(hits[k] / n).toFixed(3)}  ` +
    `平均上下文条数 ${(out[k].reduce((s, r) => s + r.context_texts.length, 0) / n).toFixed(1)}  ` +
    `平均字符 ${Math.round(out[k].reduce((s, r) => s + r.context_texts.join(' ').length, 0) / n)}`)
  fs.writeFileSync(path.join(import.meta.dirname, `preds.top${k}.json`), JSON.stringify(out[k]))
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()