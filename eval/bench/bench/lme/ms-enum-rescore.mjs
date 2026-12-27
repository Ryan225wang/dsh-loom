// 离线重判：把英文数词归一成数字，再比对。
// （上一版只认数字字符，导致 "two projects" 被判为无数值 → 基线 0/30 全是假的）
import fs from 'node:fs'

const rows = JSON.parse(fs.readFileSync('ms-enum-result.json', 'utf8'))

const WORDS = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  once: 1, twice: 2, thrice: 3,
}

/** 从文本里抽第一个数量（数字或数词）。 */
function qty(s) {
  const t = String(s ?? '').toLowerCase()
  const m = t.match(/(\d+(?:\.\d+)?)/)
  if (m) return Number(m[1])
  for (const [w, n] of Object.entries(WORDS)) {
    if (new RegExp(`\\b${w}\\b`).test(t)) return n
  }
  return null
}
const notEnough = (s) => /not enough|no information|did not mention|not mentioned|don't have that information|do not have/i.test(String(s ?? ''))

let baseOk = 0, enumOk = 0, up = 0, down = 0
const detail = []
for (const r of rows) {
  const g = qty(r.gold)
  const b = qty(r.base)
  const e = qty(r.enum)
  const goldIsNotEnough = notEnough(r.gold)
  const okB = goldIsNotEnough ? notEnough(r.base) : (g !== null && b === g)
  const okE = goldIsNotEnough ? notEnough(r.enum) : (g !== null && e === g)
  if (okB) baseOk++
  if (okE) enumOk++
  if (okE && !okB) up++
  if (!okE && okB) down++
  detail.push({ ...r, g, b, e, okB, okE })
}

console.log(`重判（数词归一）: n=${rows.length}`)
console.log(`  基线   ${baseOk}/${rows.length}`)
console.log(`  枚举   ${enumOk}/${rows.length}`)
console.log(`  变好 ${up} / 变差 ${down}`)

const goldNums = detail.filter((x) => x.g !== null).length
console.log(`  gold 是数值的题: ${goldNums} / ${rows.length}（其余是"信息不足"类）`)

console.log('\n数值类逐题:')
for (const x of detail.filter((y) => y.g !== null)) {
  console.log(`  gold=${x.g}  基线=${x.b}${x.okB ? '✓' : ''}  枚举=${x.e}${x.okE ? '✓' : ''}  | ${String(x.q).slice(0, 54)}`)
}
fs.writeFileSync('ms-enum-judged.json', JSON.stringify(detail, null, 1))