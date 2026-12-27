// 不变量探测：GC 隔离、导入导出往返、压缩入库、极端文本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-inv-'))
process.env.DSH_HOME = home
const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []; const warns = []
apply({
  logger: { info() {}, warn: (m) => warns.push(String(m).slice(0, 140)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: false })

const { DatabaseSync } = await import('node:sqlite')
const dbp = path.join(home, 'memory', 'loom.db')
const one = (s, ...a) => { const d = new DatabaseSync(dbp); try { return d.prepare(s).get(...a) } finally { d.close() } }
const all = (s, ...a) => { const d = new DatabaseSync(dbp); try { return d.prepare(s).all(...a) } finally { d.close() } }
const bad = []
const check = (ok, msg) => { if (!ok) bad.push(msg) }

// ---------- ① GC 隔离 ----------
for (let i = 0; i < 15; i++) {   // 会话写配额 20，这里留余量
  await tools.get('memory_remember').handler({
    category: 'fact', title: `GC 样本 ${i}`, text: `这是第 ${i} 条用于验证隔离区行为的记忆正文，重复内容让它更容易被合并或淘汰。`, score: 0.4,
  })
}
const before = Number(one("SELECT count(*) c FROM memory WHERE status='active'").c)
const { gc } = await import('../dist/dsh-loom/lib/lifecycle/decay.js')
const { openDb } = await import('../dist/dsh-loom/lib/store/db.js')
const gdb = openDb(dbp)
const r1 = gc(gdb, { maxItems: 5, maxBytes: 1 << 30, now: Date.now() })
gdb.close()
console.log('gc(maxItems=5):', JSON.stringify(r1))
const afterActive = Number(one("SELECT count(*) c FROM memory WHERE status='active'").c)
const archived = Number(one("SELECT count(*) c FROM memory WHERE status='archived'").c)
console.log(`active ${before} → ${afterActive} · archived ${archived}`)
check(afterActive < before, 'GC 未隔离任何行（maxItems 收紧后应有变化）')
check(archived > 0, '隔离区为空：GC 可能又把行硬删了')

// 恢复一条
const victim = all("SELECT id FROM memory WHERE status='archived' LIMIT 1")[0]
if (victim) {
  const out = await cmds.get('memory').handler(`restore ${victim.id}`)
  console.log('restore:', String(out).slice(0, 60))
  const row = one('SELECT status, valid_to, stage FROM memory WHERE id=?', victim.id)
  check(row.status === 'active' && row.valid_to === null, `恢复后状态不对: ${JSON.stringify(row)}`)
}

// ---------- ② 导出 → 导入往返 ----------
const exported = await cmds.get('memory').handler('export')
const jsonl = String(exported)
const lines = jsonl.split('\n').filter((l) => l.trim().startsWith('{'))
console.log(`导出 ${lines.length} 行`)
const reimport = await cmds.get('memory').handler(`import ${lines[0]}`)
console.log('导入单行:', String(reimport).slice(0, 80))
check(!/undefined|NaN/.test(String(reimport)), `导入返回可疑: ${String(reimport).slice(0, 60)}`)

// ---------- ③ 压缩事件（未配模型） ----------
const onEvent = (hooks.get('session/event') ?? [])[0]
try {
  onEvent({ id: 'sess-c' }, {
    type: 'compaction/summary', seq: 42,
    data: { summary: [{ type: 'text', text: '压缩摘要：本轮讨论了 openGauss 的启动方式与端口转发。' }] },
  })
  await new Promise((r) => setTimeout(r, 300))
  const digests = Number(one("SELECT count(*) c FROM memory WHERE source_kind='compaction'").c)
  console.log('digest 行数:', digests)
  check(digests > 0, '压缩事件没有写入 digest（observeOnCompaction 关闭时 digest 仍应入库）')
} catch (err) {
  bad.push(`压缩事件抛错: ${err?.message}`)
}

// ---------- ④ 极端文本 ----------
const emoji = await tools.get('memory_remember').handler({
  category: 'fact', title: '😀 emoji 标题 "引号" \\ 反斜杠', text: '正文包含 emoji 😀🀄 与 JSON 特殊字符 {"a":1} \\ "b" 以及换行\n第二行。', score: 0.7,
})
console.log('emoji 写入:', JSON.stringify(emoji).slice(0, 80))
const longText = '很长的正文。'.repeat(3000)
const long = await tools.get('memory_remember').handler({ category: 'fact', title: '超长正文', text: longText, score: 0.7 })
const longRow = one('SELECT length(text) L FROM memory WHERE id=?', long.id)
console.log(`超长正文：输入 ${longText.length} 字 → 落库 ${longRow?.L} 字`)
check(Number(longRow?.L) <= 8000, '超长正文未被截断（可能撑爆上下文）')

const blank = await tools.get('memory_remember').handler({ category: 'fact', title: '   ', text: '只有空白的标题，正文正常。', score: 0.7 })
console.log('空白标题:', JSON.stringify(blank).slice(0, 80))

// ---------- ⑤ 数据库不变量 ----------
const orphanVec = Number(one('SELECT count(*) c FROM memory_vec v WHERE NOT EXISTS (SELECT 1 FROM memory m WHERE m.id=v.memory_id)').c)
const orphanEdge = Number(one('SELECT count(*) c FROM edge e WHERE NOT EXISTS (SELECT 1 FROM memory m WHERE m.id=e.src)').c)
const badStatus = all('SELECT status, count(*) c FROM memory GROUP BY status')
console.log('状态分布:', JSON.stringify(badStatus))
check(orphanVec === 0, `存在 ${orphanVec} 条孤儿向量`)
check(orphanEdge === 0, `存在 ${orphanEdge} 条悬空边`)

console.log('\n告警:', warns.length ? warns.join(' | ') : '（无）')
console.log(bad.length ? `\n发现 ${bad.length} 项异常：\n` + bad.map((x) => `  ✗ ${x}`).join('\n') : '\n全部不变量通过')

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}