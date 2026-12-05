// 两阶段验证：先在"向量关闭"下写入（全部 pending），再以"向量开启"重新加载插件，
// 看启动回填能否把老数据补上——这正是用户遇到问题的那条路径。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-bf2-'))
process.env.DSH_HOME = home
const MODEL = process.env.LOOM_MODEL_DIR || new URL('../eval/bench/m0/models/bge-m3-sparse', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

function boot(config) {
  const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
  apply({
    logger: { info: (m) => { if (/回填|embed/i.test(m)) console.log('  [log]', m) }, warn: (m) => console.log('  [warn]', m) },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
    on: (n, f) => (hooks.set(n, f), () => {}),
    effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
    get: () => undefined,
  }, config)
  return { tools, cmds, dis }
}

const FACTS = [
  ['路由拨号', '中兴 BE5100 Pro，IPv4 桥接，DHCP 分配 100.64.0.0/10 段'],
  ['端口转发', '外网 31943 转发到内网 443，先确认 TCP 连通性再谈 SNI'],
  ['证书签发', 'Caddy 自动申请，域名解析必须先生效，否则 challenge 失败'],
  ['数据库迁移', 'schema v15 只加列不重建表，避免 CHECK 约束导致整表拷贝'],
  ['向量后端', 'DirectML 首次加载约 4 秒，CPU 约 2.5 秒'],
  ['回填策略', '启动时后台清空 pending，不依赖新开会话'],
]

// ---- 阶段 1：向量关闭，写入（全部 pending）----
{
  const { tools, cmds, dis } = boot({ enabled: true, embedBackend: 'off', autoInject: false, sessionWriteCap: 500 })
  for (const [title, text] of FACTS) await tools.get('memory_remember').execute({ category: 'fact', title, text, score: 0.7 })
  console.log('阶段1（off）写入后：')
  console.log(await cmds.get('memory').handler('doctor'))
  for (const f of dis) { try { f() } catch {} }
}

// ---- 阶段 2：向量开启，重新加载（应触发启动回填）----
console.log('\n阶段2（cpu）重新加载插件...')
{
  const { cmds, dis } = boot({
    enabled: true, embedBackend: 'cpu', embedModelPath: MODEL, autoInject: false, sessionWriteCap: 500,
  })
  console.log('刚加载：\n' + (await cmds.get('memory').handler('doctor')))
  await new Promise((r) => setTimeout(r, 25_000))
  console.log('\n等 25 秒（后台回填）：\n' + (await cmds.get('memory').handler('doctor')))
  for (const f of dis) { try { f() } catch {} }
}

try { fs.rmSync(home, { recursive: true, force: true }) } catch {}