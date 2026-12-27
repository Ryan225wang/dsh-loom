// 多会话（计数类）改进实验：基线 vs 枚举后计数。
//
// 诊断：这类失败几乎全是"数少了"——证据分散在 3-4 个会话，我们只捞到一部分。
// 假设：让模型先**逐条枚举**找到的所有相关条目，再数，能减少漏数。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 4)
const N = Number(process.env.N ?? 0)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const data = JSON.parse(fs.readFileSync('ms-subset.json', 'utf8'))
const list = N ? data.slice(0, N) : data
console.log(`多会话题 ${list.length} 道`)

const BASE_RULES = [
  'You answer questions about a user, using their past conversation history.',
  'Rules:',
  '- Use the profile for preferences; use the history for specifics.',
  '- Answer in one short sentence.',
].join('\n')

const ENUM_RULES = [
  'You answer questions about a user, using their past conversation history.',
  'Some questions need you to COUNT or AGGREGATE things that are mentioned in several places.',
  '',
  'Procedure:',
  '1. Scan the whole history and list EVERY item that matches the question, one per line, with the session it came from.',
  '2. Then count them.',
  'Rules:',
  '- Do not stop at the first few. Keep scanning the entire history.',
  '- If an item appears twice under different wording, count it once.',
  '- Output format:',
  '  ITEMS:',
  '  - <item> (session N)',
  '  ...',
  '  ANSWER: <the number or the aggregate>',
].join('\n')

function renderSession(rec, idx, cap = 2400) {
  const msgs = (rec.haystack_sessions ?? [])[idx] ?? []
  const when = String((rec.haystack_dates ?? [])[idx] ?? '').trim()
  let body = `${when ? `[${when}] ` : ''}session${idx + 1}\n`
  for (const m of msgs) {
    const line = `${m.role ?? '?'}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}\n`
    if (body.length + line.length > cap) break
    body += line
  }
  return body
}

async function ask(system, ctx, q) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 120000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: system }, { role: 'user', content: `History:\n${ctx}\n\nQuestion: ${q}\nAnswer:` }],
        max_tokens: 2000, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    let a = String(m.content || m.reasoning_content || '').trim()
    const ans = a.match(/ANSWER:\s*(.+)/i)
    if (ans) a = ans[1].trim()
    return a.split('\n').filter(Boolean).pop() ?? ''
  } finally { clearTimeout(timer) }
}

// 计数类问题的判分：抽出数字比较（这类 gold 多是数字或"信息不足"）
const NUM = /(\d+(?:\.\d+)?)/
const notEnough = /not enough|no information|did not mention|not mentioned/i

const out = []
async function worker(off) {
  for (let i = off; i < list.length; i += CONC) {
    const rec = list[i]
    // 用 top-9 会话，与产品口径接近
    const n = Math.min(9, (rec.haystack_sessions ?? []).length)
    const ctx = Array.from({ length: n }, (_, k) => renderSession(rec, k)).join('\n\n')
    const rec2 = { base: '', enum: '' }
    for (const [arm, sys] of [['base', BASE_RULES], ['enum', ENUM_RULES]]) {
      let a = ''
      for (let t = 0; t < 2; t++) {
        try { a = await ask(sys, ctx, rec.question); break } catch { await new Promise((z) => setTimeout(z, 800)) }
      }
      rec2[arm] = a
    }
    const gold = String(rec.answer ?? '')
    const gn = NUM.exec(gold)?.[1] ?? null
    const bn = NUM.exec(rec2.base)?.[1] ?? null
    const en = NUM.exec(rec2.enum)?.[1] ?? null
    out.push({
      q: rec.question,
      gold,
      base: rec2.base,
      enum: rec2.enum,
      okBase: gn ? bn === gn : (notEnough.test(gold) ? notEnough.test(rec2.base) : false),
      okEnum: gn ? en === gn : (notEnough.test(gold) ? notEnough.test(rec2.enum) : false),
      goldNum: gn, baseNum: bn, enumNum: en,
    })
    if (out.length % 5 === 0) console.error(`  ${out.length}/${list.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, list.length) }, (_, i) => worker(i)))

const b = out.filter((x) => x.okBase).length
const e = out.filter((x) => x.okEnum).length
const up = out.filter((x) => x.okEnum && !x.okBase).length
const down = out.filter((x) => !x.okEnum && x.okBase).length
console.log(`\n计数类判分（抽数字比对）:`)
console.log(`  基线   ${b}/${out.length}`)
console.log(`  枚举   ${e}/${out.length}`)
console.log(`  变好 ${up} / 变差 ${down}`)
console.log('\n样例:')
for (const x of out.slice(0, 6)) {
  console.log(`  Q: ${String(x.q).slice(0, 66)}`)
  console.log(`     gold(${x.goldNum}): ${String(x.gold).slice(0, 44)}`)
  console.log(`     基线(${x.baseNum}${x.okBase ? '✓' : ''}): ${String(x.base).slice(0, 50)}`)
  console.log(`     枚举(${x.enumNum}${x.okEnum ? '✓' : ''}): ${String(x.enum).slice(0, 50)}`)
}
fs.writeFileSync('ms-enum-result.json', JSON.stringify(out, null, 1))