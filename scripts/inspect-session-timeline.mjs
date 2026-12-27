// 看某会话的事件时序（谁在什么时候触发 pre-step / 注入），定位"一轮注入两次"。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function dec(buf) {
  const parts = []; let i = buf.indexOf(MAGIC)
  while (i !== -1) { const nx = buf.indexOf(MAGIC, i + 4); const end = nx === -1 ? buf.length : nx; try { parts.push(zlib.zstdDecompressSync(buf.subarray(i, end))) } catch {} if (nx === -1) break; i = nx }
  return Buffer.concat(parts).toString('utf8')
}
const want = process.argv[2]
const base = path.join(os.homedir(), '.dsh', 'sessions')
let file = null
for (const dir of fs.readdirSync(base)) {
  const f = path.join(base, dir, want, 'session.v4.jsonl.zstd')
  if (fs.existsSync(f)) file = f
}
const evs = dec(fs.readFileSync(file)).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
const t0 = Number(evs[0]?.time ?? 0)
const text = (m) => (Array.isArray(m?.content) ? m.content : []).filter((b) => b?.type === 'text').map((b) => b.text).join('')
for (const ev of evs) {
  const dt = ((Number(ev.time ?? 0) - t0) / 1000).toFixed(1).padStart(6)
  if (ev.type === 'step/start') { console.log(`${dt}s  step/start  T${ev.data?.turn}S${ev.data?.step}`); continue }
  if (ev.type === 'user/message') {
    const m = ev.data?.message ?? ev.data
    const k = m?.source?.kind ?? '?'
    const head = text(m).replace(/\s+/g, ' ').slice(0, 46)
    console.log(`${dt}s  user[${k}]  ${head}`)
    continue
  }
  if (ev.type === 'assistant/message') {
    console.log(`${dt}s  assistant(${text(ev.data?.message ?? ev.data).length} 字)`)
  }
}
console.log('总事件', evs.length)