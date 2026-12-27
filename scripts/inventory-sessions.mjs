// 盘点会话日志：解压后有多大、多少条 user/assistant 消息（估算重灌成本）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function multi(buf) {
  const parts = []
  let i = buf.indexOf(MAGIC)
  while (i !== -1) {
    const nx = buf.indexOf(MAGIC, i + 4)
    const end = nx === -1 ? buf.length : nx
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(i, end))) } catch {}
    if (nx === -1) break
    i = nx
  }
  return Buffer.concat(parts)
}

const base = path.join(os.homedir(), '.dsh', 'sessions')
const rows = []
for (const dir of fs.readdirSync(base)) {
  const d = path.join(base, dir)
  if (!fs.statSync(d).isDirectory()) continue
  for (const sid of fs.readdirSync(d)) {
    const f = path.join(d, sid, 'session.v4.jsonl.zstd')
    if (!fs.existsSync(f)) continue
    const raw = fs.readFileSync(f)
    const text = multi(raw).toString('utf8')
    const lines = text.split('\n').filter(Boolean)
    let users = 0, assistants = 0, chars = 0, tools = 0
    for (const line of lines) {
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.type === 'user/message') {
        const msg = ev.data?.message ?? ev.data
        if (msg?.source?.kind === 'dsh-loom:memory') continue
        if (msg?.role === 'user') {
          users++
          chars += (Array.isArray(msg.content) ? msg.content : []).map((b) => b?.text ?? '').join('').length
        }
      } else if (ev.type === 'assistant/message') {
        assistants++
        const msg = ev.data?.message ?? ev.data
        chars += (Array.isArray(msg?.content) ? msg.content : []).map((b) => b?.text ?? '').join('').length
      } else if (ev.type === 'tool/call') tools++
    }
    const mtime = fs.statSync(f).mtimeMs
    rows.push({ dir, sid, users, assistants, chars, tools, bytes: raw.length, mtime })
  }
}

rows.sort((a, b) => a.mtime - b.mtime)
const totalChars = rows.reduce((n, r) => n + r.chars, 0)
const totalUsers = rows.reduce((n, r) => n + r.users, 0)
console.log(`会话 ${rows.length} 个 · user 消息 ${totalUsers} 条 · 正文 ${(totalChars / 1e6).toFixed(1)}M 字（≈${(totalChars / 2.5 / 1e6).toFixed(1)}M token）`)
console.log(`压缩总 ${(rows.reduce((n, r) => n + r.bytes, 0) / 1048576).toFixed(0)}MB`)
console.log('\n按天统计（user 消息 / 正文字数）：')
const byDay = new Map()
for (const r of rows) {
  const day = new Date(r.mtime).toISOString().slice(0, 10)
  const cur = byDay.get(day) ?? { n: 0, users: 0, chars: 0 }
  cur.n++; cur.users += r.users; cur.chars += r.chars
  byDay.set(day, cur)
}
for (const [day, v] of [...byDay].sort()) {
  console.log(`  ${day}  会话 ${String(v.n).padStart(2)} · user ${String(v.users).padStart(4)} · ${(v.chars / 1000).toFixed(0)}k 字`)
}
console.log('\n最大的 5 个会话：')
for (const r of [...rows].sort((a, b) => b.chars - a.chars).slice(0, 5)) {
  console.log(`  ${r.sid.slice(0, 20)}  user ${String(r.users).padStart(3)} · ${(r.chars / 1000).toFixed(0)}k 字 · ${new Date(r.mtime).toISOString().slice(0, 10)}`)
}