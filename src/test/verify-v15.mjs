// 端到端验收：三项新功能在真库上是否真的работает（不是单测，是行为验证）。
import { openDb, migrate } from '../lib/store/db.js'
import { writeMemory } from '../lib/lifecycle/write.js'
import { selectPreferences, renderPreferences } from '../lib/lifecycle/preference.js'
import { valueHistoryOf, renderValueHistory, upsertValue } from '../lib/lifecycle/values.js'

const db = openDb(':memory:')
migrate(db)

// 最小 repo（够 writeMemory 用）
const repo = {
  findByHash: (d, h) => d.prepare('SELECT * FROM memory WHERE hash = ?').get(h) ?? null,
  insertMemory: (d, row) => {
    const keys = Object.keys(row)
    d.prepare(`INSERT INTO memory (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map((k) => row[k]))
    return { inserted: true }
  },
  getMemory: (d, id) => d.prepare('SELECT * FROM memory WHERE id = ?').get(id) ?? null,
  updateMemory: () => {},
  touchHits: () => {},
  insertEdge: () => ({ inserted: true }),
  setStatus: () => {},
  markSuperseded: () => {},
  insertHistory: () => {},
}

let n = 0
const deps = { db, repo, now: () => 1_700_000_000_000 + (n += 1000) }

async function w(input) {
  return writeMemory(deps, { kind: 'note', category: 'fact', ...input })
}

console.log('=== ① 偏好 ===')
await w({ category: 'user', title: '回答语言', text: '以后都用中文回答，不要中英混排。' })
await w({ category: 'user', title: '部署习惯', text: '部署前必须先跑 migrate。' })
await w({ category: 'fact', title: '路由器型号', text: '某品牌路由器。' })
const prefs = selectPreferences(db, { max: 5 })
console.log('识别出的偏好条数:', prefs.length, '（期望 2：一条显式偏好 + 一条"必须先"指令）')
for (const p of prefs) console.log('  ·', p.title, '→', String(p.text).slice(0, 30))
console.log('渲染块:', JSON.stringify(renderPreferences(prefs, 200)))

console.log('\n=== ② 值历史 ===')
const r1 = await w({ category: 'fact', title: '部署端口', text: '8080', valueKey: '部署 · 端口' })
const r2 = await w({ category: 'fact', title: '部署端口（更新）', text: '9090', valueKey: '部署 · 端口', changed: true })
console.log('第二次写入 action:', r2.action, '（supersede 表示被判为取代）')
const rows = valueHistoryOf(db, '部署 · 端口')
console.log('值历史条数:', rows.length)
console.log('渲染:', renderValueHistory('部署 · 端口', rows))

console.log('\n=== ③ 同值不重复 ===')
upsertValue(db, { key: '部署 · 端口', value: '9090', date: '2026-12-05' })
console.log('再写同值后条数:', valueHistoryOf(db, '部署 · 端口').length, '（期望不增加）')

console.log('\n=== ④ 冲突标记 ===')
upsertValue(db, { key: 'NAS · 容量', value: '200G' })
upsertValue(db, { key: 'NAS · 容量', value: '500G' })   // 没说变了
const cap = valueHistoryOf(db, 'NAS · 容量')
console.log('条数:', cap.length, '| 第二条 conflict:', cap[1]?.conflict, '（期望 1）')

db.close()