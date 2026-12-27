// k 变大时的噪声：第一个假设是**位置**。
//
// 背景：grep k=5 → k=10，召回 0.539→0.612，非对抗 0.39→0.12，拒答率 45%→75%。
// 不是没给对证据，是模型在 10 条里挑不出来。
//
// Lost-in-the-Middle：相关信息在**开头或结尾**最好，中间最差。
// 所以同样 10 条，把最好的放首尾（三明治），可能比按序排更好。
//
// 这个实验只重排 context_texts，**不改变任何一条内容、token 数完全一致**。
import fs from 'node:fs'
import path from 'node:path'

const SRC = process.env.SRC ?? 'preds.grep-k10.json'
const TAG = process.env.TAG ?? 'k10'

const recs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, SRC), 'utf8'))

/** 三明治排布：1, 3, 5, ... , 6, 4, 2 —— 最好的在首尾，最差的在中间。 */
function sandwich(list) {
  const n = list.length
  const front = []
  const back = []
  list.forEach((x, i) => { (i % 2 === 0 ? front : back).push(x) })
  return [...front, ...back.reverse()]
}

const out = recs.map((r) => ({
  ...r,
  context_texts: sandwich(r.context_texts ?? []),
}))

fs.writeFileSync(path.join(import.meta.dirname, `preds.sandwich-${TAG}.json`), JSON.stringify(out))
console.log(`三明治重排完成：${out.length} 题 → preds.sandwich-${TAG}.json`)
console.log('样例顺序（原→新）:',
  [0, 1, 2].map((i) => {
    const orig = (recs[i].context_texts ?? []).map((t) => String(t).slice(0, 18))
    const now = out[i].context_texts.map((t) => String(t).slice(0, 18))
    return `\n  原: ${orig.join(' | ')}\n  新: ${now.join(' | ')}`
  }).join(''))