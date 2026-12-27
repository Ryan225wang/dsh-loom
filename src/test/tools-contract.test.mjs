// DSH tool 契约：每个工具必须声明 output: { schema, render }。
// 这条不是我们的偏好，是宿主强制——缺了会让整个插件条目激活失败
// （实测：TypeError: tool "memory_remember" must declare output {...}）。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-contract-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')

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

assert.ok(tools.size >= 5, `工具数量应 >= 5，实际 ${tools.size}`)

for (const [name, def] of tools) {
  assert.ok(def.output && typeof def.output === 'object', `${name} 必须声明 output`)
  assert.ok(def.output.schema && typeof def.output.schema === 'object', `${name}.output 必须有 schema`)
  assert.equal(typeof def.output.render, 'function', `${name}.output.render 必须是函数`)
  assert.equal(typeof def.description, 'string', `${name} 必须有 description`)

  // render 必须返回内容块数组（宿主按这个渲染给模型）
  const sample = name === 'memory_search' ? [{ id: 'x1', title: 't', date: '2026-12-02', snippet: 's' }] : { ok: true }
  const blocks = def.output.render({}, sample)
  assert.ok(Array.isArray(blocks) && blocks.length > 0, `${name}.render 必须返回非空内容块数组`)
  assert.equal(blocks[0].type, 'text', `${name}.render 的块必须是 text`)
  assert.equal(typeof blocks[0].text, 'string', `${name}.render 的 text 必须是字符串`)
}

// 文件层工具的返回必须是对象（输出 schema 是 object；返回数组会被宿主拒绝）
{
  const outlineTool = tools.get('memory_outline')
  assert.ok(outlineTool, 'memory_outline 必须存在')
  const noArg = await outlineTool.execute({})
  assert.equal(typeof noArg, 'object', 'memory_outline 无参时必须返回对象而不是数组')
  assert.ok(Array.isArray(noArg.docs), '无参时应返回 { docs: [...] }')
  assert.equal(typeof tools.get('memory_open').execute, 'function')
  // 行号参数校验
  await assert.rejects(() => tools.get('memory_open').execute({ doc: 'x', from: 0, to: 1 }), /行号/)
}

// 检索的 render 应包含 id 与日期，而不是裸 JSON
const search = tools.get('memory_search')
const text = search.output.render({}, [{ id: 'x1', title: '偏好', date: '2026-12-02', snippet: '先给结论' }])[0].text
assert.ok(text.includes('x1') && text.includes('2026-12-02') && text.includes('偏好'), `检索渲染内容不对：${text}`)

for (const d of disposers) d()
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('tools-contract.test OK')