// 2026-12-20：on_demand 注入 hint 的 local-qwen 相关性闸门 + 最多展示 2 条。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-relevance-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { openDb } = await import('../lib/store/db.js')
const repo = await import('../lib/store/repo.js')
const { makeRow } = await import('../lib/core.js')
const { ensureDoc, appendSection } = await import('../lib/store/files.js')
const { upsertChunkFts, searchChunksFts } = await import('../lib/index/chunk.js')
const { buildQuery } = await import('../lib/retrieve/query.js')

let judgeCalls = 0
let judgePrompt = ''
function parseKeep(prompt) {
  // fake judge: 只留标题含 8080 的那条
  const m = /\[(\d+)\][^\n]*8080/.exec(prompt)
  return m ? { keep: [Number(m[1])] } : { keep: [] }
}
const llm = {
  stream: async function* (opts) {
    const sys = String(opts.system ?? '')
    const user = String(opts.messages?.[0]?.content?.[0]?.text ?? '')
    if (sys.includes('相关性审核员')) {
      judgeCalls++
      judgePrompt = user
      yield { type: 'text-delta', index: 0, text: JSON.stringify(parseKeep(user)) }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (sys.includes('contradictions')) yield { type: 'text-delta', index: 0, text: '{"conflict": false}' }
    else yield { type: 'text-delta', index: 0, text: '' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}
const tools = new Map(), hooks = new Map(), dis = []
apply(
  {
    logger: { info() {}, warn: () => {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
    get: (name) => (name === 'llm' ? llm : undefined),
    llm,
  },
  {
    enabled: true, embedBackend: 'off', autoInject: true, injectMode: 'on_demand',
    observeProvider: 'test', observeModel: 'test-model',
  },
)
const db = openDb(path.join(home, 'memory', 'loom.db'))
const T = Date.UTC(2026, 11, 20)
const add = (title, text) => {
  const row = makeRow({ category: 'fact', title, text }, { scope: 'global', now: T })
  repo.insertMemory(db, row)
}
add('数据库迁移端口8080', '数据库迁移：发布前运行 migrate；端口 8080；先备份。')
add('数据库迁移教程旧版', '数据库迁移：端口 3000；配置文件 config/application.yml；先备份。')

const preStep = hooks.get('agent/pre-step')
const msg = { role: 'user', content: [{ type: 'text', text: '数据库迁移 端口 8080 备份' }] }
const d1 = await preStep({ agent: { id: 'rel-1' }, messages: [msg], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [msg] }))
const injected = d1.messages.at(-1).content.map((x) => x.text ?? '').join('')
assert.equal(judgeCalls, 1, 'on_demand hint 应调用一次相关性审核')
assert.match(judgePrompt, /数据库迁移端口8080/, '审核应看到候选 A')
assert.match(judgePrompt, /数据库迁移教程旧版/, '审核应看到候选 B')
assert.match(injected, /有 1 条可能相关（未展开）/, '应只留审核通过的那条: ' + injected.slice(0, 300))
assert.ok(injected.includes('数据库迁移端口8080'), '应展示审核保留的标题')
assert.ok(!injected.includes('数据库迁移教程旧版'), '应过滤掉审核否决的标题')

// 审核返回空 → 不显示候选 hint
llm.stream = async function* (opts) {
  const sys = String(opts.system ?? '')
  if (sys.includes('相关性审核员')) {
    judgeCalls++
    yield { type: 'text-delta', index: 0, text: '{"keep":[]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }
  yield { type: 'text-delta', index: 0, text: '' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
const d2 = await preStep({ agent: { id: 'rel-2' }, messages: [msg], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [msg] }))
assert.equal(judgeCalls, 2, '第二个 agent 应再审核一次')
const injected2 = d2.messages.at(-1).content.map((x) => x.text ?? '').join('')
assert.ok(!/可能相关（未展开）/.test(injected2), '审核 keep 为空时不应显示 hint: ' + injected2.slice(0, 300))

// 历史共享 session 文件（文件名 -session-.md）的 block 不得被当记忆注入（会带出 goal_round 等自身内容）
const memDir = path.join(home, 'memory')
const sharedDoc = ensureDoc(db, memDir, {
  relPath: 'sessions/2026-12-20-session-.md', kind: 'session', title: '会话 2026-12-20',
  sessionId: 'session-71ee2cf0-5fb0-4452-89c7-3be4c71673ea', now: T,
})
const sec = appendSection(db, memDir, sharedDoc.id, {
  title: '<goal_round> Objective: 注入记忆质量 评审', body: '<goal_round> Objective: 注入记忆质量 评审\n这是本次会话自己的历史块，不应被注入。', now: T,
})
upsertChunkFts(db, { id: sec.chunkId, title: '<goal_round> Objective: 注入记忆质量 评审', summary: null, body: '<goal_round> Objective: 注入记忆质量 评审\n这是本次会话自己的历史块，不应被注入。' })
{
  const q = buildQuery([{ role: 'user', content: '注入记忆质量 评审' }])
  assert.ok(searchChunksFts(db, q.ftsQuery, 5).some((h) => Number(h.id) === Number(sec.chunkId)), '共享 doc 的 chunk 本身能被 FTS 搜到（测试前提）')
}
llm.stream = async function* (opts) {
  const sys = String(opts.system ?? '')
  if (sys.includes('相关性审核员')) {
    judgeCalls++
    yield { type: 'text-delta', index: 0, text: '{"keep":[0,1,2,3,4,5]}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }
  yield { type: 'text-delta', index: 0, text: '' }
  yield { type: 'finish', reason: { kind: 'stop' } }
}
const msg3 = { role: 'user', content: [{ type: 'text', text: '注入记忆质量 评审' }] }
const d3 = await preStep({ agent: { id: 'session-41271f77-e4ab-4389-bdab-15ae1142487b' }, messages: [msg3], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [msg3] }))
const injected3 = d3.messages.at(-1).content.map((x) => x.text ?? '').join('')
assert.ok(!injected3.includes('<goal_round>'), '共享 session 文件的历史 block 不应注入: ' + injected3.slice(0, 300))

for (const d of dis) { try { d() } catch {} }
db.close()
fs.rmSync(home, { recursive: true, force: true })
console.log('injection-relevance.test OK')
