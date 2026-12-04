// 单条诊断：看 observation 抽取的失败原因（截断？拒答？格式？）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const raw = JSON.parse(fs.readFileSync(new URL('./data/locomo10.json', import.meta.url), 'utf8'))
const conv = raw.find((c) => c.sample_id === (process.env.SAMPLE ?? 'conv-26'))
const key = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'

const which = process.env.SESSION ?? 'session_1'
const turns = conv.conversation[which]
const when = conv.conversation[`${which}_date_time`]
const lines = turns.filter((t) => t.dia_id && t.text)
  .map((t) => `[${t.dia_id}] ${t.speaker ?? ''} said, "${String(t.text).replace(/"/g, '\\"')}"`)
const input = `CONVERSATION: ${when}\n${lines.join('\n')}`

console.log('turns:', lines.length, '| input chars:', input.length)

const r = await fetch(`${BASE}/chat/completions`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({
    model: process.env.MODEL ?? 'deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: 'Write a concise list of OBSERVATIONS about each speaker, as JSON: {"<speaker>": [["<fact>","<dialogue id>"]]}. Output ONLY JSON.' },
      { role: 'user', content: input },
    ],
    max_tokens: Number(process.env.MAXTOK ?? 4096),
    temperature: 0,
  }),
})
const j = await r.json()
const m = j.choices?.[0]?.message ?? {}
console.log('status', r.status, '| finish', j.choices?.[0]?.finish_reason,
  '| content len', (m.content ?? '').length, '| reasoning len', (m.reasoning_content ?? '').length)
console.log('usage', JSON.stringify(j.usage))
console.log('head:', String(m.content ?? '').slice(0, 200))