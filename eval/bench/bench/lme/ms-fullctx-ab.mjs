// 决定性对照：多会话计数题，给"检索到的 9 个会话" vs "全部历史"。
// 如果全量历史显著更好，说明这类题的瓶颈是**覆盖**，不是推理。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 3)
const CAP = Number(process.env.CAP ?? 120000)   // 全量历史的字符上限
const N = Number(process.env.N ?? 30)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const rows = JSON.parse(fs.readFileSync('ms-subset.json', 'utf8')).slice(0, N)
// 检索臂用现成的预测（来自 run-s 的会话扩展）
const preds = JSON.parse(fs.readFileSync('preds.s-retrieve-eval.json', 'utf8'))
const predByQ = new Map(preds.map((p) => [p.question, p]))

const SYS = [
  'You answer questions about a user, using their past conversation history.',
  'Some questions need you to COUNT or AGGREGATE things mentioned in several places.',
  'Scan the whole history, list every matching item, then give the final number.',
  'Answer in one short sentence ending with the number.',
].join('\n')

function renderAll(rec) {
  const out = []
  const sessions = rec.haystack_sessions ?? []
  const dates = rec.haystack_dates ?? []
  for (let i = 0; i < sessions.length; i++) {
    const when = String(dates[i] ?? '').trim()
    let body = `${when ? `[${when}] ` : ''}session${i + 1}\n`
    for (const m of sessions[i] ?? []) {
      const line = `${m.role ?? '?'}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}\n`
      if (body.length + line.length > 2600) break
      body += line
    }
    out.push(body)
    if (out.join('\n\n').length > CAP) break
  }
  return out.join('\n\n').slice(0, CAP)
}

async function ask(ctx, q) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 180000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: SYS }, { role: 'user', content: `History:\n${ctx}\n\nQuestion: ${q}\nAnswer:` }],
        max_tokens: 1200, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim().split('\n').filter(Boolean).pop() ?? ''
  } finally { clearTimeout(timer) }
}

const out = []
async function worker(off) {
  for (let i = off; i < rows.length; i += CONC) {
    const rec = rows[i]
    const full = renderAll(rec)
    let a = ''
    for (let t = 0; t < 2; t++) {
      try { a = await ask(full, rec.question); break } catch { await new Promise((z) => setTimeout(z, 1000)) }
    }
    out.push({
      q: rec.question,
      gold: rec.answer,
      retrieved: String(predByQ.get(rec.question)?.prediction ?? ''),
      full,
      fullChars: full.length,
    })
    if (out.length % 5 === 0) console.error(`  ${out.length}/${rows.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, rows.length) }, (_, i) => worker(i)))
console.log(`\n全量历史平均 ${(out.reduce((a, x) => a + x.fullChars, 0) / out.length / 3.5).toFixed(0)} tok/题`)
fs.writeFileSync('ms-fullctx-result.json', JSON.stringify(out, null, 1))