// 分析 LME S 档里多会话（41.4%）与偏好（14.3%）这两类失败题。
import fs from 'node:fs'
import path from 'node:path'

const preds = JSON.parse(fs.readFileSync('preds.s-retrieve-eval.json', 'utf8'))
const data = JSON.parse(fs.readFileSync('s-subset.json', 'utf8'))
const byId = new Map(data.map((r) => [r.question_id, r]))

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const groups = {}
for (const p of preds) {
  const t = p.question_type ?? 'unknown'
  ;(groups[t] ??= []).push(p)
}

for (const [type, list] of Object.entries(groups)) {
  const refused = list.filter((p) => /no information available/i.test(String(p.prediction))).length
  const avgCtx = list.reduce((a, p) => a + String((p.prediction_context ?? []).join(' ')).length, 0) / list.length
  console.log(`${type.padEnd(28)} n=${String(list.length).padStart(3)}  拒答 ${String(refused).padStart(2)}  平均上下文 ${(avgCtx / 3.5).toFixed(0)} tok`)
}

// --- 多会话：看证据是否覆盖、答案缺什么 ---
console.log('\n===== 多会话（multi-session）失败样例 =====')
const ms = (groups['multi-session'] ?? []).slice(0, 12)
for (const p of ms) {
  const src = byId.get(p.question_id)
  const evSessions = [...new Set((src?.haystack_sessions ?? []).map((s, i) => (s ?? []).some((m) => (src?.answer_session_ids ?? []).includes(String(m.message_id ?? m.dia_id ?? ''))) ? i : -1).filter((i) => i >= 0))]
  console.log(`\nQ: ${String(p.question).slice(0, 88)}`)
  console.log(`   gold: ${String(p.answer).slice(0, 70)}`)
  console.log(`   我们: ${String(p.prediction).slice(0, 70)}`)
  if (src) {
    console.log(`   证据会话数(gold): ${Array.isArray(src.answer_session_ids) ? src.answer_session_ids.length : '?'} | haystack 会话 ${src.haystack_sessions?.length ?? '?'}`)
  }
}

// --- 偏好：看问题形态 ---
console.log('\n===== 偏好（single-session-preference）全部 7 题 =====')
for (const p of (groups['single-session-preference'] ?? [])) {
  console.log(`\nQ: ${String(p.question).slice(0, 88)}`)
  console.log(`   gold: ${String(p.answer).slice(0, 90)}`)
  console.log(`   我们: ${String(p.prediction).slice(0, 90)}`)
}