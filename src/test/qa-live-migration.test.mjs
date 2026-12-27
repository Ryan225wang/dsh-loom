// dsh-loom QA-LIVE ①：升级迁移会静默清空 edge / memory_history / memory_entity
//
//   node --experimental-sqlite test/qa-live-migration.test.mjs
//
// 现象（本文件用测试固化）：
//   · 任何 user_version ≤ 16 的旧库，用新代码 openDb() 升到 v19 之后，
//     memory 行、FTS、向量都还在，但**所有边（edge）、编辑历史（memory_history）、
//     实体关联（memory_entity）被静默删除**。
//   · 逐版本复现：v16 → v17 这一步之后 edge/history 归零；
//     v3 → v4 这一步之后同样归零（v4 也重建 memory 表）。
//
// 根因（已定位）：
//   lib/store/db.js 的 migrate() 把每个迁移包在 tx() 里（第 770 行），
//   而 migrateV17ArchivedStatus() 在事务内执行 `PRAGMA foreign_keys = OFF`（第 584 行）。
//   SQLite 明确规定：foreign_keys 是**连接级、不能在事务内切换**的 PRAGMA，
//   事务内设置是 no-op。于是 `DROP TABLE memory` 时外键仍然开启，
//   SQLite 会执行隐式 DELETE + ON DELETE CASCADE → 子表被连坐删除。
//   v4 的迁移（V4_OBSERVATION_SQL）连 PRAGMA 都没写，同一类问题。
//
// 纪律：
//   1) 只用真库（临时目录 / DatabaseSync），不 mock；
//   2) 期望值独立推导：子表行数在迁移前由我们自己插入并计数，不读实现常量；
//   3) 断言失败信息写清"为什么这算缺陷"，方便直接提单。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

import { MIGRATIONS, openDb } from '../lib/store/db.js'

const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-qa-live-mig-'))
  // 安全闸：只允许系统临时目录（绝不碰 ~/.dsh/memory/loom.db）
  assert.ok(dir.startsWith(os.tmpdir()), `QA 只允许临时目录，实际 ${dir}`)
  return dir
}

/** 建一个干净的库文件，并跑到指定版本（用真实 MIGRATIONS，不手抄 DDL）。 */
function dbAt(version) {
  const file = path.join(tmp(), 'loom.db')
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true, allowExtension: true })
  db.exec('PRAGMA foreign_keys = ON')
  for (const m of MIGRATIONS) {
    if (m.version > version) break
    if (m.run) m.run(db)
    else db.exec(m.sql)
  }
  db.exec(`PRAGMA user_version = ${version}`)
  return { db, file }
}

/** v1 就存在的列，所以对 v3 / v16 两种 schema 都能插入。 */
function insertMemoryRaw(db, id, title, text) {
  db.prepare(
    `INSERT INTO memory (id, kind, category, scope, title, text, keywords_explicit, keywords_derived,
                         importance, confidence, status, created_at, updated_at, valid_from, source_kind, hash)
     VALUES (?, 'note', 'fact', 'global', ?, ?, '[]', '[]', 0.5, 0.8, 'active', ?, ?, ?, 'tool', ?)`,
  ).run(id, title, text, 1_700_000_000_000, 1_700_000_000_000, 1_700_000_000_000, `hash-${id}`)
}

function insertEdgeRaw(db) {
  db.prepare(
    'INSERT INTO edge (src, dst, relation, origin, weight, created_at) VALUES (?,?,?,?,?,?)',
  ).run('m1', 'm2', 'related', 'manual', 1, 1_700_000_000_000)
}

function insertHistoryRaw(db) {
  db.prepare(
    'INSERT INTO memory_history (memory_id, title, text, replaced_at, reason) VALUES (?,?,?,?,?)',
  ).run('m1', '旧标题', '旧正文', 1_700_000_000_000, 'update')
}

function count(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
}

function dump(db, label) {
  console.log(
    `    [${label}] memory=${count(db, 'memory')} edge=${count(db, 'edge')} ` +
      `history=${count(db, 'memory_history')} fts=${count(db, 'memory_fts')}` +
      (db.prepare("SELECT name FROM sqlite_master WHERE name='memory_entity'").get()
        ? ` entity=${count(db, 'memory_entity')}`
        : ''),
  )
}

// ---------------------------------------------------------------------------
// A. 逐版本复现：第一个把 edge/history 清零的迁移是哪一个
// ---------------------------------------------------------------------------

test('A1 逐版本迁移：v16→v17 之后 edge / memory_history 必须一条不少', () => {
  const { db } = dbAt(16)
  insertMemoryRaw(db, 'm1', '记忆一', '正文一')
  insertMemoryRaw(db, 'm2', '记忆二', '正文二')
  insertEdgeRaw(db)
  insertHistoryRaw(db)

  dump(db, 'v16 迁移前')
  assert.equal(count(db, 'edge'), 1, '准备阶段：v16 库里应有一条边')
  assert.equal(count(db, 'memory_history'), 1, '准备阶段：v16 库里应有一条编辑历史')

  // 只跑 v17，其他版本都不动——这样"谁删的"可以精确到单个迁移。
  const m17 = MIGRATIONS.find((m) => m.version === 17)
  db.exec('BEGIN IMMEDIATE')
  if (m17.run) m17.run(db)
  else db.exec(m17.sql)
  db.exec('PRAGMA user_version = 17')
  db.exec('COMMIT')

  dump(db, 'v17 迁移后')
  // 用户数据（记忆行）应当保留
  assert.equal(count(db, 'memory'), 2, 'v17 迁移不得丢记忆行')
  // 关系与历史也必须保留：它们是"这条记忆为什么存在/改过几次"的唯一证据。
  // 实际为 0：DROP TABLE memory 时外键仍开着，ON DELETE CASCADE 把子表清空。
  assert.equal(count(db, 'edge'), 1, 'v17 不得删除 edge（实际被 ON DELETE CASCADE 清空）')
  assert.equal(count(db, 'memory_history'), 1, 'v17 不得删除 memory_history（实际被级联清空）')
  db.close()
})

test('A2 同一根因：v3→v4 重建 memory 表时也会清空子表（v4 连 PRAGMA 都没写）', () => {
  const { db } = dbAt(3)
  insertMemoryRaw(db, 'm1', '记忆一', '正文一')
  insertMemoryRaw(db, 'm2', '记忆二', '正文二')
  insertEdgeRaw(db)
  insertHistoryRaw(db)
  dump(db, 'v3 迁移前')

  const m4 = MIGRATIONS.find((m) => m.version === 4)
  db.exec('BEGIN IMMEDIATE')
  // v4 现在是 run() 形式：内部用 withChildTablesPreserved 包住 DROP/RENAME，
  // 因为事务内改不动 PRAGMA foreign_keys（见 C1 的说明）。
  if (m4.run) m4.run(db)
  else db.exec(m4.sql)
  db.exec('PRAGMA user_version = 4')
  db.exec('COMMIT')

  dump(db, 'v4 迁移后')
  assert.equal(count(db, 'memory'), 2, 'v4 迁移不得丢记忆行')
  assert.equal(count(db, 'edge'), 1, 'v4 不得删除 edge（实际被级联清空）')
  assert.equal(count(db, 'memory_history'), 1, 'v4 不得删除 memory_history（实际被级联清空）')
  db.close()
})

// ---------------------------------------------------------------------------
// B. 端到端：openDb() 升级后实体关联也一起消失
// ---------------------------------------------------------------------------

test('B1 v16 旧库 openDb() 升到最新版：edge / history / memory_entity 必须全部保留', () => {
  const { db, file } = dbAt(16)
  insertMemoryRaw(db, 'm1', '记忆一', '正文一')
  insertMemoryRaw(db, 'm2', '记忆二', '正文二')
  insertEdgeRaw(db)
  insertHistoryRaw(db)
  // 实体层：v8 起有 entity / memory_entity
  db.prepare(
    'INSERT INTO entity (id, name, name_norm, type, memory_count, created_at) VALUES (?,?,?,?,?,?)',
  ).run('e1', '缓存', '缓存', 'term', 1, 1_700_000_000_000)
  db.prepare('INSERT INTO memory_entity (memory_id, entity_id) VALUES (?,?)').run('m1', 'e1')
  dump(db, 'openDb 前')
  db.close()

  const upgraded = openDb(file)
  dump(upgraded, 'openDb 后')
  const ver = Number(upgraded.prepare('PRAGMA user_version').get().user_version)
  assert.ok(ver >= 17, `准备阶段：应升级到 v17 以上，实际 v${ver}`)

  assert.equal(count(upgraded, 'memory'), 2, '升级不得丢记忆行（这条目前是通过的）')
  assert.equal(count(upgraded, 'edge'), 1, '升级不得丢 edge（实际 0：实体/关系层在升级时被静默清空）')
  assert.equal(count(upgraded, 'memory_history'), 1, '升级不得丢 memory_history（实际 0）')
  assert.equal(count(upgraded, 'memory_entity'), 1, '升级不得丢 memory_entity（实际 0）')
  upgraded.close()
})

// ---------------------------------------------------------------------------
// C. 根因证据：事务内 PRAGMA foreign_keys 是 no-op
// ---------------------------------------------------------------------------

test('C1 根因：事务内 `PRAGMA foreign_keys = OFF` 不生效，因此 DROP TABLE memory 会级联删子表', () => {
  const { db } = dbAt(16)
  insertMemoryRaw(db, 'm1', '记忆一', '正文一')
  insertMemoryRaw(db, 'm2', '记忆二', '正文二')
  insertEdgeRaw(db)
  insertHistoryRaw(db)

  db.exec('BEGIN IMMEDIATE')
  db.exec('PRAGMA foreign_keys = OFF')
  const inside = Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys)
  db.exec('COMMIT')
  // SQLite 文档：foreign_keys 是 no-op within a transaction。
  // 也就是说 migrateV17ArchivedStatus 里那句 PRAGMA 在 tx() 包裹下毫无作用。
  assert.equal(
    inside,
    1,
    '事务内 PRAGMA foreign_keys=OFF 必须生效为 1=未生效（SQLite 语义），但实际被当成了关闭',
  )

  // 现状：迁移不再依赖 PRAGMA，而是显式把子表整表备份后写回
  // （withChildTablesPreserved）。所以这里验证的是**迁移入口**——
  // 裸 DROP TABLE 依然会按 SQLite 语义级联，那是数据库行为，不是本项目的契约。
  db.exec('BEGIN IMMEDIATE')
  const m17 = MIGRATIONS.find((m) => m.version === 17)
  if (m17.run) m17.run(db)
  else db.exec(m17.sql)
  db.exec('COMMIT')
  assert.equal(count(db, 'edge'), 1, '外键开启时 DROP TABLE memory 不得级联删 edge（实际会删）')
  db.close()
})