// 把 Mnemon 的逐题记录转成我们官方评分脚本能吃的 preds 格式。
// 输入：runs-expanded/.../mini-simple-consolidated/locomo/rows.jsonl（1540 题，非对抗）
// 输出：preds.mnemon-<arm>-<model>.json
import fs from 'node:fs'
import path from 'node:path'

const SRC = process.argv[2]
const OUT = process.argv[3]
if (!SRC || !OUT) { console.error('用法: node to-preds.mjs <rows.jsonl> <out.json>'); process.exit(1) }

const CAT = { 1: 'multi-hop', 2: 'temporal', 3: 'open-domain', 4: 'single-hop', 5: 'adversarial' }
const rows = fs.readFileSync(SRC, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
console.log(`读到 ${rows.length} 条`)

const types = {}
for (const r of rows) types[r.type] = (types[r.type] ?? 0) + 1
console.log('题型分布:', JSON.stringify(types))
const abs = rows.filter((r) => r.abstention).length
console.log('abstention=true:', abs)

const out = rows.map((r) => {
  const cat = Object.entries(CAT).find(([, v]) => v === r.type)?.[0]
  return {
    question_id: r.id,
    question: r.question,
    answer: r.gold,
    prediction: r.answer,
    category: cat ? Number(cat) : 0,
    // 保留原字段便于核对
    _type: r.type,
    _model: r.model,
    _dataset: r.dataset,
  }
})
const bad = out.filter((x) => !x.category)
if (bad.length) console.log('⚠ 未能映射题型的条数:', bad.length, bad.slice(0, 2).map((x) => x._type))

fs.writeFileSync(OUT, JSON.stringify(out))
console.log('已写', OUT, '| 题数', out.length)