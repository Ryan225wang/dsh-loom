// 机制 E 验证：写入时生成的"预期查询"参与检索（编码特异性）。
//
// 假设：一条记忆该按"未来会怎么被问"来索引，而不是按"它自己怎么写的"。
// 做法：每个块有 4~6 条预期查询；查询时同时算
//   ① 与块正文的相似度（内容线索）
//   ② 与该块所有预期查询的最大相似度（编码线索）
// 两组结果一起进 RRF。同一次运行里同时产出两臂，保证同切片可比。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const KOUT = Number(process.env.KOUT ?? 5)
const SAMPLE = Number(process.env.N ?? 0)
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
const cues = new Map(JSON.parse(fs.readFileSync(path.join(import.meta.dirname, process.env.CUES ?? 'cues-blocks.json'), 'utf8')).map((r) => [r.key, r.questions]))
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
      const idx = out.length
      out.push({
        key: `${conv.sample_id}|${k}|${idx}`,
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

const { dir, file } = makeEvalDb('loom-cue')
const db = openDb(file)

const allBlocks = []
let withCues = 0
for (const conv of convs) {
  for (const b of blocksOf(conv)) {
    const row = makeRow({ category: 'fact', title: `块 ${b.key.split('|')[1]}`, text: b.text }, { scope: 'global' })
    repo.insertMemory(db, row)
    const qs = cues.get(b.key) ?? []
    if (qs.length) withCues++
    allBlocks.push({ ...b, id: row.id, questions: qs })
  }
}
console.log(`块 ${allBlocks.length}，其中 ${withCues} 个有预期查询，编码中…`)

// 内容向量（走 sqlite-vec）
const rows = db.prepare('SELECT id, title, text FROM memory').all()
for (let i = 0; i < rows.length; i += 64) {
  const slice = rows.slice(i, i + 64)
  const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

// 线索向量（放内存里暴力算：553 块 × ~5 条 = 2.5k 向量，够小）
const cueVecs = new Map()   // blockId -> Float32Array[]
{
  const flat = []
  for (const b of allBlocks) for (const q of b.questions) flat.push({ id: b.id, text: q })
  for (let i = 0; i < flat.length; i += 64) {
    const slice = flat.slice(i, i + 64)
    const vecs = await embedder.embed(slice.map((x) => x.text))
    for (let j = 0; j < slice.length; j++) {
      const arr = cueVecs.get(slice[j].id) ?? []
      arr.push(Float32Array.from(vecs[j].dense))
      cueVecs.set(slice[j].id, arr)
    }
  }
  console.error(`  线索向量 ${flat.length} 条`)
}

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

async function retrieveBoth(question, k = 8) {
  const q = buildQuery([{ role: 'user', content: question }])
  const base = [{
    name: 'exact',
    hits: [...searchStrong(db, q.ftsQuery, 10), ...searchWeak(db, q.ftsQuery, 10)].map((h, i) => ({ id: h.id, rank: i + 1 })),
  }]
  let qvec = null
  try {
    const [e] = await embedder.embed([q.text])
    qvec = Float32Array.from(e.dense)
    base.push({ name: 'dense', hits: searchVectors(db, e.dense, 100).map((h, i) => ({ id: h.id, rank: i + 1 })) })
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, 50, { withScore: true }).filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) base.push({ name: 'sparse', hits: kept.map((h, i) => ({ id: h.id, rank: i + 1 })) })
    }
  } catch {}

  // 线索通道：查询与该块所有预期查询的最大相似度
  let cueChannel = null
  if (qvec) {
    const scored = []
    for (const b of allBlocks) {
      const vs = cueVecs.get(b.id)
      if (!vs?.length) continue
      let best = -1
      for (const v of vs) { const s = dot(qvec, v); if (s > best) best = s }
      scored.push({ id: b.id, s: best })
    }
    scored.sort((a, b) => b.s - a.s)
    cueChannel = { name: 'cue', hits: scored.slice(0, 30).map((x, i) => ({ id: x.id, rank: i + 1 })) }
  }

  const runWith = (extra) => {
    const ch = extra ? [...base, extra] : base
    const fused = rrf(ch.filter((c) => c.hits.length))
    const ranked = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
    return mmr(ranked, k).map((c) => c.row.id)
  }
  return { content: runWith(null), cue: cueChannel ? runWith(cueChannel) : null }
}

const idToBlock = new Map(allBlocks.map((b) => [b.id, b]))
const arms = { content: [], cue: [] }
const stat = { content: { n: 0, hit: 0 }, cue: { n: 0, hit: 0 } }
let seen = 0
const LIMIT = SAMPLE || Infinity

for (const conv of convs) {
  for (const qa of conv.qa) {
    if (seen >= LIMIT) break
    seen++
    const { content, cue } = await retrieveBoth(qa.question, KOUT)
    const ev = new Set(qa.evidence ?? [])
    for (const [name, ids] of [['content', content], ['cue', cue ?? content]]) {
      const sel = ids.map((id) => idToBlock.get(id)).filter(Boolean)
      const dias = sel.flatMap((b) => b.diaIds)
      stat[name].n++
      if (dias.some((d) => ev.has(d))) stat[name].hit++
      arms[name].push({
        question: qa.question,
        answer: qa.answer ?? qa.adversarial_answer ?? '',
        category: Number(qa.category),
        evidence: qa.evidence ?? [],
        sample_id: conv.sample_id,
        prediction_context: dias.length ? dias : ['D0:0'],
        context_texts: sel.map((b) => b.text),
      })
    }
  }
  if (seen >= LIMIT) break
}

for (const name of ['content', 'cue']) {
  fs.writeFileSync(path.join(import.meta.dirname, `preds.cue-${name}.json`), JSON.stringify(arms[name]))
  console.log(`${name}: ${stat[name].n} 题 | 证据命中 ${(stat[name].hit / stat[name].n).toFixed(3)}`)
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()