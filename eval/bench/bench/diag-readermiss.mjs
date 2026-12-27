// 读错分析：证据在上下文里、但 reader 没用上的 52 题，长什么样。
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

const readerMiss = []
for (const a of ours) {
  const b = fcm.get(key(a))
  if (!b) continue
  const ao = norm(a.prediction), bo = norm(b.prediction), g = norm(a.answer)
  const okA = usable(ao) && g && (ao.includes(g.slice(0, 20)) || g.includes(ao.slice(0, 20)))
  const okB = usable(bo) && g && (bo.includes(g.slice(0, 20)) || g.includes(bo.slice(0, 20)))
  if (!(okB && !okA)) continue

  const ev = a.evidence ?? []
  const evTexts = ev.map((d) => norm(diaText.get(`${a.sample_id}|${d}`))).filter(Boolean)
  const goldToks = g.match(/[a-z]{4,}|\d+/g) ?? []
  const goldInEv = goldToks.length > 0 && evTexts.some((t) => goldToks.every((x) => t.includes(x)))
  if (!goldInEv) continue

  const ctx = norm((a.context_texts ?? []).join(' '))
  const present = evTexts.filter((t) => t.length > 20 && ctx.includes(t.slice(0, 60)))
  if (!present.length) continue

  // 证据在上下文里的相对位置（0=开头 1=结尾）
  const probe = present[0].slice(0, 60)
  const pos = ctx.indexOf(probe)
  const relPos = pos >= 0 ? pos / Math.max(1, ctx.length) : -1

  readerMiss.push({
    cat: a.category,
    q: a.question,
    gold: a.answer,
    ours: a.prediction,
    fc: b.prediction,
    refused: !usable(ao),
    ctxLen: ctx.length,
    relPos: +relPos.toFixed(2),
    goldToks: goldToks.length,
    evCount: ev.length,
  })
}

const refusal = readerMiss.filter((x) => x.refused).length
console.log(`读错题 ${readerMiss.length} 条`)
console.log(`  拒答（说没有信息）：${refusal}  (${(100 * refusal / readerMiss.length).toFixed(0)}%)`)
console.log(`  答了但不对      ：${readerMiss.length - refusal}`)

const byCat = {}
for (const x of readerMiss) byCat[x.cat] = (byCat[x.cat] ?? 0) + 1
console.log('  题型分布:', JSON.stringify(byCat))

const buckets = { front: 0, middle: 0, back: 0, unknown: 0 }
for (const x of readerMiss) {
  if (x.relPos < 0) buckets.unknown++
  else if (x.relPos < 0.33) buckets.front++
  else if (x.relPos < 0.66) buckets.middle++
  else buckets.back++
}
console.log('  证据在上下文中的位置: 前段', buckets.front, '| 中段', buckets.middle, '| 后段', buckets.back, '| 未知', buckets.unknown)

const lens = readerMiss.map((x) => x.ctxLen).sort((a, b) => a - b)
console.log(`  上下文长度: 中位 ${lens[Math.floor(lens.length / 2)]} 字符 / 最大 ${lens[lens.length - 1]}`)

const reasons = {}
for (const x of readerMiss) {
  const p = norm(x.ours)
  let k = 'other'
  if (!usable(p)) k = 'refused'
  else if (/^\d+$/.test(p)) k = 'short_number'
  else if (p.length < 12) k = 'very_short'
  else k = 'wrong_content'
  reasons[k] = (reasons[k] ?? 0) + 1
}
console.log('  失败形态:', JSON.stringify(reasons))

console.log('\n样例（拒答，但证据就在上下文里）:')
for (const x of readerMiss.filter((y) => y.refused).slice(0, 6)) {
  console.log(`\n[${x.cat}] ${String(x.q).slice(0, 74)}`)
  console.log(`   gold: ${String(x.gold).slice(0, 54)}`)
  console.log(`   天花板: ${String(x.fc).slice(0, 54)}`)
  console.log(`   证据位置(相对): ${x.relPos} / 上下文 ${x.ctxLen} 字符 / 证据轮 ${x.evCount}`)
}

fs.writeFileSync('reader-miss.json', JSON.stringify(readerMiss, null, 1))