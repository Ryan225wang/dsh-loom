// 测当前会话里 dsh-loom 的实际开销：pre-step（每一步都跑）到底多贵、钱花在哪。
//
// 用线上库的**副本**跑，避免污染真实数据。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const src = path.join(os.homedir(), '.dsh', 'memory')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-perf-'))
const dst = path.join(home, 'memory')
fs.mkdirSync(dst, { recursive: true })
fs.copyFileSync(path.join(src, 'loom.db'), path.join(dst, 'loom.db'))
// 关键：信任门要求 .origin；不拷它 → trusted=false → 直接 return，测出来的 10ms 是假的
if (fs.existsSync(path.join(src, '.origin'))) fs.copyFileSync(path.join(src, '.origin'), path.join(dst, '.origin'))
// 复制会话文件（原文块要用）
if (fs.existsSync(path.join(src, 'sessions'))) {
  fs.cpSync(path.join(src, 'sessions'), path.join(dst, 'sessions'), { recursive: true })
}
process.env.DSH_HOME = home

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
const t0 = Date.now()
apply({
  logger: { info: (m) => { if (process.env.LOOM_TIMING === '1') console.log('  [timing]', String(m)) }, warn: (m) => console.log('  [warn]', String(m).slice(0, 100)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => (hooks.set(n, f), () => {}),
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, {
  enabled: true, embedBackend: 'cpu',
  embedModelPath: process.env.LOOM_MODEL_DIR || '',
  autoInject: true,
})
const bootMs = Date.now() - t0

const preStep = hooks.get('agent/pre-step')
const search = tools.get('memory_search')

// 构造一段真实的对话尾巴（用户问题 + 助手回答交替）
const QUESTIONS = [
  'openGauss 现在怎么启动的？',
  'WSL 里那个发行版叫什么',
  '端口转发失效了怎么办',
  '记忆插件的重判开关怎么打开',
  '知识库的题库删干净了吗',
  '上次 GC 删掉的记忆怎么恢复',
]

function messagesFor(q, n = 6) {
  const out = []
  for (let i = 0; i < n; i++) {
    out.push({ role: 'user', content: [{ type: 'text', text: i === n - 1 ? q : `前置问题 ${i}：记忆插件的参数是什么` }] })
    out.push({ role: 'assistant', content: [{ type: 'text', text: `回答 ${i}：稍等，我查一下记忆。` }] })
  }
  return out
}

// 预热（模型加载）
await search.execute({ query: '预热', limit: 1 })

// ★ 等后台回填/预热跑完再测，否则测到的是"启动忙时"的延迟，不是稳态。
const cmd = cmds.get('memory')
const deadline = Date.now() + 180_000
let pending = -1
while (Date.now() < deadline) {
  await new Promise((r) => setTimeout(r, 2000))
  const out = String(await cmd.handler('doctor').catch(() => ''))
  const m = out.match(/待编码 \*\*(\d+)\*\*/)
  pending = m ? Number(m[1]) : -1
  if (pending === 0) break
}
console.log(`启动回填完成，pending=${pending}`)
await new Promise((r) => setTimeout(r, Number(process.env.SETTLE ?? 3000)))   // 让线程/教训向量预热也结束

const step = []
const multi = []
for (let round = 0; round < 3; round++) {
  for (const q of QUESTIONS) {
    const messages = messagesFor(q)
    const t = Date.now()
    await preStep({ agent: { id: 'perf' }, messages }, async () => ({ kind: 'enter', messages }))
    step.push(Date.now() - t)
    // 同一轮连续 5 步（模拟真实 18 步/轮）：应当只有第一步真正检索
    const t2 = Date.now()
    for (let k = 0; k < 5; k++) {
      await preStep({ agent: { id: 'perf' }, messages }, async () => ({ kind: 'enter', messages }))
    }
    multi.push(Date.now() - t2)
  }
}

const s = []
for (const q of QUESTIONS) {
  const t = Date.now()
  await search.execute({ query: q, limit: 5 })
  s.push(Date.now() - t)
}

const stat = (a) => {
  const v = [...a].sort((x, y) => x - y)
  const p = (q) => v[Math.min(v.length - 1, Math.floor(q * v.length))]
  return { n: v.length, p50: p(0.5), p95: p(0.95), avg: Math.round(v.reduce((x, y) => x + y, 0) / v.length) }
}

console.log(`插件 apply: ${bootMs}ms`)
const S = stat(step), T = stat(s)
console.log(`\nagent/pre-step（每一步都跑）: n=${S.n} p50 ${S.p50}ms · p95 ${S.p95}ms · avg ${S.avg}ms`)
console.log(`memory_search（只在你调用时跑）: n=${T.n} p50 ${T.p50}ms · avg ${T.avg}ms`)
const M = stat(multi)
console.log(`同一轮内续步（5 步合计）: p50 ${M.p50}ms · avg ${M.avg}ms  → 每步 ${Math.round(M.avg / 5)}ms`)
console.log(`\n粗算：一次 10 轮对话（每轮 18 步）≈ ${((S.avg + (M.avg / 5) * 17) * 10 / 1000).toFixed(1)}s 纯开销`)

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}