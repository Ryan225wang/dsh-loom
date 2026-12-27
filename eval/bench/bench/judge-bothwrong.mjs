// 剩下的错题里，有多少其实是"语义对、措辞不同"被 F1 判错？
// 用 LLM 判官（3 票）核对，不靠 token 重叠。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
const N = Number(process.env.N ?? 120)
const VOTES = Number(process.env.VOTES ?? 3)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const rows = JSON.parse(fs.readFileSync('both-wrong.json', 'utf8'))
  .filter((r) => r.cat !== 5 && !r.refuseA && !r.refuseB)
const list = N ? rows.slice(0, N) : rows
console.log(`"两边都答了但都错" ${rows.length} 题，抽 ${list.length} 题用判官复核`)

const SYS = [
  'You compare a model answer with the reference answer for a question about a conversation.',
  'Decide whether the model answer conveys the SAME information as the reference, even if worded differently,',
  'in a different order, or with extra harmless detail.',
  'Rules:',
  '- Say yes if the key fact matches (same date, same person, same item, same conclusion).',
  '- Say no if the model answer misses a required part, gives a different value, or only partially covers a list.',
  '- Answer with a single word: yes or no.',
].join('\n')

async function judge(r) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 60000)
  try {
    const resp = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYS },
          { role: 'user', content: `Question: ${r.q}\nReference: ${r.gold}\nModel answer: ${r.ours}` },
        ],
        max_tokens: 300, temperature: 0,
      }),
    })
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
    const j = await resp.json()
    const m = j.choices?.[0]?.message ?? {}
    const t = String(m.content || m.reasoning_content || '').toLowerCase()
    const yes = /\byes\b/.test(t)
    const no = /\bno\b/.test(t)
    return yes && !no ? 1 : (!yes && no ? 0 : (yes ? 1 : 0))
  } finally { clearTimeout(timer) }
}

const out = []
async function worker(off) {
  for (let i = off; i < list.length; i += CONC) {
    const r = list[i]
    let yes = 0, ok = 0
    for (let v = 0; v < VOTES; v++) {
      try { yes += await judge(r); ok++ } catch { await new Promise((x) => setTimeout(x, 300)) }
    }
    const verdict = ok ? (yes * 2 > VOTES) : null
    out.push({ ...r, verdict })
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, list.length) }, (_, i) => worker(i)))

const valid = out.filter((x) => x.verdict !== null)
const semOk = valid.filter((x) => x.verdict).length
console.log(`\n判官复核（${VOTES} 票多数）:`)
console.log(`  语义正确（F1 判错了）  ${semOk} / ${valid.length} = ${(100 * semOk / valid.length).toFixed(0)}%`)
console.log(`  确实错                ${valid.length - semOk} = ${(100 * (valid.length - semOk) / valid.length).toFixed(0)}%`)

const byCat = {}
for (const x of valid) {
  byCat[x.cat] ??= { n: 0, ok: 0 }
  byCat[x.cat].n++
  if (x.verdict) byCat[x.cat].ok++
}
const CAT = { 1: '多跳', 2: '时序', 3: '开放域', 4: '单跳' }
console.log('\n按题型（被判为语义正确的比例）:')
for (const [c, v] of Object.entries(byCat)) {
  console.log(`  ${(CAT[c] ?? c).padEnd(4)} ${v.ok}/${v.n} = ${(100 * v.ok / v.n).toFixed(0)}%`)
}

console.log('\n样例（被判为语义正确）:')
for (const x of valid.filter((y) => y.verdict).slice(0, 5)) {
  console.log(`  Q: ${String(x.q).slice(0, 66)}`)
  console.log(`     gold: ${String(x.gold).slice(0, 48)}`)
  console.log(`     我们: ${String(x.ours).slice(0, 60)}`)
}

fs.writeFileSync('both-wrong-judged.json', JSON.stringify(out, null, 1))