// 合成式回答：把检索到的多条「线索」按时间排好，交给模型合成一段叙述。
//
// 为什么需要它：线索单元解决的是"点 → 线"，但用户问"讲一下 XX 的过程"时，
// 一件事往往横跨好几条线索（机柜设计 / 部署 HAOS / 监控栈 / 网络改造…）。
// 单条线索答不了"整体过程"，而把多条线索一起给正好符合我们已验证的结论：
// 连续、同主题的多个单元一起注入是有效的（会话扩展 +7.2）。
//
// 用法：node compose-threads.mjs "你的问题" [问题2 ...]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../dist/dsh-loom/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const TOP = Number(process.env.TOP ?? 12)
const KEEP = Number(process.env.KEEP ?? 8)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { apply } = await import(`${SRC}/index.js`)
const tools = new Map()
const dis = []
apply({
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: () => () => {},
  effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
}, { enabled: true, embedBackend: 'dml', autoInject: false })

/** 从正文里抽时间（渲染格式固定为 `时间：YYYY-MM-DD → YYYY-MM-DD`）。 */
function timeOf(text) {
  const m = String(text).match(/时间：(\d{4}-\d{2}-\d{2})?\s*→\s*(\d{4}-\d{2}-\d{2})?/)
  const a = m?.[1] || ''
  const b = m?.[2] || ''
  return (a || b) ? { start: a || b, end: b || a } : null
}

async function call(system, user, maxTokens = 2000) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 120000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        max_tokens: maxTokens, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim()
  } finally { clearTimeout(timer) }
}

const SYSTEM = [
  '你根据用户自己的历史记忆来回答问题。',
  '如果输入里有多条「线索」，把它们按时间顺序串成一段连贯的叙述：先讲起点和动机，再讲关键决策与转折，最后讲当前状态。',
  '只使用给出的材料，不要补充常识；材料没写的就说"记忆里没有"。',
  '不要罗列结论，要讲成过程。控制在 400 字以内。',
].join('\n')

const questions = process.argv.slice(2)
if (!questions.length) {
  console.error('用法: node compose-threads.mjs "问题"')
  process.exit(1)
}

// 线索专用检索：memory_search 是混类检索，"讲一下过程"这种泛问题会被
// 具体条目挤掉线索（实测抓到的全是首页/电费这类无关线索）。
// 这里只在线索池里按向量排序。
const { openDb } = await import(`${SRC}/store/db.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()
const db = openDb(process.env.HOME + '/.dsh/memory/loom.db')
const threadRows = db.prepare("SELECT id, title, text, created_at FROM memory WHERE title LIKE '线索：%' AND status = 'active'").all()
console.log(`线索池 ${threadRows.length} 条`)
const threadVecs = []
for (let i = 0; i < threadRows.length; i += 32) {
  const slice = threadRows.slice(i, i + 32)
  const out = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
  for (const v of out) threadVecs.push(Float32Array.from(v.dense))
}
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

for (const q of questions) {
  const [qq] = await embedder.embed([q])
  const qv = Float32Array.from(qq.dense)
  const ranked = threadRows.map((r, i) => ({ r, s: cos(qv, threadVecs[i]) }))
    .sort((a, b) => b.s - a.s)
  const hits = ranked.slice(0, TOP).map((x) => ({ id: x.r.id, title: x.r.title, text: x.r.text, snippet: x.r.text, score: x.s }))
  const list = hits.slice(0, KEEP)
  console.log(`\n${'='.repeat(70)}\nQ: ${q}`)
  console.log(`检索到 ${hits?.length ?? 0} 条，其中线索 ${list.length} 条`)
  if (!list.length) { console.log('（没有线索可合成）'); continue }

  // 按时间排序（没有时间的排最后，保持检索顺序）
  const withTime = list.map((h) => ({ h, t: timeOf(h.snippet ?? '') ?? timeOf(h.text ?? '') }))
  withTime.sort((a, b) => {
    if (a.t && b.t) return a.t.start.localeCompare(b.t.start)
    if (a.t) return -1
    if (b.t) return 1
    return 0
  })

  for (const { h } of withTime) console.log(`   · ${h.title.slice(0, 52)}`)
  // 取完整正文（列表里可能只有摘要）
  const blocks = []
  for (const { h } of withTime) {
    let body = String(h.snippet ?? '')
    try {
      const full = await tools.get('memory_read')?.execute?.({ id: h.id })
      if (full?.row?.text) body = full.row.text
    } catch {}
    blocks.push(`【${h.title}】\n${body}`)
  }

  const answer = await call(SYSTEM, blocks.join('\n\n').slice(0, 14000) + `\n\n问题：${q}`)
  console.log('\n--- 合成结果 ---\n' + answer)
}

embedder.release()
for (const d of dis) d()