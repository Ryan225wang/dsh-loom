// 针对"读错"的三个修法（在同一批 52 题的既有上下文上重跑 reader）。
//
// 诊断：54% 是"证据在上下文里却拒答"，上下文中位 14,405 字符。
// 三个假设：
//   V1 上下文太长 → 只给前半（截断到 7k 字符）
//   V2 证据位置不好 → 把上下文倒序（模拟"重要的在后面"）
//   V3 读者不会先定位 → prompt 要求"先引用原文，再回答"
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
const N = Number(process.env.N ?? 0)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const recs = JSON.parse(fs.readFileSync('reader-miss.json', 'utf8'))
const list = N ? recs.slice(0, N) : recs
console.log(`读错题 ${list.length} 条`)

const SOFT = [
  'You answer questions about a user from their conversation history.',
  'Rules:',
  '- Answer with the exact value from the history (a name, a date, a number, a short noun phrase).',
  '- Only say "no information available" if the topic is not mentioned AT ALL.',
  '- If information is partial, give your best answer from what is there.',
].join('\n')

const LOCATE = [
  'You answer questions about a user from their conversation history.',
  'Procedure:',
  '1. First find the exact lines in the history that bear on the question, and quote them verbatim.',
  '2. Then answer using only those lines.',
  'Rules:',
  '- Answer with the exact value from the history (a name, a date, a number, a short noun phrase).',
  '- Only say "no information available" if the topic is not mentioned AT ALL.',
  '- If information is partial, give your best answer from what is there.',
  'Format:',
  'QUOTE: <the lines you found>',
  'ANSWER: <the short answer>',
].join('\n')

// 我们只保存了 context_texts 的拼接结果（在 reader-miss.json 里没有原文），
// 所以从原始预测文件里按 question 取回完整上下文。
const ours = JSON.parse(fs.readFileSync('preds.w-SES2.reader-deepseek-v4.1-flash-full.json', 'utf8'))
const byQ = new Map(ours.map((r) => [r.question, r]))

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
        max_tokens: 400, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    let a = String(m.content || m.reasoning_content || '').trim()
    const ans = a.match(/ANSWER:\s*(.+)/i)
    if (ans) a = ans[1].trim()
    return a.split('\n').filter(Boolean).pop() ?? ''
  } finally { clearTimeout(timer) }
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const ok = (pred, gold) => {
  const p = norm(pred), g = norm(gold)
  if (!p || p === 'no information available' || g.length < 2) return false
  return p.includes(g.slice(0, 20)) || g.includes(p.slice(0, 20))
}

const variants = {
  V0_same: (ctx) => ({ sys: SOFT, ctx }),
  V1_short: (ctx) => ({ sys: SOFT, ctx: ctx.slice(0, 7000) }),
  V2_reverse: (ctx) => ({ sys: SOFT, ctx: [...ctx.split('\n\n')].reverse().join('\n\n') }),
  V3_locate: (ctx) => ({ sys: LOCATE, ctx }),
}

const results = {}
let done = 0
const tasks = []
for (const r of list) {
  const full = byQ.get(r.q)
  const ctx = (full?.context_texts ?? []).join('\n\n')
  if (!ctx) continue
  tasks.push({ r, ctx })
}

for (const [name, mk] of Object.entries(variants)) results[name] = 0
async function worker(off) {
  for (let i = off; i < tasks.length; i += CONC) {
    const { r, ctx } = tasks[i]
    for (const [name, mk] of Object.entries(variants)) {
      const { sys, ctx: c } = mk(ctx)
      let pred = ''
      for (let a = 0; a < 2; a++) {
        try { pred = await ask(sys, c, r.q); break } catch { await new Promise((x) => setTimeout(x, 500)) }
      }
      if (ok(pred, r.gold)) results[name]++
    }
    done++
    if (done % 10 === 0) console.error(`  ${done}/${tasks.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, tasks.length) }, (_, i) => worker(i)))

console.log(`\n样本 ${tasks.length} 题（都是原本答错的）`)
for (const [name, n] of Object.entries(results)) {
  console.log(`  ${name.padEnd(12)} 改对 ${n}  (${(100 * n / tasks.length).toFixed(0)}%)`)
}