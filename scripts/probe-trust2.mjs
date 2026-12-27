// 信任门最小复现：一份"外来库"（有数据、无 .origin）→ 不注入 → /memory trust → 应立即注入。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-trust2-'))
const mem = path.join(home, 'memory')
fs.mkdirSync(mem, { recursive: true })
process.env.DSH_HOME = home

// 先用插件自己写几条（这样 FTS/向量都在），再删掉 .origin 冒充外来库
{
  const t = new Map(); const d = []
  apply({
    logger: { info() {}, warn() {} },
    tools: { register: (x) => (t.set(x.name, x), () => {}) },
    commands: { register: () => () => {} },
    on: () => () => {},
    effect: (f) => { const x = f(); if (typeof x === 'function') d.push(x) },
    get: () => undefined,
  }, { enabled: true, embedBackend: 'off', autoInject: false })
  for (let i = 0; i < 4; i++) {
    await t.get('memory_remember').handler({
      category: 'fact', title: `端口样本 ${i}`, text: `openGauss 端口是 ${5432 + i}，转发与监听配置写在 pg_hba 里。`, score: 0.8,
    })
  }
  for (const f of d) { try { f() } catch {} }
}
fs.rmSync(path.join(mem, '.origin'), { force: true })

// 唯一实例
const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const logs = []; const dis = []
apply({
  logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push('WARN ' + String(m)) },
  tools: { register: (x) => (tools.set(x.name, x), () => {}) },
  commands: { register: (x) => (cmds.set(x.name, x), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const x = f(); if (typeof x === 'function') dis.push(x) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: true })

const preStep = (hooks.get('agent/pre-step') ?? [])[0]
const run = async (sid) => {
  const msgs = [{ role: 'user', content: [{ type: 'text', text: 'openGauss 的端口是多少' }] }]
  const d = await preStep({ agent: { id: sid }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
  const tail = (d?.messages ?? []).slice(-1)[0]
  const text = Array.isArray(tail?.content) ? tail.content.map((b) => b?.text ?? '').join('') : ''
  return { injected: text.includes('【记忆】'), text }
}

const a = await run('t-before')
console.log(`信任前：注入=${a.injected}  文本=${JSON.stringify(a.text.slice(0, 30))}`)

const out = String(await cmds.get('memory').handler('trust'))
console.log('trust →', out.slice(0, 50))

const b = await run('t-after')
console.log(`信任后：注入=${b.injected}  文本=${JSON.stringify(b.text.slice(0, 60))}`)
console.log(a.injected === false && b.injected === true ? '✓ 信任门与 trust 命令行为正确' : '✗ 缺陷：trust 未即时生效')

console.log('日志:', logs.filter((l) => /loom/.test(l)).join(' | ').slice(0, 240))
for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}