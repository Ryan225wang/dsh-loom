// 自一致性投票：同一问题跑 3 次，取多数答案；对比单次与 oracle-上界。
// 动机：读错题里 43% 是"拒答"，而重跑会翻转 —— 投票应该能把抖动的答案收敛。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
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

let rows = JSON.parse(fs.readFileSync(process.env.SET ?? 'derive-rows.json', 'utf8'))
const ours = JSON.parse(fs.readFileSync('preds.w-SES2.reader-deepseek-v4.1-flash-full.json', 'utf8'))
const byQ = new Map(ours.map((r) => [r.question, r]))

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

async function ask(ctx, question) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: SOFT }, { role: 'user', content: `History:\n${ctx}\n\nQuestion: ${question}\nAnswer:` }],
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
console.log(`样本 ${tasks.length} 题 × ${RUNS} 次`)

const results = []
async function worker(off) {
  for (let i = off; i < tasks.length; i += CONC) {
    const { r, ctx } = tasks[i]
    const outs = []
    for (let k = 0; k < RUNS; k++) {
      let a = ''
      for (let x = 0; x < 2; x++) {
        try { a = await ask(ctx, r.q); break } catch { await new Promise((z) => setTimeout(z, 400)) }
      }
      outs.push(a)
    }
    // 多数投票：按规范化后的 token 频次选一个代表答案
    const freq = new Map()
    for (const o of outs) {
      const k = tokens(o).join(' ')
      if (!freq.has(k)) freq.set(k, { n: 0, text: o })
      freq.get(k).n++
    }
    const voted = [...freq.values()].sort((a, b) => b.n - a.n)[0]?.text ?? outs[0]
    results.push({
      gold: r.gold,
      single: outs.map((o) => f1(o, r.gold)),
      voted: f1(voted, r.gold),
      best: Math.max(...outs.map((o) => f1(o, r.gold))),
      refused: outs.filter((o) => !o || /no information available/i.test(o)).length,
    })
    if (results.length % 20 === 0) console.error(`  ${results.length}/${tasks.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, tasks.length) }, (_, i) => worker(i)))

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
const singleMean = mean(results.flatMap((r) => r.single))
const votedMean = mean(results.map((r) => r.voted))
const bestMean = mean(results.map((r) => r.best))
const anyRefusal = results.filter((r) => r.refused > 0).length
const gainVote = results.filter((r) => r.voted > Math.max(...[0]) && r.voted > mean(r.single) + 0.05).length
const loseVote = results.filter((r) => r.voted < mean(r.single) - 0.05).length

console.log(`\n平均 token-F1:`)
console.log(`  单次（3 次平均）   ${singleMean.toFixed(4)}`)
console.log(`  多数投票           ${votedMean.toFixed(4)}   Δ ${(votedMean - singleMean >= 0 ? '+' : '') + (votedMean - singleMean).toFixed(4)}`)
console.log(`  oracle 上界（取最好一次） ${bestMean.toFixed(4)}   Δ ${(bestMean - singleMean >= 0 ? '+' : '') + (bestMean - singleMean).toFixed(4)}`)
console.log(`  投票 vs 单次：变好 ${gainVote} / 变差 ${loseVote} / 其他 ${results.length - gainVote - loseVote}`)
console.log(`  至少一次拒答的题：${anyRefusal}/${results.length}`)
console.log(`\n注意：oracle 上界（${bestMean.toFixed(3)}）说明"多次采样理论上能拿到多少"；`)
console.log(`      多数投票实际能拿到的只有 ${votedMean.toFixed(3)} —— 差 ${(bestMean - votedMean).toFixed(3)}。`)