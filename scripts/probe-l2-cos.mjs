// 量 l2 候选的语义相关性：先看无关笔记（Docker/Xiaomi）与相关问题差多少，才能定门槛。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const HOME_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-l2probe-'))
const mem = path.join(HOME_DIR, 'memory')
fs.mkdirSync(mem, { recursive: true })
fs.copyFileSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'), path.join(mem, 'loom.db'))
process.env.DSH_HOME = HOME_DIR

const tools = new Map(); const cmds = new Map(); const dis = []
apply({
  logger: { info: () => {}, warn: () => {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: () => () => {},
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'cpu', embedModelPath: process.env.LOOM_MODEL_DIR, autoInject: false })

await cmds.get('memory').handler('trust')
const search = tools.get('memory_search')
await search.execute({ query: '预热', limit: 1 })
await new Promise((r) => setTimeout(r, 5000))

const { createEmbedder } = await import('../dist/dsh-loom/lib/embed/provider.js')
const e = createEmbedder({ embedBackend: 'cpu', embedModelPath: process.env.LOOM_MODEL_DIR })
await e.load?.(); await e.ready?.()
const { openDb } = await import('../dist/dsh-loom/lib/store/db.js')
const db = openDb(path.join(mem, 'loom.db'))

const cos = (a, b) => {
  let d = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return d / (Math.sqrt(na) * Math.sqrt(nb) || 1)
}

for (const q of ['我的记忆插件的记忆模型是什么样的', '我wsl安装open Euler和openGauss 是什么版本的']) {
  const [qe] = await e.embed([q])
  const hits = await search.execute({ query: q, limit: 8 })
  const list = Array.isArray(hits) ? hits : (hits?.hits ?? [])
  console.log(`\n[${q}] 返回 ${list.length} 条`)
  for (const h of list) {
    const row = db.prepare('SELECT embedding FROM memory_vec WHERE memory_id = ?').get(h.id)
    // BLOB → Float32Array 必须按字节视图，不能 Float32Array.from(Uint8Array)
    const v = row?.embedding
      ? new Float32Array(row.embedding.buffer, row.embedding.byteOffset, row.embedding.byteLength / 4)
      : null
    const c = v ? cos(qe.dense, v) : NaN
    console.log(`  cos ${Number.isNaN(c) ? '  — ' : c.toFixed(3)}  ${String(h.title).slice(0, 54)}`)
  }
}
db.close()
for (const f of dis) { try { f() } catch {} }
fs.rmSync(HOME_DIR, { recursive: true, force: true })