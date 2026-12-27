// LongMemEval D1：oracle 档（每题只给证据 session）跑 reader。
//
// 目的不是评测记忆系统，而是**先确认 reader + prompt 没问题**：
// 如果连"只给证据"都答不对，后面查检索就没有意义。
//
// 用法：
//   N=60 node run-oracle.mjs          # 先跑 60 题验证
//   node run-oracle.mjs               # 全量 500
//   MODE=soft|strict node run-oracle.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const N = Number(process.env.N ?? 0)
const CONC = Number(process.env.CONC ?? 8)
const TIMEOUT = Number(process.env.TIMEOUT ?? 90000)
const MODE = process.env.MODE ?? 'soft'
const TAG = process.env.TAG ? '-' + process.env.TAG : ''

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const RULES_SOFT = [
  'You answer questions about a user, using their past conversation history.',
  'Rules:',
  '- Answer using the history. Infer only what it directly supports',
  '  (e.g. a date given in one place can answer when something happened).',
  '- Only if the history does not mention the topic at all, reply exactly: no information available',
  '- Answer with a short phrase (at most 12 words). Do not explain.',
].join(' ')

const RULES_STRICT = [
  'You answer questions about a user, using their past conversation history.',
  'Rules:',
  '- Answer using ONLY the history, with exact words from it whenever possible.',
  '- If the detail is not there, reply exactly: no information available',
  '- Answer with a short phrase (at most 12 words). Do not explain.',
].join(' ')

const SYSTEM = MODE === 'soft' ? RULES_SOFT : RULES_STRICT

const data = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'oracle.json'), 'utf8'))

/** 把一个 session（[{role,content}]）渲染成带日期的文本。 */
function renderSession(session, date) {
  const lines = [`=== Session${date ? ` (${date})` : ''} ===`]
  for (const t of session ?? []) {
    const content = typeof t?.content === 'string' ? t.content : JSON.stringify(t?.content ?? '')
    lines.push(`${t?.role ?? '?'}: ${content}`)
  }
  return lines.join('\n')
}

function contextOf(q) {
  const dates = q.haystack_dates ?? []
  return (q.haystack_sessions ?? []).map((s, i) => renderSession(s, dates[i])).join('\n\n')
}

const recs = N ? data.slice(0, N) : data
console.log(`oracle 档：${recs.length} 题，MODE=${MODE}`)

async function ask(rec) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM },
          {
            role: 'user',
            content: `History:\n${contextOf(rec)}\n\nCurrent date: ${rec.question_date ?? ''}\nQuestion: ${rec.question}\nAnswer:`,
          },
        ],
        max_tokens: 200, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    return (j.choices?.[0]?.message?.content ?? '').trim()
  } finally { clearTimeout(timer) }
}

const out = []
let done = 0, failed = 0
const t0 = Date.now()

async function worker(offset) {
  for (let i = offset; i < recs.length; i += CONC) {
    const rec = recs[i]
    let text = null
    for (let a = 0; a < 3; a++) {
      try { text = await ask(rec); break } catch { await new Promise((r) => setTimeout(r, 1200)) }
    }
    if (text == null) { failed++; continue }
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean)
    out.push({
      question_id: rec.question_id,
      question_type: rec.question_type,
      question: rec.question,
      answer: rec.answer,
      is_abs: String(rec.question_id).endsWith('_abs'),
      prediction: (lines[lines.length - 1] ?? '').slice(0, 200),
    })
    done++
    if ((done + failed) % 50 === 0) console.error(`  ${done + failed}/${recs.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, recs.length) }, (_, i) => worker(i)))

const file = path.join(import.meta.dirname, `preds.oracle-${MODEL}${TAG}.json`)
fs.writeFileSync(file, JSON.stringify(out))
console.log(JSON.stringify({ n: out.length, failed, sec: +((Date.now() - t0) / 1000).toFixed(0), out: path.basename(file) }, null, 2))