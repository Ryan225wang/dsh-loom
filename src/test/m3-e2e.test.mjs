// M3 端到端：压缩事件 → digest 入库；压缩后 L1 重新注入（FR-16 / FR-17）
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-m3-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { openDb } = await import('../lib/store/db.js')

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

apply(ctx, { enabled: true, embedBackend: 'off', autoInject: true })
const call = (n, a) => tools.get(n).handler(a)

// 一条 user 类记忆，让 L1 有内容
await call('memory_remember', { category: 'user', title: '偏好：先给结论', text: '回答先给一句话结论，再展开。' })

// --- 1. 首次 pre-step 注入 L1 ---
const preStep = hooks.get('agent/pre-step')
const mkMsgs = (t) => [{ role: 'user', content: [{ type: 'text', text: t }] }]
const step = async (text, seen = mkMsgs(text)) =>
  preStep({ agent: { id: 'sess-m3' }, messages: seen, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: seen }))

const d1 = await step('你好')
assert.ok(d1.messages.length > 1, '首轮应注入')
assert.ok(d1.messages.at(-1).content[0].text.startsWith('【记忆】'))

// --- 2. 压缩事件 → digest 入库 ---
const sessionEvent = hooks.get('session/event')
assert.ok(sessionEvent, '必须订阅 session/event')
sessionEvent(
  { id: 'sess-m3' },
  {
    type: 'compaction/summary',
    seq: 42,
    time: Date.now(),
    data: {
      compactionId: 'cmp-1',
      summary: [
        { type: 'text', text: '用户讨论了缓存淘汰策略。先确认容量上限。' },
        { type: 'image', attachment: { attachmentId: 'a1' } },
        { type: 'text', text: '结论是采用 LRU。' },
      ],
      // 故意让 start > end（surface 位置跨度，不是数值区间）
      shadowedRange: { start: 9, end: 3 },
      shadowedSeqs: [9, 5, 3],
      shadowedTokenCount: 321,
      provider: 'p',
      model: 'm',
    },
  },
)

// digest 写入是异步的，轮询等待
const dbFile = path.join(home, 'memory', 'loom.db')
const readDb = openDb(dbFile)
let digest = null
for (let i = 0; i < 50 && !digest; i++) {
  digest = readDb.prepare("SELECT * FROM memory WHERE kind='digest' LIMIT 1").get()
  if (!digest) await new Promise((r) => setTimeout(r, 20))
}
assert.ok(digest, '压缩事件应写入一条 digest')
assert.equal(digest.category, null, 'digest 不应有 category')
assert.equal(digest.compaction_id, 'sess-m3:42', `幂等键应为 ${'sess-m3:42'}，实际 ${digest.compaction_id}`)
assert.equal(digest.seq_from, 9, 'seq_from 取 shadowedSeqs 首元素')
assert.equal(digest.seq_to, 3, 'seq_to 取 shadowedSeqs 尾元素（允许 start > end）')
assert.equal(digest.token_count, 321)
assert.ok(digest.text.includes('缓存淘汰策略') && digest.text.includes('LRU'), 'digest 正文应包含文本块')
assert.ok(!digest.text.includes('attachment'), '非 text block 不应进入正文')

// --- 3. 压缩后 L1 重新注入（FR-17）---
sessionEvent({ id: 'sess-m3' }, { type: 'compaction/end', seq: 43, time: Date.now(), data: { turn: 1 } })
const d2 = await step('继续')
assert.ok(d2.messages.length > 1, '压缩后应重新注入 L1（否则压缩即失忆）')
const t2 = d2.messages.at(-1).content[0].text
assert.ok(t2.includes('偏好：先给结论'), '重注入应包含 L1 的 user 记忆')
assert.ok(!t2.includes('缓存淘汰策略'), '重注入不得包含刚生成的 digest（会把压缩掉的内容塞回去）')

readDb.close()
for (const d of disposers) d()
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('m3-e2e.test OK')