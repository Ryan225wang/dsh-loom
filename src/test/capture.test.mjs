// 增量捕获：写入时把"上次捕获到现在"的对话补成记忆（增备语义）。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cap-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { K } = await import('../lib/core.js')

let calls = 0
function fakeLlm(reply) {
  return {
    stream: async function* () {
      calls++
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function boot(config) {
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
      llm: fakeLlm(config.reply),
    },
    {
      enabled: true,
      embedBackend: 'off',
      autoInject: false,
      observeProvider: 'fake',
      observeModel: 'm',
      ...config,
    },
  )
  return { tools, hooks, disposers }
}

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] })

// --- 1. 没有会话 id / 轮次不够 → 跳过，不调模型 ---
{
  const before = calls
  const { tools, disposers } = boot({ reply: '{"user": [["不该出现","c1"]]}' })
  await tools.get('memory_remember').handler({
    category: 'fact', title: '首次', text: '这条本身值得记住，跨度足够长可以过阈值。', score: 0.8,
  })
  assert.equal(calls, before, '没有会话上下文时不得调用抽取模型')
  for (const d of disposers) d()
}

// --- 2. 有会话 + 攒够轮次 → 抽取、按阈值过滤、推进游标 ---
{
  const before = calls
  const { tools, hooks, disposers } = boot({
    // 两条：一条高分（过程知识），一条寒暄（低分应被丢）
    reply: '{"user": [["打包安装不能加 --omit=optional，否则原生模块缺失导致向量通道静默关闭","c1"], ["嗯","c2"]]}',
  })

  const preStep = hooks.get('agent/pre-step')
  const messages = [
    msg('user', '我们刚才在排查打包问题'),
    msg('assistant', '是的，--omit=optional 会漏掉平台二进制'),
    msg('user', '那以后该怎么装'),
    msg('assistant', '用 npm install --omit=dev'),
  ]
  await preStep(
    { agent: { id: 'sess-cap' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )

  const res = await tools.get('memory_remember').handler({
    category: 'fact', title: '结论', text: '安装时不要省略 optional 依赖，否则原生包会缺。', score: 0.8,
  })
  // 现在一次 capture 会调多次模型：1 次抽取 + N 次节摘要。
  // 断言"确实调了"，而不是精确次数（精确次数会随摘要条数变化而脆断）。
  assert.ok(calls > before, `攒够轮次应触发模型调用，实际 ${calls - before} 次`)
  const afterFirst = calls
  assert.ok(res.captured, '返回值里应带上捕获结果')
  assert.equal(res.captured.consumed, 4)
  assert.equal(res.captured.written, 1, '低分项（"嗯"）必须被阈值丢掉')
  assert.equal(res.captured.dropped, 1)

  // observation 行确实落库了
  const hits = await tools.get('memory_search').handler({ query: 'omit optional 原生' })
  assert.ok(hits.length >= 1, '捕获出来的 observation 必须可检索')

  // --- 3. 游标推进：同一批内容不会再被消费 ---
  const again = await tools.get('memory_remember').handler({
    category: 'fact', title: '再来一条', text: '这是一条新的、足够长的记忆正文，用来触发第二次捕获判断。',
  })
  assert.equal(calls, afterFirst, '没有新对话时不得重复调用模型')
  assert.equal(again.captured?.skipped, 'too-small', '没有新增内容时应回传 too-small')
  for (const d of disposers) d()
}

// --- 4. 未配置模型时静默跳过 ---
{
  const before = calls
  const { tools, hooks, disposers } = boot({ reply: '{}', observeProvider: '', observeModel: '' })
  const messages = [msg('user', 'a'), msg('assistant', 'b'), msg('user', 'c'), msg('assistant', 'd')]
  await hooks.get('agent/pre-step')(
    { agent: { id: 'sess-nomodel' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )
  const res = await tools.get('memory_remember').handler({
    category: 'fact', title: '无模型', text: '没有配置模型时也应该能正常写入这条记忆本身。',
  })
  assert.equal(calls, before, '未配置模型时不得调用')
  assert.equal(res.captured?.skipped, 'no-model', '未配置模型时应回传跳过原因')
  assert.ok(res.id, '本次写入本身仍要成功')
  for (const d of disposers) d()
}

try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('capture.test OK')