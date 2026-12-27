// 工具返回值必须是无损 JSON：JSON.parse(JSON.stringify(v)) 与 v 等价。
//
// 背景：真机上 memory_read 报过 `value is not lossless JSON`，
// 原因是返回对象里有 `history: undefined` —— stringify 后键消失，往返就不等价。
// 这条测试对**所有工具**做往返校验，防止以后再往返回值里塞可选字段。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-json-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { jsonSafe } = await import('../lib/core.js')

const tools = new Map()
const disposers = []
apply(
  {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  },
  { enabled: true, embedBackend: 'off' },
)

/** 往返等价：深比较 stringify 结果，并检查没有 undefined 键 */
function assertLossless(name, value) {
  const text = JSON.stringify(value)
  assert.notEqual(text, undefined, `${name} 返回值必须能 stringify`)
  const back = JSON.parse(text)
  assert.deepEqual(back, JSON.parse(JSON.stringify(back)), `${name} 往返必须稳定`)
  // 键集合必须一致（undefined 键会让 stringify 丢键）
  const keys = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).sort() : [])
  assert.deepEqual(keys(back), keys(value), `${name} 的键集合在往返后必须不变（说明没有 undefined 字段）`)
}

// --- jsonSafe 本身 ---
{
  assert.deepEqual(jsonSafe({ a: 1, b: undefined, c: { d: undefined, e: 2 } }), { a: 1, c: { e: 2 } })
  assert.deepEqual(jsonSafe([{ a: undefined }, 1, null]), [{}, 1, null])
  assert.equal(jsonSafe(undefined), undefined)
  assert.equal(jsonSafe(3), 3)
}

// --- 每个工具的实际返回 ---
{
  const created = await tools.get('memory_remember').handler({
    category: 'fact', title: 'JSON 往返', text: '这个工具的返回值必须能无损 JSON 往返。',
  })
  assertLossless('memory_remember', created)
  assert.ok(created.id)

  // read 不带 history —— 这正是真机报错的那条路径
  const plain = await tools.get('memory_read').handler({ id: created.id })
  assertLossless('memory_read(默认)', plain)
  assert.equal('history' in plain, false, '未请求 history 时不应出现该键')

  // read 带 history
  const withHist = await tools.get('memory_read').handler({ id: created.id, withHistory: true })
  assertLossless('memory_read(withHistory)', withHist)
  assert.ok(Array.isArray(withHist.history))

  assertLossless('memory_search', await tools.get('memory_search').handler({ query: 'JSON' }))
  assertLossless('memory_update', await tools.get('memory_update').handler({
    id: created.id, title: 'JSON 往返（改）',
  }))
  assertLossless('memory_forget', await tools.get('memory_forget').handler({ id: created.id }))
}

for (const d of disposers) d()
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('json-safety.test OK')