// Claude Code 启发的三处改动：会话启动注入「记忆索引」节选 / 索引超限可查 / 写指引。
// 只对可观测的外部行为断言，不依赖内部函数名。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cc-'))
process.env.DSH_HOME = home
fs.mkdirSync(path.join(home, 'memory'), { recursive: true })
// 手工放一个派生索引（正常由 renderIndex 生成）
fs.writeFileSync(
  path.join(home, 'memory', 'MEMORY.md'),
  ['# 记忆索引', '', '## session · 会话 2026-12-01', '- L4-30 讨论索引与按需读取'].join('\n') + '\n',
)

const { apply } = await import('../lib/index.js')
const tools = new Map()
const hooks = new Map()
const cmds = new Map()
const dis = []
apply(
  {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
  },
  { enabled: true, embedBackend: 'off', autoInject: true },
)

const preStep = hooks.get('agent/pre-step')
const msg = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
const call = (sid, step = 1) =>
  preStep({ agent: { id: sid }, messages: [msg('zzzqqq 不存在')], turn: 1, step }, async () => ({ kind: 'enter', messages: [msg('zzzqqq 不存在')] }))
const textOf = (d) => d.messages.at(-1).content.map((b) => b?.text ?? '').join('')

const a = await call('cc-a', 1)
const ta = textOf(a)
assert.ok(ta.includes('【记忆索引】'), '新会话首步必须带「记忆索引」节选（来自 MEMORY.md）')
assert.ok(ta.startsWith('【记忆】'), '注入块仍以【记忆】开头')
assert.ok(ta.includes('讨论索引与按需读取'), '索引内容应包含 MEMORY.md 的条目')

const b = await call('cc-a', 2)
assert.equal(b.messages.length, 1, '同轮第二步不得重复注入（同轮缓存，返回原 decision）')
assert.ok(a.messages.length > b.messages.length, '首步应比续步多一条注入消息')

const c = await call('cc-b', 1)
assert.ok(textOf(c).includes('【记忆索引】'), '另一个新会话也应拿到索引')

const doctor = String(await cmds.get('memory').handler('doctor'))
assert.match(doctor, /索引页 MEMORY\.md：\d+ 行/, 'doctor 应报告索引页行数（可审计）')
for (const d of dis) { try { d() } catch {} }
fs.rmSync(home, { recursive: true, force: true })
console.log('cc-inspired.test OK')
