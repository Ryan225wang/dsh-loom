// M3 验收：衰减 / 过期 / 历史与审计裁剪 / 容量 GC（真库 node:sqlite + repo）
// 独立运行：node --experimental-sqlite test/decay.test.mjs
//
// 时钟：模块加载时钉住 NOW，所有 created_at / at 都相对它算，避免测试跑到一半跨毫秒。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { K } from '../lib/core.js'
import {
  gc,
  pruneAudit,
  pruneHistory,
  expireByTau,
  sweep,
} from '../lib/lifecycle/decay.js'

const NOW = Date.now()
const DAY = 86_400_000

const opened = []
function makeDb(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `loom-decay-${label}-`))
  const file = path.join(dir, 'loom.db')
  const db = openDb(file)
  opened.push(db)
  return { db, dir, file }
}

/** 注入一条 note；默认 created_at=NOW、active、无 valid_to。 */
function add(db, { category, title, text = '正文内容', importance = 0.5, createdAt = NOW }) {
  return repo.insertMemory(db, {
    kind: 'note',
    category,
    scope: 'global',
    title,
    text,
    importance,
    created_at: createdAt,
    updated_at: createdAt,
    valid_from: createdAt,
    source_kind: 'tool',
  }).id
}

function addDigest(db, createdAt) {
  return repo.insertMemory(db, {
    kind: 'digest',
    scope: 'global',
    title: '压缩摘要',
    text: '这一段是会话压缩后的摘要正文。',
    created_at: createdAt,
    updated_at: createdAt,
    valid_from: createdAt,
    source_kind: 'compaction',
  }).id
}

const count = (db, table) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
const tauAgo = (category, n) => NOW - n * K.TAU[category] * DAY
const digestAgo = (n) => NOW - n * K.TAU.digest * DAY

function daysAgo(n) {
  return NOW - n * DAY
}

const results = []
function test(name, fn) {
  try {
    fn()
    results.push([true, name])
    console.log(`  ✓ ${name}`)
  } catch (err) {
    results.push([false, name])
    console.log(`  ✗ ${name}`)
    console.log(String(err?.stack ?? err).split('\n').map((l) => `    ${l}`).join('\n'))
  }
}

// ---------------------------------------------------------------------------
// 1. 过期
// ---------------------------------------------------------------------------

test('过期：3 个 category 的 4τ 旧记忆全部 expired，且 valid_to 非空', () => {
  const { db } = makeDb('expire')
  const cats = ['user', 'fact', 'topic']
  const ids = cats.map((c) => add(db, { category: c, title: `四倍 τ 的旧记忆 ${c}`, createdAt: tauAgo(c, 4) }))

  const changed = expireByTau(db, NOW)
  assert.equal(changed, cats.length, `应过期 ${cats.length} 条`)

  for (const id of ids) {
    const row = repo.getMemory(db, id)
    assert.equal(row.status, 'expired', `${id} 应变成 expired`)
    assert.equal(row.valid_to, NOW, 'expired 必须同时写 valid_to（表级 CHECK 要求）')
  }
  assert.equal(expireByTau(db, NOW), 0, '再次调用必须幂等')
})

test('过期：1τ 前的记忆不动', () => {
  const { db } = makeDb('not-yet')
  const id = add(db, { category: 'fact', title: '刚过 1τ', createdAt: tauAgo('fact', 1) })

  assert.equal(expireByTau(db, NOW), 0, '未到 3τ 不应过期')

  const row = repo.getMemory(db, id)
  assert.equal(row.status, 'active')
  assert.equal(row.valid_to, null)
})

test('过期：digest 用 K.TAU.digest，4τ 后 expired', () => {
  const { db } = makeDb('digest')
  const id = addDigest(db, digestAgo(4))

  assert.equal(expireByTau(db, NOW), 1)
  const row = repo.getMemory(db, id)
  assert.equal(row.status, 'expired')
  assert.equal(row.valid_to, NOW)
})

// ---------------------------------------------------------------------------
// 2. 历史裁剪
// ---------------------------------------------------------------------------

test('历史裁剪：8 版历史只留最近 5 版（默认 K.HISTORY_KEEP）', () => {
  const { db } = makeDb('history')
  const id = add(db, { category: 'fact', title: '会被反复修改的记忆' })

  const ins = db.prepare(
    `INSERT INTO memory_history
       (memory_id, title, text, keywords_explicit, importance, confidence, replaced_at, reason)
     VALUES (?,?,?,?,?,?,?,?)`,
  )
  for (let v = 1; v <= 8; v++) {
    // v=8 最新；v=1 最旧
    ins.run(id, `版本 ${v}`, `正文 ${v}`, '[]', 0.5, 0.8, NOW - (9 - v) * 1000, 'update')
  }
  assert.equal(count(db, 'memory_history'), 8)

  const pruned = pruneHistory(db) // 默认 keep = K.HISTORY_KEEP = 5
  assert.equal(pruned, 3)

  const rows = db
    .prepare('SELECT title FROM memory_history WHERE memory_id = ? ORDER BY replaced_at DESC')
    .all(id)
  assert.equal(rows.length, 5)
  assert.deepEqual(
    rows.map((r) => r.title),
    ['版本 8', '版本 7', '版本 6', '版本 5', '版本 4'],
    '应保留最近 5 版',
  )
  assert.equal(pruneHistory(db), 0, '重复裁剪必须幂等')
})

// ---------------------------------------------------------------------------
// 3. 审计裁剪
// ---------------------------------------------------------------------------

test('审计裁剪：40 天前的记录被删，今天的保留', () => {
  const { db } = makeDb('audit')
  const ins = db.prepare(
    'INSERT INTO audit (at, event, memory_id, session_id, detail) VALUES (?,?,?,?,?)',
  )
  ins.run(daysAgo(40), 'write', null, 's-old', null)
  ins.run(NOW, 'gc', null, 's-today', '{}')

  let pruned = pruneAudit(db, 30, NOW)
  assert.equal(pruned, 1, '只应删掉 40 天前那条')

  const rows = db.prepare('SELECT event, session_id FROM audit').all()
  assert.equal(rows.length, 1)
  assert.equal(rows[0].session_id, 's-today')

  pruned = pruneAudit(db, 30, NOW)
  assert.equal(pruned, 0, '重复裁剪必须幂等')
})

// ---------------------------------------------------------------------------
// 4. GC：先备份再删、重复 sweep 不再备份
// ---------------------------------------------------------------------------

test('GC：maxItems=3 + 5 条 → 先备份（合法 JSONL）再删；重复 sweep 不再备份', () => {
  const { db, dir } = makeDb('gc')
  const backupDir = path.join(dir, 'backups')
  const ids = []
  for (let i = 0; i < 5; i++) {
    ids.push(add(db, { category: 'fact', title: `GC 候选 ${i}`, importance: 0.2 + i * 0.15 }))
  }
  assert.equal(ids.length, 5)

  const deps = { db, repo, now: NOW, backupDir, maxItems: 3, maxBytes: 20 * 1024 * 1024 }

  // ★ 语义已改（2026-12-05）：GC 第一次触线**只隔离**（status='archived'），不硬删。
  //   起因：线上库 24.8MB 超 20MB 上限时，GC 静默硬删了 164 条记忆。
  //   现在 active 的行永远不会被第一次 GC 删掉，最多暂时不可见（可恢复）。
  const first = sweep(deps)
  assert.equal(first.errors.length, 0, `sweep 不应报错：${JSON.stringify(first.errors)}`)
  assert.equal(first.gcDeleted, 0, '第一次触线不得硬删 active 行')
  assert.equal(first.gcQuarantined, 2, '5 条超 3 条上限，应隔离 2 条')
  assert.ok(first.backupPath, '隔离/删除前都必须先备份')
  assert.ok(fs.existsSync(first.backupPath), `备份文件应存在：${first.backupPath}`)

  // 备份必须是合法 JSONL，且内容就是被隔离的两条（它们此刻还没被删）
  const lines = fs.readFileSync(first.backupPath, 'utf8').split('\n').filter(Boolean)
  assert.equal(lines.length, 2, '备份行数应等于被隔离条数')
  const saved = lines.map((line) => JSON.parse(line))
  for (const row of saved) {
    assert.equal(typeof row.id, 'string', '每行都必须带 memory id')
    assert.equal(row.status, 'active', '备份记录的是隔离前的状态')
  }

  // 隔离：两行还在，只是 status/stage 变成 archived，正文一个字都不能改
  for (const row of saved) {
    const live = repo.getMemory(db, row.id)
    assert.ok(live, '隔离不是删除：行必须还在')
    assert.equal(live.status, 'archived', '被回收的候选应标成 archived')
    assert.equal(live.text, row.text, '正文必须原样保留')
    assert.ok(live.valid_to, 'archived 必须写 valid_to（CHECK 要求非 active 时非空）')
  }

  // 分数最低的 2 条（0.20 / 0.35）被隔离；active 剩下 0.50 / 0.65 / 0.80
  const left = db.prepare("SELECT title FROM memory WHERE status = 'active' ORDER BY importance ASC").all()
  assert.deepEqual(
    left.map((r) => r.title),
    ['GC 候选 2', 'GC 候选 3', 'GC 候选 4'],
  )

  // 幂等：active 已不超限 → 不再隔离、不再备份
  const second = sweep(deps)
  assert.equal(second.errors.length, 0)
  assert.equal(second.gcQuarantined ?? 0, 0)
  assert.equal(second.gcDeleted, 0)
  assert.equal(fs.readdirSync(backupDir).length, 1, '备份目录里应只有第一次的文件')

  // 隔离区满了才真正回收：把阈值压到 0，再 sweep 一次必须删掉 archived 那两条
  const third = sweep({ ...deps, quarantineCap: 0 })
  assert.equal(third.gcDeleted, 2, '隔离区已满时应回收 archived 行')
  for (const row of saved) assert.equal(repo.getMemory(db, row.id), null, '回收后行才真正消失')
})

test('GC：未超限时不删除、不备份', () => {
  const { db, dir } = makeDb('gc-noop')
  add(db, { category: 'fact', title: '只有一条' })
  const backupDir = path.join(dir, 'backups')

  const out = gc(db, { repo, now: NOW, backupDir, maxItems: 5000, maxBytes: 20 * 1024 * 1024 })
  assert.equal(out.deleted, 0)
  assert.equal(out.backupPath, null)
  assert.equal(fs.existsSync(backupDir), false, '没删除就不应创建备份目录')
})

// ---------------------------------------------------------------------------
// 5. 幂等 + 单步容错
// ---------------------------------------------------------------------------

test('幂等：连续 sweep 两次，第二次 expired=0 且 errors 为空', () => {
  const { db, dir } = makeDb('idem')
  add(db, { category: 'lesson', title: '旧教训', createdAt: tauAgo('lesson', 4) })
  add(db, { category: 'user', title: '旧偏好', createdAt: tauAgo('user', 4) })

  const deps = { db, repo, now: NOW, backupDir: path.join(dir, 'backups'), maxItems: 5000 }

  const first = sweep(deps)
  assert.equal(first.errors.length, 0)
  assert.equal(first.expired, 2)
  assert.equal(first.historyPruned, 0)
  assert.equal(first.auditPruned, 0)
  assert.equal(first.gcDeleted, 0)

  const second = sweep(deps)
  assert.equal(second.expired, 0, '第二次 sweep 不应再过期任何记忆')
  assert.equal(second.historyPruned, 0)
  assert.equal(second.auditPruned, 0)
  assert.equal(second.gcDeleted, 0)
  assert.equal(second.backupPath, null)
  assert.equal(second.errors.length, 0)
  assert.equal(typeof second.ms, 'number')
})

test('容错：某一步失败时 sweep 不抛出，后续步骤照常执行', () => {
  const { db, dir } = makeDb('resilient')
  const id = add(db, { category: 'fact', title: '会过期但历史裁剪会炸', createdAt: tauAgo('fact', 4) })

  // 只让 memory_history 相关 SQL 失败，模拟历史表损坏
  const wrapped = {
    prepare(sql) {
      if (/memory_history/i.test(sql)) throw new Error('boom: memory_history')
      return db.prepare(sql)
    },
  }

  let out
  assert.doesNotThrow(() => {
    out = sweep({ db: wrapped, repo, now: NOW, backupDir: path.join(dir, 'backups'), maxItems: 5000 })
  }, 'sweep 不允许把单步错误抛出去')

  assert.equal(out.expired, 1, '过期步骤必须先完成')
  assert.equal(repo.getMemory(db, id).status, 'expired')
  assert.equal(out.errors.length, 1)
  assert.equal(out.errors[0].step, 'history')
  assert.match(out.errors[0].error, /boom: memory_history/)
})

// ---------------------------------------------------------------------------

for (const db of opened) {
  try {
    db.close()
  } catch {
    // 关闭失败不影响结论
  }
}

const failed = results.filter(([ok]) => !ok).length
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed) {
  console.error(`${failed} test(s) failed`)
  process.exit(1)
}
console.log('decay suite passed')