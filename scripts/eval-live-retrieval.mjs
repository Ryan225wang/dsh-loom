// 量线上库重灌后的检索：延迟 + top5 抽样（与重灌前的 6 个查询对照）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-after-'))
const mem = path.join(HOME_DIR, 'memory')
fs.mkdirSync(mem, { recursive: true })
fs.copyFileSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'), path.join(mem, 'loom.db'))
process.env.DSH_HOME = HOME_DIR

const tools = new Map(); const dis = []
apply({
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: () => () => {},
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'cpu', embedModelPath: process.env.LOOM_MODEL_DIR, autoInject: false })

const search = tools.get('memory_search')
await search.execute({ query: '预热', limit: 1 })
await new Promise((r) => setTimeout(r, 3000))

const QUERIES = [
  'openGauss 端口是多少',
  '记忆插件的重判开关怎么开',
  '上次 GC 删了多少条记忆',
  '户型图怎么重画的',
  '路由器的管理地址',
  'LoCoMo 全量 F1 是多少',
]
const lat = []
for (const q of QUERIES) {
  const t = Date.now()
  const hits = await search.execute({ query: q, limit: 5 })
  lat.push(Date.now() - t)
  const list = Array.isArray(hits) ? hits : (hits?.hits ?? [])
  console.log(`\n[${q}] ${list.length} 条 / ${Date.now() - t}ms`)
  for (const h of list.slice(0, 3)) console.log(`  · ${String(h.title).slice(0, 66)} (${h.kind ?? ''})`)
}
lat.sort((a, b) => a - b)
console.log(`\n检索 p50 ${lat[Math.floor(lat.length / 2)]}ms · max ${lat[lat.length - 1]}ms`)
const dbSize = fs.statSync(path.join(mem, 'loom.db')).size
console.log(`库 ${(dbSize / 1048576).toFixed(1)}MB`)
for (const f of dis) { try { f() } catch {} }
fs.rmSync(HOME_DIR, { recursive: true, force: true })