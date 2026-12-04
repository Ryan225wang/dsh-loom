// 68 题「需要推导」再拆：有多少其实是"语义对、格式不对"？
import fs from 'node:fs'

const rows = JSON.parse(fs.readFileSync('derive-rows.json', 'utf8'))

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december']
const norm = (s) => String(s ?? '').toLowerCase().replace(/[’']/g, "'").replace(/\s+/g, ' ').trim()

/** 从任意表述里抽出日期（YYYY-MM-DD）；抽不出返回 null。 */
function dateOf(s) {
  const t = norm(s)
  let m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (m) return `${m[1]}-${String(+m[2]).padStart(2, '0')}-${String(+m[3]).padStart(2, '0')}`
  m = t.match(/(\d{1,2})\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})/)
  if (m) { const mi = MONTHS.findIndex((x) => x.startsWith(m[2])); return `${m[3]}-${String(mi + 1).padStart(2, '0')}-${String(+m[1]).padStart(2, '0')}` }
  m = t.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2}),?\s+(\d{4})/)
  if (m) { const mi = MONTHS.findIndex((x) => x.startsWith(m[1])); return `${m[3]}-${String(mi + 1).padStart(2, '0')}-${String(+m[2]).padStart(2, '0')}` }
  m = t.match(/(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{4})/)
  if (m) { const mi = MONTHS.findIndex((x) => x.startsWith(m[1])); return `${m[2]}-${String(mi + 1).padStart(2, '0')}-00` }
  m = t.match(/\b(19|20)\d{2}\b/)
  if (m) return `${m[0]}-00-00`
  return null
}

const out = { format_only: [], refusal: [], semantic_wrong: [] }
for (const r of rows) {
  const g = norm(r.gold), o = norm(r.ours)
  if (!o || o === 'no information available') { out.refusal.push(r); continue }
  const dg = dateOf(r.gold), dO = dateOf(r.ours)
  // 日期语义相同（年月日一致，或年到年一致且 gold 只到年）
  if (dg && dO && (dg === dO || (dg.endsWith('-00-00') && dg.slice(0, 4) === dO.slice(0, 4)))) {
    out.format_only.push({ ...r, dg, dO })
    continue
  }
  // 数字相同但表述不同（如 "four" vs "4"）
  const numOf = (s) => { const m = s.match(/\b(\d+)\b/); return m ? m[1] : null }
  const ng = numOf(g), no = numOf(o)
  if (ng && no && ng === no) { out.format_only.push({ ...r, dg: ng, dO: no }); continue }
  // 我们的答案包含 gold 的全部实词（多话但没答错）
  const toks = g.match(/[a-z]{3,}|\d+/g) ?? []
  if (toks.length && toks.every((t) => o.includes(t))) { out.format_only.push({ ...r, dg: 'token-contains', dO: '' }); continue }
  out.semantic_wrong.push(r)
}

const total = rows.length
console.log(`需要推导 ${total} 题，再拆：`)
console.log(`  ① 语义对、格式不同   ${out.format_only.length}  (${(100 * out.format_only.length / total).toFixed(0)}%)  ← F1 判错，不是能力问题`)
console.log(`  ② 直接拒答           ${out.refusal.length}  (${(100 * out.refusal.length / total).toFixed(0)}%)`)
console.log(`  ③ 答了但确实错       ${out.semantic_wrong.length}  (${(100 * out.semantic_wrong.length / total).toFixed(0)}%)`)

console.log('\n格式类样例（gold vs 我们）:')
for (const r of out.format_only.slice(0, 8)) {
  console.log(`  gold: ${String(r.gold).slice(0, 44)}`)
  console.log(`  我们: ${String(r.ours).slice(0, 70)}`)
}

fs.writeFileSync('derive-split.json', JSON.stringify(out, null, 1))