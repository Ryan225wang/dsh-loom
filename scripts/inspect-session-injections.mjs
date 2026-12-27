// 读指定会话的"注入体检"：用户问了什么、插件注入了什么、命中哪些条目。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function decompress(buf) {
  const parts = []
  let i = buf.indexOf(MAGIC)
  while (i !== -1) {
    const nx = buf.indexOf(MAGIC, i + 4)
    const end = nx === -1 ? buf.length : nx
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(i, end))) } catch {}
    if (nx === -1) break
    i = nx
  }
  return Buffer.concat(parts).toString('utf8')
}

const want = process.argv[2]
const base = path.join(os.homedir(), '.dsh', 'sessions')
let file = null
for (const dir of fs.readdirSync(base)) {
  const d = path.join(base, dir)
  if (!fs.statSync(d).isDirectory()) continue
  const f = path.join(d, want, 'session.v4.jsonl.zstd')
  if (fs.existsSync(f)) file = f
}
if (!file) { console.error('找不到会话', want); process.exit(1) }

const lines = decompress(fs.readFileSync(file)).split('\n').filter(Boolean)
const events = []
for (const l of lines) { try { events.push(JSON.parse(l)) } catch {} }
console.log(`会话 ${want.slice(0, 20)} · 事件 ${events.length}`)

const textOf = (msg) => (Array.isArray(msg?.content) ? msg.content : [])
  .filter((b) => b?.type === 'text').map((b) => b.text).join('')

let users = 0, injs = 0, toolCalls = 0
for (const ev of events) {
  if (ev.type === 'tool/call') toolCalls++
  if (ev.type === 'user/message') {
    const msg = ev.data?.message ?? ev.data
    if (msg?.source?.kind === 'dsh-loom:memory') {
      injs++
      const t = textOf(msg)
      const parts = ['【记忆】', '（偏好）', '（教训', '【值历史】', '【相关原文】'].filter((p) => t.includes(p))
      console.log(`\n=== 注入 #${injs} · ${t.length} 字 · ${parts.join(' ') || '空'} ===`)
      // 打印结构：各部分标题行 + 前两行
      const sections = t.split(/\n(?=【|（偏好）|（教训)/)
      for (const sec of sections) {
        const head = sec.split('\n').slice(0, 3).join(' | ')
        console.log(`  [${sec.split('\n')[0].slice(0, 14)}] ${head.slice(0, 190)}`)
      }
    } else if (msg?.role === 'user') {
      users++
      const t = textOf(msg).replace(/\s+/g, ' ').slice(0, 120)
      console.log(`\n--- 用户 #${users}: ${t}`)
    }
  }
}
console.log(`\n合计：用户消息 ${users} · 注入 ${injs} · 工具调用 ${toolCalls}`)