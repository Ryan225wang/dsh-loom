// P1 原型：按 LoCoMo 官方做法把每个 session 抽成 observations。
//
// prompt 逐字取自 snap-research/locomo `generative_agents/memory_utils.py:22-24`：
// 一次调用吃**一整个 session**，输出 {speaker: [[fact, dia_id], ...]}。
//
// 用法：node gen-observations.mjs   → observations.json
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DATA = path.join(import.meta.dirname, 'data/locomo10.json')
const OUT = path.join(import.meta.dirname, process.env.OUT ?? 'observations.json')
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 6)
const CAP = Number(process.env.CAP ?? 0)   // >0 时限制每会话条数

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

// 官方原文（未改动）
const PROMPT = `Write a concise list of all OBSERVATIONS about each speaker that can be gathered from the CONVERSATION. Each dialog has a dialogue id in square brackets; every observation must cite the dialogue id it came from. Observations must be objective factual statements about the speaker (a database about them), not remarks about the conversation dynamics. Do not leave out information. Output ONLY JSON of the shape {"<speaker>": [["<fact>", "<dialogue id>"], ...]}.`

// 官方 few-shot 的结构（节选，保证输出格式对齐）


const SAMPLES = (process.env.SAMPLES ?? process.env.SAMPLE ?? '').split(',').map((x) => x.trim()).filter(Boolean)
const rawAll = JSON.parse(fs.readFileSync(DATA, 'utf8'))
const raw = SAMPLES.length ? rawAll.filter((c) => SAMPLES.includes(c.sample_id)) : rawAll

function sessionsOf(conv) {
  const out = []
  for (const [key, value] of Object.entries(conv.conversation)) {
    if (!/^session_\d+$/.test(key) || !Array.isArray(value)) continue
    const when = String(conv.conversation[`${key}_date_time`] ?? '').trim()
    const lines = value
      .filter((t) => t?.dia_id && t?.text)
      .map((t) => `[${t.dia_id}] ${t.speaker ?? ''} said, "${String(t.text).replace(/"/g, '\\"')}"`)
    if (!lines.length) continue
    out.push({ session: key, when, input: `CONVERSATION: ${when}\n${lines.join('\n')}` })
  }
  return out
}

async function callOnce(input, signal) {
  const body = {
    model: MODEL,
    messages: [
      { role: 'system', content: CAP > 0 ? PROMPT + ` Emit at most ${CAP} observations for this whole session, choosing the most durable facts about the speakers; merge related details into one observation instead of splitting them.` : PROMPT },
      { role: 'user', content: input },
    ],
    max_tokens: 8192,
    temperature: 0,
  }
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal,
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  return (j.choices?.[0]?.message?.content ?? '').trim()
}

function parse(text) {
  const s = text.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim()
  const m = s.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const j = JSON.parse(m[0])
    const out = []
    for (const [speaker, list] of Object.entries(j)) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (!Array.isArray(item) || item.length < 2) continue
        const [fact, dia] = item
        if (typeof fact !== 'string' || !fact.trim()) continue
        out.push({ speaker, fact: fact.trim(), dia: String(dia) })
      }
    }
    return out
  } catch { return null }
}

// 展开成任务
const tasks = []
for (const conv of raw) {
  for (const s of sessionsOf(conv)) tasks.push({ sampleId: conv.sample_id, ...s })
}
console.error(`sessions: ${tasks.length}`)

const results = []
let done = 0, failed = 0
const t0 = Date.now()

async function worker(offset) {
  for (let i = offset; i < tasks.length; i += CONC) {
    const t = tasks[i]
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 120000)
    try {
      let text
      for (let attempt = 0; attempt < 4; attempt++) {
        try { text = await callOnce(t.input, ac.signal); break } catch (e) { if (attempt === 3) throw e; await new Promise((r) => setTimeout(r, 1500 * (attempt + 1))) }
      }
      const obs = parse(text)
      if (!obs?.length) throw new Error('parse-empty')
      results.push({ sampleId: t.sampleId, session: t.session, when: t.when, observations: obs })
      done++
    } catch (e) {
      failed++
      console.error(`  ✗ ${t.sampleId}/${t.session}: ${String(e.message).slice(0, 60)}`)
    } finally {
      clearTimeout(timer)
    }
    if ((done + failed) % 25 === 0) console.error(`  ${done + failed}/${tasks.length}  failed=${failed}`)
  }
}

await Promise.all(Array.from({ length: Math.min(CONC, tasks.length) }, (_, i) => worker(i)))

const total = results.reduce((n, r) => n + r.observations.length, 0)
fs.writeFileSync(OUT, JSON.stringify({ model: MODEL, sessions: results.length, observations: results }, null, 0))
console.log(JSON.stringify({
  model: MODEL, sessions: results.length, failed,
  observations: total, perSession: +(total / Math.max(1, results.length)).toFixed(1),
  sec: +((Date.now() - t0) / 1000).toFixed(1), out: OUT,
}, null, 2))