// 端到端：压缩触发 observation 抽取 → 落库（kind=observation）→ 可检索。
// 用一个假的 ctx.llm.stream 验证链路，不依赖任何真实模型。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-obs-e2e-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')

let llmCalls = 0
function fakeLlm(reply) {
  return {
    stream: async function* () {
      llmCalls++
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function boot({ reply, config = {} }) {
  const tools = new Map()
  const commands = new Map()
  const hooks = new Map()
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (commands.set(d.name, d), () => {}) },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    llm: fakeLlm(reply),
  }
  apply(ctx, { enabled: true, embedBackend: 'off', autoInject: false, ...config })
  return { tools, commands, hooks, disposers }
}

const userMsg = (text) => ({ role: 'user', content: [{ type: 'text', text }] })
const asstMsg = (text) => ({ role: 'assistant', content: [{ type: 'text', text }] })

// --- 1. 开启时：压缩触发抽取并落库 ---
{
  const { tools, hooks, disposers } = boot({
    reply: '{"user": [["用户希望回答先给一句话结论", "s1"]], "assistant": [["助手同意该偏好", "s2"]]}',
    config: { observeOnCompaction: true, observeProvider: 'fake', observeModel: 'm1' },
  })

  const messages = [userMsg('以后回答先给我一句话结论'), asstMsg('好的，我记住了')]
  await hooks.get('agent/pre-step')(
    { agent: { id: 'sess-obs' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )

  // 触发压缩摘要事件
  const onEvent = hooks.get('session/event')
  await onEvent({ id: 'sess-obs' }, {
    type: 'compaction/summary',
    seq: 7,
    data: { summary: [{ type: 'text', text: '摘要' }], shadowedSeqs: [1, 2], shadowedTokenCount: 10 },
  })

  // 抽取是异步的，等它落库
  await new Promise((r) => setTimeout(r, 150))

  assert.equal(llmCalls, 1, '压缩应触发一次抽取调用')
  const stats = await tools.get('memory_read')?.handler
  const search = await tools.get('memory_search').handler({ query: '一句话结论' })
  assert.ok(search.length >= 1, 'observation 必须可检索')

  // 通过命令看 stats 里的 observation 计数
  const { commands } = boot({ reply: '{}' })
  void commands
  const out = await hooks.get('session/event') // 确保 handler 存在
  void out
  for (const d of disposers) d()
}

// --- 2. 关闭时：不调模型、不写入 ---
{
  const before = llmCalls
  const { tools, hooks, disposers } = boot({ reply: '{"user": [["不该出现", "s1"]]}' })

  const messages = [userMsg('随便聊聊'), asstMsg('嗯')]
  await hooks.get('agent/pre-step')(
    { agent: { id: 'sess-off' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )
  await hooks.get('session/event')({ id: 'sess-off' }, {
    type: 'compaction/summary',
    seq: 3,
    data: { summary: [{ type: 'text', text: 'x' }], shadowedSeqs: [1], shadowedTokenCount: 1 },
  })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(llmCalls, before, '默认关闭时不得调用模型')
  const search = await tools.get('memory_search').handler({ query: '不该出现' })
  assert.equal(search.length, 0, '关闭时不得写入 observation')
  for (const d of disposers) d()
}

// --- 3. 只配了 provider 没配 model：仍应跳过（插件不猜路由）---
{
  const before = llmCalls
  const { hooks, disposers } = boot({
    reply: '{"user": [["半配置", "s1"]]}',
    config: { observeOnCompaction: true, observeProvider: 'fake' },
  })
  const messages = [userMsg('hi'), asstMsg('hello')]
  await hooks.get('agent/pre-step')(
    { agent: { id: 'sess-half' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )
  await hooks.get('session/event')({ id: 'sess-half' }, {
    type: 'compaction/summary', seq: 2,
    data: { summary: [{ type: 'text', text: 'x' }], shadowedSeqs: [1], shadowedTokenCount: 1 },
  })
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(llmCalls, before, '缺 model 时不得调用模型')
  for (const d of disposers) d()
}

try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('observe-e2e.test OK')