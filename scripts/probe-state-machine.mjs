// 状态机深挖：已删除/已取代/已归档的行上还能做什么？
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-sm-'))
process.env.DSH_HOME = home
const tools = new Map(); const dis = []
apply({
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: () => () => {},
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: false })

const { DatabaseSync } = await import('node:sqlite')
const dbp = path.join(home, 'memory', 'loom.db')
const q = (s, ...a) => { const d = new DatabaseSync(dbp); try { return d.prepare(s).all(...a) } finally { d.close() } }

const mem = await tools.get('memory_remember').handler({
  category: 'fact', title: '状态机测试条目', text: '这条用于验证已删除行被更新时会不会复活，长度足够过阈值。', score: 0.8,
})
const id = mem.id
console.log(`创建 ${id}`)

await tools.get('memory_forget').handler({ id })
console.log('删除后:', JSON.stringify(q('SELECT status, valid_to, superseded_by, title FROM memory WHERE id=?', id)[0]))

const upd = await tools.get('memory_update').handler({ id, text: '删除之后又被更新了一次，正文更长一些以保证不被忽略。' })
console.log('update 返回:', JSON.stringify(upd))
console.log('update 后:', JSON.stringify(q('SELECT status, valid_to, title, text FROM memory WHERE id=?', id)[0]))
console.log('历史条数:', q('SELECT count(*) c FROM memory_history WHERE memory_id=?', id)[0].c)
console.log('是否出现在检索引:', (await tools.get('memory_search').handler({ query: '删除之后又被更新', limit: 5 })).hits?.length ?? 0)

// 再试：已取代的行
const a = await tools.get('memory_remember').handler({ category: 'user', title: '偏好 A', text: '用户喜欢先看结论再看细节，这条会被取代。', score: 0.8 })
const b = await tools.get('memory_remember').handler({ category: 'user', title: '偏好 A', text: '用户喜欢先看结论再看细节，这条会被取代。', score: 0.8 })
console.log('\n重复写同一内容:', JSON.stringify({ a: a.action, b: b.action, sameId: a.id === b.id }))

// 归档行上 update
const c = await tools.get('memory_remember').handler({ category: 'fact', title: '待归档', text: '这条稍后会被手动标成 archived，用来验证归档行能否被更新复活。', score: 0.8 })
{ const d = new DatabaseSync(dbp); d.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=? WHERE id=?").run(Date.now(), c.id); d.close() }
console.log('\n归档后 update:', JSON.stringify(await tools.get('memory_update').handler({ id: c.id, text: '归档之后更新的内容，看看能不能改。' })))
console.log('归档行现状:', JSON.stringify(q('SELECT status, stage, valid_to FROM memory WHERE id=?', c.id)[0]))

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}