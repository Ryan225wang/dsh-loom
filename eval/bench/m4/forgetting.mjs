// 遗忘实验：垃圾记忆到底会不会被清掉？
//
// 三组记忆：noise（低价值、从不被访问）、hot（被反复召回）、pinned（用户钉住）。
// 模拟时间推进，观察 sweep 后各组存活数。对比"只按 3τ 过期"与"冷记忆更早过期"。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const { openDb } = await import('../../../src/lib/store/db.js')
const repo = await import('../../../src/lib/store/repo.js')
const { sweep } = await import('../../../src/lib/lifecycle/decay.js')
const { makeRow, K } = await import('../../../src/lib/core.js')

const DAY = 86_400_000
const T0 = Date.UTC(2026, 0, 1)

function build() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-forget-'))
  const db = openDb(path.join(dir, 'loom.db'))
  const now = T0
  const add = (group, n, { category, hits = 0, pinned = 0 }) => {
    const row = makeRow(
      { category, title: `${group}-${category}-${n}`, text: `${group} 组的第 ${n} 条记录` },
      { scope: 'global', now },
    )
    row.pinned = pinned
    repo.insertMemory(db, row)
    if (hits) db.prepare('UPDATE memory SET hits = ? WHERE id = ?').run(hits, row.id)
    return row.id
  }
  for (let i = 0; i < 100; i++) add('noise', i, { category: 'fact' })            // 垃圾：从不被访问
  for (let i = 0; i < 10; i++) add('hot', i, { category: 'fact', hits: 7 })      // 热：被多次召回
  for (let i = 0; i < 2; i++) add('pin', i, { category: 'user', pinned: 1 })     // 钉住
  return { db, dir }
}

const alive = (db, where) =>
  db.prepare(`SELECT count(*) n FROM memory WHERE status='active' ${where}`).get().n

function run(label, days, opts) {
  const { db, dir } = build()
  const rows = []
  let prev = 0
  for (const d of days) {
    // 把"现在"推到 T0 + d 天；sweep 用 created_at + τ 判定，等价于时间流逝
    sweep({ db, repo, now: T0 + d * DAY }, opts)
    const cold = alive(db, 'AND hits = 0 AND pinned = 0')
    const hot = alive(db, 'AND hits > 0 AND pinned = 0')
    const pin = alive(db, 'AND pinned = 1')
    rows.push({ day: d, cold, hot, pin })
    prev = cold
  }
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
  return { label, rows }
}

const DAYS = [7, 14, 30, 60, 90, 135, 180, 270, 365]

// coldFactor = 3 精确复现"修改前"的行为（所有记忆一律 3τ）；不传则走新的冷/热分层。
const before = run('修改前：一律 3τ', DAYS, { coldFactor: K.THREE_TAU })
const after = run('修改后：冷记忆 1τ / 热记忆 3τ', DAYS)

const print = (r) => {
  console.log(`\n${r.label}`)
  console.log('  天   ' + r.rows.map((x) => String(x.day).padStart(5)).join(''))
  console.log('  垃圾 ' + r.rows.map((x) => String(x.cold).padStart(5)).join(''))
  console.log('  热   ' + r.rows.map((x) => String(x.hot).padStart(5)).join(''))
  console.log('  钉住 ' + r.rows.map((x) => String(x.pin).padStart(5)).join(''))
}
print(before)
print(after)

// 结论性断言：修改前，垃圾记忆在 270 天内一条都不会被清掉
const before270 = before.rows.find((x) => x.day === 270)
assert.equal(before270.cold, 100, `修改前应到 270 天仍保留全部垃圾记忆，实际 ${before270.cold}`)

// 修改后：垃圾在 1τ（90 天）后开始回收，135 天清零
const after135 = after.rows.find((x) => x.day === 135)
assert.equal(after135.cold, 0, `修改后 135 天垃圾应清零，实际 ${after135.cold}`)
assert.equal(after135.hot, 10, '热记忆不得被误删')
assert.equal(after135.pin, 2, '钉住不得被误删')

// 热记忆仍按 3τ：270 天时还在，365 天时到期
const after270 = after.rows.find((x) => x.day === 270)
assert.equal(after270.hot, 10, `热记忆在 270 天应仍在，实际 ${after270.hot}`)
const after365 = after.rows.find((x) => x.day === 365)
assert.equal(after365.hot, 0, '热记忆应在 3τ 后到期')

console.log('\nforgetting probe OK')