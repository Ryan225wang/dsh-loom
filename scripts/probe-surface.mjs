// 全 surface 探测：把插件的每个工具与每个命令都按"正常 + 异常参数"跑一遍，
// 检查是否抛异常、是否返回 undefined、是否给出误导性文案。
//
// 口径：只看"会不会崩/会不会骗人"，不评判文案好坏。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-sf-'))
process.env.DSH_HOME = home

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
const warns = []
apply({
  logger: { info() {}, warn: (m) => warns.push(String(m).slice(0, 160)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: true })

const problems = []
const note = (where, kind, detail) => problems.push({ where, kind, detail })

function brief(v, n = 90) {
  try {
    if (v === undefined) return 'undefined'
    if (v === null) return 'null'
    const s = typeof v === 'string' ? v : JSON.stringify(v)
    return s.length > n ? `${s.slice(0, n)}…` : s
  } catch { return '<unserializable>' }
}

async function callTool(name, args, label = name) {
  const t = tools.get(name)
  if (!t) { note(label, 'missing-tool', name); return undefined }
  try {
    const out = await t.handler(args)
    if (out === undefined) note(label, 'returns-undefined', brief(out))
    if (typeof out === 'string' && /undefined|NaN|\[object Object\]/.test(out)) {
      note(label, 'suspicious-text', brief(out))
    }
    console.log(`  ${label} → ${brief(out)}`)
    return out
  } catch (err) {
    note(label, 'throws', String(err?.message ?? err).slice(0, 140))
    console.log(`  ${label} → THROW: ${String(err?.message).slice(0, 100)}`)
    return undefined
  }
}

async function callCmd(arg, label = `/memory ${arg}`) {
  const c = cmds.get('memory')
  if (!c) { note(label, 'missing-command', 'memory'); return undefined }
  try {
    const out = await c.handler(arg)
    const s = String(out ?? '')
    if (out === undefined || out === null || s === '') note(label, 'empty-output', brief(out))
    if (/undefined|NaN|\[object Object\]/.test(s)) note(label, 'suspicious-text', brief(s))
    console.log(`  ${label} → ${brief(s)}`)
    return out
  } catch (err) {
    note(label, 'throws', String(err?.message ?? err).slice(0, 140))
    console.log(`  ${label} → THROW: ${String(err?.message).slice(0, 100)}`)
    return undefined
  }
}

console.log('=== 工具：正常路径 ===')
const created = await callTool('memory_remember', {
  category: 'fact', title: '探测条目', text: '这是一条用于全 surface 探测的记忆，长度足够过阈值。', score: 0.8,
})
await callTool('memory_search', { query: '探测条目', limit: 3 })
await callTool('memory_threads', { query: '探测', limit: 3 })
await callTool('memory_projects', { query: '探测', limit: 3 })

console.log('\n=== 工具：异常参数 ===')
await callTool('memory_remember', {}, 'remember(空)')
await callTool('memory_remember', { title: '只有标题' }, 'remember(无正文)')
await callTool('memory_remember', { title: '', text: '空标题', category: 'fact' }, 'remember(空标题)')
await callTool('memory_remember', { title: '非法分类', text: '正文足够长足够长足够长', category: '不存在的分类' }, 'remember(非法分类)')
await callTool('memory_search', {}, 'search(无 query)')
await callTool('memory_search', { query: '' }, 'search(空 query)')
await callTool('memory_search', { query: 'x', limit: -1 }, 'search(limit=-1)')
await callTool('memory_search', { query: 'x', limit: 9999 }, 'search(limit=9999)')
await callTool('memory_read', {}, 'read(无 id)')
await callTool('memory_read', { id: '不存在' }, 'read(不存在)')
await callTool('memory_update', { id: '不存在', text: '改了' }, 'update(不存在)')
await callTool('memory_forget', { id: '不存在' }, 'forget(不存在)')
await callTool('memory_open', { doc: '不存在.md', from: 1, to: 3 }, 'open(不存在)')
await callTool('memory_outline', {}, 'outline(无参)')
await callTool('memory_projects', { limit: 0 }, 'projects(limit=0)')

console.log('\n=== 命令 ===')
for (const a of ['', 'help', 'doctor', 'config', 'stats', 'capture', 'export', 'import', 'archived', 'restore', 'trust', '不存在的子命令', 'restore 不存在的id']) {
  await callCmd(a)
}

console.log('\n=== 状态机：已删除行上再操作 ===')
const id = created?.id
if (id) {
  await callTool('memory_forget', { id }, 'forget(正常)')
  await callTool('memory_read', { id }, 'read(已删除)')
  await callTool('memory_update', { id, text: '删除后再改' }, 'update(已删除)')
  await callTool('memory_forget', { id }, 'forget(重复)')
  await callCmd(`restore ${id}`, 'restore(未归档)')
}

console.log('\n=== 日志告警 ===')
console.log(warns.length ? warns.map((w) => `  ! ${w}`).join('\n') : '  （无）')

console.log('\n=== 发现 ===')
if (!problems.length) console.log('  未发现崩溃/空返回/可疑文案')
for (const p of problems) console.log(`  [${p.kind}] ${p.where} :: ${p.detail}`)

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}