// 复现：第一步的 messages 里还没有真实用户消息（只有宿主注入的上下文），第二步才出现。
// 这正是测试会话 b94771f4 的时序 → 会注入两次（第一次 4215 字、第二次只有偏好 378 字）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-twoinj-'))
const mem = path.join(HOME_DIR, 'memory')
fs.mkdirSync(mem, { recursive: true })
fs.copyFileSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'), path.join(mem, 'loom.db'))
process.env.DSH_HOME = HOME_DIR

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info: () => {}, warn: () => {} },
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

const real = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '我wsl安装open Euler和openGauss 是什么版本的' }] }
const mk = (kind, t) => ({ role: 'user', source: { kind }, content: [{ type: 'text', text: t }] })
const sysMsgs = [
  mk('runtime-context', '<system-reminder> The following information describes your current session'),
  mk('skill-catalog', '<system-reminder> A skill is a reusable set of task-specific instructions'),
  mk('time-context', 'Time sampled while preparing turn 1, step 1: 2026-12-06T23:47:28+08:00'),
]

const run = async (label, msgs) => {
  const t = Date.now()
  const d = await preStep({ agent: { id: 'two-inj' }, messages: msgs, turn: 1, step: msgs.length }, async () => ({ kind: 'enter', messages: msgs }))
  const after = (d?.messages ?? []).length
  let injLen = 0
  if (after > msgs.length) {
    const tail = (d?.messages ?? []).slice(-1)[0]
    injLen = Array.isArray(tail?.content) ? tail.content.map((b) => b?.text ?? '').join('').length : 0
  }
  console.log(`${label}: ${msgs.length} → ${after}${after > msgs.length ? `（注入 ${injLen} 字, ${Date.now() - t}ms）` : '（未注入）'}`)
}

await run('S1 只有系统消息', [...sysMsgs])
await run('S2 加上真实用户消息', [real, ...sysMsgs])
await run('S3 同一轮再来一步', [real, ...sysMsgs, mk('time-context', 'Time sampled while preparing turn 1, step 3')])

for (const f of dis) { try { f() } catch {} }
fs.rmSync(HOME_DIR, { recursive: true, force: true })