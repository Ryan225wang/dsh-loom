// 压缩事件 → digest 入库 的专项探测（未配模型时也必须安全）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cmp-'))
process.env.DSH_HOME = home
const hooks = new Map(); const dis = []; const warns = []
apply({
  logger: { info() {}, warn: (m) => warns.push(String(m).slice(0, 160)) },
  tools: { register: () => () => {} },
  commands: { register: () => () => {} },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, {
  enabled: true, embedBackend: 'off', autoInject: false,
  observeOnCompaction: false,        // 先关，验证 digest 仍然入库
})

const onEvent = (hooks.get('session/event') ?? [])[0]
const { DatabaseSync } = await import('node:sqlite')
const dbp = path.join(home, 'memory', 'loom.db')
const one = (s, ...a) => { const d = new DatabaseSync(dbp); try { return d.prepare(s).get(...a) } finally { d.close() } }

onEvent({ id: 'sess-c1' }, {
  type: 'compaction/summary', seq: 42,
  data: {
    // 真实事件形状：summary 是内容块数组，shadowedSeqs 是被压掉的事件序号
    summary: [{ type: 'text', text: '压缩摘要：本轮讨论了 openGauss 启动、端口转发与记忆插件的注入顺序。' }],
    shadowedSeqs: [3, 4, 5, 6],
    shadowedTokenCount: 1234,
    provider: 'qwen-token-plan-cn',
    model: 'deepseek-v4.1-flash',
  },
})
await new Promise((r) => setTimeout(r, 1500))

const rows = one("SELECT count(*) c FROM memory WHERE source_kind='compaction'")
console.log('digest 行数:', rows.c)
const sample = one("SELECT id,kind,title,length(text) L FROM memory WHERE source_kind='compaction' LIMIT 1")
console.log('样本:', JSON.stringify(sample))
console.log('告警:', warns.length ? warns.join(' | ') : '（无）')
console.log(rows.c > 0 ? '✓ 压缩摘要已入库' : '✗ 压缩摘要未入库（BUG）')

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}