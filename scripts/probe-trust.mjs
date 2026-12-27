// 信任门专项：把"别处的库"（有数据、没有 .origin）放进新 home，应当拒绝注入。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-trust-'))
const mem = path.join(home, 'memory')
fs.mkdirSync(mem, { recursive: true })

// 先用本机建一个"有数据"的库，再把 .origin 删掉，模拟"从别处拷来的库"
process.env.DSH_HOME = home
const mk = () => new Promise((resolve) => {
  const tools = new Map(); const hooks = new Map(); const dis = []
  apply({
    logger: { info() {}, warn: () => {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
    effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
    get: () => undefined,
  }, { enabled: true, embedBackend: 'off', autoInject: true })
  resolve({ tools, hooks, dis })
})

{
  const { tools, dis } = await mk()
  for (let i = 0; i < 5; i++) {
    await tools.get('memory_remember').handler({
      category: 'fact', title: `信任门样本 ${i}`, text: `第 ${i} 条用来验证信任门的记忆，openGauss 端口 5432 与转发细节。`, score: 0.8,
    })
  }
  for (const f of dis) { try { f() } catch {} }
}

const originPath = path.join(mem, '.origin')
console.log('本机建库后 .origin 存在:', fs.existsSync(originPath))
if (fs.existsSync(originPath)) fs.rmSync(originPath)
console.log('已删除 .origin（模拟外部库）')

// 重新加载插件（新进程语义：重新 apply）
delete globalThis.__loomLoaded
const { hooks, dis } = await mk()
const preStep = (hooks.get('agent/pre-step') ?? [])[0]
const msgs = [{ role: 'user', content: [{ type: 'text', text: 'openGauss 的端口是多少' }] }]
const d = await preStep({ agent: { id: 'sess-trust2' }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
const tail = (d?.messages ?? []).slice(-1)[0]
const injected = Array.isArray(tail?.content) ? tail.content.map((b) => b?.text ?? '').join('') : ''
console.log(`未受信的库：最后一条消息 ${JSON.stringify(injected.slice(0, 40))}（长度 ${injected.length}）`)
console.log(injected.includes('【记忆】') ? '✗ 信任门失效（仍然注入了内容）' : '✓ 信任门生效（未注入，最后一条就是用户原话）')

// 标注信任后应当放行
const cmds = new Map()
{
  const t = new Map(); const h = new Map(); const ds = []
  const logs = []
  apply({
    logger: { info: (m) => logs.push(String(m)), warn: (m) => logs.push('WARN ' + String(m)) },
    tools: { register: (x) => (t.set(x.name, x), () => {}) },
    commands: { register: (x) => (cmds.set(x.name, x), () => {}) },
    on: (n, f) => { if (!h.has(n)) h.set(n, []); h.get(n).push(f); return () => {} },
    effect: (f) => { const dd = f(); if (typeof dd === 'function') ds.push(dd) },
    get: () => undefined,
  }, { enabled: true, embedBackend: 'off', autoInject: true })
  const sr = await t.get('memory_search').handler({ query: 'openGauss 端口', limit: 3 })
  const list = Array.isArray(sr) ? sr : (sr?.hits ?? [])
  console.log('检索验证:', list.length, '条命中 →', JSON.stringify(list.slice(0, 2)).slice(0, 160))
  console.log('doctor(信任前):', String(await cmds.get('memory').handler('doctor')).split('\n').filter(l=>/信任|来源/.test(l)).join(' | ').slice(0,120))
  console.log('trust:', String(await cmds.get('memory').handler('trust')).slice(0, 50))
  console.log('doctor(信任后):', String(await cmds.get('memory').handler('doctor')).split('\n').filter(l=>/信任|来源/.test(l)).join(' | ').slice(0,120))
  const ps = (h.get('agent/pre-step') ?? [])[0]
  const d2 = await ps({ agent: { id: 'sess-trust3' }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
  const t2 = (d2?.messages ?? []).slice(-1)[0]
  const inj2 = Array.isArray(t2?.content) ? t2.content.map((b) => b?.text ?? '').join('') : ''
  console.log(`消息条数 ${msgs.length} → ${(d2?.messages ?? []).length}`)
  console.log(`受信后：最后一条 ${JSON.stringify(inj2.slice(0, 40))}（长度 ${inj2.length}）`)
  console.log(inj2.includes('【记忆】') ? '✓ trust 之后恢复注入' : '✗ trust 之后仍然不注入')
  console.log('内部日志:', logs.filter((l) => /loom/.test(l)).slice(0, 4).join(' | ').slice(0, 300))
  for (const f of ds) { try { f() } catch {} }
}

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}