// 插件装配冒烟：用假 ctx 跑 apply()，验证注册与一次完整注入。
// 不需要 DSH 运行时，但走的是真实 lib/index.js 路径。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-home-'))
process.env.DSH_HOME = home

const mod = await import('../lib/index.js')

const tools = new Map()
const commands = new Map()
const hooks = new Map()

const disposers = []
const ctx = {
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (commands.set(d.name, d), () => {}) },
  on: (evt, fn) => (hooks.set(evt, fn), () => {}),
  // 与 DSH 一致：effect(fn) 执行 fn，并登记它返回的清理函数
  effect: (fn) => {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
  },
}

assert.equal(mod.name, 'dsh-loom')
assert.ok(mod.Config, 'Config 必须导出（DSH settings 依赖它）')

mod.apply(ctx, { enabled: true })

// --- 注册面 ---
assert.equal(tools.size, 12, `应注册 12 个工具（含 memory_inject / memory_capture / memory_capture_all），实际 ${[...tools.keys()]}`)
for (const n of ['memory_remember', 'memory_update', 'memory_search', 'memory_read', 'memory_forget']) {
  assert.ok(tools.has(n), `缺少工具 ${n}`)
}
assert.ok(tools.has('memory_inject'), '缺少工具 memory_inject')
assert.ok(tools.has('memory_capture'), '缺少工具 memory_capture')
assert.ok(tools.has('memory_capture_all'), '缺少工具 memory_capture_all')
assert.ok(commands.has('memory'), '缺少 /memory 命令')
assert.ok(hooks.has('agent/pre-step'), '缺少 pre-step 钩子')

// --- 工具描述必须写"何时调用" ---
for (const [n, t] of tools) {
  assert.ok(/在以下情况调用/.test(t.description), `${n} 的 description 未写触发条件`)
}

// --- 写入 → 检索 ---
const remember = (args) => tools.get('memory_remember').handler(args)
const r1 = await remember({
  category: 'fact',
  title: '缓存命中率和前缀稳定性决定 token 成本',
  text: '静态段必须文本恒定，否则 KV 缓存前缀失效。',
})
assert.ok(r1.id, `写入应返回 id，实际 ${JSON.stringify(r1)}`)

const r2 = await remember({ category: 'user', title: '偏好：先给结论', text: '回答先给一句话结论。' })
assert.ok(r2.id)

const found = await tools.get('memory_search').handler({ query: '缓存 前缀' })
assert.ok(Array.isArray(found), 'search 应返回数组')
assert.ok(found.length >= 1, '应召回刚写入的记忆')

const readBack = await tools.get('memory_read').handler({ id: r1.id })
assert.ok(readBack.row?.id === r1.id, 'read 应能按 id 取回')

// --- 钩子：模拟一次 pre-step 注入 ---
const preStep = hooks.get('agent/pre-step')
const messages = [{ role: 'user', content: [{ type: 'text', text: '缓存那块怎么设计的？' }] }]
const decision = await preStep({ agent: { id: 'sess1' }, messages, turn: 1, step: 1 }, async () => ({
  kind: 'enter',
  messages,
}))
assert.equal(decision.kind, 'enter')
assert.ok(decision.messages.length > messages.length, '应追加一条记忆消息')
const injected = decision.messages[decision.messages.length - 1]
const text = injected.content.map((b) => b.text ?? '').join('')
assert.ok(text.startsWith('【记忆】'), `注入文本头不对：${text.slice(0, 40)}`)
assert.ok(!/最近|上次|今天/.test(text), '注入文本不得含相对时间')

// --- 幂等 ---
const dup = await remember({
  category: 'fact',
  title: '缓存命中率和前缀稳定性决定 token 成本',
  text: '静态段必须文本恒定，否则 KV 缓存前缀失效。',
})
assert.equal(dup.action, 'noop', `重复写入应幂等，实际 ${dup.action}`)

// --- 命令 ---
const out = await commands.get('memory').handler('stats')
assert.equal(typeof out, 'string')
const usage = await commands.get('memory').handler('nonsense')
assert.ok(/用法|usage/.test(usage), '未知子命令应返回用法而不是抛错')

for (const d of disposers) d()          // 关库，否则 Windows 下删不掉临时目录
try {
  fs.rmSync(home, { recursive: true, force: true })
} catch {}
console.log('plugin-smoke.test OK')
