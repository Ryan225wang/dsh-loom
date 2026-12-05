// 验证读时重判：真的会调模型、真的会改排序、失败会静默回落。
//
// 用假 llm 精确控制"判定结果"，所以能断言方向，而不是靠运气。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-rj-'))
process.env.DSH_HOME = home

function makeCtx(llmImpl) {
  const tools = new Map()
  const hooks = new Map()
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (name, fn) => (hooks.set(name, fn), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    get: (k) => (k === 'llm' ? llmImpl : undefined),
  }
  return { ctx, tools, hooks, disposers }
}

let judgeCalls = 0
const llmAlwaysNeeded = {
  async *stream({ system, messages }) {
    judgeCalls++
    const text = String(messages?.[0]?.content?.[0]?.text ?? '')
    const ids = [...text.matchAll(/id=(c\d+)/g)].map((m) => m[1])
    // 让最后一个候选被判为"最该用"，其余为 0 —— 这样排序必然翻转
    const obj = {}
    ids.forEach((id, i) => { obj[id] = { n: i === ids.length - 1 ? 1 : 0, s: 0 } })
    yield { type: 'text-delta', text: JSON.stringify(obj) }
  },
}

async function run(enable, llm) {
  const { ctx, tools, hooks, disposers } = makeCtx(llm)
  apply(ctx, {
    enabled: true, embedBackend: 'off', autoInject: true,
    rejudge: enable, rejudgeProvider: 'fake', rejudgeModel: 'fake-model', rejudgeMax: 12,
  })
  const remember = tools.get('memory_remember')
  // 5 条，标题刻意不带查询词，靠词法排序
  for (const t of ['甲方案', '乙方案', '丙方案', '丁方案', '戊方案']) {
    await remember.execute({ category: 'fact', title: t, text: `${t}的细节说明，包含若干术语。`, score: 0.6 })
  }
  // 再写一条弱相关但会被重判选中的
  await remember.execute({ category: 'fact', title: '己方案', text: '己方案的细节说明，包含若干术语。', score: 0.6 })

  const preStep = hooks.get('agent/pre-step')
  const messages = [{ role: 'user', content: '方案说明细节术语' }]
  // 必须把 messages 放进 payload：插件是从 payload.messages 里取查询的
  const d = await preStep({ agent: { id: 's' + Math.random() }, messages }, async () => ({ kind: 'enter', messages }))
  const last = (d?.messages ?? []).slice(-1)[0]
  const content = last?.content
  const text = typeof content === 'string'
    ? content
    : (Array.isArray(content) ? content.map((b) => b?.text ?? '').join('') : '')
  for (const fn of disposers) { try { fn() } catch {} }
  return text
}

const off = await run(false, llmAlwaysNeeded)
const callsOff = judgeCalls
const on = await run(true, llmAlwaysNeeded)
const callsOn = judgeCalls - callsOff

console.log('=== 关闭重判 ===')
console.log(off.slice(0, 260).replace(/\n/g, ' | '))
console.log('\n=== 打开重判 ===')
console.log(on.slice(0, 260).replace(/\n/g, ' | '))

console.log(`\n重判调用次数：关闭时 ${callsOff} 次，打开后 ${callsOn} 次`)
console.log(`${callsOff === 0 ? '✓' : '✗'} 关闭时不调模型`)
console.log(`${callsOn > 0 ? '✓' : '✗'} 打开后会调模型`)
console.log(`${off !== on ? '✓' : '✗'} 注入内容确实变了`)

// 失败回落：llm 抛错时必须不影响注入
const llmBroken = { async *stream() { throw new Error('boom') } }
const broken = await run(true, llmBroken)
console.log(`${broken.length > 0 ? '✓' : '✗'} 模型失败时注入仍然正常（降级到原排序）`)

try { fs.rmSync(home, { recursive: true, force: true }) } catch {}