// 纯词法模式下的检索延迟与命中量（与之前 57ms 对照）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-lex-'))
const mem = path.join(HOME_DIR, 'memory')
fs.mkdirSync(mem, { recursive: true })
fs.copyFileSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'), path.join(mem, 'loom.db'))
process.env.DSH_HOME = HOME_DIR

const tools = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info: () => {}, warn: (m) => console.log('[warn]', String(m).slice(0, 120)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: () => () => {},
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: false })

console.log('doctor:', String(await cmds.get('memory').handler('doctor')).split('\n').slice(0, 3).join(' | '))
const search = tools.get('memory_search')
const QS = ['openGauss 端口是多少', '记忆插件的重判开关怎么开', '上次 GC 删了多少条记忆', '户型图怎么重画的', '路由器的管理地址', 'LoCoMo 全量 F1 是多少']
const lat = []
for (const q of QS) {
  const t = Date.now()
  const hits = await search.execute({ query: q, limit: 5 })
  lat.push(Date.now() - t)
  const list = Array.isArray(hits) ? hits : (hits?.hits ?? [])
  console.log(`[${q}] ${list.length} 条 / ${Date.now() - t}ms`)
  for (const h of list.slice(0, 2)) console.log(`   · ${String(h.title).slice(0, 56)}`)
}
lat.sort((a, b) => a - b)
console.log(`\n检索 p50 ${lat[Math.floor(lat.length / 2)]}ms · max ${lat[lat.length - 1]}ms`)
const th = tools.get('memory_threads')
const t0 = Date.now()
const r = await th.execute({ query: 'openGauss 部署', limit: 3 })
console.log(`memory_threads: ${(r?.threads ?? []).length} 条 / ${Date.now() - t0}ms →`, (r?.threads ?? []).map((x) => String(x.title).slice(0, 24)).join(' | '))
for (const f of dis) { try { f() } catch {} }
fs.rmSync(HOME_DIR, { recursive: true, force: true })