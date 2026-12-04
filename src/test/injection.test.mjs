// 注入契约：形状、source 归属、追加位置
// 对齐已发布插件（dsh-ops registerStepTailProvider）的语义：
//   宿主工厂 createUserMessage({source, content}) + 追加到批次尾部。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-inj-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')

const tools = new Map()
const hooks = new Map()
const disposers = []
apply(
  {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  },
  { enabled: true, embedBackend: 'off', autoInject: true },
)

await tools.get('memory_remember').handler({
  category: 'user',
  title: '偏好：先给结论',
  text: '回答先给一句话结论，再展开。',
})

const preStep = hooks.get('agent/pre-step')
const userMsg = { role: 'user', content: [{ type: 'text', text: '你好' }] }
const decision = await preStep(
  { agent: { id: 'sess-inj' }, messages: [userMsg], turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages: [userMsg] }),
)

assert.equal(decision.kind, 'enter')
assert.equal(decision.messages.length, 2, '应追加一条消息')

// 1) 原消息不被改写
assert.deepEqual(decision.messages[0], userMsg, '原用户消息必须原样保留')

// 2) 追加在尾部（不是插到最新 user 之前）
const injected = decision.messages[1]
assert.equal(injected.role, 'user', '注入消息必须是 user 角色')
assert.ok(Array.isArray(injected.content), 'content 必须是数组')
const text = injected.content.map((b) => b.text ?? '').join('')
assert.ok(text.startsWith('【记忆】'), `注入文本应以【记忆】开头，实际：${text.slice(0, 20)}`)

// 3) 归属：source 用插件自有命名空间，不能伪装成用户所说
assert.ok(injected.source, '注入消息必须带 source')
assert.equal(injected.source.kind, 'dsh-loom:memory', `source.kind 应为 dsh-loom:memory，实际 ${JSON.stringify(injected.source)}`)

// 4) 不含相对时间（缓存友好 + 纯函数约束）
assert.ok(!/最近|上次|今天|昨天|刚才/.test(text), '注入文本不得含相对时间')

// 5) 新会话首次注入：文本与第一个会话逐字节相同（纯函数 + 无时钟依赖）
const again = await preStep(
  { agent: { id: 'sess-inj-2' }, messages: [userMsg], turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages: [userMsg] }),
)
const text2 = again.messages.at(-1).content.map((b) => b.text ?? '').join('')
assert.equal(text, text2, '同状态下注入文本必须逐字节一致')

for (const d of disposers) d()
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('injection.test OK')