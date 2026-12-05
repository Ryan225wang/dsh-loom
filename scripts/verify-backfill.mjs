// 验证向量回填：先写（模型未就绪 → pending），再让后台回填，最后用 doctor 判定。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-bf-'))
process.env.DSH_HOME = home
const MODEL = process.env.LOOM_MODEL_DIR || new URL('../eval/bench/m0/models/bge-m3-sparse', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: {
    info: (m) => { if (/回填|embed/i.test(m)) console.log('  [log]', m) },
    warn: (m) => console.log('  [warn]', m),
  },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => (hooks.set(n, f), () => {}),
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, {
  enabled: true, embedBackend: 'cpu', embedModelPath: MODEL,
  autoInject: false, sessionWriteCap: 500,
})

const remember = tools.get('memory_remember')
const FACTS = [
  ['路由拨号', '中兴 BE5100 Pro，IPv4 桥接，DHCP 分配 100.64.0.0/10 段'],
  ['端口转发', '外网 31943 转发到内网 443，需要先确认 TCP 连通性再谈 SNI'],
  ['证书签发', 'Caddy 自动申请，域名解析必须先生效，否则 challenge 失败'],
  ['数据库迁移', 'schema v15 只加列不重建表，避免 CHECK 约束导致的整表拷贝'],
  ['向量后端', 'DirectML 首次加载约 4 秒，CPU 约 2.5 秒，冷启动要留足预算'],
  ['回填策略', '启动时后台清空 pending，不依赖新开会话这个时机'],
  ['偏好层', '偏好不进检索排序，单独常驻块，固定小预算'],
  ['教训通道', '语义匹配优先，词法兜底，动作意图决定条数'],
  ['值历史', '同一 key 的多个值排成时间线，冲突显式标注'],
  ['会话扩展', '命中块回取整段会话，总预算 19200 字符'],
  ['评分闸门', '阈值 0.30，价值分只做 tiebreaker'],
  ['压缩摘要', '摘要只做索引键，不能当注入内容'],
]
for (const [title, text] of FACTS) {
  await remember.execute({ category: 'fact', title, text, score: 0.7 })
}
console.log(`已写入 ${FACTS.length} 条（文本互不相同，避免被归并）\n`)

const doctor = cmds.get('memory')
const show = async (label) => {
  const out = await doctor.handler('doctor')
  console.log(`--- ${label} ---\n${out}\n`)
}
await show('写入后立刻')

// 等后台回填（启动回填是 setTimeout(0)）
await new Promise((r) => setTimeout(r, 30_000))
await show('等 30 秒后')

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}