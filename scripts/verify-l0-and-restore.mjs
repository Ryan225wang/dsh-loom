// 验证：轮中 L0 刷新 + 隔离区恢复。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p2c-'))
process.env.DSH_HOME = home

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info() {}, warn: (m) => console.log('  [warn]', m) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => (hooks.set(n, f), () => {}),
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: false })

const cmd = cmds.get('memory')
const preStep = hooks.get('agent/pre-step')
const remember = tools.get('memory_remember')

// ---- ① 不调 remember，只在 pre-step 里推进对话，看 L0 会不会自己落盘 ----
const messages = []
for (let i = 0; i < 8; i++) {
  messages.push({ role: 'user', content: [{ type: 'text', text: `第 ${i} 轮：端口 ${8000 + i} 与证书顺序。` }] })
  messages.push({ role: 'assistant', content: [{ type: 'text', text: `第 ${i} 轮回复：先确认 TCP 再谈 SNI。` }] })
}
for (let step = 1; step <= 4; step++) {
  await preStep({ agent: { id: 'p2c' }, messages }, async () => ({ kind: 'enter', messages }))
}
const { DatabaseSync } = await import('node:sqlite')
const dbp = path.join(home, 'memory', 'loom.db')
let db = new DatabaseSync(dbp)
const c = (q) => { try { return Number(db.prepare(q).get()?.c ?? 0) } catch { return -1 } }
console.log('=== ① 轮中 L0 刷新 ===')
console.log(`doc ${c('SELECT count(*) c FROM doc')} · chunk ${c('SELECT count(*) c FROM chunk')}`)
console.log(`${c('SELECT count(*) c FROM doc') > 0 ? '✓' : '✗'} 一次 remember 都没调，原文也已落盘`)

// ---- ② 造一批记忆，然后手动隔离两条，用命令恢复 ----
for (let i = 0; i < 5; i++) {
  await remember.execute({ category: 'fact', title: `验证条目 ${i}`, text: `第 ${i} 条用于验证隔离区恢复的记忆正文。`, score: 0.7 })
}
const ids = db.prepare("SELECT id FROM memory WHERE title LIKE '验证条目 %' ORDER BY title LIMIT 2").all().map((r) => r.id)
db.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=1700000000000 WHERE id IN (?,?)").run(ids[0], ids[1])
db.close()

console.log('\n=== ② 隔离区 ===')
console.log(await cmd.handler('archived'))

console.log('\n=== ③ 恢复单条 ===')
console.log(await cmd.handler(`restore ${ids[0]}`))

console.log('\n=== ④ 恢复全部 ===')
console.log(await cmd.handler('restore --all'))

db = new DatabaseSync(dbp)
console.log(`\n隔离区剩余: ${db.prepare("SELECT count(*) c FROM memory WHERE status='archived'").get().c}`)
const back = db.prepare('SELECT status, valid_to, stage FROM memory WHERE id = ?').get(ids[0])
console.log(`恢复后的行: status=${back.status} valid_to=${back.valid_to} stage=${back.stage}`)
console.log(`${back.status === 'active' && back.valid_to === null ? '✓' : '✗'} 恢复后必须 active 且 valid_to 为空（CHECK 要求）`)
db.close()

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}