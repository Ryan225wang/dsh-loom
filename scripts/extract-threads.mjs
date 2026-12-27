// 从会话日志里抽「线索」，写成记忆。
//
// 用法：node --experimental-sqlite extract-threads.mjs <session.jsonl.zstd> [...]
//      DRY=1 只打印不写库
//
// 为什么单独一个脚本而不是塞进 sweep：
//   线索是"过程"，和 sweep 的"教训/事实"是两种单元；
//   分开跑可以先验证单元质量，再决定要不要接到增量捕获里。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const WINDOW = Number(process.env.WINDOW ?? 40)
const CONC = Number(process.env.CONC ?? 2)
const DRY = process.env.DRY === '1'

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { THREAD_PROMPT, parseThreads, threadRow } = await import(`${SRC}/../offline/threads.js`)
const { openDb } = await import(`${SRC}/store/db.js`)
const { writeMemory } = await import(`${SRC}/lifecycle/write.js`)
const repo = await import(`${SRC}/store/repo.js`)

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function decompress(file) {
  const buf = fs.readFileSync(file)
  const idx = []
  let i = 0
  while ((i = buf.indexOf(MAGIC, i)) !== -1) { idx.push(i); i += 4 }
  idx.push(buf.length)
  const parts = []
  for (let k = 0; k < idx.length - 1; k++) {
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(idx[k], idx[k + 1]))) } catch {}
  }
  return Buffer.concat(parts).toString('utf8')
}

function messages(raw) {
  const out = []
  for (const line of raw.split('\n')) {
    if (!line) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    let text = ''
    if (ev.type === 'user/message') text = (ev.data?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    else if (ev.type === 'assistant/message') text = (ev.data?.message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    if (text && text.trim()) out.push({ role: ev.type === 'user/message' ? '用户' : 'AI', text: text.trim() })
  }
  return out
}

async function call(system, user, maxTokens = 4000) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 120000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        // 这个网关先产 reasoning，预算必须给足否则 content 为空（本项目踩过 5 次）
        max_tokens: maxTokens, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim()
  } finally { clearTimeout(timer) }
}

const files = process.argv.slice(2)
if (!files.length) {
  console.error('用法: node --experimental-sqlite extract-threads.mjs <session.v4.jsonl.zstd> [...]')
  process.exit(1)
}

const db = openDb(process.env.HOME + '/.dsh/memory/loom.db')
const all = []
for (const f of files) {
  const raw = decompress(f)
  const msgs = messages(raw)
  if (msgs.length < 6) continue
  const sid = path.basename(path.dirname(f))
  for (let i = 0; i < msgs.length; i += WINDOW) {
    all.push({ sid, slice: msgs.slice(i, i + WINDOW) })
  }
}
console.log(`窗口 ${all.length} 个（来自 ${files.length} 个会话）`)

const threads = []
let done = 0
async function worker(off) {
  for (let i = off; i < all.length; i += CONC) {
    const { sid, slice } = all[i]
    const text = slice.map((m) => `【${m.role}】${m.text.slice(0, 1200)}`).join('\n\n')
    let got = []
    for (let a = 0; a < 3; a++) {
      try {
        const reply = await call(THREAD_PROMPT, text.slice(0, 24000))
        got = parseThreads(reply)
        break
      } catch { await new Promise((r) => setTimeout(r, 700)) }
    }
    for (const t of got) threads.push({ ...t, sessionId: sid })
    done++
    if (done % 5 === 0) console.error(`  ${done}/${all.length}，累计 ${threads.length} 条线索`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, all.length) }, (_, i) => worker(i)))

// 同名线索合并（同一件事被切到多个窗口）
const merged = new Map()
for (const t of threads) {
  const key = t.title.replace(/\s+/g, '')
  const hit = merged.get(key)
  if (!hit) { merged.set(key, t); continue }
  hit.nodes = [...hit.nodes, ...t.nodes].slice(0, 8)
  if (t.t_start && (!hit.t_start || t.t_start < hit.t_start)) hit.t_start = t.t_start
  if (t.t_end && (!hit.t_end || t.t_end > hit.t_end)) hit.t_end = t.t_end
  if (t.outcome) hit.outcome = t.outcome
}
const list = [...merged.values()]
console.log(`\n线索 ${list.length} 条（合并前 ${threads.length}）`)
for (const t of list) {
  console.log(`\n[${t.status}] ${t.title}  (${t.nodes.length} 步)`)
  console.log(`   目标: ${t.goal}`)
  for (const n of t.nodes) console.log(`   · [${n.kind}] ${n.gist}`)
  if (t.outcome) console.log(`   结论: ${t.outcome}`)
}

if (DRY) { db.close(); process.exit(0) }

let created = 0, merged2 = 0
for (const t of list) {
  const row = threadRow(t, { sessionId: t.sessionId })
  const out = await writeMemory(
    { db, repo, now: Date.now(), scope: 'global', sessionId: null, probe: async () => [] },
    row,
  )
  if (out.action === 'create') created++
  else merged2++
}
console.log(`\n写入线索：新建 ${created}，归并 ${merged2}`)
db.close()