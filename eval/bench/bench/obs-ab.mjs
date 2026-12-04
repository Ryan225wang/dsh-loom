// P1 小规模 A/B：同一批 QA，比较 observation 检索 vs 对话轮检索。
//
// 只评「证据全部落在已成功抽取的 session 内」的题，避免把抽取覆盖率算成检索失败。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const OBS = process.env.OBS ?? 'obs-conv26.json'
const SAMPLE = process.env.SAMPLE ?? 'conv-26'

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

const raw = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)
const obsDoc = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, OBS), 'utf8'))

const succeeded = new Set(obsDoc.observations.map((s) => s.session))
console.log('已抽取 session:', succeeded.size, '/ 总 session:',
  Object.keys(raw.conversation).filter((k) => /^session_\d+$/.test(k)).length)

// 只保留证据全部落在已抽取 session 里的题
const qa = raw.qa.filter((q) => {
  const ev = q.evidence ?? []
  if (!ev.length) return false
  return ev.every((d) => succeeded.has(`session_${String(d).replace(/^D/, '').split(':')[0]}`))
})
console.log('可用 QA:', qa.length, '/ 总 QA:', raw.qa.length)

const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const { db, dir } = (() => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-obsab-'))
  return { db: openDb(assertEvalDb(path.join(d, 'loom.db'))), dir: d }
})()

// 入库：每条 observation 一行；正文=fact，嵌入文本=date + ". " + fact（LoCoMo 的 --use-date 口径）
const diaOf = new Map()
const whenOf = new Map()
let n = 0
for (const s of obsDoc.observations) {
  for (const o of s.observations) {
    const row = makeRow(
      { category: 'fact', title: `${o.speaker}: ${o.fact.slice(0, 60)}`, text: o.fact },
      { scope: 'global' },
    )
    repo.insertMemory(db, row)
    diaOf.set(row.id, o.dia)
    whenOf.set(o.dia, s.when ?? '')
    n++
  }
}
const rows = db.prepare('SELECT id, title, text FROM memory').all()
const obBy = new Map(obsDoc.observations.flatMap((s) =>
  s.observations.map((o) => [o.dia + '|' + o.fact.slice(0, 20), o])))
for (let i = 0; i < rows.length; i += 32) {
  const slice = rows.slice(i, i + 32)
  const vecs = await embedder.embed(slice.map((r) => {
    const when = obsDoc.observations.find((s) => s.observations.some((o) => o.dia === diaOf.get(r.id)))?.when ?? ''
    return when ? `${when}. ${r.text}` : r.text
  }))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}
console.log('入库 observation:', n)

async function retrieve(question) {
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
  return mmr(ranked, 5)
}

const analysis = {}
const out = []
for (const q of qa) {
  const picked = await retrieve(q.question)
  const ids = picked.map((c) => c.row.id)
  const dialogs = ids.map((id) => diaOf.get(id)).filter(Boolean)
  const ev = new Set(q.evidence ?? [])
  const hit = dialogs.some((d) => ev.has(d))
  const key = String(q.category)
  analysis[key] ??= { n: 0, hit: 0 }
  analysis[key].n++
  if (hit) analysis[key].hit++
  out.push({
    question: q.question,
    answer: q.answer ?? q.adversarial_answer ?? '',
    category: Number(q.category),
    evidence: q.evidence ?? [],
    prediction: picked[0] ? `${picked[0].row.text}`.slice(0, 200) : 'no information available',
    prediction_context: dialogs,
    sample_id: SAMPLE,
    context_texts: picked.map((c) => {
      const d = diaOf.get(c.row.id)
      const w = whenOf.get(d)
      return w ? `${w}: ${c.row.text}` : c.row.text
    }),
  })
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()

const pct = (x, y) => +(x / Math.max(1, y)).toFixed(3)
console.log('\nobservation 检索命中（any-hit@5）：')
for (const [c, v] of Object.entries(analysis).sort()) console.log(`  cat${c}: ${v.hit}/${v.n} = ${pct(v.hit, v.n)}`)

fs.writeFileSync(path.join(import.meta.dirname, 'preds.obs-subset.json'), JSON.stringify(out))
console.log('\n已写 preds.obs-subset.json（含 prediction_context，可直接官方评分）')

// 同批题的对话轮基线：从 preds.C.json 里按 question 过滤
const base = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'preds.C.json'), 'utf8'))
const qset = new Set(qa.map((q) => q.question))
const filtered = base.filter((r) => r.sample_id === SAMPLE && qset.has(r.question))
fs.writeFileSync(path.join(import.meta.dirname, 'preds.dlg-subset.json'), JSON.stringify(filtered))
console.log('已写 preds.dlg-subset.json（对话轮基线，同批 ' + filtered.length + ' 题）')