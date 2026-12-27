// 深入探测：L0 游标、导入导出往返、隔离区与条目上限、评分过滤。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-inv2-'))
process.env.DSH_HOME = home
const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []; const warns = []
apply({
  logger: { info() {}, warn: (m) => warns.push(String(m).slice(0, 150)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: true, sessionWriteCap: 100 })

const { DatabaseSync } = await import('node:sqlite')
const dbp = path.join(home, 'memory', 'loom.db')
const one = (s, ...a) => { const d = new DatabaseSync(dbp); try { return d.prepare(s).get(...a) } finally { d.close() } }
const bad = []
const check = (ok, msg) => { if (!ok) bad.push(msg) }

// ---------- ① L0 游标：重复事件不应让 last_l0_n 反复前进/倒退 ----------
const onEvent = (hooks.get('session/event') ?? [])[0]
const preStep = (hooks.get('agent/pre-step') ?? [])[0]
const S = { id: 'sess-l0' }
const mk = (role, text) => ({ role, source: { kind: role === 'assistant' ? 'model' : 'user' }, content: [{ type: 'text', text }] })

const first = [mk('user', '开场：先确认环境。')]
await preStep({ agent: { id: S.id }, messages: first, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages: first }))
const cursor0 = one('SELECT last_l0_n FROM session_cursor WHERE session_id=?', S.id)

for (let i = 0; i < 3; i++) {
  const text = `第 ${i} 轮：端口 ${9000 + i}，证书顺序，SNI，还有一堆要核对的细节。`
  onEvent(S, { type: 'user/message', data: mk('user', text) })
  onEvent(S, { type: 'assistant/message', data: { turn: 1, step: i + 2, message: mk('assistant', `回复 ${i}：先 TCP 后 TLS。`), stream: [] } })
  const msgs = [mk('user', text)]
  await preStep({ agent: { id: S.id }, messages: msgs, turn: 1, step: i + 2 }, async () => ({ kind: 'enter', messages: msgs }))
  // 同一条事件重复投递（宿主可能重复派发）
  onEvent(S, { type: 'user/message', data: mk('user', text) })
  await preStep({ agent: { id: S.id }, messages: msgs, turn: 1, step: i + 2 }, async () => ({ kind: 'enter', messages: msgs }))
}

const cursor1 = one('SELECT last_l0_n FROM session_cursor WHERE session_id=?', S.id)
const doc = one("SELECT count(*) c FROM doc").c
const chunk = one("SELECT count(*) c FROM chunk").c
console.log(`L0：doc=${doc} chunk=${chunk} cursor ${cursor0?.last_l0_n} → ${cursor1?.last_l0_n}`)
check(doc > 0, 'L0 未落盘')
check(Number(cursor1?.last_l0_n) >= Number(cursor0?.last_l0_n ?? 0), 'L0 游标倒退了')

// 重复投递不应产生重复段落
const dupText = one("SELECT count(*) c FROM (SELECT doc_id, start_line, end_line, count(*) n FROM chunk GROUP BY doc_id, start_line, end_line HAVING n > 1)").c
const dupIdx = one("SELECT count(*) c FROM chunk").c
console.log(`重复投递后的重复块组数：${dupText}（总块 ${dupIdx}）`)
check(Number(dupText) <= 1, `同一轮内容被写入 ${dupText} 次（重复投递未去重）`)

// 先写几条记忆，否则导出/导入是空转
for (let i = 0; i < 5; i++) {
  await tools.get('memory_remember').handler({
    category: 'fact', title: `导出样本 ${i}`, text: `第 ${i} 条用于验证导出导入往返的记忆正文，内容足够长以过阈值。`, score: 0.7,
  })
}

// ---------- ② 导出 → 新库导入 往返 ----------
const exp = String(await cmds.get('memory').handler('export'))
const lines = exp.split('\n').filter((l) => l.trim().startsWith('{'))
const beforeRows = Number(one("SELECT count(*) c FROM memory WHERE status='active'").c)
console.log(`导出 ${lines.length} 行 / 库内活跃 ${beforeRows}`)

const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-imp-'))
process.env.DSH_HOME = home2
const t2 = new Map(); const c2 = new Map(); const dis2 = []
apply({
  logger: { info() {}, warn: () => {} },
  tools: { register: (d) => (t2.set(d.name, d), () => {}) },
  commands: { register: (d) => (c2.set(d.name, d), () => {}) },
  on: () => () => {},
  effect: (f) => { const d = f(); if (typeof d === 'function') dis2.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: false })
const out = String(await c2.get('memory').handler(`import ${lines.join('\n')}`))
console.log('导入结果:', out.slice(0, 100))
const dbp2 = path.join(home2, 'memory', 'loom.db')
const one2 = (s, ...a) => { const d = new DatabaseSync(dbp2); try { return d.prepare(s).get(...a) } finally { d.close() } }
const afterRows = Number(one2("SELECT count(*) c FROM memory WHERE status='active'").c)
console.log(`新库活跃 ${afterRows} / 原库 ${beforeRows}`)
check(afterRows === beforeRows, `往返后条数不一致：${beforeRows} → ${afterRows}`)

// ---------- ③ 隔离区不计入条目上限 ----------
const { gc } = await import('../dist/dsh-loom/lib/lifecycle/decay.js')
const { openDb } = await import('../dist/dsh-loom/lib/store/db.js')
const gdb = openDb(dbp2)
const g1 = gc(gdb, { maxItems: 5, maxBytes: 1 << 30, now: Date.now() })
const arch = Number(one2("SELECT count(*) c FROM memory WHERE status='archived'").c)
const act = Number(one2("SELECT count(*) c FROM memory WHERE status='active'").c)
console.log(`GC：active ${act} · archived ${arch} · 阶段 ${g1.phase}`)
check(act <= 5, `条目上限未生效：active=${act} > 5`)
const g2 = gc(gdb, { maxItems: 5, maxBytes: 1 << 30, now: Date.now() })
console.log(`再跑一次 GC：quarantined=${g2.quarantined} deleted=${g2.deleted}`)
check(Number(g2.quarantined) === 0, '第二次 GC 又隔离了行（说明归档行被计入上限）')
gdb.close()

console.log('\n告警:', warns.length ? warns.join(' | ') : '（无）')
console.log(bad.length ? `\n发现 ${bad.length} 项异常：\n` + bad.map((x) => `  ✗ ${x}`).join('\n') : '\n全部通过')

for (const f of [...dis, ...dis2]) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }); fs.rmSync(home2, { recursive: true, force: true }) } catch {}