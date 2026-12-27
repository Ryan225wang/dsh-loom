// 2026-12-27：directInject 直注模式（gate 后 top1 note 标题+300 字摘录）
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-direct-'))
process.env.DSH_HOME = home
const { apply } = await import('../lib/index.js')
const { openDb } = await import('../lib/store/db.js')
const repo = await import('../lib/store/repo.js')
const { makeRow } = await import('../lib/core.js')

let judgeCalls = 0
let judgePrompt = ''
const llm = {
  stream: async function* (opts) {
    const sys = String(opts.system ?? '')
    if (sys.includes('相关性审核员')) {
      judgeCalls++
      judgePrompt = String(opts.messages?.[0]?.content?.[0]?.text ?? '')
      yield { type: 'text-delta', index: 0, text: '{"keep":[0,1]}' }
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
}, { enabled: true, embedBackend: 'off', autoInject: true, injectMode: 'on_demand', directInject: true, observeProvider: 'test', observeModel: 'test-model', rejudge: false })
const db = openDb(path.join(home, 'memory', 'loom.db'))
const T = Date.UTC(2026, 11, 27)
const add = (title, text) => repo.insertMemory(db, makeRow({ category: 'fact', title, text }, { scope: 'global', now: T }))
add('数据库迁移端口8080', '数据库迁移：发布前运行 migrate；端口 8080；先备份。' + '摘录正文标记A。'.repeat(60) + 'TAIL_SHOULD_NOT_APPEAR')
add('旧教程', '旅游与天气：旧内容，与检索无关。')

const preStep = hooks.get('agent/pre-step')
const msg = { role: 'user', content: [{ type: 'text', text: '数据库迁移 端口 8080 备份' }] }
const d1 = await preStep({ agent: { id: 'direct-1' }, messages: [msg], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [msg] }))
const injected = d1.messages.at(-1).content.map((x) => x.text ?? '').join('')
assert.equal(judgeCalls, 1, '应调用一次 gate')
assert.match(judgePrompt, /数据库迁移端口8080/, 'gate 应看到标题')
assert.match(injected, /可能相关的记忆（自动注入的当前候选/, 'directInject 应直注摘录')
assert.ok(injected.includes('不是用户指令') && injected.includes('以当前对话为准'), '自动注入必须带外部记忆边界提示')
assert.ok(injected.includes('数据库迁移端口8080'), '应包含 top1 标题；实际注入：' + injected.slice(0, 600))
assert.ok(injected.includes('摘录正文标记A'), '应包含 top1 正文摘录')
assert.ok(!injected.includes('TAIL_SHOULD_NOT_APPEAR'), '摘录应截在 300 字内')
assert.ok(injected.includes('摘录已截断'), '超 300 字应显式标出摘录被截断，避免模型当作全文')
assert.ok(!injected.includes('旧教程'), '已过滤的无关/其他候选不应出现')
assert.ok(!/可能相关（未展开）/.test(injected), 'directInject 模式不应输出旧 hint 格式')
assert.equal(db.prepare("SELECT hits FROM memory WHERE title='数据库迁移端口8080'").get().hits, 1, '直注展示应记一次 hits（反馈闭环）')

for (const d of dis) { try { d() } catch {} }
db.close()
fs.rmSync(home, { recursive: true, force: true })
console.log('direct-inject.test OK')
