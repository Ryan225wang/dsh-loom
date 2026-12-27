// 精确统计 dsh-loom 在本会话的调用：按事件类型解析 tool/call，而不是文本匹配
// （上一版把"搜索结果里提到 memory_search"也算进去了，会虚高）。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import os from 'node:os'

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
const dirs = fs.readdirSync(base).filter((d) => d.includes('Desktop-agent'))
const files = []
for (const d of dirs) {
  for (const s of fs.readdirSync(path.join(base, d))) {
    const f = path.join(base, d, s, 'session.v4.jsonl.zstd')
    if (fs.existsSync(f)) files.push({ sid: s, file: f, mtime: fs.statSync(f).mtimeMs })
  }
}
files.sort((a, b) => b.mtime - a.mtime)
const target = files[0]
console.log(`会话 ${target.sid}`)

const lines = multi(fs.readFileSync(target.file)).toString('utf8').split('\n').filter(Boolean)
const ev = []
for (const l of lines) { try { ev.push(JSON.parse(l)) } catch {} }

const calls = ev.filter((e) => e.type === 'tool/call')
const byTool = {}
for (const c of calls) {
  const n = c.data?.name ?? c.data?.tool ?? '?'
  byTool[n] = (byTool[n] ?? 0) + 1
}
console.log(`\n本会话工具调用总数: ${calls.length}`)
console.log('按工具（只列 memory_* 与主要工具）:')
for (const [k, v] of Object.entries(byTool).sort((a, b) => b[1] - a[1])) {
  if (k.startsWith('memory_') || v >= 5) console.log(`  ${k.padEnd(20)} ${v}`)
}

// memory_* 明细
const mem = calls.filter((c) => String(c.data?.name ?? '').startsWith('memory_'))
console.log(`\nmemory_* 调用 ${mem.length} 次：`)
for (const c of mem) {
  const t = new Date(Number(c.time)).toISOString().slice(11, 19)
  const a = c.data?.arguments ?? c.data?.args ?? {}
  const q = a.query ?? a.id ?? a.q ?? ''
  const extra = a.limit ? ` limit=${a.limit}` : ''
  console.log(`  ${t}  T${c.data?.turn ?? '?'}S${c.data?.step ?? '?'}  ${c.data.name.padEnd(16)} ${String(q).slice(0, 40)}${extra}`)
}

// 注入：user/message 且 source.kind = dsh-loom:memory
const inj = ev.filter((e) => {
  if (e.type !== 'user/message') return false
  const k = e.data?.message?.source?.kind ?? e.data?.source?.kind
  return k === 'dsh-loom:memory'
}).map((e) => {
  // source 在 data 顶层，content 也在顶层（没有 message 包一层）
  const d = e.data ?? {}
  const content = d.content ?? d.message?.content ?? []
  const text = Array.isArray(content) ? content.map((b) => b?.text ?? '').join('') : String(content ?? '')
  return { turn: d.turn ?? '?', step: d.step ?? '?', chars: text.length, text }
})
console.log(`\n自动注入消息: ${inj.length} 条`)
const injByTurn = {}
let injChars = 0
for (const e of inj) {
  injByTurn[e.turn] = (injByTurn[e.turn] ?? 0) + 1
  injChars += e.chars
}
const sizes = inj.map((x) => x.chars).sort((a, b) => a - b)
const pct = (q) => sizes[Math.min(sizes.length - 1, Math.floor(q * sizes.length))] ?? 0
console.log(`  字符数 p50 ${pct(0.5)} · p90 ${pct(0.9)} · max ${sizes[sizes.length - 1] ?? 0}`)
const empty = inj.filter((x) => x.chars < 40).length
console.log(`  <40 字的注入 ${empty} 条（基本等于"没注入内容"）`)
console.log('  最近 5 条注入预览:')
for (const e of inj.slice(-5)) console.log(`    T${e.turn}S${e.step} ${e.chars}字  ${e.text.replace(/\n/g, ' ').slice(0, 70)}`)
console.log(`  平均字符 ${inj.length ? Math.round(injChars / inj.length) : 0} · 覆盖轮次 ${Object.keys(injByTurn).length}`)

// 每轮是否发生 memory 调用（判断"是否需要的调用"）
const turns = ev.filter((e) => e.type === 'turn/start').length
const steps = ev.filter((e) => e.type === 'step/start').length
console.log(`\n本会话轮次 ${turns} · 步骤 ${steps}`)
console.log(`注入/步骤比: ${steps ? (inj.length / steps).toFixed(2) : '—'}（1.0 = 每一步都注入）`)