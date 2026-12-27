// 用测试会话里的真实问题复现注入，看清理后的效果。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-repro-'))
const mem = path.join(HOME_DIR, 'memory')
fs.mkdirSync(mem, { recursive: true })
fs.copyFileSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'), path.join(mem, 'loom.db'))
fs.cpSync(path.join(os.homedir(), '.dsh', 'memory', 'sessions'), path.join(mem, 'sessions'), { recursive: true })
process.env.DSH_HOME = HOME_DIR

const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info: (m) => { if (process.env.LOOM_TIMING === '1') console.log('  [t]', String(m).slice(0,150)) }, warn: (m) => console.log('[warn]', String(m).slice(0, 100)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: process.env.EMB || 'off', embedModelPath: process.env.LOOM_MODEL_DIR, autoInject: true })

await cmds.get('memory').handler('trust')
await tools.get('memory_search').execute({ query: '预热', limit: 1 })
await new Promise((r) => setTimeout(r, 8000))
const preStep = hooks.get('agent/pre-step')[0]

const QS = ['我wsl安装open Euler和openGauss 是什么版本的', '我的记忆插件的记忆模型是什么样的']
for (const q of QS) {
  const msgs = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: q }] }]
  // 用真实会话 id，验证"排除当前会话原文"是否生效
  const d = await preStep({ agent: { id: 'session-41271f77-e4ab-4389-bdab-15ae1142487b' }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
  const tail = (d?.messages ?? []).slice(-1)[0]
  const text = Array.isArray(tail?.content) ? tail.content.map((b) => b?.text ?? '').join('') : ''
  const parts = ['【记忆】', '（偏好）', '（教训', '【值历史】', '【相关原文】'].filter((p) => text.includes(p))
  console.log(`\n[${q}] 注入 ${text.length} 字 · ${parts.join(' ')}`)
  if (process.env.DUMP === '1') {
    console.log(text)
  } else {
    for (const sec of text.split(/\n(?=【|（偏好）|（教训)/)) {
      const lines = sec.split('\n').filter(Boolean)
      console.log(`  ${lines[0].slice(0, 18)} · ${sec.length} 字 · ${lines.length} 行`)
    }
  }
}
for (const f of dis) { try { f() } catch {} }
fs.rmSync(HOME_DIR, { recursive: true, force: true })