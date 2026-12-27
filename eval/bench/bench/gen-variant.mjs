// 三组抽取指令对照（只换 prompt，其余全部相同）。
//
// 背景：我们把 observation 密度从 46 条/会话压到 9.6 条，结果 F1 反而从 0.38 掉到 0.256。
// 结论是"限条数"方向错了——该改的是**抽取指令对'什么值得记'的定义**。
//
// 三个变体：
//   compact  当前用的紧凑版（无 few-shot）
//   official LoCoMo 官方 prompt 逐字 + 它的 few-shot 示例
//   mem0     mem0 风格：上下文完整、15-80 词、按主题合并、反向门限
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DATA = path.join(import.meta.dirname, 'data/locomo10.json')
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 3)
const VARIANT = process.env.VARIANT ?? 'compact'
const SAMPLES = (process.env.SAMPLES ?? process.env.SAMPLE ?? 'conv-26').split(',').map((s) => s.trim()).filter(Boolean)
// OUT 可指定产物文件名（默认 obs-<variant>.json）；--dry 只解析参数、不调模型。
const OUT = process.env.OUT ?? `obs-${VARIANT}.json`
const DRY = process.argv.includes('--dry')
// 单次请求的硬超时：这个网关偶发不返回的挂起连接，没有超时会把 worker 永久卡死。
const TIMEOUT_MS = Number(process.env.TIMEOUT_MS ?? 120000)
const RESUME = process.env.RESUME === '1'

const KEY = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const OUT_SHAPE = 'Output ONLY JSON of the shape {"<speaker>": [["<fact>", "<dialogue id>"], ...]}.'

const PROMPTS = {
  // A：当前实现（紧凑、无 few-shot、强调"别漏信息"）
  compact: {
    system: `Write a concise list of all OBSERVATIONS about each speaker that can be gathered from the CONVERSATION. Each dialog has a dialogue id in square brackets; every observation must cite the dialogue id it came from. Observations must be objective factual statements about the speaker (a database about them), not remarks about the conversation dynamics. Do not leave out information. ${OUT_SHAPE}`,
    example: null,
  },

  // B：LoCoMo 官方逐字（含它的 few-shot）
  official: {
    system: `Write a concise and short list of all possible OBSERVATIONS about each speaker that can be gathered from the CONVERSATION. Each dialog in the conversation contains a dialogue id within square brackets. Each observation should contain a piece of information about the speaker, and also include the dialog id of the dialogs from which the information is taken. The OBSERVATIONS should be objective factual information about the speaker that can be used as a database about them. Avoid abstract observations about the dynamics between the two speakers such as 'speaker is supportive', 'speaker appreciates' etc. Do not leave out any information from the CONVERSATION. Important: Escape all double-quote characters within string output with backslash.`,
    example: {
      input: `CONVERSATION: 1:56 pm on 8 May, 2023
[D1:1] Daniel Parker said, "I just started a new job where I'm learning to code."
[D1:2] Michelle Mateo said, "That's great! I started my Masters in Psychology on 20th January, 2020."
[D1:3] Daniel Parker said, "I also go on a daily morning jog to stay energized."`,
      output: `{"Daniel Parker": [["Daniel started a new job where he is learning how to code.", "D1:1"], ["Daniel goes on a daily morning jog to stay energized.", "D1:3"]], "Michelle Mateo": [["Michelle started her Masters in Psychology on 20th January, 2020.", "D1:2"]]}`,
    },
  },

  // C：mem0 风格（上下文完整、按主题合并、反向门限）
  mem0: {
    system: [
      'Extract OBSERVATIONS about each speaker from the CONVERSATION.',
      '',
      'Each observation must be:',
      '- **Contextually rich, not atomic**: capture the fact AND the surrounding context in one self-contained statement.',
      '  Bad: "User has a dog" | Good: "Caroline has a dog named Poppy and their morning walks are the highlight of her day"',
      '- **15-80 words**, 1-2 sentences. When a speaker piles details onto one topic, MERGE them into one focused observation',
      '  instead of scattering fragments — but never drop a proper noun, date, number, or specific detail.',
      '- **Self-contained**: replace pronouns with names; never write "she/he/they" without naming who.',
      '- **Temporally grounded**: preserve exact dates and durations. Convert relative times ("yesterday", "last week")',
      '  into absolute dates using the date given at the top of the conversation.',
      '- **Tied to a dialogue id**: every observation cites the [D<session>:<turn>] it came from.',
      '',
      'Extract every distinct topic the speakers talk about — career, relationships, plans, hobbies, opinions,',
      'health, purchases, trips, books, and events. Do NOT extract: greetings, filler, vague acknowledgements,',
      'or remarks about the conversation itself ("that sounds great").',
      '',
      'When in doubt about a trivial exchange, do not extract it. When a statement contains a concrete specific',
      '(name, place, date, number, title), always extract it.',
      '',
      OUT_SHAPE,
    ].join('\n'),
    example: null,
  },
}


// ── 变体 agg：跨轮聚合 ────────────────────────────────────────────
// 动机：我们实测 98.4% 的 observation 只引用 1 个对话轮。
// 官方 prompt 的自然语言写的是 "dialogs" 复数，但唯一那个 few-shot 的 16 条全是单 id——
// 模型锚定的是示例格式，不是形容词。这里把 schema 与示例一起改。
PROMPTS.agg = {
  system: [
    'Extract OBSERVATIONS about each speaker from the CONVERSATION.',
    '',
    'Each observation must be:',
    '- Contextually rich, not atomic: capture the fact AND its surrounding context.',
    '- 15-80 words. Never drop a proper noun, date, number, or specific detail.',
    '- Self-contained: replace pronouns with names.',
    '- Temporally grounded: convert relative times into absolute dates using the session date.',
    '- **Aggregated across turns when possible**: if several dialogue turns report facts about',
    '  the same topic for the same speaker (e.g. a list of hobbies, a sequence of jobs,',
    '  several symptoms of the same illness), MERGE them into ONE observation that cites',
    '  ALL those dialogue ids in a JSON array.',
    '',
    'Output ONLY JSON: {"<speaker>": [["<fact>", ["<dia_id>", "<dia_id>", ...]], ...]}',
    'Every observation MUST cite at least one dialogue id, and MUST cite every dialogue id',
    'whose content it merged.',
  ].join('\n'),
  // 多来源 few-shot：两个例子都示范"合并 + 引用多个 id"
  example: {
    input: `CONVERSATION: 1:56 pm on 8 May, 2023
[D1:1] Daniel Parker said, "I started learning Python last month."
[D1:2] Michelle Mateo said, "I run 5k every morning."
[D1:3] Daniel Parker said, "I also picked up Rust, mostly for systems work."
[D1:4] Michelle Mateo said, "And I swim on weekends."`,
    output: `{"Daniel Parker": [["Daniel started learning Python a month before 8 May 2023 and also picked up Rust, mainly for systems work.", ["D1:1", "D1:3"]]], "Michelle Mateo": [["Michelle runs 5k every morning and swims on weekends.", ["D1:2", "D1:4"]]]}`,
  },
  aggregate: true,
}

const conf = PROMPTS[VARIANT]
if (!conf) throw new Error(`未知 VARIANT: ${VARIANT}`)

const raw = JSON.parse(fs.readFileSync(DATA, 'utf8')).filter((c) => SAMPLES.includes(c.sample_id))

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

async function callOnce(input) {
  const messages = [{ role: 'system', content: conf.system }]
  if (conf.example) {
    messages.push({ role: 'user', content: conf.example.input })
    messages.push({ role: 'assistant', content: conf.example.output })
  }
  messages.push({ role: 'user', content: input })
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: 8192, temperature: 0 }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  return (j.choices?.[0]?.message?.content ?? '').trim()
}

function parse(text) {
  const s = text.replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim()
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
        // dia 可以是字符串或数组（多来源）。统一成逗号分隔字符串，便于统计与落库。
        const dias = Array.isArray(dia) ? dia.filter(Boolean).map(String) : [String(dia)]
        out.push({ speaker, fact: fact.trim(), dia: dias.join(','), diaCount: dias.length })
      }
    }
    return out
  } catch { return null }
}

let tasks = []
for (const conv of raw) for (const s of sessionsOf(conv)) tasks.push({ sampleId: conv.sample_id, ...s })
const totalSessions = tasks.length
console.log(`变体 ${VARIANT}：${tasks.length} 个 session（samples: ${SAMPLES.join(',')}）`)

const outFile = path.join(import.meta.dirname, OUT)
if (DRY) {
  const perSample = {}
  for (const t of tasks) perSample[t.sampleId] = (perSample[t.sampleId] ?? 0) + 1
  console.log(JSON.stringify({ dry: true, variant: VARIANT, model: MODEL, conc: CONC, sessions: tasks.length, perSample, out: OUT }, null, 2))
  process.exit(0)
}

const results = []
const failedSessions = []
let done = 0, failed = 0
const t0 = Date.now()

// 续跑：读回已有产物，只补没跑过的 session（失败过的会重试）。
if (RESUME && fs.existsSync(outFile)) {
  try {
    const prev = JSON.parse(fs.readFileSync(outFile, 'utf8'))
    if (prev?.variant === VARIANT && Array.isArray(prev.observations)) {
      results.push(...prev.observations)
      for (const f of prev.failedSessions ?? []) failedSessions.push(f)
      done = results.length
      failed = failedSessions.length
      const seen = new Set(results.map((r) => `${r.sampleId}|${r.session}`))
      const before = tasks.length
      tasks = tasks.filter((t) => !seen.has(`${t.sampleId}|${t.session}`))
      console.log(`续跑：已有 ${done} 个 session，跳过 ${before - tasks.length} 个，剩余 ${tasks.length} 个`)
    }
  } catch (e) { console.error(`续跑读取失败（忽略）：${e.message}`) }
}
console.log(`待跑 ${tasks.length} 个 session`)
let avgMs = 0, calls = 0

// 长任务（272 个 session）随时可能被打断，定期落盘，避免整轮白跑。
function snapshot(final = false) {
  const total = results.reduce((n, r) => n + r.observations.length, 0)
  const payload = {
    variant: VARIANT, model: MODEL,
    sessions: results.length, sessionsTotal: totalSessions, failed, failedSessions,
    observations: results,
    ...(final ? {} : { partial: true }),
  }
  fs.writeFileSync(`${outFile}.tmp`, JSON.stringify(payload, null, 0))
  fs.renameSync(`${outFile}.tmp`, outFile)
  return total
}

async function worker(offset) {
  for (let i = offset; i < tasks.length; i += CONC) {
    const t = tasks[i]
    const t1 = Date.now()
    let text = null
    for (let attempt = 0; attempt < 4; attempt++) {
      try { text = await callOnce(t.input); break } catch { await new Promise((r) => setTimeout(r, 1000)) }
    }
    const dt = Date.now() - t1
    avgMs = (avgMs * calls + dt) / (calls + 1); calls++
    const obs = text ? parse(text) : null
    if (obs?.length) { results.push({ sampleId: t.sampleId, session: t.session, when: t.when, observations: obs }); done++ }
    else { failed++; failedSessions.push({ sampleId: t.sampleId, session: t.session, turns: t.input.split('\n').length - 1, chars: t.input.length, reason: text ? 'parse-failed' : 'http-failed' }); console.error(`  ✗ ${t.sampleId}/${t.session} (${text ? 'parse' : 'http'}, ${t.input.length} chars, ${(dt / 1000).toFixed(0)}s)`)
      // 失败样本留原始输出的头尾，便于事后判断是"截断"还是"格式错误"。
      if (text) {
        try {
          fs.appendFileSync(path.join(import.meta.dirname, `${OUT}.failed-raw.jsonl`),
            JSON.stringify({ sampleId: t.sampleId, session: t.session, inputChars: t.input.length, outChars: text.length, head: text.slice(0, 300), tail: text.slice(-300) }) + '\n')
        } catch {}
      }
    }
    if ((done + failed) % 10 === 0) { console.error(`  ${done + failed}/${totalSessions}  avg ${(avgMs / 1000).toFixed(1)}s/session`); snapshot() }
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, tasks.length) }, (_, i) => worker(i)))

const total = snapshot(true)
console.log(JSON.stringify({
  variant: VARIANT, sessions: results.length, sessionsTotal: totalSessions, failed,
  observations: total, perSession: +(total / Math.max(1, results.length)).toFixed(1),
  avgChars: +(results.flatMap((r) => r.observations).reduce((n, o) => n + o.fact.length, 0) / Math.max(1, total)).toFixed(0),
  sec: +((Date.now() - t0) / 1000).toFixed(1), out: outFile, failedSessions,
}, null, 2))