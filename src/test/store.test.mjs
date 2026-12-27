// dsh-loom 存储层独立测试（不依赖 test/run.mjs）。
//
//   node --experimental-sqlite test/store.test.mjs
//
// 失败即抛错退出非零；全部通过最后打印 `store.test OK`。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { K, makeRow, memoryHash } from '../lib/core.js'
import {
  CODE_SCHEMA_VERSION,
  getMeta,
  migrate,
  openDb,
  userVersion,
  vecEnabled,
} from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'

const T0 = 1_767_225_600_000 // 固定时间戳（2026-01-01T00:00:00Z），测试不依赖真实时钟

const dir = mkdtempSync(path.join(tmpdir(), 'dsh-loom-store-'))
const dbPath = path.join(dir, 'loom.db')

let db = null
let seq = 0

/** 造一条 note：名字唯一，正文带唯一 token，便于 FTS 断言。 */
function note(name, over = {}, scope = 'global', now = T0) {
  seq += 1
  return makeRow(
    {
      category: 'fact',
      title: `${name} alpha beta`,
      text: `${name} zebracorn body content`,
      ...over,
    },
    { scope, now },
  )
}

function tablesOf(handle) {
  return new Set(
    handle
      .prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view')")
      .all()
      .map((r) => r.name),
  )
}

/** contentless FTS 无法回读 id，必须 JOIN 主表 rowid（见 repo.js 顶部说明）。 */
function ftsIds(query) {
  return db
    .prepare(
      'SELECT m.id AS id FROM memory_fts JOIN memory AS m ON m.rowid = memory_fts.rowid WHERE memory_fts MATCH ?',
    )
    .all(query)
    .map((r) => r.id)
}

function historyRows(id) {
  return db
    .prepare(
      'SELECT * FROM memory_history WHERE memory_id = ? ORDER BY replaced_at DESC, id DESC',
    )
    .all(id)
}

function step(label, fn) {
  fn()
  console.log(`  ✓ ${label}`)
}

try {
  db = openDb(dbPath)

  // -------------------------------------------------------------------------
  step('openDb 建库：user_version=3，六张表齐备，M2 的 sparse/vec 按扩展可用性建表', () => {
    assert.equal(userVersion(db), CODE_SCHEMA_VERSION)
    const names = tablesOf(db)
    for (const table of ['meta', 'memory', 'memory_history', 'edge', 'audit', 'sparse_term']) {
      assert.ok(names.has(table), `缺少表 ${table}`)
    }
    assert.ok(names.has('memory_fts'), '缺少 memory_fts')
    // M2：sqlite-vec 可用时必须建 vec0 表；不可用时只记 meta 标志（降级路径）
    assert.equal(names.has('memory_vec'), vecEnabled(db), 'memory_vec 存在性应与 vecEnabled 一致')
    assert.equal(getMeta(db, 'vec_enabled'), vecEnabled(db) ? '1' : '0')

    const ftsSql = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_fts'").get().sql
    assert.match(ftsSql, /fts5/i)
    assert.match(ftsSql, /content\s*=\s*''/)
    assert.match(ftsSql, /contentless_delete\s*=\s*1/)
    assert.match(ftsSql, /tokenize\s*=\s*'unicode61'/)

    assert.equal(getMeta(db, 'schema_version'), String(CODE_SCHEMA_VERSION))
    assert.equal(getMeta(db, 'index_version'), '0')
    assert.equal(getMeta(db, 'trusted_workspaces'), '[]')
    assert.ok(Number(getMeta(db, 'built_at')) > 0)

    // 外键必须是开的（级联删除依赖它兜底）
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  })

  step('migrate 幂等：重复调用不报错、版本不变、meta 不被重写', () => {
    const builtAt = getMeta(db, 'built_at')
    migrate(db)
    migrate(db)
    assert.equal(userVersion(db), CODE_SCHEMA_VERSION)
    assert.equal(getMeta(db, 'schema_version'), String(CODE_SCHEMA_VERSION))
    assert.equal(getMeta(db, 'built_at'), builtAt)
  })

  // -------------------------------------------------------------------------
  step('插入去重：同 hash 第二次 inserted=false，库中只有 1 条', () => {
    const base = repo.countMemories(db, null)
    const row = note('dedupe')
    const first = repo.insertMemory(db, row)
    assert.deepEqual({ ...first }, { inserted: true, id: row.id })

    const again = repo.insertMemory(db, { ...row, id: 'manual-second-id' })
    assert.equal(again.inserted, false)
    assert.equal(again.id, row.id)
    assert.equal(repo.getMemory(db, 'manual-second-id'), null)
    assert.equal(repo.countMemories(db, null), base + 1)
    assert.equal(repo.findByHash(db, row.hash).id, row.id)
  })

  step('缺 hash 时用 kind|category|title|text 自动补算', () => {
    const row = note('nohash')
    delete row.hash
    const out = repo.insertMemory(db, row)
    assert.equal(out.inserted, true)
    assert.equal(
      repo.getMemory(db, out.id).hash,
      memoryHash({ kind: 'note', category: 'fact', title: row.title, text: row.text }),
    )
  })

  step('insertMemory：同 id 不同内容抛 ID_CONFLICT，已存在行不被覆盖', () => {
    const row = note('idconflict')
    const other = note('idconflict2')
    repo.insertMemory(db, row)
    assert.throws(() => repo.insertMemory(db, { ...other, id: row.id }), /ID_CONFLICT/)
    assert.equal(repo.getMemory(db, row.id).title, row.title)
    assert.equal(repo.findByHash(db, other.hash), null)
  })

  step('非法行显式失败：OR IGNORE 不会吞掉约束错误', () => {
    const row = note('badrow')
    assert.throws(() => repo.insertMemory(db, { ...row, category: null }), /invalid category/)
    assert.throws(
      () => repo.insertMemory(db, { ...row, status: 'superseded' }),
      /invalid valid_to/,
    )
    assert.throws(() => repo.insertMemory(db, { ...row, title: '   ' }), /invalid title/)
    assert.throws(() => repo.insertMemory(db, { ...row, kind: 'memo' }), /invalid kind/)
    assert.equal(repo.findByHash(db, row.hash), null, '非法行不应落库')
  })

  step('digest 行：category 强制为 NULL', () => {
    const digest = makeRow(
      { kind: 'digest', title: 'digest one', text: 'summary of compaction zebracorn' },
      { scope: 'global', now: T0, sourceKind: 'compaction' },
    )
    const out = repo.insertMemory(db, digest)
    assert.equal(out.inserted, true)
    assert.equal(repo.getMemory(db, out.id).category, null)
  })

  step('index_version 随写入自增', () => {
    const before = Number(getMeta(db, 'index_version'))
    repo.insertMemory(db, note('bump'))
    assert.ok(Number(getMeta(db, 'index_version')) > before)
  })

  // -------------------------------------------------------------------------
  step('FTS：插入即索引；contentless 列不可回读（必须 rowid join）', () => {
    const row = note('ftsbasic')
    repo.insertMemory(db, row)
    assert.ok(ftsIds('"zebracorn"').includes(row.id))
    assert.ok(ftsIds('"ftsbasic"').includes(row.id))

    // 关键事实：contentless 表按列回读恒为 NULL —— 检索侧不能 `SELECT id`
    const raw = db.prepare('SELECT id, title FROM memory_fts LIMIT 1').get()
    assert.equal(raw.id, null)
    assert.equal(raw.title, null)
  })

  // -------------------------------------------------------------------------
  step('updateMemory：原地改、刷新 updated_at、写 history、重建 FTS', () => {
    const row = note('upd')
    repo.insertMemory(db, row)
    const at = T0 + 1_000

    const out = repo.updateMemory(
      db,
      row.id,
      { title: 'upd2 omega beta', text: 'upd2 newbody content', keywords: ['kappa'], importance: 0.7, confidence: 0.55 },
      at,
    )
    assert.equal(out.version, 1)
    assert.equal(out.id, row.id)

    const cur = repo.getMemory(db, row.id)
    assert.equal(cur.id, row.id, 'id 不变')
    assert.equal(cur.title, 'upd2 omega beta')
    assert.equal(cur.text, 'upd2 newbody content')
    assert.equal(cur.importance, 0.7)
    assert.equal(cur.confidence, 0.55, 'merge 路径会带 confidence')
    assert.deepEqual(JSON.parse(cur.keywords_explicit), ['kappa'])
    assert.equal(cur.created_at, row.created_at, 'created_at 不变')
    assert.equal(cur.valid_from, row.valid_from, 'valid_from 不变')
    assert.equal(cur.updated_at, at, 'updated_at 刷新')
    assert.equal(cur.embed_state, 'pending')
    assert.notEqual(cur.hash, row.hash, 'hash 跟随内容')
    assert.equal(
      cur.hash,
      memoryHash({ kind: 'note', category: 'fact', title: cur.title, text: cur.text }),
    )

    const hist = historyRows(row.id)
    assert.equal(hist.length, 1)
    assert.equal(hist[0].reason, 'update')
    assert.equal(hist[0].replaced_at, at)
    assert.equal(hist[0].title, row.title, '快照是修改前的值')
    assert.equal(hist[0].text, row.text)
    assert.equal(hist[0].keywords_explicit, row.keywords_explicit)

    // FTS 同步：旧 token 消失、新 token 命中
    assert.ok(!ftsIds('"zebracorn"').includes(row.id), '旧正文 token 应失效')
    assert.ok(ftsIds('"newbody"').includes(row.id), '新正文 token 应可检索')
    assert.ok(ftsIds('"kappa"').includes(row.id), '新 keywords 应可检索')
  })

  step('updateMemory：无实际变化不写 history、不动 updated_at', () => {
    const row = note('noop')
    repo.insertMemory(db, row)
    const out = repo.updateMemory(
      db,
      row.id,
      { title: row.title, importance: row.importance },
      T0 + 5_000,
    )
    assert.equal(out.version, 0)
    assert.equal(historyRows(row.id).length, 0)
    assert.equal(repo.getMemory(db, row.id).updated_at, row.updated_at)
  })

  step('updateMemory：不存在的 id 抛 MEMORY_NOT_FOUND，空 title 抛错', () => {
    assert.throws(() => repo.updateMemory(db, 'no-such-id', { text: 'x' }), /MEMORY_NOT_FOUND/)
    const row = note('badupd')
    repo.insertMemory(db, row)
    assert.throws(() => repo.updateMemory(db, row.id, { title: '' }, T0 + 6_000), /title/)
    assert.equal(repo.getMemory(db, row.id).title, row.title, '失败更新不得落库')
  })

  step('updateMemory：hash 冲突时整体回滚（不写 history、不改行、不坏 FTS）', () => {
    const a = note('conflicta')
    const b = note('conflictb')
    repo.insertMemory(db, a)
    repo.insertMemory(db, b)
    const before = repo.getMemory(db, b.id)

    assert.throws(
      () => repo.updateMemory(db, b.id, { title: a.title, text: a.text }, T0 + 9_000),
      /HASH_CONFLICT/,
    )
    const after = repo.getMemory(db, b.id)
    assert.equal(after.title, before.title)
    assert.equal(after.updated_at, before.updated_at)
    assert.equal(historyRows(b.id).length, 0)
    assert.ok(ftsIds('"conflictb"').includes(b.id), 'FTS 仍指向旧内容')
  })

  step('updateMemory：pinned 是元数据（改列、不写 history、不动 updated_at）', () => {
    const row = note('pinned')
    repo.insertMemory(db, row)
    const out = repo.updateMemory(db, row.id, { pinned: true }, T0 + 7_000)
    assert.equal(out.version, 0)
    const cur = repo.getMemory(db, row.id)
    assert.equal(cur.pinned, 1)
    assert.equal(cur.updated_at, row.updated_at)
    assert.equal(historyRows(row.id).length, 0)
    repo.updateMemory(db, row.id, { pinned: false }, T0 + 7_100)
    assert.equal(repo.getMemory(db, row.id).pinned, 0)
  })

  step(`history 裁剪：每记忆最多保留最近 ${K.HISTORY_KEEP} 版`, () => {
    const row = note('trim')
    repo.insertMemory(db, row)
    let last = null
    for (let i = 0; i < K.HISTORY_KEEP + 2; i++) {
      last = repo.updateMemory(db, row.id, { text: `trim revision ${i} content` }, T0 + 10_000 + i)
    }
    const hist = historyRows(row.id)
    assert.equal(hist.length, K.HISTORY_KEEP)
    assert.equal(last.version, K.HISTORY_KEEP)
    assert.equal(hist[0].text, `trim revision ${K.HISTORY_KEEP} content`, '保留最新若干版')
    assert.equal(repo.getMemory(db, row.id).text, `trim revision ${K.HISTORY_KEEP + 1} content`)
  })

  step('insertHistory：直接写快照（supersede）并校验 reason/外键', () => {
    const row = note('histdirect')
    repo.insertMemory(db, row)
    repo.insertHistory(
      db,
      row.id,
      { title: 'old title', text: 'old body', keywords_explicit: '[]', importance: 0.5, confidence: 0.8 },
      T0 + 42,
      'supersede',
    )
    const hist = repo.historyOf(db, row.id)
    assert.equal(hist.length, 1)
    assert.equal(hist[0].reason, 'supersede')
    assert.equal(hist[0].replaced_at, T0 + 42)
    assert.throws(
      () => repo.insertHistory(db, row.id, row, T0, 'archive'),
      /invalid history reason/,
    )
    assert.throws(() => repo.insertHistory(db, 'ghost-id', row, T0, 'update'), /MEMORY_NOT_FOUND/)
  })

  // -------------------------------------------------------------------------
  step('setStatus：非 active 必写 valid_to；active 清空；CHECK 兜底', () => {
    const row = note('status')
    repo.insertMemory(db, row)

    // 列名写法（lifecycle 的 supersede 走这条路）也必须生效，不能静默丢
    repo.setStatus(db, row.id, 'superseded', T0 + 100, { superseded_by: 'newer-id' })
    let cur = repo.getMemory(db, row.id)
    assert.equal(cur.status, 'superseded')
    assert.equal(cur.valid_to, T0 + 100)
    assert.equal(cur.superseded_by, 'newer-id')
    assert.ok(ftsIds('"status"').includes(row.id), 'superseded 仍留在 FTS（includeSuperseded 用）')

    assert.throws(() => repo.setStatus(db, row.id, 'bogus', T0 + 200), /invalid status/)
    assert.throws(
      () => repo.setStatus(db, row.id, 'expired', T0 + 200, { validTo: null }),
      /valid_to/,
    )

    // 表级 CHECK：绕过 repo 直接写非法组合必须被拒
    assert.throws(
      () => db.prepare("UPDATE memory SET status = 'expired', valid_to = NULL WHERE id = ?").run(row.id),
      /CHECK|constraint/i,
    )

    repo.setStatus(db, row.id, 'active', T0 + 300)
    cur = repo.getMemory(db, row.id)
    assert.equal(cur.status, 'active')
    assert.equal(cur.valid_to, null)
    assert.equal(cur.superseded_by, null)

    repo.setStatus(db, row.id, 'expired', T0 + 400, { validTo: T0 + 350 })
    assert.equal(repo.getMemory(db, row.id).valid_to, T0 + 350)
    // 列名写法同样支持
    repo.setStatus(db, row.id, 'expired', T0 + 450, { valid_to: T0 + 360 })
    assert.equal(repo.getMemory(db, row.id).valid_to, T0 + 360)

    // 不变更时不应自增 index_version
    const before = Number(getMeta(db, 'index_version'))
    repo.setStatus(db, row.id, 'expired', T0 + 500, { valid_to: T0 + 360 })
    assert.equal(Number(getMeta(db, 'index_version')), before)
  })

  // -------------------------------------------------------------------------
  step('边：双向可查、关系过滤、重复插入幂等、非法关系/悬空引用报错', () => {
    const a = note('edgea')
    const b = note('edgeb')
    repo.insertMemory(db, a)
    repo.insertMemory(db, b)

    const e1 = repo.insertEdge(db, {
      src: a.id,
      dst: b.id,
      relation: 'refines',
      origin: 'auto',
      weight: 1,
      created_at: T0,
    })
    assert.equal(e1.inserted, true)
    assert.equal(
      repo.insertEdge(db, {
        src: b.id,
        dst: a.id,
        relation: 'contradicts',
        origin: 'manual',
        created_at: T0 + 1,
      }).inserted,
      true,
    )

    const both = repo.edgesOf(db, a.id)
    assert.equal(both.length, 2, '双向各一条都要查到')
    assert.deepEqual(
      new Set(both.map((e) => e.relation)),
      new Set(['refines', 'contradicts']),
    )
    assert.deepEqual(
      repo.edgesOf(db, a.id, ['refines']).map((e) => [e.src, e.dst, e.relation]),
      [[a.id, b.id, 'refines']],
    )
    assert.equal(repo.edgesOf(db, a.id, 'refines').length, 1, '字符串关系也可用')
    assert.deepEqual(repo.edgesOf(db, a.id, []), [])

    // 重复边：主键 (src,dst,relation) → 幂等
    assert.equal(
      repo.insertEdge(db, {
        src: a.id,
        dst: b.id,
        relation: 'refines',
        origin: 'auto',
        created_at: T0,
      }).inserted,
      false,
    )
    assert.equal(repo.edgesOf(db, a.id).length, 2)

    assert.throws(
      () => repo.insertEdge(db, { src: a.id, dst: b.id, relation: 'friend', origin: 'auto' }),
      /invalid relation/,
    )
    assert.throws(
      () => repo.insertEdge(db, { src: a.id, dst: 'ghost', relation: 'related', origin: 'auto' }),
      /不存在的记忆/,
    )
  })

  // -------------------------------------------------------------------------
  step('hardDelete：同事务删双向边 / history / FTS / 主表，返回级联边数', () => {
    const victim = note('victim')
    const keep = note('keep')
    repo.insertMemory(db, victim)
    repo.insertMemory(db, keep)
    repo.insertEdge(db, {
      src: victim.id,
      dst: keep.id,
      relation: 'related',
      origin: 'auto',
      created_at: T0,
    })
    repo.insertEdge(db, {
      src: keep.id,
      dst: victim.id,
      relation: 'related',
      origin: 'auto',
      created_at: T0 + 1,
    })
    repo.updateMemory(db, victim.id, { text: 'victim revised content' }, T0 + 10)
    assert.equal(historyRows(victim.id).length, 1)

    const out = repo.hardDelete(db, victim.id)
    assert.equal(out.cascadedEdges, 2)
    assert.equal(out.deleted, true)

    assert.equal(repo.getMemory(db, victim.id), null)
    assert.deepEqual(repo.edgesOf(db, victim.id), [])
    assert.deepEqual(repo.edgesOf(db, keep.id), [], '对端的边也要删干净')
    assert.equal(historyRows(victim.id).length, 0)
    assert.ok(!ftsIds('"victim"').includes(victim.id), 'FTS 行必须删掉')
    assert.ok(ftsIds('"keep"').includes(keep.id), '无关记忆不受影响')

    // 幂等：再删一次返回 0
    const again = repo.hardDelete(db, victim.id)
    assert.deepEqual({ ...again }, { cascadedEdges: 0, cascaded: 0, deleted: false })
  })

  step('FTS 行数始终与主表一致（无孤儿索引）', () => {
    const rows = Number(db.prepare('SELECT COUNT(*) AS n FROM memory').get().n)
    const fts = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get().n)
    assert.equal(fts, rows)
  })

  step('touchHits：hits +1 / last_hit_at，同批重复 id 只算一次', () => {
    const row = note('hits')
    repo.insertMemory(db, row)
    repo.touchHits(db, [row.id, row.id], T0 + 777)
    const cur = repo.getMemory(db, row.id)
    assert.equal(cur.hits, 1)
    assert.equal(cur.last_hit_at, T0 + 777)
    repo.touchHits(db, ['ghost'], T0 + 888) // 不存在的 id 不报错
  })

  // -------------------------------------------------------------------------
  step('listRecent：updated_at 倒序、只取 active、scope 过滤、limit 生效', () => {
    const scope = 'project:list'
    const a = makeRow({ category: 'fact', title: 'list a', text: 'list a body' }, { scope, now: T0 })
    const b = makeRow({ category: 'fact', title: 'list b', text: 'list b body' }, { scope, now: T0 + 1 })
    const c = makeRow({ category: 'fact', title: 'list c', text: 'list c body' }, { scope, now: T0 + 2 })
    for (const row of [a, b, c]) repo.insertMemory(db, row)
    repo.setStatus(db, c.id, 'expired', T0 + 3)

    assert.deepEqual(
      repo.listRecent(db, scope, 10).map((r) => r.id),
      [b.id, a.id],
    )
    assert.equal(repo.listRecent(db, scope, 1).length, 1)
    assert.equal(repo.listRecent(db, scope, 0).length, 0)
    assert.equal(repo.countMemories(db, scope), 3, 'count 含非 active')
    assert.equal(repo.countMemories(db, 'project:missing'), 0)
    assert.ok(repo.countMemories(db, null) >= 3)
  })

  // -------------------------------------------------------------------------
  step('reindexAll：清空 FTS 后可完整重建', () => {
    const row = note('reindex')
    repo.insertMemory(db, row)
    assert.ok(ftsIds('"reindex"').includes(row.id))

    db.exec('DELETE FROM memory_fts')
    assert.equal(ftsIds('"reindex"').length, 0)

    const n = repo.reindexAll(db)
    // 2026-12-27：FTS 索引 active + superseded（archived/deleted/expired 不进候选）；
    // 返回这个集合的大小。
    assert.equal(n, db.prepare("SELECT count(*) n FROM memory WHERE status IN ('active','superseded')").get().n)
    assert.ok(n > 0)
    assert.ok(ftsIds('"reindex"').includes(row.id))
    assert.ok(ftsIds('"zebracorn"').length > 0)
  })

  // -------------------------------------------------------------------------
  step('重开库：版本与数据保持，migrate 不重复执行', () => {
    const expected = repo.countMemories(db, null)
    db.close()
    db = null

    db = openDb(dbPath)
    assert.equal(userVersion(db), CODE_SCHEMA_VERSION)
    assert.equal(repo.countMemories(db, null), expected)
    assert.ok(ftsIds('"zebracorn"').length > 0, 'FTS 数据落在磁盘上')

    migrate(db)
    assert.equal(repo.countMemories(db, null), expected)
  })

  console.log('store.test OK')
} finally {
  try {
    db?.close()
  } catch {
    // 已关闭/未打开都无所谓
  }
  rmSync(dir, { recursive: true, force: true })
}
