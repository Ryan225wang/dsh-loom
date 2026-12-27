// 2026-12-18：自动冲突检测 + AutoDream 式整理 + on_demand 注入。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-autodream-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { openDb } = await import('../lib/store/db.js')
const repo = await import('../lib/store/repo.js')
const { makeRow } = await import('../lib/core.js')

let llmCalls = 0
const llm = {
  stream: async function* (opts) {
    llmCalls++
    const sys = String(opts.system ?? '')
    let text = ''
    if (sys.includes('contradictions')) text = '{"conflict": true, "reason": "test-conflict"}'
    else if (sys.includes('Summarize')) text = '测试摘要。'
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  },
}

const tools = new Map()
const cmds = new Map()
const hooks = new Map()
const dis = []
apply(
  {
    logger: { info() {}, warn: () => {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
    get: (name) => (name === 'llm' ? llm : undefined),
    llm,
  },
  {
    enabled: true, embedBackend: 'off', autoInject: true, observeOnCompaction: true,
    observeProvider: 'test', observeModel: 'test-model', observeReasoningEffort: 'low',
    injectMode: 'on_demand',
  },
)
const cmd = cmds.get('memory')
const db = openDb(path.join(home, 'memory', 'loom.db'))
const T = Date.UTC(2026, 11, 18)
const add = (title, text, now = T) => {
  const row = makeRow({ category: 'fact', title, text }, { scope: 'global', now })
  repo.insertMemory(db, row)
  return row.id
}

// --- 1. 不同标题、同一主题的数字冲突 → 扫描找出候选 → qwen 复核 → contradicts 边 ---
const A = '数据库迁移：发布前运行 migrate；端口 8080；配置文件 config/application.yml；先备份。'
const B = '数据库迁移：发布前运行 migrate；端口 3000；配置文件 config/application.yml；先备份。'
const a = add('部署迁移方案甲', A)
const b = add('部署迁移方案乙', B)
let out = String(await cmd.handler('conflicts scan'))
assert.match(out, /候选 1 对/, '应找到 1 对冲突候选: ' + out)
assert.match(out, /确认 1 \/ 否决 0 \/ 未判定 0/, 'qwen 复核后应确认 1 对: ' + out)
out = String(await cmd.handler('conflicts'))
assert.match(out, /活跃冲突 1 对/)
assert.match(out, new RegExp(a))
assert.match(out, new RegExp(b))
assert.ok(llmCalls >= 1, '应调用 qwen 复核')

// --- 2. 重复（同 category+title）→ dream 归并 ---
const d1 = add('线索：重复测试', '同一主题的重复线索内容，来自第一份草稿，含路径 alpha。', T + 1000)
const d2 = add('线索：重复测试', '同一主题的重复线索内容，来自第二份草稿，含路径 beta。', T + 2000)
out = String(await cmd.handler('dream plan'))
assert.match(out, /重复组 1 个/)
out = String(await cmd.handler('dream'))
assert.match(out, /重复归并：1 组，supersede 1 条/, out)
const rows = db.prepare("SELECT id, status FROM memory WHERE title = '线索：重复测试' ORDER BY id").all()
const st = Object.fromEntries(rows.map((r) => [r.id, r.status]))
assert.equal([st[d1], st[d2]].filter((s) => s === 'superseded').length, 1, '旧的重复行应被 supersede')
assert.equal([st[d1], st[d2]].filter((s) => s === 'active').length, 1, '应留一条 active')
assert.match(out, /chunk 摘要：完成 0/)

// --- 3. injectMode=on_demand：只给提示，不展开正文（选择权交给模型） ---
const preStep = hooks.get('agent/pre-step')
const msg = { role: 'user', content: [{ type: 'text', text: '数据库迁移 发布前运行 migrate 端口 8080 备份' }] }
const decision = await preStep({ agent: { id: 'ad-1' }, messages: [msg], turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: [msg] }))
assert.equal(decision.messages.length, 2, '应追加一条记忆提示')
const injected = decision.messages.at(-1).content.map((x) => x.text ?? '').join('')
assert.match(injected, /可能相关（未展开）/, 'on_demand 应给一行候选提示而不是展开正文: ' + injected.slice(0, 300))
assert.ok(!injected.includes('配置文件 config/application.yml'), 'on_demand 不应把命中正文注入上下文')
assert.ok(injected.includes('部署迁移方案甲'), '提示里应带候选标题')

// --- 4. 一轮内可多次主动展开（同一轮再要更多记忆）: memory_inject ---
const injTool = tools.get('memory_inject')
assert.ok(injTool, '应注册 memory_inject')
const r1 = await injTool.handler({ query: '数据库迁移 发布前运行 migrate 端口 8080' })
assert.equal(r1.ok, true)
assert.ok(r1.count >= 1, 'memory_inject 应命中')
assert.match(r1.text, /【记忆】/)
assert.ok(r1.text.includes('数据库迁移：发布前运行 migrate'), '展开块应包含正文内容')
const r2 = await injTool.handler({ query: '部署迁移方案乙 3000' })
assert.equal(r2.ok, true)
assert.ok(r2.count >= 1, '同一轮第二次调用也应有结果')

for (const d of dis) { try { d() } catch {} }
db.close()
fs.rmSync(home, { recursive: true, force: true })
console.log('autodream.test OK')
