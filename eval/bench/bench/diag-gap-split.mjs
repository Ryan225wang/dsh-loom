// 把"天花板赢我们"的 146 题再拆一层：
//   选错（证据原文根本没进上下文） vs 选对但读不出来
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
      if (t?.dia_id) diaText.set(`${c.sample_id}|${t.dia_id}`, String(t.text ?? ''))
    }
  }
}
const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const usable = (x) => x.length >= 2 && x !== 'no information available'

let onlyFc = 0
const buckets = { selectionMiss: 0, readerMiss: 0, notInEvidence: 0 }
const samples = { selectionMiss: [], readerMiss: [] }

for (const a of ours) {
  const b = fcm.get(key(a))
  if (!b) continue
  const ao = norm(a.prediction), bo = norm(b.prediction), g = norm(a.answer)
  const okA = usable(ao) && g && (ao.includes(g.slice(0, 20)) || g.includes(ao.slice(0, 20)))
  const okB = usable(bo) && g && (bo.includes(g.slice(0, 20)) || g.includes(bo.slice(0, 20)))
  if (!(okB && !okA)) continue
  onlyFc++

  const ev = a.evidence ?? []
  const evTexts = ev.map((d) => norm(diaText.get(`${a.sample_id}|${d}`))).filter(Boolean)
  const ctx = norm((a.context_texts ?? []).join(' \n '))
  // 证据原文有没有出现在我们注入的上下文里（取前 60 字符做子串判定）
  const present = evTexts.filter((t) => t.length > 20 && ctx.includes(t.slice(0, 60)))
  const goldToks = (g.match(/[a-z]{4,}|\d+/g) ?? [])
  const goldInEv = goldToks.length > 0 && evTexts.some((t) => goldToks.every((x) => t.includes(x)))

  if (!goldInEv) { buckets.notInEvidence++; continue }
  if (present.length) {
    buckets.readerMiss++
    if (samples.readerMiss.length < 4) samples.readerMiss.push({ q: a.question, gold: a.answer, ours: a.prediction, fc: b.prediction })
  } else {
    buckets.selectionMiss++
    if (samples.selectionMiss.length < 4) samples.selectionMiss.push({ q: a.question, gold: a.answer, ours: a.prediction, fc: b.prediction })
  }
}

console.log(`天花板赢我们 ${onlyFc} 题，按"缺在哪"拆:`)
console.log(`  ① 选错：证据原文没进上下文   ${buckets.selectionMiss}  (${(100 * buckets.selectionMiss / onlyFc).toFixed(0)}%)`)
console.log(`  ② 读错：原文进了但没读出来   ${buckets.readerMiss}  (${(100 * buckets.readerMiss / onlyFc).toFixed(0)}%)`)
console.log(`  ③ 需推导：答案不在证据原文   ${buckets.notInEvidence}  (${(100 * buckets.notInEvidence / onlyFc).toFixed(0)}%)`)

for (const [name, list] of Object.entries(samples)) {
  if (!list.length) continue
  console.log(`\n${name} 样例:`)
  for (const s of list) {
    console.log(`  Q: ${String(s.q).slice(0, 70)}`)
    console.log(`     gold: ${String(s.gold).slice(0, 46)}`)
    console.log(`     我们: ${String(s.ours).slice(0, 56)}`)
    console.log(`     天花板: ${String(s.fc).slice(0, 56)}`)
  }
}