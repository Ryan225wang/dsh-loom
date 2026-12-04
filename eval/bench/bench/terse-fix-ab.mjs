// 针对"说多了"的修法：要求 reader 只给值。
// 判分用 LoCoMo 口径的 token-F1（近似：小写、去冠词标点、轻度词干），不只看对错。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
const RUNS = Number(process.env.RUNS ?? 3)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const rows = JSON.parse(fs.readFileSync('derive-rows.json', 'utf8'))
const ours = JSON.parse(fs.readFileSync('preds.w-SES2.reader-deepseek-v4.1-flash-full.json', 'utf8'))
const byQ = new Map(ours.map((r) => [r.question, r]))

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
  '- OUTPUT ONLY THE VALUE. No explanation, no parentheses, no restating the question,',
  '  no conversational filler, no trailing period.',
  '- Dates: use the same style as the history (e.g. "7 May 2023"), nothing else.',
  '- Lists: comma-separated values only.',
  '- Only say "no information available" if the topic is not mentioned AT ALL.',
].join('\n')

const ARTICLES = new Set(['a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'at', 'is', 'are', 'was', 'were'])
function tokens(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .split(/\s+/)
    .filter((t) => t && !ARTICLES.has(t))
    .map((t) => (t.length > 3 ? t.replace(/(ing|ed|es|s)$/, '') : t))
}
function f1(pred, gold) {
  const p = tokens(pred), g = tokens(gold)
  if (!p.length || !g.length) return 0
  const cp = new Map(), cg = new Map()
  for (const t of p) cp.set(t, (cp.get(t) ?? 0) + 1)
  for (const t of g) cg.set(t, (cg.get(t) ?? 0) + 1)
  let common = 0
  for (const [t, n] of cp) common += Math.min(n, cg.get(t) ?? 0)
  if (!common) return 0
  const prec = common / p.length, rec = common / g.length
  return (2 * prec * rec) / (prec + rec)
}

async function ask(system, ctx, question) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: `History:\n${ctx}\n\nQuestion: ${question}\nAnswer:` },
        ],
        max_tokens: 300, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim().split('\n').filter(Boolean).pop() ?? ''
  } finally { clearTimeout(timer) }
}

const tasks = rows.map((r) => ({ r, ctx: (byQ.get(r.q)?.context_texts ?? []).join('\n\n') })).filter((t) => t.ctx)
console.log(`样本 ${tasks.length} 题 × ${RUNS} 次 × 2 臂`)

const acc = { base: [], terse: [] }
async function worker(off) {
  for (let i = off; i < tasks.length; i += CONC) {
    const { r, ctx } = tasks[i]
    const b = [], t = []
    for (let k = 0; k < RUNS; k++) {
      for (const [name, sys] of [['base', BASE_RULES], ['terse', TERSE_RULES]]) {
        let a = ''
        for (let x = 0; x < 2; x++) {
          try { a = await ask(sys, ctx, r.q); break } catch { await new Promise((z) => setTimeout(z, 400)) }
        }
        ;(name === 'base' ? b : t).push(f1(a, r.gold))
      }
    }
    acc.base.push(b)
    acc.terse.push(t)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, tasks.length) }, (_, i) => worker(i)))

const mean = (arr) => arr.reduce((a, b) => a + b, 0) / arr.length
const perQ = (arm) => acc[arm].map((runs) => mean(runs))
const mB = mean(perQ('base').flat()), mT = mean(perQ('terse').flat())
const qB = perQ('base'), qT = perQ('terse')
const better = qT.filter((v, i) => v > qB[i] + 0.05).length
const worse = qT.filter((v, i) => v < qB[i] - 0.05).length

console.log(`\n平均 token-F1（每题为 ${RUNS} 次的均值）:`)
console.log(`  基线（现有 prompt）  ${mB.toFixed(4)}`)
console.log(`  只给值（terse）      ${mT.toFixed(4)}   Δ ${(mT - mB >= 0 ? '+' : '') + (mT - mB).toFixed(4)}`)
console.log(`  逐题：变好 ${better} / 变差 ${worse} / 基本不变 ${qB.length - better - worse}`)
console.log(`  （n=${qB.length}，1 题 ≈ ${(100 / qB.length).toFixed(1)}pp）`)