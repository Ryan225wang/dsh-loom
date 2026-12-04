// 答案格式（简洁度）到底值多少分：conv-26 全量 199 题 × 3 次 × 2 臂。
// 之前只在 68 道"需要推导"的难题上测过（Δ−0.002），样本太小、题目太难。
// 这次用完整子集与重复实验，噪声地板约 4.5pp。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 10)
const RUNS = Number(process.env.RUNS ?? 3)
const N = Number(process.env.N ?? 199)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const BASE_RULES = [
  'You answer questions about a user from their conversation history.',
  'Rules:',
  '- Answer with the exact value from the history (a name, a date, a number, a short noun phrase).',
  '- Only say "no information available" if the topic is not mentioned AT ALL.',
  '- If information is partial, give your best answer from what is there.',
].join('\n')

const TERSE_RULES = [
  'You answer questions about a user from their conversation history.',
  'Rules:',
  '- OUTPUT ONLY THE VALUE. No explanation, no parentheses, no restating the question, no trailing period.',
  '- Dates: write them exactly as they appear in the history.',
  '- Lists: comma-separated values only.',
  '- Only say "no information available" if the topic is not mentioned AT ALL.',
].join('\n')

const preds = JSON.parse(fs.readFileSync('preds.w-SES2.reader-deepseek-v4.1-flash-full.json', 'utf8'))
const list = preds.filter((r) => r.context_texts?.length).slice(0, N)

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

async function ask(sys, ctx, q) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: `History:\n${ctx}\n\nQuestion: ${q}\nAnswer:` }],
        max_tokens: 300, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim().split('\n').filter(Boolean).pop() ?? ''
  } finally { clearTimeout(timer) }
}

console.log(`样本 ${list.length} 题 × ${RUNS} 次 × 2 臂`)
const acc = []

async function worker(off) {
  for (let i = off; i < list.length; i += CONC) {
    const r = list[i]
    const ctx = (r.context_texts ?? []).join('\n\n')
    const b = [], t = [], lenB = [], lenT = []
    for (let k = 0; k < RUNS; k++) {
      for (const [arm, sys] of [['b', BASE_RULES], ['t', TERSE_RULES]]) {
        let a = ''
        for (let x = 0; x < 2; x++) {
          try { a = await ask(sys, ctx, r.question); break } catch { await new Promise((z) => setTimeout(z, 400)) }
        }
        ;(arm === 'b' ? b : t).push(f1(a, r.answer))
        ;(arm === 'b' ? lenB : lenT).push(tokens(a).length)
      }
    }
    acc.push({
      cat: Number(r.category),
      base: b.reduce((x, y) => x + y, 0) / b.length,
      terse: t.reduce((x, y) => x + y, 0) / t.length,
      lenB: lenB.reduce((x, y) => x + y, 0) / lenB.length,
      lenT: lenT.reduce((x, y) => x + y, 0) / lenT.length,
    })
    if (acc.length % 40 === 0) console.error(`  ${acc.length}/${list.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, list.length) }, (_, i) => worker(i)))

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
const mB = mean(acc.map((x) => x.base)), mT = mean(acc.map((x) => x.terse))
const better = acc.filter((x) => x.terse > x.base + 0.05).length
const worse = acc.filter((x) => x.terse < x.base - 0.05).length

console.log(`\n平均 token-F1（每题为 ${RUNS} 次均值）:`)
console.log(`  基线   ${mB.toFixed(4)}   平均答案长度 ${mean(acc.map((x) => x.lenB)).toFixed(1)} 词`)
console.log(`  terse  ${mT.toFixed(4)}   平均答案长度 ${mean(acc.map((x) => x.lenT)).toFixed(1)} 词`)
console.log(`  Δ ${(mT - mB >= 0 ? '+' : '') + (mT - mB).toFixed(4)}`)
console.log(`  逐题：变好 ${better} / 变差 ${worse} / 不变 ${acc.length - better - worse}`)
console.log(`  （n=${acc.length}，1 题 ≈ ${(100 / acc.length).toFixed(1)}pp）`)

const CAT = { 1: '多跳', 2: '时序', 3: '开放域', 4: '单跳', 5: '对抗' }
const byCat = {}
for (const x of acc) {
  const c = (byCat[x.cat] ??= { n: 0, b: 0, t: 0 })
  c.n++; c.b += x.base; c.t += x.terse
}
console.log('\n按题型:')
for (const [c, v] of Object.entries(byCat)) {
  console.log(`  ${(CAT[c] ?? c).padEnd(4)} n=${String(v.n).padStart(4)}  基线 ${(v.b / v.n).toFixed(3)} → terse ${(v.t / v.n).toFixed(3)}  Δ ${((v.t - v.b) / v.n >= 0 ? '+' : '') + ((v.t - v.b) / v.n).toFixed(3)}`)
}
fs.writeFileSync('terse-full.json', JSON.stringify(acc, null, 1))