// full-context 基线：把**整段对话**（所有 session）塞进 prompt，不检索、不记忆。
//
// 为什么要这个数：
//   我们一直在和"头部 90+"比，但那是 LLM-judge；同批答案换指标能差 63 分。
//   真正该比的是"用同一个 reader，把全文塞进去能拿多少"——那是记忆系统要打败的对手。
//   文献里 Mem0 论文的 full-context 72.90 > Mem0 66.88，MIRIX 的 87.52 > 85.38：
//   在 26k token 就塞得下的数据集上，**记忆系统常常不如直接把全文给它**。
//
// 用法：
//   N=400 node fullctx.mjs              # 分层抽样 400 题
//   node fullctx.mjs                    # 全量 1986
//   MODE=soft node fullctx.mjs          # 用软拒答规则
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const N = Number(process.env.N ?? 0)
const CONC = Number(process.env.CONC ?? 8)
const TIMEOUT = Number(process.env.TIMEOUT ?? 120000)
const MODE = process.env.MODE ?? 'strict'
const TAG = process.env.TAG ? '-' + process.env.TAG : ''

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const RULES_STRICT = [
  'You answer questions about a long conversation.',
  'Rules:',
  '- If the question asks for a factual detail, answer using ONLY the conversation,',
  '  with exact words from it whenever possible.',
  '  If the detail is not there, reply exactly: no information available',
  '- Only when the question asks what someone WOULD LIKELY do, prefer, feel, or be interested in',
  '  (words like likely, probably, might), you MAY combine the conversation with general knowledge.',
  'Answer with a short phrase (at most 10 words). Do not explain.',
].join(' ')

const RULES_SOFT = [
  'You answer questions about a long conversation.',
  'Rules:',
  '- Answer using the conversation. Infer only what it directly supports',
  '  (e.g. a date given in one place can answer when something happened).',
  '- Only if the conversation does not mention the topic at all, reply exactly: no information available',
  '- Only when the question asks what someone WOULD LIKELY do, prefer, feel, or be interested in',
  '  (words like likely, probably, might), you MAY combine the conversation with general knowledge.',
  'Answer with a short phrase (at most 10 words). Do not explain.',
].join(' ')

const SYSTEM = MODE === 'soft' ? RULES_SOFT : RULES_STRICT

// ---- 装配每个会话的全文 ----
const data = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))

function buildContext(conv) {
  const parts = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    parts.push(`=== ${k}${when ? ` (${when})` : ''} ===`)
    for (const t of conv.conversation[k]) {
      if (!t?.text) continue
      parts.push(`${t.speaker ?? ''}: ${String(t.text)}`)
    }
  }
  return parts.join('\n')
}

const contexts = new Map()
for (const conv of data) contexts.set(conv.sample_id, buildContext(conv))

// ---- 题 ----
const recs = []
for (const conv of data) {
  for (const qa of conv.qa) {
    recs.push({
      question: qa.question,
      answer: qa.answer ?? qa.adversarial_answer ?? '',
      category: Number(qa.category),
      evidence: qa.evidence ?? [],
      sample_id: conv.sample_id,
      prediction_context: qa.evidence ?? [],
    })
  }
}

function sample(list, n) {
  if (!n || n >= list.length) return list
  const byCat = new Map()
  for (const r of list) {
    if (!byCat.has(r.category)) byCat.set(r.category, [])
    byCat.get(r.category).push(r)
  }
  const out = []
  for (const [, l] of byCat) out.push(...l.slice(0, Math.max(1, Math.round((n * l.length) / list.length))))
  return out.slice(0, n)
}

const use = sample(recs, N)
const ctxLen = [...contexts.values()].reduce((a, b) => a + b.length, 0) / contexts.size
console.log(`full-context 基线：${use.length} 题，平均上下文 ${(ctxLen / 1024).toFixed(1)}KB（≈${Math.round(ctxLen / 3.2)} token），MODE=${MODE}`)

async function ask(rec) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Conversation:\n${contexts.get(rec.sample_id)}\n\nQuestion: ${rec.question}\nAnswer:` },
        ],
        max_tokens: 320,
        temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    return (j.choices?.[0]?.message?.content ?? '').trim()
  } finally {
    clearTimeout(timer)
  }
}

const out = []
let done = 0, failed = 0
const t0 = Date.now()

async function worker(offset) {
  for (let i = offset; i < use.length; i += CONC) {
    const rec = use[i]
    let text = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try { text = await ask(rec); break } catch { await new Promise((r) => setTimeout(r, 1500)) }
    }
    if (text === null) { failed++; continue }
    // 答案抽取：取最后一行（full-context 下模型偶尔会先复述）
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean)
    out.push({ ...rec, prediction: (lines[lines.length - 1] ?? '').slice(0, 200) })
    done++
    if ((done + failed) % 100 === 0) console.error(`  ${done + failed}/${use.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, use.length) }, (_, i) => worker(i)))

const file = path.join(import.meta.dirname, `preds.fullctx${TAG}.json`)
fs.writeFileSync(file, JSON.stringify(out))
console.log(JSON.stringify({
  mode: MODE, n: out.length, failed, sec: +((Date.now() - t0) / 1000).toFixed(0), out: path.basename(file),
}, null, 2))