// 验证：对话原文来自 session/event（而不是 pre-step 的 messages）。
// 模拟真实宿主：每步只把"最新一条 user 消息"喂给 pre-step，助手回复只通过 session/event 到达。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-l0ev-'))
process.env.DSH_HOME = home

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info() {}, warn: (m) => console.log('  [warn]', String(m).slice(0, 120)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: false })

const preStep = hooks.get('agent/pre-step')[0]
const onEvent = hooks.get('session/event')[0]
const session = { id: 'sess-l0ev' }
const mk = (role, text) => ({
  role, source: { kind: role === 'assistant' ? 'model' : 'user' },
  content: [{ type: 'text', text }],
})

// ① 先建状态（宿主第一步会先跑 pre-step）
const first = [mk('user', '第 0 轮：先确认端口。')]
await preStep({ agent: { id: session.id }, messages: first, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: first }))

// ② 之后的对话只经由 session/event 到达（模拟真实宿主）
for (let i = 1; i <= 6; i++) {
  onEvent(session, { type: 'user/message', data: mk('user', `第 ${i} 轮：端口 ${8000 + i}、证书顺序、以及 SNI 注意事项都要核对一遍。`) })
  onEvent(session, { type: 'assistant/message', data: { turn: 1, step: i, message: mk('assistant', `第 ${i} 轮回复：先 TCP 后 TLS，注意 SNI。`) } })
  // 每一步 pre-step 只收到"最新那条 user 消息"（真实宿主就是这样）
  const msgs = [mk('user', `第 ${i} 轮：端口 ${8000 + i}、证书顺序、以及 SNI 注意事项都要核对一遍。`)]
  await preStep({ agent: { id: session.id }, messages: msgs, turn: 1, step: i + 1 }, async () => ({ kind: 'enter', messages: msgs }))
}

const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(path.join(home, 'memory', 'loom.db'))
const c = (q) => { try { return Number(db.prepare(q).get()?.c ?? 0) } catch { return -1 } }
console.log(`doc=${c('SELECT count(*) c FROM doc')} · chunk=${c('SELECT count(*) c FROM chunk')}`)
console.log(`cursor: ${JSON.stringify(db.prepare('SELECT session_id,last_l0_n FROM session_cursor').all())}`)
const doc = c('SELECT count(*) c FROM doc')
console.log(`${doc > 0 ? '✓' : '✗'} 只靠 session/event 也能把原文落盘（修复前这里是 0）`)
db.close()
for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}