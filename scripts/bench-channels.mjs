// 统计 dsh-loom 各注入部件的实际贡献率 + 每步耗时分布。
// 目的：找出"代码在维护、但实际很少出现"的部件（精简候选）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const src = path.join(os.homedir(), '.dsh', 'memory')
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-chan-'))
const dst = path.join(home, 'memory')
fs.mkdirSync(dst, { recursive: true })
fs.copyFileSync(path.join(src, 'loom.db'), path.join(dst, 'loom.db'))
if (fs.existsSync(path.join(src, '.origin'))) fs.copyFileSync(path.join(src, '.origin'), path.join(dst, '.origin'))
process.env.DSH_HOME = home

const tools = new Map(); const hooks = new Map(); const dis = []
apply({
  logger: { info: (m) => { if (process.env.LOOM_TIMING === '1') console.log('  [t]', String(m)) }, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: (n, f) => (hooks.set(n, f), () => {}),
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'cpu', embedModelPath: process.env.LOOM_MODEL_DIR, autoInject: true })

await new Promise((r) => setTimeout(r, 15000))
const preStep = hooks.get('agent/pre-step')

// 20 个不同类型的问题（覆盖事实/时序/偏好/过程/无关）
const QS = [
  '路由器的管理地址是多少', '我的公网 IP 是什么', 'DDNS 做好了吗',
  '记忆插件的重判怎么开', '上次 GC 删了多少条记忆', 'openGauss 怎么启动的',
  '知识库现在有多少个源', '题库删干净了吗', '我刚说的偏好是什么',
  '今天几号', '帮我把这段代码格式化一下', '这个函数为什么会报错',
  '讲一下家庭服务器搭建过程', '我有几摊事', '线索池有多少条',
  '实体通道为什么关了', '向量后端用 dml 还是 cpu', '压缩摘要该不该进上下文',
  '记忆插件的阈值是多少', '你记得我的部署习惯吗',
]

// 域外问题：与库里的教训/事实**无关**，用来验证"没有相关记忆时是否还会硬塞"
const OOD = [
  '今天天气怎么样', '帮我写一首关于春天的诗', '1+1 等于几',
  '用 Python 打印九九乘法表', '推荐一部科幻电影', ' Explain quantum entanglement simply',
  '把这句话翻译成英文：你好世界', '周杰伦哪年出道', '怎么煮一碗面', '给我讲个笑话',
]

const rows = []
for (const qq of [...QS.map((x) => ({ q: x, ood: false })), ...OOD.map((x) => ({ q: x, ood: true }))]) {
  const q = qq.q
  const msgs = [
    { role: 'user', content: [{ type: 'text', text: `前一轮：${q}` }] },
    { role: 'assistant', content: [{ type: 'text', text: '……' }] },
    { role: 'user', content: [{ type: 'text', text: q }] },
  ]
  const t = Date.now()
  const d = await preStep({ agent: { id: `chan-${q}` }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
  const ms = Date.now() - t
  const last = (d?.messages ?? []).slice(-1)[0]
  const text = Array.isArray(last?.content) ? last.content.map((b) => b?.text ?? '').join('') : ''
  rows.push({
    q,
    ood: qq.ood,
    ms,
    chars: text.length,
    hasMemory: text.includes('【记忆】'),
    hasPref: text.includes('（偏好）'),
    hasLesson: text.includes('（教训'),
    hasHistory: text.includes('【值历史】'),
    hasBlocks: text.includes('【相关原文】'),
  })
}

const pct = (n) => `${n}/${rows.length} = ${Math.round((100 * n) / rows.length)}%`
const cnt = (k) => rows.filter((r) => r[k]).length
const withChars = rows.filter((r) => r.chars > 0)

const inD = rows.filter((r) => !r.ood)
const ood = rows.filter((r) => r.ood)
const rate = (arr, k) => `${arr.filter((r) => r[k]).length}/${arr.length} = ${Math.round((100 * arr.filter((r) => r[k]).length) / arr.length)}%`
console.log(`\n样本 ${rows.length}（域内 ${inD.length} / 域外 ${ood.length}）`)
console.log(`教训出现率：域内 ${rate(inD, 'hasLesson')} · 域外 ${rate(ood, 'hasLesson')}`)
console.log(`耗时: p50 ${[...rows.map((r) => r.ms)].sort((a, b) => a - b)[Math.floor(rows.length / 2)]}ms`)
console.log(`\n注入部件出现率:`)
console.log(`  【记忆】主块      ${pct(cnt('hasMemory'))}`)
console.log(`  （偏好）         ${pct(cnt('hasPref'))}`)
console.log(`  （教训）         ${pct(cnt('hasLesson'))}`)
console.log(`  【值历史】       ${pct(cnt('hasHistory'))}`)
console.log(`  【相关原文】     ${pct(cnt('hasBlocks'))}`)
console.log(`  完全空注入       ${pct(rows.length - withChars.length)}`)
if (withChars.length) {
  const sizes = withChars.map((r) => r.chars).sort((a, b) => a - b)
  console.log(`  非空注入字符 p50 ${sizes[Math.floor(sizes.length / 2)]} · max ${sizes[sizes.length - 1]}`)
}

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
