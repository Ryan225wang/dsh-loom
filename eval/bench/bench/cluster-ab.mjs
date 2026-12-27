// 实验 2c：用**聚类**代替 LLM 分桶，测"结构到底有没有用"。
//
// 上一版的失败点在标注：56% 被塞进 events 兜底桶。这里改成纯几何：
//   · 对 observation 向量做 k-means（k=8），得到每个簇的质心
//   · 单元仍是**原始 observation 正文**（不压缩、不合并、不改写）
//   · 打分 = cos(q, doc) + λ × cos(q, 质心所属簇)
// 三个臂 + 多个 λ，看趋势而不是单点（n=199，单点噪声约 ±3.5pp）。
//
// 额外一个"同簇共现"臂：先按 base 排序，再把与 top-1 同簇的条目提到前面——
// 这是"线索/邻接"的最轻量版本，不新增单元。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const KOUT = Number(process.env.KOUT ?? 5)
const KCLUST = Number(process.env.KCLUST ?? 8)
const LAMBDAS = (process.env.LAMBDAS ?? '0.1,0.25,0.5').split(',').map(Number)
const ITERS = Number(process.env.ITERS ?? 25)
const BOOSTS = (process.env.BOOSTS ?? '0.02').split(',').map(Number)

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const obsData = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, process.env.OBS ?? 'obs-agg.json'), 'utf8'))
const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

const items = []
for (const s of obsData.observations ?? []) {
  for (const o of s.observations ?? []) items.push({ fact: o.fact, dia: o.dia, when: s.when })
}
console.log(`${SAMPLE}: ${items.length} 条观察，k=${KCLUST}`)

const vecs = []
for (let i = 0; i < items.length; i += 32) {
  const out = await embedder.embed(items.slice(i, i + 32).map((x) => x.fact))
  for (const v of out) vecs.push(Float32Array.from(v.dense))
}
const dim = vecs[0].length
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

// --- k-means（确定性种子：均匀取点，避免每次结果不同）---
function kmeans(k, iters) {
  const centroids = Array.from({ length: k }, (_, i) => Float32Array.from(vecs[Math.floor((i * vecs.length) / k)]))
  const assign = new Int32Array(vecs.length).fill(-1)
  for (let it = 0; it < iters; it++) {
    let moved = 0
    for (let i = 0; i < vecs.length; i++) {
      let best = 0, bestS = -Infinity
      for (let c = 0; c < k; c++) { const s = cos(vecs[i], centroids[c]); if (s > bestS) { bestS = s; best = c } }
      if (assign[i] !== best) { assign[i] = best; moved++ }
    }
    // 更新质心
    const sums = Array.from({ length: k }, () => new Float64Array(dim))
    const cnt = new Int32Array(k)
    for (let i = 0; i < vecs.length; i++) { const c = assign[i]; cnt[c]++; for (let d = 0; d < dim; d++) sums[c][d] += vecs[i][d] }
    for (let c = 0; c < k; c++) {
      if (!cnt[c]) continue
      const v = new Float32Array(dim)
      for (let d = 0; d < dim; d++) v[d] = sums[c][d] / cnt[c]
      centroids[c] = v
    }
    if (!moved) break
  }
  return { assign, centroids }
}

const { assign, centroids } = kmeans(KCLUST, ITERS)
const sizes = {}
for (const a of assign) sizes[a] = (sizes[a] ?? 0) + 1
console.log('簇大小:', JSON.stringify(sizes))

const qa = conv.qa
const arms = {}   // name -> preds
const stat = {}

function collect(name, scoreFn) {
  const preds = []
  let hit = 0
  return (async () => {
    for (const q of qa) {
      const [qq] = await embedder.embed([q.question])
      const qv = Float32Array.from(qq.dense)
      const picked = scoreFn(qv).sort((a, b) => b.s - a.s).slice(0, KOUT)
      const dias = picked.map((x) => items[x.i].dia).filter(Boolean)
      const ev = new Set(q.evidence ?? [])
      if (dias.some((d) => ev.has(String(d).split(',')[0]))) hit++
      preds.push({
        question: q.question,
        answer: q.answer ?? q.adversarial_answer ?? '',
        category: Number(q.category),
        evidence: q.evidence ?? [],
        sample_id: SAMPLE,
        prediction_context: dias.length ? dias : ['D0:0'],
        context_texts: picked.map((x) => items[x.i].fact),
      })
    }
    arms[name] = preds
    stat[name] = +(hit / qa.length).toFixed(4)
    console.log(`${name}: recall@${KOUT} = ${stat[name]}`)
  })()
}

// 臂 1：纯正文
await collect('base', (qv) => items.map((_, i) => ({ i, s: cos(qv, vecs[i]) })))

// 臂 2..：正文 + λ × 簇心相似度
for (const lam of LAMBDAS) {
  await collect(`centro-${lam}`, (qv) => items.map((_, i) => ({
    i,
    s: cos(qv, vecs[i]) + lam * cos(qv, centroids[assign[i]]),
  })))
}

// 臂 3..：同簇共现，扫几个强度（看趋势比单点更有说服力）
for (const boost of BOOSTS) {
  await collect(`cohere-${boost}`, (qv) => {
    const base = items.map((_, i) => ({ i, s: cos(qv, vecs[i]) })).sort((a, b) => b.s - a.s)
    const topCluster = assign[base[0].i]
    return base.map((x) => ({ i: x.i, s: x.s + (assign[x.i] === topCluster ? boost : 0) }))
  })
}

for (const [name, preds] of Object.entries(arms)) {
  fs.writeFileSync(path.join(import.meta.dirname, `preds.clu-${name}.json`), JSON.stringify(preds))
}
fs.writeFileSync(path.join(import.meta.dirname, 'cluster-ab.json'), JSON.stringify({ stat, sizes, k: KCLUST }, null, 2))
embedder.release()