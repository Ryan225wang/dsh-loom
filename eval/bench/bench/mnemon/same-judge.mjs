// 同一判官 + 同一 prompt + 同一批题：Mnemon 的答案 vs 我们的答案。
//
// 为什么必须这样做：两家的"分数"不可比——
//   Mnemon 91.7% 是 LLM 判分准确率（LoCoMo 宽松判分 prompt），
//   我们 0.5603 是官方 token-F1。
// 这里用**他们的 prompt** 同时判两家的答案，得到可比的口径。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
const N = Number(process.env.N ?? 400)
const VOTES = Number(process.env.VOTES ?? 3)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const ours = JSON.parse(fs.readFileSync('../preds.w-SES2.reader-deepseek-v4.1-flash-eval.json', 'utf8'))
const mn = JSON.parse(fs.readFileSync('./preds.mnemon-final-mini.json', 'utf8'))

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
const ourByQ = new Map(ours.map((r) => [norm(r.question), r]))
let pairs = []
for (const m of mn) {
  const o = ourByQ.get(norm(m.question))
  if (o) pairs.push({ q: m.question, gold: m.answer, mn: m.prediction, ours: o.prediction, cat: m.category })
}
console.log(`可配对的题：${pairs.length}（Mnemon ${mn.length} / 我们 ${ours.length}）`)

// 固定抽样（可复现：按题面排序后等距取 N）
pairs = pairs.sort((a, b) => a.q.localeCompare(b.q))
if (N && pairs.length > N) {
  const step = pairs.length / N
  pairs = Array.from({ length: N }, (_, i) => pairs[Math.floor(i * step)])
}
console.log(`抽样 ${pairs.length} 题`)

// 他们的 LoCoMo 判分 prompt（逐字来自 scripts/bench/judge.ts）
const JUDGE = (q, gold, ans) => `Your task is to label an answer to a question as 'CORRECT' or 'WRONG'. You will be given (1) a question posed by one user to another user, (2) a 'gold' (ground truth) answer, and (3) a generated answer.

The point of the question is to ask about something one user should know about the other user from their earlier conversations. The gold answer is usually short. The generated answer may be much longer, but be generous: as long as it touches on the same topic as the gold answer, count it as CORRECT.

For time-related questions the gold answer is a specific date, month or year. The generated answer may be longer or use relative references ("last Tuesday", "next month"); be generous: as long as it refers to the same date or period as the gold answer, count it as CORRECT, whatever the format ("May 7th" vs "7 May").

Question: ${q}
Gold answer: ${gold}
Generated answer: ${ans}

Explain your reasoning in one short sentence, then give the label. Reply as JSON: {"reason": "...", "label": "CORRECT"} or {"reason": "...", "label": "WRONG"}.`

async function judge(q, gold, ans) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: JUDGE(q, gold, ans) }],
        max_tokens: 4000, temperature: 0,   // 必须给足：该网关先产 reasoning，1200 会只剩空 content
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    // 优先用 content；只有 content 为空时才回落到 reasoning
    const c0 = String(m.content ?? '').trim()
    const t = c0 || String(m.reasoning_content ?? '')
    const mm = t.match(/\{[\s\S]*\}/)
    if (mm) {
      try { return JSON.parse(mm[0]).label === 'CORRECT' ? 1 : 0 } catch { /* fallthrough */ }
    }
    if (/\bWRONG\b/.test(t)) return 0
    if (/\bCORRECT\b/.test(t)) return 1
    return 0
  } finally { clearTimeout(timer) }
}

const out = []
const stats = { fail: 0 }
let cur = 0
async function worker() {
  while (cur < pairs.length) {
    const i = cur++
    const p = pairs[i]
    const res = { mn: 0, ours: 0 }
    for (const arm of ['mn', 'ours']) {
      for (let v = 0; v < VOTES; v++) {
        try { res[arm] += await judge(p.q, p.gold, p[arm]) } catch (e) { stats.fail++; if (stats.fail <= 3) console.error('  judge 失败:', e.message.slice(0, 120)); await new Promise((z) => setTimeout(z, 300)) }
      }
    }
    out.push({ ...p, mnOk: res.mn * 2 > VOTES, oursOk: res.ours * 2 > VOTES })
    if (out.length % 40 === 0) console.error(`  ${out.length}/${pairs.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, pairs.length) }, worker))

const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length
const mnAcc = mean(out.map((x) => (x.mnOk ? 1 : 0)))
const ourAcc = mean(out.map((x) => (x.oursOk ? 1 : 0)))
const bothOk = out.filter((x) => x.mnOk && x.oursOk).length
const onlyMn = out.filter((x) => x.mnOk && !x.oursOk).length
const onlyUs = out.filter((x) => !x.mnOk && x.oursOk).length

console.log(`调失败 ${stats.fail} 次`)
console.log(`\n同判官（${MODEL}）× 同 prompt × ${out.length} 题 × ${VOTES} 票：`)
console.log(`  Mnemon 判分准确率   ${(100 * mnAcc).toFixed(1)}%`)
console.log(`  我们   判分准确率   ${(100 * ourAcc).toFixed(1)}%`)
console.log(`  差异                ${(100 * (ourAcc - mnAcc)).toFixed(1)}pp`)
console.log(`  都对 ${bothOk} / 只有 Mnemon ${onlyMn} / 只有我们 ${onlyUs}`)

const CAT = { 1: '多跳', 2: '时序', 3: '开放域', 4: '单跳' }
const byCat = {}
for (const x of out) {
  const c = (byCat[x.cat] ??= { n: 0, mn: 0, us: 0 })
  c.n++; if (x.mnOk) c.mn++; if (x.oursOk) c.us++
}
console.log('\n按题型:')
for (const [c, v] of Object.entries(byCat)) {
  console.log(`  ${(CAT[c] ?? c).padEnd(4)} n=${String(v.n).padStart(3)}  Mnemon ${(100 * v.mn / v.n).toFixed(0)}%  我们 ${(100 * v.us / v.n).toFixed(0)}%`)
}
fs.writeFileSync('same-judge-result.json', JSON.stringify(out, null, 1))