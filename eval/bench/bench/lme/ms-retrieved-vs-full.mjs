// 正确对照：产品检索（会话扩展）vs 全量历史，同一判官。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 6)
const VOTES = Number(process.env.VOTES ?? 3)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const rows = JSON.parse(fs.readFileSync('ms-fullctx-result.json', 'utf8'))

const SYS = [
  'I will give you a question, the correct answer, and a model response.',
  'The question requires aggregating information across multiple sessions.',
  'Answer yes if the model response contains the correct answer (numbers may be digits or words).',
  'Answer no otherwise. Answer with a single word: yes or no.',
].join('\n')

async function judge(q, gold, pred) {
  if (!pred || !String(pred).trim()) return 0
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 60000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: SYS }, { role: 'user', content: `Question: ${q}\nCorrect Answer: ${gold}\nModel Response: ${pred}` }],
        max_tokens: 300, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    const t = String(m.content || m.reasoning_content || '').toLowerCase()
    return (/\byes\b/.test(t) && !/\bno\b/.test(t)) ? 1 : 0
  } finally { clearTimeout(timer) }
}

const out = []
async function worker(off) {
  for (let i = off; i < rows.length; i += CONC) {
    const r = rows[i]
    const v = { retrieved: 0, full: 0 }
    for (const arm of ['retrieved', 'full']) {
      for (let k = 0; k < VOTES; k++) {
        try { v[arm] += await judge(r.q, r.gold, r[arm]) } catch { await new Promise((z) => setTimeout(z, 300)) }
      }
    }
    out.push({ ...r, okR: v.retrieved * 2 > VOTES, okF: v.full * 2 > VOTES, v })
    if (out.length % 6 === 0) console.error(`  ${out.length}/${rows.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, rows.length) }, (_, i) => worker(i)))

const R = out.filter((x) => x.okR).length
const F = out.filter((x) => x.okF).length
console.log(`\n多会话计数题 ${out.length} 道（判官 ${VOTES} 票）:`)
console.log(`  产品检索（~9 会话）  ${R}/${out.length} = ${(100 * R / out.length).toFixed(0)}%`)
console.log(`  全量历史（~20k tok） ${F}/${out.length} = ${(100 * F / out.length).toFixed(0)}%`)
const up = out.filter((x) => x.okF && !x.okR).length
const down = out.filter((x) => !x.okF && x.okR).length
console.log(`  变好 ${up} / 变差 ${down}`)

console.log('\n逐题（gold / 检索 / 全量）:')
for (const x of out) {
  console.log(`  [${x.okR ? 'R' : '-'}${x.okF ? 'F' : '-'}] gold=${String(x.gold).slice(0, 26)}`)
  console.log(`       检索: ${String(x.retrieved).slice(0, 46)}`)
  console.log(`       全量: ${String(x.full).slice(0, 46)}`)
}
fs.writeFileSync('ms-fullctx-judged.json', JSON.stringify(out, null, 1))