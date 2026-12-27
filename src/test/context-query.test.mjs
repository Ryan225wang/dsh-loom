// 2026-12-21：on_demand pre-step 接入上下文 query 改写 + qwen gate。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-ctxq-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { openDb } = await import('../lib/store/db.js')
const repo = await import('../lib/store/repo.js')
const { makeRow } = await import('../lib/core.js')

let rewriteCalls = 0, gateCalls = 0, rewritePrompt = '', gatePrompt = '', rewriteFail = false, gateKeep = [0]
const llm = {
  stream: async function* (opts) {
    const sys = String(opts.system ?? '')
    const user = String(opts.messages?.[0]?.content?.[0]?.text ?? '')
    if (sys.includes('查询改写器')) {
      rewriteCalls++; rewritePrompt = user
      yield { type: 'text-delta', index: 0, text: rewriteFail ? 'not-json' : '{"query":"Home Assistant 语音模型切换 Strata 本地大模型"}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (sys.includes('相关性审核员')) {
      gateCalls++
      gatePrompt = user
      yield { type: 'text-delta', index: 0, text: JSON.stringify({ keep: gateKeep }) }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    yield { type: 'text-delta', index: 0, text: '' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
const hooks = new Map(), dis = []
apply({
  logger: { info() {}, warn: () => {} },
  tools: { register: () => () => {} },
  commands: { register: () => () => {} },
  on: (e, f) => (hooks.set(e, f), () => {}),
  effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
  get: (name) => (name === 'llm' ? llm : undefined),
  llm,
}, {
  enabled: true, embedBackend: 'off', autoInject: true, injectMode: 'on_demand',
  observeProvider: 'test', observeModel: 'test-model', observeReasoningEffort: 'low',
})
const db = openDb(path.join(home, 'memory', 'loom.db'))
const T = Date.UTC(2026, 11, 20)
const row = makeRow({
  category: 'fact',
  title: 'HA 语音模型切换到本机 Strata 本地大模型（2026-12-19）',
  text: 'Home Assistant 的语音模型从阿里云 qwen3.8-flash 切到本机 Strata 本地服务，模型 qwen4-35b。',
}, { scope: 'global', now: T })
repo.insertMemory(db, row)

const ctxMsgs = [
  { role: 'user', content: [{ type: 'text', text: 'Home Assistant 的语音模型原来接的是哪家？后来切到哪了？' }] },
  // 故意不含 Home Assistant / Strata 等关键词，保证“最近两条原文”的旧 query 匹配不上
  { role: 'assistant', content: [{ type: 'text', text: '已经切好了。' }] },
  { role: 'user', content: [{ type: 'text', text: '那它现在用哪个？' }] },
]
const preStep = hooks.get('agent/pre-step')
const decision = await preStep(
  { agent: { id: 'session-ctxq-0001' }, messages: ctxMsgs, turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages: ctxMsgs }),
)
const injected = decision.messages.at(-1).content.map((x) => x.text ?? '').join('')
assert.equal(rewriteCalls, 1, 'follow-up 应调用一次上下文 query 改写')
assert.match(rewritePrompt, /Home Assistant 的语音模型原来接的是哪家/, '改写应看到上一轮用户消息')
assert.match(rewritePrompt, /那它现在用哪个/, '改写应看到当前用户消息')
assert.ok(gateCalls >= 1, '改写后的检索候选仍应经过 qwen 相关性 gate')
assert.ok(injected.includes('HA 语音模型切换到本机 Strata 本地大模型'), '改写后的 query 应命中目标记忆: ' + injected.slice(0, 300))

// LLM 改写失败时，用上一轮真正检索过的 query 做兜底；新 session、seen 为空，最近两条消息不含目标关键词
gateKeep = []
const seedMsgs = [{ role: 'user', content: [{ type: 'text', text: 'Home Assistant 的语音模型原来接的是哪家？后来切到哪了？' }] }]
await preStep(
  { agent: { id: 'session-ctxq-0003' }, messages: seedMsgs, turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages: seedMsgs }),
)
gateKeep = [0]
rewriteFail = true
const followUpMsgs = [
  { role: 'user', content: [{ type: 'text', text: 'Home Assistant 的语音模型原来接的是哪家？后来切到哪了？' }] },
  { role: 'assistant', content: [{ type: 'text', text: '已经切好了。' }] },
  { role: 'user', content: [{ type: 'text', text: '那它现在用哪个？' }] },
  { role: 'assistant', content: [{ type: 'text', text: '已经切好了。' }] },
  { role: 'user', content: [{ type: 'text', text: '那现在呢？' }] },
]
const decisionFallback = await preStep(
  { agent: { id: 'session-ctxq-0003' }, messages: followUpMsgs, turn: 2, step: 1 },
  async () => ({ kind: 'enter', messages: followUpMsgs }),
)
rewriteFail = false
const injectedFallback = decisionFallback.messages.at(-1)?.content?.map((x) => x.text ?? '').join('') ?? ''
assert.ok(injectedFallback.includes('HA 语音模型切换到本机 Strata 本地大模型'), '改写失败时应以 lastQuery 兜底命中目标: ' + injectedFallback.slice(0, 300))

// gate 的 user_request 必须取当前用户请求，不能被上一轮长 assistant 回答挤出 prompt
const longAssistant = 'PREVIOUS_ASSISTANT_MARKER ' + '上一轮很长的回答。'.repeat(300)
const longUser = '请分析 Home Assistant 语音模型的端口与模型配置细节以及本机服务切换后的验证步骤'
const gateMsgs = [
  { role: 'assistant', content: [{ type: 'text', text: longAssistant }] },
  { role: 'user', content: [{ type: 'text', text: longUser }] },
]
await preStep(
  { agent: { id: 'session-ctxq-gate' }, messages: gateMsgs, turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages: gateMsgs }),
)
assert.ok(gatePrompt.includes('当前用户请求') || gatePrompt.includes(longUser.slice(0, 24)), 'gate 应看到当前长用户请求: ' + gatePrompt.slice(0, 300))
assert.ok(!gatePrompt.includes('PREVIOUS_ASSISTANT_MARKER'), 'gate 不应被上一轮 assistant 长回答占满')

// 关闭开关（LOOM_CONTEXT_REWRITE=0）时回到旧路径：同一条对话不应命中目标（最近两条里没有关键词）
process.env.LOOM_CONTEXT_REWRITE = '0'
const rewriteBefore = rewriteCalls
const decision2 = await preStep(
  { agent: { id: 'session-ctxq-0002' }, messages: ctxMsgs, turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages: ctxMsgs }),
)
delete process.env.LOOM_CONTEXT_REWRITE
const injected2 = decision2.messages.at(-1)?.content?.map((x) => x.text ?? '').join('') ?? ''
assert.equal(rewriteCalls, rewriteBefore, 'LOOM_CONTEXT_REWRITE=0 时不应调用改写')
assert.ok(!injected2.includes('HA 语音模型切换到本机 Strata 本地大模型'), '没有改写时旧 query 不应命中（测试前提）: ' + injected2.slice(0, 300))

for (const d of dis) { try { d() } catch {} }
db.close()
fs.rmSync(home, { recursive: true, force: true })
console.log('context-query.test OK')
