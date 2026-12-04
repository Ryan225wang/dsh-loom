// LongMemEval 官方口径的 judge（按题型分别判 yes/no）。
//
// 官方 evaluate_qa.py 用 gpt-4o 逐题二分类。我们这里用同一个网关跑的模型当 judge，
// **数字不能和公开榜直接比**（judge 不同），只用于我们自己的版本间对比。
//
// 关键规则（照官方）：
//   · 每类题一个 prompt，输出 yes/no
//   · abstention（question_id 以 _abs 结尾）：模型说"没提过/无法回答"才算对
//   · knowledge-update：**只要出现更新后的答案就算对，旧值同时出现不扣分**
//     → 另给一个"严格 KU"口径（出现旧值即错），因为官方口径区分不了"覆盖"和"两个都留着"
import fs from 'node:fs'
import { startRun } from '../usage.mjs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.JUDGE ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
// 多数投票：同一题判 N 次取多数。
// 实测同一份预测判三次得到 53.3 / 63.3 / 60.0（n=30）——判分噪声 ±10pp，
// 单票结论会把噪声当成机制差异。
const VOTES = Math.max(1, Number(process.env.VOTES ?? 3))   // 默认 3 票多数
const TIMEOUT = Number(process.env.TIMEOUT ?? 60000)
const FILE = process.env.PREDS ?? 'preds.oracle-deepseek-v4.1-flash.json'

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const COMMON = 'I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no.'

const PROMPT = {
  'single-session-user': COMMON,
  'single-session-assistant': COMMON,
  'single-session-preference': 'I will give you a question, a "correct answer" that describes the user preference, and a response. Answer yes if the response reflects the same user preference (it does not need exact wording). Otherwise answer no.',
  'multi-session': COMMON,
  'temporal-reasoning': COMMON,
  'knowledge-update': COMMON,
}

// 严格 KU 口径：官方只看"是否包含更新后的答案"，旧值同时出现也算对。
// 这区分不了"覆盖"和"两个都留着"，所以另开一个严格模式。
const KU_STRICT = 'I will give you a question, the correct current answer, and a model response. '
  + 'Answer yes ONLY if the response states the CURRENT/updated value as the answer. '
  + 'If the response presents the outdated value as equally valid, hedges between old and new, '
  + 'or gives the old value, answer no.'

const ABS = 'I will give you a question, an answer, and a response from a model. The question may be unanswerable from the provided history. Answer yes if the response correctly states that the information is not available / not mentioned. Otherwise answer no.'

function buildPrompt(rec) {
  const strict = process.env.STRICT === '1' && rec.question_type === 'knowledge-update'
  const sys = rec.is_abs ? ABS : (strict ? KU_STRICT : (PROMPT[rec.question_type] ?? COMMON))
  return `${sys}\n\nQuestion: ${rec.question}\nCorrect Answer: ${rec.answer}\nModel Response: ${rec.prediction}\n\nIs the model response correct? Answer yes or no only.`
}

async function judgeOne(rec) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT)
  try {
    const __t0 = Date.now()
    let __ms = 0
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: buildPrompt(rec) }],
        // 必须给够：这个网关的模型先产 reasoning_content，max_tokens=10 会被推理吃光，
        // content 返回空字符串，于是 judge 永远判 no（踩过一次，全 0 分）。
        max_tokens: 400, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    __ms = Date.now() - __t0
    globalThis.__usageHook?.(j.usage, { model: MODEL, ms: __ms })
    const msg = j.choices?.[0]?.message ?? {}
    // content 为空时回落到 reasoning_content（模型只在推理里写了结论）
    const text = String(msg.content || msg.reasoning_content || '').toLowerCase()
    // 取最后一次出现的 yes/no，避免推理里的 "answer yes if..." 被误判
    const tail = text.slice(-200)
    const noAt = tail.lastIndexOf('no')
    const yesAt = tail.lastIndexOf('yes')
    if (yesAt === -1) return false
    if (noAt > yesAt) return false
    return true
  } finally { clearTimeout(timer) }
}

const recs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, FILE), 'utf8'))
const results = new Array(recs.length)
const run = startRun(`judge-${VOTES}v`, { preds: FILE, n: recs.length })
globalThis.__usageHook = (u, m) => run.record(u, m)
let done = 0

async function worker(offset) {
  for (let i = offset; i < recs.length; i += CONC) {
    const rec = recs[i]
    let yes = 0, ok = false
    for (let v = 0; v < VOTES; v++) {
      for (let a = 0; a < 2; a++) {
        try { if (await judgeOne(rec)) yes++; ok = true; break } catch { await new Promise((r) => setTimeout(r, 500)) }
      }
    }
    results[i] = ok ? (yes * 2 > VOTES) : false
    done++
    if (done % 50 === 0) console.error(`  judged ${done}/${recs.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, recs.length) }, (_, i) => worker(i)))

// ---- 汇总：按题型 + abstention 单独分桶（官方不分桶，必须自己切）----
const byType = new Map()
let absOk = 0, absN = 0, nonAbsOk = 0, nonAbsN = 0
for (let i = 0; i < recs.length; i++) {
  const rec = recs[i]
  const ok = results[i] === true
  const key = rec.is_abs ? 'abstention' : rec.question_type
  if (!byType.has(key)) byType.set(key, { n: 0, ok: 0 })
  const b = byType.get(key)
  b.n++
  if (ok) b.ok++
  if (rec.is_abs) { absN++; if (ok) absOk++ } else { nonAbsN++; if (ok) nonAbsOk++ }
}

const pct = (a, b) => (b ? (100 * a / b) : 0)
const report = {
  judge: MODEL,
  votes: VOTES,
  preds: FILE,
  n: recs.length,
  overall: +pct(results.filter((x) => x === true).length, recs.length).toFixed(2),
  nonAbstention: +pct(nonAbsOk, nonAbsN).toFixed(2),
  abstention: +pct(absOk, absN).toFixed(2),
  byType: Object.fromEntries([...byType.entries()].map(([k, v]) => [k, `${v.ok}/${v.n} = ${pct(v.ok, v.n).toFixed(1)}%`])),
}
report.usage = await run.finish({ model: MODEL, votes: VOTES, n: recs.length })
console.log(JSON.stringify(report, null, 2))
fs.writeFileSync(path.join(import.meta.dirname, `score.oracle-${MODEL}.json`), JSON.stringify({ ...report, results }, null, 0))