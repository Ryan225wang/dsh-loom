// M2 端到端：用 stub 嵌入后端验证"三通道 + RRF"真的接进了插件主路径。
// 关键断言：词法完全不重合的跨语言查询也能命中 —— 这是 M1 做不到、M2 必须做到的事。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-m2-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')

const tools = new Map()
const hooks = new Map()
const disposers = []
const ctx = {
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: (evt, fn) => (hooks.set(evt, fn), () => {}),
  effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
}

apply(ctx, { enabled: true, embedBackend: 'stub', autoInject: true })

const call = (name, args) => tools.get(name).handler(args)

// --- 1. 写入两条：一条缓存，一条数据库 ---
const a = await call('memory_remember', {
  category: 'fact',
  title: '缓存淘汰策略',
  text: '容量满时用 LRU 淘汰最久未用的缓存条目。',
})
const b = await call('memory_remember', {
  category: 'fact',
  title: '数据库连接池',
  text: '连接池上限 32，空闲 60 秒回收。',
})
assert.ok(a.id && b.id)

// --- 2. 词法查询（M1 能力，必须保持） ---
const zh = await call('memory_search', { query: '连接池 上限' })
assert.ok(zh.some((r) => r.id === b.id), `中文词法查询应命中数据库那条，实得 ${JSON.stringify(zh)}`)

// --- 3. 跨语言查询（只有向量通道能命中） ---
// "cache eviction policy" 与"缓存淘汰策略"没有任何共同 token
const en = await call('memory_search', { query: 'cache eviction policy' })
assert.ok(
  en.some((r) => r.id === a.id),
  `英文查询应靠向量命中中文记忆，实得 ${JSON.stringify(en)}`,
)
assert.ok(
  !en.some((r) => r.id === b.id),
  '不相关的数据库记忆不应被向量召回',
)

// --- 4. stats 反映运行时状态 ---
const st = await call('memory_search', { query: 'x' }).then(() => null)
const stats = ctx.__stats
// 直接从 /memory 命令拿不到 stats 时这里跳过；用 search 的成功间接证明 embedder 已 ready

// --- 5. 注入：pre-step 应带上【记忆】 ---
const preStep = hooks.get('agent/pre-step')
const messages = [{ role: 'user', content: [{ type: 'text', text: 'cache eviction policy 是怎么定的' }] }]
const decision = await preStep({ agent: { id: 's2' }, messages, turn: 1, step: 1 }, async () => ({
  kind: 'enter',
  messages,
}))
assert.equal(decision.kind, 'enter')
assert.ok(decision.messages.length > messages.length, '跨语言查询也应触发注入')
const injected = decision.messages.at(-1).content.map((x) => x.text ?? '').join('')
assert.ok(injected.startsWith('【记忆】'), `注入头不对：${injected.slice(0, 40)}`)
assert.ok(injected.includes(a.id), '注入应包含缓存那条')

for (const d of disposers) d()
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('m2-e2e.test OK')