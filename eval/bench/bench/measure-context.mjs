// 只量上下文，不调模型：统计一组预测文件里每题注入的上下文字符数。
//
// 用途：把各臂的"上下文成本"放在一起比 —— 这正是判断
// "这个改动值不值得"缺的那一维（效果已知，成本未知）。
import fs from 'node:fs'
import path from 'node:path'

const CHARS_PER_TOKEN = 3.5   // 中英混排经验值

const files = process.argv.slice(2)
if (!files.length) {
  console.error('用法: node measure-context.mjs <preds1.json> [preds2.json ...]')
  process.exit(1)
}

const rows = []
for (const f of files) {
  const p = path.join(import.meta.dirname, f)
  if (!fs.existsSync(p)) { rows.push({ f, missing: true }); continue }
  const recs = JSON.parse(fs.readFileSync(p, 'utf8'))
  const list = Array.isArray(recs) ? recs : (recs.results ?? [])
  const sizes = list.map((r) => (r.context_texts ?? []).join('\n').length).filter((n) => n > 0)
  if (!sizes.length) { rows.push({ f, n: list.length, empty: true }); continue }
  const sum = sizes.reduce((a, b) => a + b, 0)
  sizes.sort((a, b) => a - b)
  rows.push({
    f,
    n: list.length,
    withCtx: sizes.length,
    avgChars: Math.round(sum / sizes.length),
    avgTokens: Math.round(sum / sizes.length / CHARS_PER_TOKEN),
    p50: sizes[Math.floor(sizes.length / 2)],
    max: sizes[sizes.length - 1],
    maxTokens: Math.round(sizes[sizes.length - 1] / CHARS_PER_TOKEN),
    totalTokens: Math.round(sum / CHARS_PER_TOKEN),
  })
}

console.log('文件'.padEnd(34), 'n'.padStart(5), '均tok'.padStart(8), '峰值tok'.padStart(9), '总tok'.padStart(11))
for (const r of rows) {
  if (r.missing) { console.log(`${r.f.padEnd(34)}  (文件不存在)`); continue }
  if (r.empty) { console.log(`${r.f.padEnd(34)}  n=${String(r.n).padStart(4)}  （没有 context_texts）`); continue }
  console.log(
    `${r.f.padEnd(34)} ${String(r.n).padStart(5)} ${String(r.avgTokens).padStart(8)} ${String(r.maxTokens).padStart(9)} ${String(r.totalTokens).padStart(11)}`,
  )
}