// 把"grep 和 dense 都漏"的 40% 归类：它们到底是哪种难？
//
// 判据（全部可从数据直接算出，不需要额外调用）：
//   · 证据分散：evidence 跨了几个 session / 几条对话轮
//   · gold 是否逐字出现在证据原文里 → 决定"该靠检索"还是"该靠推理"
//   · 问句类型：when / how many / would likely / what ...
//   · gold 长度：长答案说明需要综合，不是查词
//   · 词面重合度
//
// 输出：misses.json（逐题特征）+ 控制台聚合
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const K = Number(process.env.K ?? 5)
const SAMPLES = (process.env.SAMPLES ?? 'conv-26,conv-30,conv-41,conv-42,conv-43,conv-44,conv-47,conv-48,conv-49,conv-50').split(',')

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .filter((c) => SAMPLES.includes(c.sample_id))

const STOP = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'have', 'was', 'were', 'you', 'your',
  'but', 'not', 'are', 'they', 'she', 'her', 'his', 'him', 'their', 'them', 'from', 'about',
  'did', 'does', 'has', 'had', 'what', 'when', 'where', 'which', 'who', 'how', 'why', 'would', 'could'])
const words = (s) => new Set(String(s).toLowerCase().match(/[a-z]{3,}/g) ?? [])
const tokens = (s) => [...words(s)]
const terms = (q) => tokens(q).filter((w) => !STOP.has(w))
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const jac = (a, b) => { if (!a.size || !b.size) return 0; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i) }

/** 问句类型：决定它需要的是"查词"还是"算/推"。 */
function qType(q) {
  const s = String(q).toLowerCase()
  if (/\bhow many\b|\bhow much\b|\bhow long\b|\bhow often\b/.test(s)) return '数量/时长'
  if (/^when\b|\bwhat date\b|\bwhich (day|month|year)\b|\bhow long ago\b/.test(s)) return '时间'
  if (/\bwould (likely|probably)\b|\bmight\b|\blikely to\b/.test(s)) return '推断'
  if (/^who\b|\bwhose\b/.test(s)) return '主体'
  if (/^why\b/.test(s)) return '原因'
  if (/^where\b/.test(s)) return '地点'
  if (/\bwhat (did|does|is|was)\b/.test(s)) return '事实'
  return '其他'
}

const misses = []
const hits = []
const stat = { n: 0, miss: 0 }

for (const conv of convs) {
  const turns = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) for (const t of conv.conversation[k]) {
    if (!t?.text) continue
    turns.push({ sess: k, dia: t.dia_id, text: `${t.speaker ?? ''}: ${t.text}`, w: words(t.text) })
  }
  const byDia = new Map(turns.map((t) => [t.dia, t]))
  const vecs = []
  for (let i = 0; i < turns.length; i += 32) {
    const slice = turns.slice(i, i + 32)
    const out = await embedder.embed(slice.map((t) => t.text))
    for (const v of out) vecs.push(Float32Array.from(v.dense))
  }

  for (const qa of conv.qa) {
    const qterms = terms(qa.question)
    const ev = new Set(qa.evidence ?? [])
    const evTurns = [...ev].map((d) => byDia.get(d)).filter(Boolean)
    const g = turns.map((t, i) => { let h = 0; for (const w of qterms) if (t.w.has(w)) h++; return { i, h } })
      .filter((x) => x.h > 0).sort((a, b) => b.h - a.h).slice(0, K).map((x) => x.i)
    const [qq] = await embedder.embed([qa.question])
    const qv = Float32Array.from(qq.dense)
    const d = turns.map((_, i) => ({ i, s: cos(qv, vecs[i]) })).sort((a, b) => b.s - a.s).slice(0, K).map((x) => x.i)
    const hit = g.some((i) => ev.has(turns[i].dia)) || d.some((i) => ev.has(turns[i].dia))

    stat.n++
    if (hit) { hits.push({ cat: Number(qa.category), qtype: qType(qa.question) }); continue }
    stat.miss++

    const gold = String(qa.answer ?? '')
    const goldToks = tokens(gold).filter((w) => w.length >= 4 && !STOP.has(w))
    const evText = evTurns.map((t) => t.text.toLowerCase()).join(' ')
    const goldInEvidence = goldToks.length > 0 && goldToks.every((w) => evText.includes(w))
    const maxOv = evTurns.reduce((m, t) => Math.max(m, jac(new Set(qterms), t.w)), 0)
    const sessSet = new Set(evTurns.map((t) => t.sess))

    misses.push({
      cat: Number(qa.category),
      qtype: qType(qa.question),
      question: qa.question,
      gold,
      goldLen: gold.length,
      goldToks: goldToks.length,
      goldInEvidence,
      evCount: evTurns.length,
      evSessions: sessSet.size,
      overlap: +maxOv.toFixed(3),
    })
    if (stat.n % 300 === 0) console.error(`  ${stat.n} 题`)
  }
}

const pct = (a, b) => `${((100 * a) / b).toFixed(1)}%`
const catName = { 1: '多跳', 2: '时序', 3: '开放域', 4: '单跳', 5: '对抗' }

console.log(`\n共 ${stat.n} 题，都漏 ${stat.miss} (${pct(stat.miss, stat.n)})`)

// ① gold 是否在证据原文里
const inEv = misses.filter((m) => m.goldInEvidence).length
console.log(`\n① gold 逐字在证据原文里：${inEv} (${pct(inEv, stat.miss)})  ← 该靠更好的检索`)
console.log(`   不在：${stat.miss - inEv} (${pct(stat.miss - inEv, stat.miss)})  ← 需要推理/综合`)

// ② 证据分散度
const s1 = misses.filter((m) => m.evSessions === 1 && m.evCount <= 1).length
const s2 = misses.filter((m) => m.evSessions > 1).length
console.log(`\n② 证据都在同一轮：${s1} (${pct(s1, stat.miss)})`)
console.log(`   证据跨 session：${s2} (${pct(s2, stat.miss)})`)

// ③ 问句类型
const byQ = {}
for (const m of misses) byQ[m.qtype] = (byQ[m.qtype] ?? 0) + 1
const hitQ = {}
for (const h of hits) hitQ[h.qtype] = (hitQ[h.qtype] ?? 0) + 1
console.log('\n③ 问句类型（漏 vs 中）：')
for (const [k, v] of Object.entries(byQ).sort((a, b) => b[1] - a[1])) {
  const tot = v + (hitQ[k] ?? 0)
  console.log(`   ${k.padEnd(6)} 漏 ${String(v).padStart(4)} / 共 ${String(tot).padStart(4)}  = ${pct(v, tot)}`)
}

// ④ 按题型
const byCat = {}
for (const m of misses) byCat[m.cat] = (byCat[m.cat] ?? 0) + 1
console.log('\n④ 按题型：')
for (const [c, v] of Object.entries(byCat).sort()) console.log(`   ${(catName[c] ?? c).padEnd(4)} ${v}`)

// ⑤ 典型例
console.log('\n⑤ 例子（gold 不在证据里的）：')
for (const m of misses.filter((x) => !x.goldInEvidence).slice(0, 5)) {
  console.log(`   Q: ${m.question.slice(0, 70)}`)
  console.log(`   gold: ${m.gold.slice(0, 60)} | 证据 ${m.evCount} 轮 / ${m.evSessions} 会话 | 词面 ${m.overlap}`)
}

fs.writeFileSync(path.join(import.meta.dirname, 'miss-analysis.json'), JSON.stringify({ stat, misses }, null, 0))
embedder.release()