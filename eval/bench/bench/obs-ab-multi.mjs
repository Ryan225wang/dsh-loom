// 多会话 A/B：同一批 QA，比较 observation 检索 vs 对话轮检索。
//
// 只评「证据全部落在已成功抽取的 session 内」的题，
// 避免把"抽取覆盖率"算成"检索失败"。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const OBS = process.env.OBS ?? 'obs-multi.json'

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

const all = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
const obsDoc = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, OBS), 'utf8'))

// 按 sample 分组
const bySample = new Map()
for (const s of obsDoc.observations) {
  if (!bySample.has(s.sampleId)) bySample.set(s.sampleId, [])
  bySample.get(s.sampleId).push(s)
}

const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
const T = { load: 0, ingest: 0, embedQ: 0, search: 0 }
const tLoad = Date.now()
await embedder.load()
T.load = Date.now() - tLoad
console.error(`模型加载 ${(T.load / 1000).toFixed(1)}s`)

async function retrieve(db, q, e, k = 5) {
  const channels = [{
    name: 'exact',
    hits: [...searchStrong(db, q.ftsQuery, K.OVERSAMPLE.exact), ...searchWeak(db, q.ftsQuery, K.OVERSAMPLE.exact)],
  }]
  try {
    if (e?.dense) {
      channels.push({ name: 'dense', hits: searchVectors(db, e.dense, K.OVERSAMPLE.dense) })
      if (e.sparse?.length) {
        const kept = pruneWeakSparse(
          searchSparse(db, e.sparse, K.OVERSAMPLE.sparse, { withScore: true })
            .filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
        )
        if (kept.length) channels.push({ name: 'sparse', hits: kept.map((h, i) => ({ id: h.id, rank: i + 1 })) })
      }
    }
  } catch {}
  const fused = rrf(channels)
  const ranked = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(ranked, k)
}

const out = []
const stat = { perSample: [], total: { n: 0, hit: 0 } }

for (const [sampleId, sessions] of bySample) {
  const conv = all.find((c) => c.sample_id === sampleId)
  if (!conv) continue
  const covered = new Set(sessions.map((s) => s.session))
  const inCovered = (q) => (q.evidence ?? []).every(
    (d) => covered.has(`session_${String(d).replace(/^D/, '').split(':')[0]}`),
  )
  const qa = conv.qa.filter((q) => (q.evidence ?? []).length && inCovered(q))
  if (!qa.length) { console.log(`${sampleId}: 覆盖 0 题，跳过`); continue }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-mab-'))
  const db = openDb(assertEvalDb(path.join(dir, 'loom.db')))
  const diaOf = new Map()
  const whenOf = new Map()

  for (const s of sessions) {
    for (const o of s.observations) {
      const row = makeRow(
        { category: 'fact', title: `${o.speaker}: ${o.fact.slice(0, 60)}`, text: o.fact },
        { scope: 'global' },
      )
      repo.insertMemory(db, row)
      diaOf.set(row.id, o.dia)
      whenOf.set(o.dia, s.when ?? '')
    }
  }

  const tIngest = Date.now()
  const rows = db.prepare('SELECT id, text FROM memory').all()
  for (let i = 0; i < rows.length; i += 32) {
    const slice = rows.slice(i, i + 32)
    const vecs = await embedder.embed(slice.map((r) => {
      const w = whenOf.get(diaOf.get(r.id))
      return w ? `${w}. ${r.text}` : r.text
    }))
    for (let j = 0; j < slice.length; j++) {
      upsertVector(db, slice[j].id, vecs[j].dense)
      if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
    }
  }
  T.ingest += Date.now() - tIngest

  // 批量编码问题：逐条 embed 的单条 forward 固定开销很大（实测 ~4s/条），
  // 批量 32 条摊掉它。向量与逐条编码一致（同一个 ONNX forward，只是 batch 变大）。
  const tQ = Date.now()
  const prepared = qa.map((q) => ({ q, qobj: buildQuery([{ role: 'user', content: q.question }]), e: null }))
  for (let i = 0; i < prepared.length; i += 32) {
    const slice = prepared.slice(i, i + 32)
    try {
      const vs = await embedder.embed(slice.map((p) => p.qobj.text))
      slice.forEach((p, j) => { p.e = vs[j] ?? null })
    } catch {}
  }
  T.embedQ += Date.now() - tQ

  let hit = 0
  const tS = Date.now()
  for (const p of prepared) {
    const q = p.q
    const picked = await retrieve(db, p.qobj, p.e, 5)
    const dialogs = picked.map((c) => diaOf.get(c.row.id)).filter(Boolean)
    const ev = new Set(q.evidence ?? [])
    if (dialogs.some((d) => ev.has(d))) hit++
    out.push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      prediction: picked[0] ? String(picked[0].row.text).slice(0, 200) : 'no information available',
      prediction_context: dialogs,
      sample_id: sampleId,
      context_texts: picked.map((c) => {
        const d = diaOf.get(c.row.id)
        const w = whenOf.get(d)
        return w ? `${w}: ${c.row.text}` : c.row.text
      }),
    })
  }

  T.search += Date.now() - tS

  stat.perSample.push({ sampleId, sessions: covered.size, qa: qa.length, hit, recall: +(hit / qa.length).toFixed(3) })
  stat.total.n += qa.length
  stat.total.hit += hit
  console.log(`${sampleId}: session ${covered.size}, QA ${qa.length}, 命中 ${hit} (${(hit / qa.length * 100).toFixed(1)}%) obs ${rows.length}, ${((Date.now() - tIngest) / 1000).toFixed(0)}s`)

  db.close()
  try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
}

embedder.release()

const recall = +(stat.total.hit / Math.max(1, stat.total.n)).toFixed(3)
console.log(`\n合计：QA ${stat.total.n}，命中 ${stat.total.hit}，recall@5 = ${recall}`)
console.log(`耗时：加载 ${(T.load / 1000).toFixed(0)}s / 灌库 ${(T.ingest / 1000).toFixed(0)}s / 编码问题 ${(T.embedQ / 1000).toFixed(0)}s / 检索 ${(T.search / 1000).toFixed(0)}s`)

fs.writeFileSync(path.join(import.meta.dirname, 'preds.obs-multi.json'), JSON.stringify(out))

// 对话轮基线：优先用当前参数下的全量 C 臂（full.C.json，RRF k=10 / 三通道 / top-10 候选），
// 它和 obs 臂的 retrieve() 是同一套代码；没有 full.C.json 时回退到旧的 preds.C.json（k=60 时代）。
// 为了让两臂在官方 recall 上可比，基线上下文截到 top-5——reader 本来就只注入前 5 条，
// 所以截断不改变 F1，只把 recall 统一成 recall@5。
const DIALOG_SRC = process.env.DIALOG_SRC
  ?? (fs.existsSync(path.join(import.meta.dirname, 'full.C.json')) ? 'full.C.json' : 'preds.C.json')
const base = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, DIALOG_SRC), 'utf8'))
const keyset = new Set(out.map((r) => `${r.sample_id}::${r.question}`))
const R = Number(process.env.DIALOG_TOPK ?? 5)
const filtered = base.filter((r) => keyset.has(`${r.sample_id}::${r.question}`)).map((r) => ({
  ...r,
  prediction_context: (r.prediction_context ?? []).slice(0, R),
  context_texts: (r.context_texts ?? []).slice(0, R),
}))
fs.writeFileSync(path.join(import.meta.dirname, 'preds.dlg-multi.json'), JSON.stringify(filtered))
console.log(`已写 preds.obs-multi.json（${out.length}）与 preds.dlg-multi.json（${filtered.length}，基线 ${DIALOG_SRC}，top-${R}）`)
if (filtered.length !== out.length) console.error(`⚠ 基线只匹配到 ${filtered.length}/${out.length} 题（按键 sample_id::question 匹配）`)