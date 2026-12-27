// 需要推导的 68 题：再分类，看到底要哪种推导。
import fs from 'node:fs'

const ours = JSON.parse(fs.readFileSync('preds.w-SES2.reader-deepseek-v4.1-flash-full.json', 'utf8'))
const fc = JSON.parse(fs.readFileSync('preds.fullctx-full.json', 'utf8'))
const convs = JSON.parse(fs.readFileSync('data/locomo10.json', 'utf8'))

const key = (r) => r.question + '|' + r.category
const fcm = new Map(fc.map((r) => [key(r), r]))

const diaText = new Map()
for (const c of convs) {
  for (const k of Object.keys(c.conversation)) {
    if (!/^session_\d+$/.test(k)) continue
    for (const t of c.conversation[k]) {
      if (t?.dia_id) diaText.set(`${c.sample_id}|${t.dia_id}`, { text: String(t.text ?? ''), when: String(c.conversation[`${k}_date_time`] ?? '') })
    }
  }
}
const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const usable = (x) => x.length >= 2 && x !== 'no information available'

/** 需要推导的类型判定（启发式，基于 gold 形态与问题措辞）。 */
function deriveType(q, gold, evTexts) {
  const g = norm(gold), s = String(q).toLowerCase()
  const ev = evTexts.join(' ')
  // 数量
  if (/^(how many|how much|how often|how long)\b/.test(s) || /^\d+$/.test(g.trim())) {
    return /^\d+$/.test(g.trim()) ? 'count' : 'quantity'
  }
  // 时间：gold 是日期/年份/相对期
  if (/^\d{4}$/.test(g) || /\b(19|20)\d{2}\b/.test(g) || /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/.test(g) || /ago|last year|next month|week/.test(g)) {
    return 'time_normalize'
  }
  // 推断
  if (/would (likely|probably)|likely to|most likely|probably/.test(s)) return 'inference'
  // 集合/枚举（多值答案）
  if (g.includes(',') || /\band\b/.test(g) || /\b(also|as well)\b/.test(g)) return 'aggregate_set'
  // 属性抽象（"what kind/type/identity/career"）
  if (/what (kind|type|sort)|identity|career|profession|personality/.test(s)) return 'abstraction'
  return 'other'
}

const buckets = {}
const rows = []
for (const a of ours) {
  const b = fcm.get(key(a))
  if (!b) continue
  const ao = norm(a.prediction), bo = norm(b.prediction), g = norm(a.answer)
  const okA = usable(ao) && g && (ao.includes(g.slice(0, 20)) || g.includes(ao.slice(0, 20)))
  const okB = usable(bo) && g && (bo.includes(g.slice(0, 20)) || g.includes(bo.slice(0, 20)))
  if (!(okB && !okA)) continue

  const ev = a.evidence ?? []
  const evTexts = ev.map((d) => norm(diaText.get(`${a.sample_id}|${d}`)?.text)).filter(Boolean)
  const goldToks = g.match(/[a-z]{4,}|\d+/g) ?? []
  const goldInEv = goldToks.length > 0 && evTexts.some((t) => goldToks.every((x) => t.includes(x)))
  if (goldInEv) continue   // 只看"答案不在原文里"的

  const type = deriveType(a.question, a.answer, evTexts)
  buckets[type] = (buckets[type] ?? 0) + 1
  rows.push({ type, cat: a.category, q: a.question, gold: a.answer, ours: a.prediction, fc: b.prediction, evCount: ev.length })
}

console.log(`需要推导 ${rows.length} 题，分类:`)
for (const [k, v] of Object.entries(buckets).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${k.padEnd(14)} ${v}  (${(100 * v / rows.length).toFixed(0)}%)`)
}

for (const type of Object.keys(buckets).sort((a, b) => buckets[b] - buckets[a]).slice(0, 3)) {
  console.log(`\n=== ${type} 样例 ===`)
  for (const r of rows.filter((x) => x.type === type).slice(0, 4)) {
    console.log(`  Q: ${String(r.q).slice(0, 72)}`)
    console.log(`     gold: ${String(r.gold).slice(0, 50)} | 我们: ${String(r.ours).slice(0, 40)} | 天花板: ${String(r.fc).slice(0, 40)}`)
  }
}

fs.writeFileSync('derive-rows.json', JSON.stringify(rows, null, 1))