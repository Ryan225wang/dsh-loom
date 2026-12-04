// 诊断：grep（词面）与 dense（向量）各自在什么题上失败。
//
// 目的不是比高低，而是**定位分工**：
//   · grep-only 命中的题 = 词面精确匹配赢（人名、数字、日期）
//   · dense-only 命中的题 = 语义匹配赢（改写、同义、跨语言）
//   · 两者都命中的题 = 无所谓
//   · 两者都漏的题 = 共同的硬骨头（需要多跳/推理）
// 并对 "grep 漏、dense 中" 的题量化**词面重合度**，用来解释"改写"到底占多少。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const K = Number(process.env.K ?? 5)
const SAMPLES = (process.env.SAMPLES ?? 'conv-26,conv-30,conv-41,conv-42,conv-43,conv-44,conv-47,conv-48,conv-49,conv-50').split(',')

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .filter((c) => SAMPLES.includes(c.sample_id))

const STOP = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'have', 'was', 'were', 'you', 'your',
  'but', 'not', 'are', 'they', 'she', 'her', 'his', 'him', 'their', 'them', 'from', 'about',
  'did', 'does', 'has', 'had', 'what', 'when', 'where', 'which', 'who', 'how', 'why', 'would', 'could'])
const words = (s) => new Set(String(s).toLowerCase().match(/[a-z]{3,}/g) ?? [])
const terms = (q) => [...words(q)].filter((w) => !STOP.has(w))
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const jaccard = (a, b) => {
  if (!a.size || !b.size) return 0
  let inter = 0
  for (const x of a) if (b.has(x)) inter++
  return inter / (a.size + b.size - inter)
}

const stat = {
  n: 0, both: 0, grepOnly: 0, denseOnly: 0, neither: 0,
  byCat: {},                     // cat -> {n, both, grepOnly, denseOnly, neither}
  overlapDenseOnly: [],          // grep 漏 dense 中：问题与证据的词面重合
  overlapBoth: [],               // 都中：词面重合
  overlapNeither: [],
}

for (const conv of convs) {
  const turns = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) for (const t of conv.conversation[k]) {
    if (!t?.text) continue
    turns.push({ dia: t.dia_id, text: `${t.speaker ?? ''}: ${t.text}`, w: words(t.text) })
  }
  // 编码（批量）
  const vecs = []
  for (let i = 0; i < turns.length; i += 32) {
    const slice = turns.slice(i, i + 32)
    const out = await embedder.embed(slice.map((t) => t.text))
    for (const v of out) vecs.push(Float32Array.from(v.dense))
  }

  for (const qa of conv.qa) {
    const qterms = terms(qa.question)
    const ev = new Set(qa.evidence ?? [])
    const evTurns = turns.filter((t) => ev.has(t.dia))
    // grep：命中词数
    const g = turns.map((t, i) => {
      let hit = 0
      for (const w of qterms) if (t.w.has(w)) hit++
      return { i, hit }
    }).filter((x) => x.hit > 0).sort((a, b) => b.hit - a.hit).slice(0, K).map((x) => x.i)
    // dense
    const [q] = await embedder.embed([qa.question])
    const qv = Float32Array.from(q.dense)
    const d = turns.map((_, i) => ({ i, s: cos(qv, vecs[i]) })).sort((a, b) => b.s - a.s).slice(0, K).map((x) => x.i)

    const gHit = g.some((i) => ev.has(turns[i].dia))
    const dHit = d.some((i) => ev.has(turns[i].dia))

    // 词面重合：问题词 vs 证据轮的词
    let ov = 0
    for (const t of evTurns) ov = Math.max(ov, jaccard(new Set(qterms), t.w))

    stat.n++
    const cat = Number(qa.category)
    stat.byCat[cat] ??= { n: 0, both: 0, grepOnly: 0, denseOnly: 0, neither: 0 }
    stat.byCat[cat].n++

    if (gHit && dHit) { stat.both++; stat.byCat[cat].both++; stat.overlapBoth.push(ov) }
    else if (gHit) { stat.grepOnly++; stat.byCat[cat].grepOnly++; stat.overlapBoth.push(ov) }
    else if (dHit) { stat.denseOnly++; stat.byCat[cat].denseOnly++; stat.overlapDenseOnly.push(ov) }
    else { stat.neither++; stat.byCat[cat].neither++; stat.overlapNeither.push(ov) }

    if (stat.n % 300 === 0) console.error(`  ${stat.n} 题`)
  }
}

const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0)
const pct = (x) => `${((100 * x) / stat.n).toFixed(1)}%`
const CAT = { 1: '多跳', 2: '时序', 3: '开放域', 4: '单跳', 5: '对抗' }

console.log(`\n样本 ${stat.n} 题，K=${K}`)
console.log(`  两者都中   ${stat.both}  ${pct(stat.both)}`)
console.log(`  只有 grep  ${stat.grepOnly}  ${pct(stat.grepOnly)}   ← 词面精确赢（人名/数字/日期）`)
console.log(`  只有 dense ${stat.denseOnly}  ${pct(stat.denseOnly)}   ← 语义匹配赢（改写/同义）`)
console.log(`  都漏       ${stat.neither}  ${pct(stat.neither)}   ← 共同硬骨头`)
console.log('\n按题型：')
console.log('  题型      n   都中  grep独有  dense独有  都漏')
for (const [c, v] of Object.entries(stat.byCat).sort()) {
  console.log(`  ${(CAT[c] ?? c).padEnd(6)} ${String(v.n).padStart(4)}  ${String(v.both).padStart(4)}  ${String(v.grepOnly).padStart(7)}  ${String(v.denseOnly).padStart(8)}  ${String(v.neither).padStart(4)}`)
}
console.log('\n问题词与证据的词面重合度（越高说明词面越接近）：')
console.log(`  都命中           ${avg(stat.overlapBoth).toFixed(3)}`)
console.log(`  grep 漏 dense 中 ${avg(stat.overlapDenseOnly).toFixed(3)}   ← 这就是"改写"的代价`)
console.log(`  都漏             ${avg(stat.overlapNeither).toFixed(3)}`)

fs.writeFileSync(path.join(import.meta.dirname, 'diag-vector.json'), JSON.stringify({
  n: stat.n, both: stat.both, grepOnly: stat.grepOnly, denseOnly: stat.denseOnly, neither: stat.neither,
  byCat: stat.byCat,
  overlap: {
    both: +avg(stat.overlapBoth).toFixed(4),
    denseOnly: +avg(stat.overlapDenseOnly).toFixed(4),
    neither: +avg(stat.overlapNeither).toFixed(4),
  },
}, null, 2))
embedder.release()