// 剩下的错题：我们与 full-context 都对不上的 1113 题，到底是什么。
// 用 token-F1（近似 LoCoMo 口径）而不是字符串包含，避免误判。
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

const ARTICLES = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'is', 'are', 'was', 'were'])
const tokens = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').split(/\s+/)
  .filter((t) => t && !ARTICLES.has(t)).map((t) => (t.length > 3 ? t.replace(/(ing|ed|es|s)$/, '') : t))
function f1(pred, gold) {
  const p = tokens(pred), g = tokens(gold)
  if (!p.length || !g.length) return 0
  const cp = new Map(), cg = new Map()
  for (const t of p) cp.set(t, (cp.get(t) ?? 0) + 1)
  for (const t of g) cg.set(t, (cg.get(t) ?? 0) + 1)
  let c = 0
  for (const [t, n] of cp) c += Math.min(n, cg.get(t) ?? 0)
  if (!c) return 0
  const pr = c / p.length, rc = c / g.length
  return (2 * pr * rc) / (pr + rc)
}
const refused = (s) => !s || /no information available|not mentioned|no information/i.test(String(s))

const CAT = { 1: '多跳', 2: '时序', 3: '开放域', 4: '单跳', 5: '对抗' }
const stats = {}
const bothWrong = []

for (const a of ours) {
  const b = fcm.get(key(a))
  if (!b) continue
  const cat = Number(a.category)
  const gold = a.answer
  const fA = f1(a.prediction, gold)
  const fB = f1(b.prediction, gold)
  const s = (stats[cat] ??= { n: 0, bothGood: 0, onlyFc: 0, onlyOurs: 0, bothBad: 0, fA: 0, fB: 0, refuseA: 0, refuseB: 0 })
  s.n++
  s.fA += fA; s.fB += fB
  if (refused(a.prediction)) s.refuseA++
  if (refused(b.prediction)) s.refuseB++

  const good = 0.5   // F1 ≥ 0.5 记为"答对"，与官方阈值近似
  if (fA >= good && fB >= good) s.bothGood++
  else if (fB >= good) s.onlyFc++
  else if (fA >= good) s.onlyOurs++
  else {
    s.bothBad++
    const ev = a.evidence ?? []
    const evTexts = ev.map((d) => diaText.get(`${a.sample_id}|${d}`) ?? '').join(' ')
    const gt = tokens(gold)
    const goldInEv = gt.length > 0 && gt.every((t) => tokens(evTexts).includes(t))
    bothWrong.push({
      cat, q: a.question, gold, ours: a.prediction, fc: b.prediction,
      fA: +fA.toFixed(2), fB: +fB.toFixed(2),
      refuseA: refused(a.prediction), refuseB: refused(b.prediction),
      goldInEv, evCount: ev.length,
      goldTokens: gt.length,
    })
  }
}

console.log('按题型（F1≥0.5 记对）:')
console.log('题型   n     都对  只有fc 只有我们 都错   fc均分  我们均分  我们拒答率')
for (const [cat, s] of Object.entries(stats)) {
  console.log(
    `${(CAT[cat] ?? cat).padEnd(4)} ${String(s.n).padStart(5)} ${String(s.bothGood).padStart(5)} ` +
    `${String(s.onlyFc).padStart(6)} ${String(s.onlyOurs).padStart(7)} ${String(s.bothBad).padStart(5)} ` +
    `${(s.fB / s.n).toFixed(3).padStart(7)} ${(s.fA / s.n).toFixed(3).padStart(8)} ${(100 * s.refuseA / s.n).toFixed(0).padStart(9)}%`,
  )
}

const nonAdv = bothWrong.filter((x) => x.cat !== 5)
console.log(`\n非对抗的"都错" ${nonAdv.length} 题，拆解:`)
const buckets = {
  bothRefused: nonAdv.filter((x) => x.refuseA && x.refuseB).length,
  weRefused: nonAdv.filter((x) => x.refuseA && !x.refuseB).length,
  fcRefused: nonAdv.filter((x) => !x.refuseA && x.refuseB).length,
  bothAnswered: nonAdv.filter((x) => !x.refuseA && !x.refuseB).length,
}
console.log(`  两边都拒答        ${buckets.bothRefused}`)
console.log(`  我们拒答、fc 答了 ${buckets.weRefused}`)
console.log(`  fc 拒答、我们答了 ${buckets.fcRefused}`)
console.log(`  两边都答了但都错  ${buckets.bothAnswered}`)

const goldIn = nonAdv.filter((x) => x.goldInEv).length
console.log(`  gold 逐字在证据里  ${goldIn} (${(100 * goldIn / nonAdv.length).toFixed(0)}%)`)
const longGold = nonAdv.filter((x) => x.goldTokens > 8).length
console.log(`  gold 超过 8 个实词 ${longGold} (${(100 * longGold / nonAdv.length).toFixed(0)}%)`)

console.log('\n样例（两边都答了但都错）:')
for (const x of nonAdv.filter((y) => !y.refuseA && !y.refuseB).slice(0, 6)) {
  console.log(`  [${CAT[x.cat]}] ${String(x.q).slice(0, 70)}`)
  console.log(`     gold: ${String(x.gold).slice(0, 52)}`)
  console.log(`     我们(${x.fA}): ${String(x.ours).slice(0, 46)}`)
  console.log(`     fc(${x.fB}): ${String(x.fc).slice(0, 46)}`)
}

fs.writeFileSync('both-wrong.json', JSON.stringify(bothWrong, null, 1))