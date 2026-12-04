// 逐题对比：full-context 对而我们错的 374 题，到底缺什么。
import fs from 'node:fs'
import path from 'node:path'

const ours = JSON.parse(fs.readFileSync('preds.w-SES2.reader-deepseek-v4.1-flash-full.json', 'utf8'))
const fc = JSON.parse(fs.readFileSync('preds.fullctx-full.json', 'utf8'))
const convs = JSON.parse(fs.readFileSync('data/locomo10.json', 'utf8'))

const key = (r) => r.question + '|' + r.category
const fcm = new Map(fc.map((r) => [key(r), r]))

// 证据轮文本索引：dia_id → 原文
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
const goldIn = (gold, evText) => {
  const g = norm(gold)
  if (!g) return false
  const toks = g.match(/[a-z]{4,}|\d+/g) ?? []
  if (!toks.length) return evText.includes(g.slice(0, 12))
  return toks.every((t) => evText.includes(t))
}

const losers = []
let both = 0, onlyFc = 0, onlyOurs = 0, neither = 0
for (const a of ours) {
  const b = fcm.get(key(a))
  if (!b) continue
  const ao = norm(a.prediction)
  const bo = norm(b.prediction)
  const g = norm(a.answer)
  // 判据必须排除空预测：g.includes('') 恒为真，会把"拒答"当成"答对"。
  const usable = (x) => x.length >= 2 && x !== 'no information available'
  const okA = usable(ao) && g && (ao.includes(g.slice(0, 20)) || g.includes(ao.slice(0, 20)))
  const okB = usable(bo) && g && (bo.includes(g.slice(0, 20)) || g.includes(bo.slice(0, 20)))
  if (okA && okB) { both++; continue }
  if (okB && !okA) {
    onlyFc++
    const ev = a.evidence ?? []
    const evText = ev.map((d) => diaText.get(`${a.sample_id}|${d}`) ?? '').join(' ')
    losers.push({
      cat: a.category,
      q: a.question,
      gold: a.answer,
      ours: a.prediction,
      fc: b.prediction,
      evCount: ev.length,
      goldInEvidence: goldIn(a.answer, norm(evText)),
      // 我们注入的上下文里有没有那几段原文
      oursHasEvidence: ev.some((d) => String(JSON.stringify(a.context_texts ?? [])).includes(d)),
    })
  } else if (okA && !okB) onlyOurs++
  else neither++
}

console.log(`两者都对 ${both} | 只有天花板对 ${onlyFc} | 只有我们对 ${onlyOurs} | 都对不上 ${neither}\n`)

const byCat = {}
for (const l of losers) byCat[l.cat] = (byCat[l.cat] ?? 0) + 1
console.log('天花板赢的题按题型:', JSON.stringify(byCat))

const inEv = losers.filter((l) => l.goldInEvidence).length
const multi = losers.filter((l) => l.evCount >= 2).length
console.log(`\n这 ${losers.length} 题里：`)
console.log(`  gold 逐字在证据里    ${inEv}  (${(100 * inEv / losers.length).toFixed(0)}%)  ← 该靠检索`)
console.log(`  gold 不在证据里      ${losers.length - inEv}  (${((100 * (losers.length - inEv)) / losers.length).toFixed(0)}%)  ← 需要推导`)
console.log(`  证据 ≥2 轮           ${multi}  (${(100 * multi / losers.length).toFixed(0)}%)`)

const multiGoldOut = losers.filter((l) => l.evCount >= 2 && !l.goldInEvidence).length
console.log(`  多轮且需推导         ${multiGoldOut}  (${(100 * multiGoldOut / losers.length).toFixed(0)}%)  ← 最可能的真差距`)

fs.writeFileSync(path.join(import.meta.dirname, 'losers-fc.json'), JSON.stringify(losers, null, 1))
console.log('\n样例（多轮 + 需推导）:')
for (const l of losers.filter((x) => x.evCount >= 2 && !x.goldInEvidence).slice(0, 6)) {
  console.log(`\n[${l.cat}] ${String(l.q).slice(0, 78)}`)
  console.log(`   gold: ${String(l.gold).slice(0, 60)}`)
  console.log(`   我们: ${String(l.ours).slice(0, 70)}`)
  console.log(`   天花板: ${String(l.fc).slice(0, 70)}`)
}