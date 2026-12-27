// 验证：同一轮里再插入的 time-context / runtime-context 消息不应导致重复注入。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-perturn-'))
const mem = path.join(HOME_DIR, 'memory')
fs.mkdirSync(mem, { recursive: true })
fs.copyFileSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'), path.join(mem, 'loom.db'))
process.env.DSH_HOME = HOME_DIR

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info: (m) => { if (process.env.LOOM_TIMING === '1') console.log('   ', String(m).slice(0,140)) }, warn: () => {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'cpu', embedModelPath: process.env.LOOM_MODEL_DIR, autoInject: true })

await cmds.get('memory').handler('trust')
await tools.get('memory_search').execute({ query: '预热', limit: 1 })
await new Promise((r) => setTimeout(r, 6000))
const preStep = hooks.get('agent/pre-step')[0]

const q = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我的记忆插件的记忆模型是什么样的' }] }
const timeMsg = (n) => ({ role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: `Time sampled while preparing turn 1, step ${n}: 2026-12-06T22:32:07+08:00` }] })

let injected = 0
for (let step = 1; step <= 3; step++) {
  const msgs = [q, timeMsg(step)]
  const d = await preStep({ agent: { id: 'same-turn' }, messages: msgs, turn: 1, step }, async () => ({ kind: 'enter', messages: msgs }))
  const before = msgs.length
  const after = (d?.messages ?? []).length
  const added = after > before
  if (added) injected++
  console.log(`step ${step}: 消息 ${before} → ${after}${added ? '（注入了）' : '（未注入）'}`)
}
console.log(injected === 1 ? '✓ 同一轮只注入一次' : `✗ 同一轮注入了 ${injected} 次`)
for (const f of dis) { try { f() } catch {} }
fs.rmSync(HOME_DIR, { recursive: true, force: true })