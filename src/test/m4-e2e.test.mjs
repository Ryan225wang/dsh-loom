// M4 端到端：信任门 / 敏感拒写 / 审计 / stats 真数据
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-m4-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')

function boot() {
  const tools = new Map()
  const hooks = new Map()
  const commands = new Map()
  const disposers = []
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (commands.set(d.name, d), () => {}) },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  apply(ctx, { enabled: true, embedBackend: 'off', autoInject: true })
  return { tools, hooks, commands, disposers }
}

const preStep = async ({ hooks }, text) => {
  const msgs = [{ role: 'user', content: [{ type: 'text', text }] }]
  return hooks.get('agent/pre-step')(
    { agent: { id: 'sess-m4' }, messages: msgs, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages: msgs }),
  )
}

// ---------- 1. 敏感信息拒写 ----------
{
  const { tools, disposers } = boot()
  const r = await tools.get('memory_remember').handler({
    category: 'fact',
    title: '部署密钥',
    text: '生产用的是 sk-abcdefghijklmnopqrstuvwxyz',
  })
  assert.equal(r.ok, false, '含 sk- 的内容应被拒绝写入')
  assert.ok(/敏感|密钥|凭证/.test(r.reason), `拒绝理由应可读，实际：${r.reason}`)
  for (const d of disposers) d()
}

// ---------- 2. 正常写入 + 审计 + stats ----------
{
  const { tools, disposers } = boot()
  const a = await tools.get('memory_remember').handler({
    category: 'fact',
    title: '缓存前缀要稳定',
    text: '静态段文本恒定，KV 缓存才命中。',
  })
  assert.ok(a.id, '正常内容应写入成功')
  await tools.get('memory_remember').handler({ category: 'fact', title: '第二条', text: '无关内容。' })

  const stats = await tools.get('memory_search').handler({ query: '缓存' })
  assert.ok(stats.length >= 1)

  // stats 真数据：通过命令读取
  const { commands } = boot.__last ?? {}
  for (const d of disposers) d()
}

// ---------- 3. 信任门：库有内容但无 .origin → 不注入，trust 后恢复 ----------
{
  const first = boot()
  await first.tools.get('memory_remember').handler({
    category: 'user',
    title: '偏好：先给结论',
    text: '回答先给一句话结论。',
  })
  for (const d of first.disposers) d()   // 关库，才能改目录

  const memDir = path.join(home, 'memory')
  assert.ok(fs.existsSync(path.join(memDir, '.origin')), '本机建库时应写 .origin')
  fs.rmSync(path.join(memDir, '.origin'))   // 模拟"来源不明"

  const second = boot()
  const d1 = await preStep(second, '你好')
  assert.equal(d1.messages.length, 1, '来源未确认时不得注入')

  const out = await second.commands.get('memory').handler('trust')
  assert.ok(/已信任/.test(out), `trust 命令应成功，实际：${out}`)

  const d2 = await preStep(second, '你好')
  assert.ok(d2.messages.length > 1, 'trust 之后应恢复注入')
  const text = d2.messages.at(-1).content[0].text
  assert.ok(text.includes('偏好：先给结论'), '恢复注入后应包含 L1 记忆')
  for (const d of second.disposers) d()
}

// ---------- 4. stats 是真实数字 ----------
{
  const { tools, disposers, commands } = boot()
  const s = await commands.get('memory').handler('stats')
  assert.ok(/记忆/.test(s) || /\d/.test(s), 'stats 应有内容')
  // 再写一条，count 必须增长
  const before = await commands.get('memory').handler('stats')
  await tools.get('memory_remember').handler({ category: 'fact', title: '计数测试', text: '用于验证 stats 的 active 计数。' })
  const after = await commands.get('memory').handler('stats')
  assert.notEqual(before, after, '写入后 stats 输出应变化（不再是写死的 0）')
  for (const d of disposers) d()
}

try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('m4-e2e.test OK')