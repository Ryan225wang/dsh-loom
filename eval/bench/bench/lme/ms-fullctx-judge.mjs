// 用 LME 官方口径判官重判"基线 vs 枚举"两臂（3 票多数）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 6)
const VOTES = Number(process.env.VOTES ?? 3)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const rows = JSON.parse(fs.readFileSync(process.env.SET ?? 'ms-enum-result.json', 'utf8')).map((r) => ({ ...r, enum: r.full }))

const SYS = [
  'I will give you a question, the correct answer, and a model response.',
  'The question requires aggregating information across multiple sessions of a conversation.',
  'Answer yes if the model response contains the correct answer (numbers may be written as digits or words).',
  'Answer no otherwise. Answer with a single word: yes or no.',
].join('\n')

async function judge(q, gold, pred) {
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
    const yes = /\byes\b/.test(t)
    const no = /\bno\b/.test(t)
    return yes && !no ? 1 : 0
  } finally { clearTimeout(timer) }
}

const out = []
async function worker(off) {
  for (let i = off; i < rows.length; i += CONC) {
    const r = rows[i]
    const votes = { base: 0, enum: 0 }
    for (const arm of ['base', 'enum']) {
      for (let v = 0; v < VOTES; v++) {
        try { votes[arm] += await judge(r.q, r.gold, r[arm]) } catch { await new Promise((z) => setTimeout(z, 300)) }
      }
    }
    out.push({ ...r, okBase: votes.base * 2 > VOTES, okEnum: votes.enum * 2 > VOTES, votes })
    if (out.length % 5 === 0) console.error(`  ${out.length}/${rows.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, rows.length) }, (_, i) => worker(i)))

const b = out.filter((x) => x.okBase).length
const e = out.filter((x) => x.okEnum).length
const up = out.filter((x) => x.okEnum && !x.okBase).length
const down = out.filter((x) => !x.okEnum && x.okBase).length
console.log(`\n多会话题 ${out.length} 道（官方口径判官，${VOTES} 票）:`)
console.log(`  基线   ${b}/${out.length}`)
console.log(`  枚举   ${e}/${out.length}`)
console.log(`  变好 ${up} / 变差 ${down}`)
console.log('\n被判对的题:')
for (const x of out.filter((y) => y.okBase || y.okEnum)) {
  console.log(`  [${x.okBase ? 'B' : '-'}${x.okEnum ? 'E' : '-'}] ${String(x.q).slice(0, 58)}`)
  console.log(`      gold: ${String(x.gold).slice(0, 48)} | 枚举: ${String(x.enum).slice(0, 44)}`)
}
fs.writeFileSync('ms-enum-judged.json', JSON.stringify(out, null, 1))