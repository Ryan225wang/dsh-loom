// 嵌入模型尺寸对照：同一次检索任务，只换 dense 编码器，看 recall@5 掉多少。
//
// 目的：回答"能不能用 30–120M 的小模型替代 BGE-M3(568M)"。
// 做法：conv-26 全部对话轮入库，题面 top-5 KNN 检索，算 evidence 命中率。
// 注意：这里只测 **dense-only**（不含词法与稀疏），所以绝对值会低于插件三通道；
// 关键是**模型之间的相对差异**。
import fs from 'node:fs'
import path from 'node:path'
import { pipeline, env } from '@huggingface/transformers'

env.remoteHost = process.env.HF_MIRROR ?? 'https://hf-mirror.com'

const DATA = path.join(import.meta.dirname, 'data/locomo10.json')
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const MODELS = (process.env.MODELS ?? [
  'Xenova/all-MiniLM-L6-v2',                            // ~23M，英文
  'Xenova/paraphrase-multilingual-MiniLM-L12-v2',       // ~118M，多语言
  'Xenova/bge-m3',                                      // ~568M，当前选择
].join(',')).split(',').map((s) => s.trim())

const conv = JSON.parse(fs.readFileSync(DATA, 'utf8')).find((c) => c.sample_id === SAMPLE)

// 摊平对话轮（带 dia_id）
const turns = []
for (const [key, value] of Object.entries(conv.conversation)) {
  if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
  for (const t of value) {
    if (!t?.dia_id || !t?.text) continue
    turns.push({ dia: t.dia_id, text: `${t.speaker ?? ''} said, "${t.text}"` })
  }
}
const qa = conv.qa
console.log(`sample=${SAMPLE}  turns=${turns.length}  qa=${qa.length}`)

function dot(a, b) {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}
function norm(v) {
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  return v.map((x) => x / n)
}

const results = []
for (const id of MODELS) {
  const t0 = Date.now()
  let pipe
  try {
    pipe = await pipeline('feature-extraction', id, { dtype: 'q8' })
  } catch (e) {
    console.error(`✗ ${id}: 加载失败 ${String(e.message).slice(0, 80)}`)
    continue
  }
  const loadMs = Date.now() - t0

  // 批量编码（带前缀：bge 系列建议加 query 指令；这里统一不加，取公平基线）
  const B = 32
  const docVecs = []
  const te0 = Date.now()
  for (let i = 0; i < turns.length; i += B) {
    const slice = turns.slice(i, i + B)
    const out = await pipe(slice.map((t) => t.text), { pooling: 'mean', normalize: true })
    const dim = out.dims.at(-1)
    for (let r = 0; r < slice.length; r++) {
      docVecs.push(Array.from(out.data.slice(r * dim, (r + 1) * dim)))
    }
  }
  const encodeMs = Date.now() - te0

  // 逐题检索
  const perCat = {}
  for (const q of qa) {
    const qo = await pipe([q.question], { pooling: 'mean', normalize: true })
    const qv = Array.from(qo.data)
    const scored = docVecs.map((v, i) => [i, dot(qv, v)]).sort((a, b) => b[1] - a[1]).slice(0, 5)
    const dialogs = scored.map(([i]) => turns[i].dia)
    const ev = new Set(q.evidence ?? [])
    const hit = dialogs.some((d) => ev.has(d))
    const c = String(q.category)
    perCat[c] ??= { n: 0, hit: 0 }
    perCat[c].n++
    if (hit) perCat[c].hit++
  }

  const total = Object.values(perCat).reduce((n, v) => n + v.n, 0)
  const hit = Object.values(perCat).reduce((n, v) => n + v.hit, 0)
  const row = {
    model: id,
    params: id.includes('bge-m3') ? '568M' : id.includes('multilingual') ? '118M' : '23M',
    recall5: +(hit / total).toFixed(3),
    byCat: Object.fromEntries(Object.entries(perCat).sort().map(([c, v]) => [c, +(v.hit / v.n).toFixed(3)])),
    loadMs,
    encodeMs,
    msPerText: +(encodeMs / turns.length).toFixed(1),
  }
  results.push(row)
  console.log(`✓ ${id.padEnd(48)} R@5=${row.recall5}  ${row.msPerText}ms/条  load=${loadMs}ms`)
  try { await pipe.dispose?.() } catch {}
}

fs.writeFileSync(path.join(import.meta.dirname, 'embed-size.json'), JSON.stringify(results, null, 2))
console.log('\n' + JSON.stringify(results, null, 2))