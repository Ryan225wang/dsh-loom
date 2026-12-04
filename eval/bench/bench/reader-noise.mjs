// reader 自一致性：同一输入跑 3 次，看答案会不会变。
//
// 动机：52 条"读错"样本里，用**完全相同的 prompt 与上下文**重跑，69% 变对了。
// 如果这是真的，那我们的单次 F1 对比就有一个很大的噪声地板，
// 今天那些 ±0.4pp 的"差异"可能全是噪声。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
const N = Number(process.env.N ?? 40)
const RUNS = Number(process.env.RUNS ?? 3)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const SOFT = [
  'You answer questions about a user from their conversation history.',
  'Rules:',
  '- Answer with the exact value from the history (a name, a date, a number, a short noun phrase).',
  '- Only say "no information available" if the topic is not mentioned AT ALL.',
  '- If information is partial, give your best answer from what is there.',
].join('\n')

const preds = JSON.parse(fs.readFileSync('preds.w-SES2.reader-deepseek-v4.1-flash-full.json', 'utf8'))
// 取前 N 条非对抗题（避开拒答类，它们本来就是"没有信息"）
const list = preds.filter((r) => Number(r.category) !== 5).slice(0, N)

async function ask(ctx, question) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SOFT },
          { role: 'user', content: `History:\n${ctx}\n\nQuestion: ${question}\nAnswer:` },
        ],
        max_tokens: 300, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    const a = String(m.content || m.reasoning_content || '').trim()
    return a.split('\n').filter(Boolean).pop() ?? ''
  } finally { clearTimeout(timer) }
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const ok = (pred, gold) => {
  const p = norm(pred), g = norm(gold)
  if (!p || p === 'no information available' || g.length < 2) return false
  return p.includes(g.slice(0, 20)) || g.includes(p.slice(0, 20))
}

const rows = []
async function worker(off) {
  for (let i = off; i < list.length; i += CONC) {
    const r = list[i]
    const ctx = (r.context_texts ?? []).join('\n\n')
    if (!ctx) continue
    const outs = []
    for (let k = 0; k < RUNS; k++) {
      let a = ''
      for (let t = 0; t < 2; t++) {
        try { a = await ask(ctx, r.question); break } catch { await new Promise((x) => setTimeout(x, 400)) }
      }
      outs.push(a)
    }
    rows.push({
      q: r.question,
      gold: r.answer,
      outs,
      oks: outs.map((o) => ok(o, r.answer)),
      identical: new Set(outs.map(norm)).size === 1,
    })
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, list.length) }, (_, i) => worker(i)))

const n = rows.length
const allSame = rows.filter((x) => x.identical).length
const answerSame = rows.filter((x) => new Set(x.outs.map(norm)).size === 1).length
const verdictSame = rows.filter((x) => new Set(x.oks.map(String)).size === 1).length
const flippers = rows.filter((x) => new Set(x.oks.map(String)).size > 1)

console.log(`样本 ${n} 题 × ${RUNS} 次（temperature=0）`)
console.log(`  文本完全相同      ${answerSame}  (${(100 * answerSame / n).toFixed(0)}%)`)
console.log(`  判定（对/错）相同  ${verdictSame}  (${(100 * verdictSame / n).toFixed(0)}%)`)
console.log(`  **判定会翻转的**   ${flippers.length}  (${(100 * flippers.length / n).toFixed(0)}%)  ← 这就是噪声地板`)

const accs = []
for (let k = 0; k < RUNS; k++) accs.push(rows.filter((x) => x.oks[k]).length / n)
console.log(`  单次准确率: ${accs.map((a) => (100 * a).toFixed(1) + '%').join(' / ')}  极差 ${(100 * (Math.max(...accs) - Math.min(...accs))).toFixed(1)}pp`)

console.log('\n翻转样例:')
for (const x of flippers.slice(0, 5)) {
  console.log(`  Q: ${String(x.q).slice(0, 62)}`)
  console.log(`     gold: ${String(x.gold).slice(0, 40)}`)
  console.log(`     ${RUNS} 次: ${x.outs.map((o) => String(o).slice(0, 34)).join('  |  ')}`)
}