// 2026-12-20 记忆质量修复：偏好误判护栏、敏感串全量脱敏、digest 清洗/限长。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const { looksLikePreference } = await import('../lib/core.js')
const { redactSensitive, detectSensitive } = await import('../lib/governance/redact.js')
const { digestFromEvent } = await import('../lib/lifecycle/digest.js')

// --- 1. 偏好误判护栏 ---
assert.equal(
  looksLikePreference({ kind: 'digest', title: '交付检查点：UPS', text: '不要继续排查；以后都用这个方案' }),
  false,
  'digest 是压缩检查点，即使含 以后都/必须/不要 也不能进偏好块',
)
assert.equal(
  looksLikePreference({ kind: 'observation', speaker: 'assistant', title: 'assistant: ...', text: '以后都用中文回答' }),
  false,
  'assistant 转述的偏好不是偏好本身',
)
assert.equal(
  looksLikePreference({ kind: 'observation', title: 'user: 华为云文档', text: '引用时必须靠 sources 头部区分版本' }),
  false,
  'observation 里的任务规则（必须/务必）不能升级为偏好；observation 只认强偏好句式',
)
assert.equal(
  looksLikePreference({ kind: 'note', category: 'fact', title: 'Strata 自启说明', text: `${'x'.repeat(400)} 必须 0.0.0.0，不要改回 127.0.0.1` }),
  false,
  '长文里的 必须/不要 是任务规则，不是偏好（长度 >300 不走宽正则）',
)
assert.equal(looksLikePreference({ title: '输出格式', text: '不要用表情符号' }), true, '短文本的原 QA 契约仍保留')
assert.equal(looksLikePreference({ title: '答案要求', text: '必须给出处链接' }), true, '短文本的原 QA 契约仍保留')
assert.equal(looksLikePreference({ text: 'always use pnpm for installs' }), true, '英文短指令仍识别')
assert.equal(looksLikePreference({ text: 'I prefer short answers' }), true)

// --- 2. redactSensitive：同一明文出现多次要全部打码 ---
{
  const pw = 'Abcd1234!'
  const t = `password=${pw} 以及 SSH：root / ${pw} 还有 ${pw}`
  assert.ok(detectSensitive(t), '原文本应能检测到凭据')
  const r = redactSensitive(t)
  assert.ok(!r.includes(pw), '所有同值出现都要打码，不能只换第一处')
  assert.ok(r.includes('已脱敏'), '应带占位标记')
  assert.equal(detectSensitive(r), null, '打码后不应再被检测为敏感')
}

// --- 3. digest：去掉「当前待回答」临时小节、脱敏、限长 1200 ---
{
  const pw = 'Abcd1234!'
  const big = '## 当前待回答的问题（最重要）\n临时答案。\n## 大背景\n' + '重要事实。'.repeat(200) + `\npassword=${pw} 再次 ${pw}`
  const row = digestFromEvent(
    { summary: [{ type: 'text', text: big }], shadowedSeqs: [1, 2], summarySeq: 99, provider: 'p', model: 'm' },
    'sess-quality',
  )
  assert.ok(row, 'digest 仍应正确构造')
  assert.ok(row.text.length <= 1300, `digest 应被限长，实际 ${row.text.length}`)
  assert.ok(!row.text.includes('当前待回答'), '临时状态小节应被删除')
  assert.ok(!row.text.includes(pw), 'digest 里的明文凭据应被打码')
  assert.ok(row.text.includes('大背景'), '正常正文仍应保留')
  const again = digestFromEvent(
    { summary: [{ type: 'text', text: row.text }], shadowedSeqs: [1], summarySeq: 100, provider: 'p', model: 'm' },
    'sess-quality',
  )
  assert.equal(again.text, row.text, 'digest 清洗必须幂等：重复打码/截断不应继续改文本')
}

// --- 4. transcript 被长消息裁到 <4 条后，observation 抽取不能永久停摆（2026-12-20 修） ---
{
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-qf-trim-'))
  process.env.DSH_HOME = home
  const { apply } = await import('../lib/index.js')
  let llmCalls = 0
  const llm = {
    stream: async function* () {
      llmCalls++
      yield { type: 'text-delta', index: 0, text: '{"user": [["用户希望响应速度达到 1 秒", "s1"]]}' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const tools = new Map(), hooks = new Map(), dis = []
  apply({
    logger: { info() {}, warn: () => {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
    llm,
  }, { enabled: true, embedBackend: 'off', autoInject: false, observeOnCompaction: true, observeProvider: 'fake', observeModel: 'm1' })
  const msg = (role, i) => ({ role, content: [{ type: 'text', text: `长消息${i} ` + '长'.repeat(3900) }] })
  const messages = Array.from({ length: 5 }, (_, i) => msg(i % 2 ? 'assistant' : 'user', i))
  await hooks.get('agent/pre-step')(
    { agent: { id: 'sess-qf-trim' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )
  await tools.get('memory_remember').handler({ category: 'fact', title: '触发 capture 的显式条目', text: '这是一条显式记忆，用于触发 captureDelta。', score: 0.8 })
  assert.ok(llmCalls > 0, '长消息被裁到 <4 条后，observation 抽取仍应触发（之前 turns.length - from < 4 会永停）')
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path.join(home, 'memory', 'loom.db'))
  assert.ok(db.prepare("SELECT count(*) n FROM memory WHERE kind='observation'").get().n >= 1, '应落库 observation')
  db.close()
  for (const d of dis) { try { d() } catch {} }
  fs.rmSync(home, { recursive: true, force: true })
}

console.log('quality-fixes.test OK')
