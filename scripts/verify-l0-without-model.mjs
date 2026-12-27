// 验证 P2：没配模型时，文件层（原文 + chunk）也能写。
//
// 复现路径：插件加载 → 有会话消息（模拟 pre-step 记录）→ 触发 capture →
// 期望 doc/chunk 有内容，observation 不产生，且游标独立推进。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-p2-'))
process.env.DSH_HOME = home

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info() {}, warn: (m) => console.log('  [warn]', m) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => (hooks.set(n, f), () => {}),
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, {
  enabled: true, embedBackend: 'off', autoInject: false,
  // 关键：**不配模型**。以前这种情况下 captureDelta 直接 return，文件层永远不写。
})

const preStep = hooks.get('agent/pre-step')
const messages = []
for (let i = 0; i < 6; i++) {
  messages.push({ role: 'user', content: [{ type: 'text', text: `第 ${i} 轮：我们讨论部署端口 ${8000 + i} 与证书签发顺序。` }] })
  messages.push({ role: 'assistant', content: [{ type: 'text', text: `第 ${i} 轮回复：先说结论，端口 ${8000 + i} 需要先确认 TCP。` }] })
}
// 走一次 pre-step，让 transcript 记录下来
await preStep({ agent: { id: 'p2-sess' }, messages }, async () => ({ kind: 'enter', messages }))

const out = await cmds.get('memory').handler('capture')
console.log('capture 输出:', out)

const { DatabaseSync } = await import('node:sqlite')
const db = new DatabaseSync(path.join(home, 'memory', 'loom.db'))
const c = (s) => { try { return Number(db.prepare(s).get()?.c ?? 0) } catch { return -1 } }
const docs = c('SELECT count(*) c FROM doc')
const chunks = c('SELECT count(*) c FROM chunk')
const obs = c("SELECT count(*) c FROM memory WHERE kind = 'observation'")
const cur = db.prepare('SELECT last_capture_n, last_l0_n FROM session_cursor').get()

console.log(`\ndoc ${docs} · chunk ${chunks} · observation ${obs}`)
console.log(`游标: last_l0_n=${cur?.last_l0_n} last_capture_n=${cur?.last_capture_n}`)
console.log(`${docs > 0 ? '✓' : '✗'} 没配模型也写了会话原文文件`)
console.log(`${chunks > 0 ? '✓' : '✗'} chunk 进了索引（会话扩展的原料）`)
console.log(`${obs === 0 ? '✓' : '✗'} 没有模型时不应产生 observation`)
console.log(`${Number(cur?.last_l0_n) > 0 ? '✓' : '✗'} L0 游标已推进`)
console.log(`${Number(cur?.last_capture_n ?? 0) === 0 ? '✓' : '✗'} observation 游标未推进（下次配好模型会补抽）`)
db.close()

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}