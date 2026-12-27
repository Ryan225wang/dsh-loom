// 功能验证：三条新通道在**真实插件注入路径**里是否真的出现。
//
// 为什么必须单独做：上一轮就是"单测全绿、真 repo 里静默丢字段"。
// 这里不 mock 任何东西——真插件、真库、真 pre-step。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-fn-'))
process.env.DSH_HOME = home   // 插件读这个（lib/index.js:63），不是 DSH_LOOM_HOME

const tools = new Map()
const hooks = new Map()
const disposers = []

apply({
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: (name, fn) => {
    hooks.set(name, fn)
    return () => {}
  },
  effect: (fn) => {
    const d = fn()
    if (typeof d === 'function') disposers.push(d)
  },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: true })

const remember = tools.get('memory_remember')
const call = (a) => remember.execute(a)

// ① 偏好
await call({ category: 'user', title: '回答语言', text: '以后都用中文回答，不要中英混排。' })
// ② 值历史（两条同 key）
await call({ category: 'fact', title: '部署端口', text: '部署端口是 8080', valueKey: '部署 · 端口' })
await call({ category: 'fact', title: '部署端口更新', text: '部署端口改成 9090', valueKey: '部署 · 端口', changed: true })
// ③ 教训（与下面的请求词面不重叠）
await call({ category: 'lesson', title: '中文检索', text: '中文全文检索要做 bigram 切分，单字切分查不到东西', score: 0.8 })

const preStep = hooks.get('agent/pre-step')
if (!preStep) { console.log('✗ 没有 agent/pre-step 钩子'); process.exit(1) }

const messages = [{ role: 'user', content: '给这个库加个按意思查东西的功能' }]
const decision = await preStep({ agent: { id: 'sess-fn' }, messages, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages }))
const injected = (decision?.messages ?? []).slice(-1)[0]
const text = injected?.content?.map((b) => b.text ?? '').join('') ?? ''

console.log('注入文本（前 400 字）:\n' + text.slice(0, 400) + '\n')
const checks = [
  ['以【记忆】开头', text.startsWith('【记忆】')],
  ['含（偏好）块', text.includes('（偏好）')],
  ['偏好内容出现', text.includes('以后都用中文回答')],
  ['含（教训·动手前先看）', text.includes('（教训·动手前先看）')],
  ['注入字符数 ≤ 2200', text.length <= 2200],
]
for (const [name, ok] of checks) console.log(`${ok ? '✓' : '✗'} ${name}`)

// ④ 值历史：换一句会命中"部署端口"的话，看块是否出现
const messages2 = [{ role: 'user', content: '部署端口现在是多少来着？' }]
const d2 = await preStep({ agent: { id: 'sess-fn2' }, messages: messages2, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: messages2 }))
const text2 = (d2?.messages ?? []).slice(-1)[0]?.content?.map((b) => b.text ?? '').join('') ?? ''
console.log('\n第二轮注入（部署端口）:')
console.log(text2.slice(0, 320))
console.log(`${text2.includes('【值历史】') ? '✓' : '✗'} 含【值历史】块`)
console.log(`${/8080/.test(text2) && /9090/.test(text2) ? '✓' : '✗'} 值历史里同时有 8080 与 9090`)

for (const d of disposers) { try { d() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}