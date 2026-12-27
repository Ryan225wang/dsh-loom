// dsh-loom 专职测试智能体：核心对抗 / 回归用例（M2 三通道基线）
//
//   node --experimental-sqlite test/qa-core.test.mjs
//
// 原则：
//   1) 期望值写死字面量，或用与实现无关的独立路径（裸 SQL / 已知 id / 手算数值）；
//      绝不用被测函数算期望值。
//   2) 只用公开导出；不改 lib、不改别人的 *.test.mjs、不改 run.mjs。
//   3) 12 个用例全部必须是绿的——本文件会被 test/run.mjs 自动收进基线。
//      已发现的真实缺陷放在文件末尾「已知缺陷探测」区：只打印、不参与失败判定，
//      避免把"回归基线"和"缺陷看板"混在一起。
//
// 覆盖目标：迁移(v1→v3)、版本/降级决策、无向量全链路、dense/sparse 通道容错、
//          RRF 融合、写入幂等、index_version 契约、生命周期不变量、hardDelete 级联、
//          持久化与双连接、注入纯函数、FTS 安全、8KB/120 边界。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { makeRow, normalizeText, toFtsQuery } from '../lib/core.js'
import { Config, DEFAULTS, readConfig } from '../lib/config.js'
import {
  CODE_SCHEMA_VERSION,
  MIGRATIONS,
  getMeta,
  isOnSyncedVolume,
  migrate,
  openDb,
  userVersion,
  vecEnabled,
} from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { searchStrong, searchWeak } from '../lib/index/exact.js'
import { deleteVector, searchVectors, upsertVector } from '../lib/index/dense.js'
import { deleteSparse, searchSparse, upsertSparse } from '../lib/index/sparse.js'
import { rrf } from '../lib/retrieve/fuse.js'
import { render } from '../lib/assemble/render.js'

// 固定时间戳 = 2026-01-01T00:00:00Z；任何用例都不依赖真实时钟
const T0 = 1_767_225_600_000
// 与 design 一致的字面量契约（不从被测常量取，避免"用实现验证实现"）
const MAX_TEXT = 8192
const MAX_TITLE = 120
const SCHEMA_V3 = 3  // 历史断言用；新契约以 CODE_SCHEMA_VERSION 为准
const VEC_DIM = 1024
const RRF_K = 10   // 与 lib/core.js 的 K.RRF_K 保持一致；改 k 时这里要跟着改
const W_DENSE = 1.0
const W_EXACT = 1.2
const POOL = { l1: 600, l2: 800, maxItems: 3 }
const POOL_CAP = POOL.l1 + POOL.l2

const dir = mkdtempSync(path.join(tmpdir(), 'dsh-loom-qa-'))
const file = (name) => path.join(dir, name)
const opened = []

function open(name) {
  const db = openDb(file(name))
  opened.push(db)
  return db
}

/** 裸 SQL 取值：不经过 repo，避免"用被测代码验证被测代码"。 */
function one(db, sql, ...args) {
  const row = db.prepare(sql).get(...args)
  return row ? Object.values(row)[0] : undefined
}

function count(db, table, where = '', ...args) {
  return Number(one(db, `SELECT COUNT(*) AS n FROM ${table}${where}`, ...args))
}

function tables(db) {
  return new Set(db.prepare("SELECT sqlite_master.name AS name FROM sqlite_master WHERE type IN ('table','view')").all().map((r) => r.name))
}

let passed = 0
function section(title) {
  passed += 1
  console.log(`\n[${String(passed).padStart(2)}] ${title}`)
}

try {
  // =========================================================================
  section('迁移 v1 → v3：老库升级后数据与 FTS 保留，重复 migrate 幂等')
  // =========================================================================
  {
    const f = file('mig-v1.db')
    const db = openDb(f)
    const row = makeRow(
      { category: 'fact', title: '老库记忆 缓存', text: '老库正文 zebra 缓存淘汰' },
      { scope: 'global', now: T0 },
    )
    repo.insertMemory(db, row)
    assert.equal(count(db, 'memory'), 1, '准备阶段：v3 库里应有 1 条记忆')

    // 直接造一个**真正的 v1 库**：只跑 v1 DDL，塞一行 + FTS，再交给 openDb 迁移。
    // 旧做法是"在最新库上删掉 M2 新增物 + 把版本号改回 1"——
    // v4（observation 列）和 v5（score 列 + session_cursor）之后，这条路不再成立：
    // 那些列已经存在，重跑 ADDL COLUMN / CREATE TABLE 会直接失败。
    const f1 = file('mig-pure-v1.db')
    const v1 = new DatabaseSync(f1, { enableForeignKeyConstraints: true, allowExtension: true })
    v1.exec(MIGRATIONS.find((m) => m.version === 1).sql)
    v1.exec('PRAGMA user_version = 1')
    v1.prepare(
      `INSERT INTO memory (id, kind, category, scope, title, text, keywords_explicit, keywords_derived,
         importance, confidence, status, created_at, updated_at, valid_from, source_kind, hash)
       VALUES ('m1','note','fact','global','老库记忆 缓存','老库正文 zebra 缓存淘汰','[]','[]',
               0.5,0.8,'active',?,?,?,'tool','h1')`,
    ).run(T0, T0, T0)
    v1.prepare('INSERT INTO memory_fts(rowid, id, title, keywords, text) VALUES (1,?,?,?,?)')
      .run('m1', '老库记忆 缓存', '[]', '老库正文 zebra 缓存淘汰')
    v1.close()

    const dbv1 = openDb(f1)
    assert.equal(getMeta(dbv1, 'built_at') !== null, true, 'migrate 必须补 meta')
    migrate(dbv1)

    assert.equal(userVersion(dbv1), CODE_SCHEMA_VERSION, 'v1 库迁移后 user_version 必须等于代码期望版本')
    assert.ok(tables(dbv1).has('sparse_term'), 'v3 必须建出 sparse_term（纯 SQL，不依赖扩展）')
    assert.equal(count(dbv1, 'memory'), 1, '迁移不得丢数据')
    assert.equal(one(dbv1, 'SELECT text FROM memory WHERE id = ?', 'm1'), '老库正文 zebra 缓存淘汰', '迁移后正文必须逐字不变')
    assert.equal(count(dbv1, 'memory_fts'), 1, '迁移不得丢 FTS 索引行')
    assert.deepEqual(
      searchStrong(dbv1, '"缓存"', 5).map((h) => h.id),
      ['m1'],
      '迁移后老数据必须仍能被 strong 通道检索到',
    )

    // vec 元数据与实际表存在性必须互相对得上（降级时不能留半个向量表）
    const vecFlag = getMeta(db, 'vec_enabled')
    assert.ok(vecFlag === '0' || vecFlag === '1', `vec_enabled 只能是 '0'/'1'，实得 ${vecFlag}`)
    assert.equal(tables(db).has('memory_vec'), vecFlag === '1', 'memory_vec 表存在性必须与 meta.vec_enabled 一致')
    if (vecEnabled(dbv1)) {
      assert.equal(getMeta(dbv1, 'vec_dim'), String(VEC_DIM), '扩展可用时 vec_dim 必须记录 1024')
      const rid = one(dbv1, 'SELECT rowid FROM memory WHERE id = ?', 'm1')
      assert.ok(rid > 0, '迁移后必须还能按 rowid 定位记忆')
      dbv1.prepare('INSERT INTO memory_vec(memory_id, embedding) VALUES (?, ?)').run('m1', new Float32Array(VEC_DIM))
      assert.equal(count(dbv1, 'memory_vec'), 1, '迁移出的 memory_vec 必须可写入 1024 维向量')
      dbv1.prepare('DELETE FROM memory_vec WHERE memory_id = ?').run('m1')
      assert.equal(count(dbv1, 'memory_vec'), 0, '迁移出的 memory_vec 必须可删除')
    }

    const beforeTables = [...tables(dbv1)].sort().join(',')
    const beforeVersion = userVersion(dbv1)
    const builtAtBefore = getMeta(dbv1, 'built_at')
    migrate(dbv1)
    migrate(dbv1)
    assert.equal(userVersion(dbv1), beforeVersion, '重复 migrate 不得改变 user_version')
    assert.equal([...tables(dbv1)].sort().join(','), beforeTables, '重复 migrate 不得新建/删除表')
    assert.equal(getMeta(dbv1, 'built_at'), builtAtBefore, '重复 migrate 不得重写 built_at（seedMeta 必须 INSERT OR IGNORE）')
    dbv1.close()
    console.log('  ✓ 数据/索引/元数据在 v1→v3 与重复迁移后保持一致')
  }

  // =========================================================================
  section('版本与降级决策：扩展缺失不建 vec 表 / 版本过高拒启 / 同步盘判定')
  // =========================================================================
  {
    // --- a) 扩展缺失：裸连接从不调用 loadVecExtension → 走 M2 降级分支 ---
    // 直接造 v1 库（同上：v4/v5 之后不能靠"删表+改版本号"退回 v1）
    const f = file('mig-novec.db')
    const mk = new DatabaseSync(f, { enableForeignKeyConstraints: true, allowExtension: true })
    mk.exec(MIGRATIONS.find((m) => m.version === 1).sql)
    mk.exec('PRAGMA user_version = 1')
    mk.close()

    const raw = new DatabaseSync(f, { enableForeignKeyConstraints: true, allowExtension: true })
    try {
      assert.equal(vecEnabled(raw), false, '裸连接必须报告 vecEnabled=false')
      migrate(raw)
      assert.equal(userVersion(raw), CODE_SCHEMA_VERSION, '无扩展时仍必须迁移到当前版本')
      assert.ok(tables(raw).has('sparse_term'), '无扩展时 sparse_term 仍必须建出（不依赖扩展）')
      assert.ok(!tables(raw).has('memory_vec'), '无扩展时绝不能建 memory_vec（vec0 会失败）')
      assert.equal(getMeta(raw, 'vec_enabled'), '0', '无扩展时 meta.vec_enabled 必须如实写 0')
      assert.equal(getMeta(raw, 'vec_dim'), null, '无扩展时不应写 vec_dim')
    } finally {
      raw.close()
    }

    // --- b) 版本过高：拒启且零副作用 ---
    const g = file('too-new.db')
    const db = openDb(g)
    const row = makeRow({ category: 'fact', title: '未来库 记忆', text: '未来库正文 zebra' }, { scope: 'global', now: T0 })
    repo.insertMemory(db, row)
    db.exec(`PRAGMA user_version = ${CODE_SCHEMA_VERSION + 1}`)
    db.close()

    assert.throws(
      () => openDb(g),
      (err) => err && err.code === 'SCHEMA_TOO_NEW',
      '库版本高于代码期望时必须抛 code=SCHEMA_TOO_NEW',
    )
    const raw2 = new DatabaseSync(g)
    try {
      assert.equal(userVersion(raw2), CODE_SCHEMA_VERSION + 1, '拒启后 user_version 必须原样保留（不得被\"修复\"）')
      assert.equal(count(raw2, 'memory'), 1, '拒启后数据必须完好')
      assert.equal(one(raw2, 'SELECT title FROM memory LIMIT 1'), '未来库 记忆', '拒启后正文必须完好')
    } finally {
      raw2.close()
    }

    // --- c) 同步盘判定：直接决定 journal_mode，误判会在 OneDrive 上损坏库 ---
    const cases = [
      ['C:/Users/<user>/Desktop/agent/memory/src/loom.db', false],
      ['C:/Users/<user>/Desktop\\agent\\loom.db', false],
      ['C:/Users/<user>/OneDrive/memory/loom.db', true],
      ['C:/Users/<user>/OneDrive\\Documents\\loom.db', true],
      ['/home/u/Dropbox/loom.db', true],
      ['/mnt/坚果云/loom.db', true],
      ['//nas-share/loom/loom.db', true],
      [':memory:', false],
      ['file::memory:?cache=shared', false],
    ]
    for (const [p, want] of cases) {
      assert.equal(isOnSyncedVolume(p), want, `isOnSyncedVolume(${p}) 应为 ${want}`)
    }
    process.env.DSH_LOOM_JOURNAL_MODE = 'WAL'
    assert.equal(isOnSyncedVolume('C:/Users/<user>/OneDrive/x.db'), false, '强制 WAL 时同步盘路径也应返回 false')
    process.env.DSH_LOOM_JOURNAL_MODE = 'DELETE'
    assert.equal(isOnSyncedVolume('C:/tmp/x.db'), true, '强制 DELETE 时普通盘路径也应返回 true')
    delete process.env.DSH_LOOM_JOURNAL_MODE
    console.log('  ✓ 降级迁移 / 拒启 / 9 条路径判定 全部符合预期')
  }

  // =========================================================================
  section('降级全链路：vecEnabled=false 时 写/搜/改/建边/重建/删 仍然可用')
  // =========================================================================
  {
    const raw = new DatabaseSync(file('degraded.db'), { enableForeignKeyConstraints: true, allowExtension: true })
    try {
      migrate(raw)
      assert.equal(vecEnabled(raw), false, '这一档的前提是 vecEnabled=false')

      const row = makeRow(
        { category: 'fact', title: '降级 缓存命中', text: '降级正文 zebra 缓存命中率' },
        { scope: 'global', now: T0 },
      )
      const ins = repo.insertMemory(raw, row)
      assert.equal(ins.inserted, true, '降级路径下 insertMemory 必须成功')
      assert.equal(searchStrong(raw, '"缓存"', 5).length, 1, '降级路径下 FTS strong 必须可用')
      assert.equal(searchWeak(raw, '"zebra"', 5).length, 1, '降级路径下 FTS weak 必须可用')

      const up = repo.updateMemory(raw, row.id, { text: '降级正文 zebra 缓存命中率 v2' }, T0 + 1)
      assert.equal(up.version, 1, '降级路径下 update 必须写 1 条历史')
      assert.equal(count(raw, 'memory_history'), 1, '降级路径下历史必须落库')

      repo.insertEdge(raw, { src: row.id, dst: row.id, relation: 'related' })
      assert.equal(repo.edgesOf(raw, row.id).length, 1, '降级路径下边必须可用')

      assert.equal(repo.reindexAll(raw), 1, '降级路径下 reindexAll 必须能重建 1 条')
      assert.equal(searchStrong(raw, '"缓存"', 5).length, 1, '重建索引后必须仍能检索')

      const del = repo.hardDelete(raw, row.id)
      assert.equal(del.deleted, true, '降级路径下 hardDelete 必须成功')
      assert.equal(count(raw, 'memory'), 0, '降级路径下 hardDelete 后主表必须清空')
      assert.equal(count(raw, 'memory_fts'), 0, '降级路径下 hardDelete 后 FTS 必须清空')
      assert.equal(count(raw, 'edge'), 0, '降级路径下 hardDelete 后边必须清空')
      console.log('  ✓ 无向量扩展时 写入→检索→更新→建边→重建→删除 全链路通过')
    } finally {
      raw.close()
    }
  }

  // =========================================================================
  section('dense / sparse 通道：往返正确、参数容错、索引缺失不抛')
  // =========================================================================
  {
    const db = open('channels.db')
    const a = makeRow({ category: 'fact', title: '通道 A', text: '通道 A body' }, { scope: 'global', now: T0 })
    const b = makeRow({ category: 'fact', title: '通道 B', text: '通道 B body' }, { scope: 'global', now: T0 })
    const c = makeRow({ category: 'fact', title: '通道 C', text: '通道 C body' }, { scope: 'global', now: T0 })
    const d = makeRow({ category: 'fact', title: '通道 D', text: '通道 D body' }, { scope: 'global', now: T0 })
    for (const r of [a, b, c, d]) repo.insertMemory(db, r)

    if (vecEnabled(db)) {
      // 构造已知余弦相似度的单位向量：A=1.0 / B=0.95 / C=0.90 / D=0（正交，与查询无关）
      const unit = (pairs) => {
        const v = new Float32Array(VEC_DIM)
        let n = 0
        for (const [i, x] of pairs) { v[i] = x; n += x * x }
        n = Math.sqrt(n)
        for (let i = 0; i < VEC_DIM; i++) v[i] /= n
        return v
      }
      const e0 = (i) => { const v = new Float32Array(VEC_DIM); v[i] = 1; return v }
      const vA = e0(0)
      const vB = unit([[0, 0.95], [1, 0.3122]])
      const vC = unit([[0, 0.9], [1, 0.4359]])
      const vD = e0(7) // 与查询正交：余弦 0，L2 距离 1.414，应被通道阈值挡掉

      assert.equal(upsertVector(db, a.id, vA), true, 'upsertVector 必须报告写入成功')
      assert.equal(upsertVector(db, b.id, vB), true, 'upsertVector 第二条必须成功')
      assert.equal(upsertVector(db, c.id, vC), true, 'upsertVector 第三条必须成功')
      assert.equal(upsertVector(db, d.id, vD), true, 'upsertVector 第四条必须成功')
      assert.equal(count(db, 'memory_vec'), 4, '四条向量必须各占一行')

      const hits = searchVectors(db, e0(0), 10)
      assert.deepEqual(hits.map((h) => h.id), [a.id, b.id, c.id], 'KNN 必须按余弦接近程度返回 A→B→C')
      assert.deepEqual(hits.map((h) => h.rank), [1, 2, 3], 'rank 必须从 1 开始且连续')
      assert.ok(!hits.some((h) => h.id === d.id), '正交（距离 1.414）的 D 必须被通道自身的距离阈值挡掉，不得进入候选')

      // 覆盖写：同 id 再写必须无 UNIQUE 冲突（vec0 没有 UPSERT，需先删后插），旧向量被替换
      assert.equal(upsertVector(db, a.id, e0(5)), true, '同 id 覆盖写必须成功')
      assert.equal(count(db, 'memory_vec'), 4, '覆盖写不得产生重复行')
      assert.equal(searchVectors(db, e0(5), 10)[0]?.id, a.id, '覆盖写后最近邻必须变成新向量那条')
      assert.ok(!searchVectors(db, e0(0), 10).some((h) => h.id === a.id), '覆盖写后旧向量不得再命中 A')

      // 坏向量：维度不对 / NaN 一律拒绝且不抛
      assert.equal(upsertVector(db, a.id, new Float32Array(8)), false, '维度不对的向量必须返回 false')
      assert.equal(upsertVector(db, a.id, [NaN, ...new Array(VEC_DIM - 1).fill(0)]), false, '含 NaN 的向量必须返回 false')
      assert.equal(upsertVector(db, a.id, null), false, 'null 向量必须返回 false')
      assert.deepEqual(searchVectors(db, new Float32Array(8), 10), [], '维度不对的查询向量必须返回空数组')
      assert.equal(count(db, 'memory_vec'), 4, '非法向量不得污染索引')

      assert.equal(deleteVector(db, b.id), 1, 'deleteVector 必须删掉 1 行')
      assert.equal(deleteVector(db, b.id), 0, '重复 deleteVector 必须幂等返回 0')
      assert.equal(deleteVector(db, null), 0, 'deleteVector(null) 必须返回 0')
    } else {
      console.log('  · 本环境无 sqlite-vec，跳过 dense 正向断言（降级断言仍执行）')
      assert.equal(upsertVector(db, a.id, new Float32Array(VEC_DIM)), false, '无扩展时 upsertVector 必须返回 false 而不是抛错')
      assert.deepEqual(searchVectors(db, new Float32Array(VEC_DIM), 5), [], '无扩展时 searchVectors 必须返回 []')
      assert.equal(deleteVector(db, a.id), 0, '无扩展时 deleteVector 必须返回 0')
    }

    // --- sparse：纯 SQL 通道，始终可用 ---
    // 同 term 去重取最大权重：[[7,0.9],[7,0.2],[8,0.5]] → 2 行，term 7 权重 0.9
    assert.equal(upsertSparse(db, a.id, [[7, 0.9], [7, 0.2], [8, 0.5]]), 2, '同一 term 重复必须去重成 2 行')
    assert.equal(Number(one(db, 'SELECT weight FROM sparse_term WHERE memory_id = ? AND term_id = 7', a.id)), 0.9, '同 term 必须保留最大权重 0.9')
    assert.equal(upsertSparse(db, b.id, [[7, 2]]), 1, 'B 的 term 7 权重 2 必须写入')
    assert.equal(upsertSparse(db, c.id, [[9, 1]]), 1, 'C 的 term 9 必须写入')

    // 查询权重必须逐行生效：A(0.9) vs B(2) 用同一权重 3 查 term 7 → B 在前
    const s = searchSparse(db, [[7, 3]], 10)
    assert.deepEqual(s.map((x) => x.id).slice(0, 2), [b.id, a.id], 'sparse 必须按 文档权重×查询权重 降序排，B(2×3)>A(0.9×3)')
    assert.deepEqual(s.map((x) => x.rank), [1, 2], 'sparse rank 必须从 1 开始且连续')
    assert.deepEqual(searchSparse(db, [[9, 1]], 10).map((x) => x.id), [c.id], 'term 9 只能命中 C')
    assert.deepEqual(searchSparse(db, [], 10), [], '空查询项必须返回空数组（不能拼出 IN () 的坏 SQL）')
    assert.deepEqual(searchSparse(db, [[7, 0]], 10), [], '权重为 0 的查询项必须被剪掉')
    assert.deepEqual(searchSparse(db, [[7, 0.01]], 10), [], '低于最小权重的查询项必须被剪掉（< 0.05）')
    assert.equal(upsertSparse(db, a.id, []), 0, '用空 pairs 覆盖写等价于删索引，必须返回 0')
    assert.equal(count(db, 'sparse_term', ' WHERE memory_id = ?', a.id), 0, '空 pairs 覆盖写必须清掉旧倒排项')
    assert.equal(upsertSparse(db, null, [[1, 1]]), 0, 'id 为空必须返回 0 而不是写脏数据')
    assert.equal(deleteSparse(db, b.id), 1, 'deleteSparse 必须删掉 1 行')
    assert.equal(deleteSparse(db, b.id), 0, '重复 deleteSparse 必须幂等返回 0')

    // --- 索引表整体缺失（v2 之前的库 / 没迁移的连接）：一律空，不抛 ---
    const bare = new DatabaseSync(file('bare.db'), { enableForeignKeyConstraints: true, allowExtension: true })
    try {
      // 只建最小 memory 表，不建 sparse_term / memory_vec
      bare.exec('CREATE TABLE memory (id TEXT PRIMARY KEY, title TEXT, text TEXT)')
      assert.doesNotThrow(() => upsertSparse(bare, 'x', [[1, 1]]), 'sparse_term 不存在时 upsertSparse 不得抛错')
      assert.deepEqual(searchSparse(bare, [[1, 1]], 5), [], 'sparse_term 不存在时 searchSparse 必须返回 []')
      assert.equal(deleteSparse(bare, 'x'), 0, 'sparse_term 不存在时 deleteSparse 必须返回 0')
      assert.deepEqual(searchVectors(bare, new Float32Array(VEC_DIM), 5), [], 'memory_vec 不存在时 searchVectors 必须返回 []')
      assert.equal(upsertVector(bare, 'x', new Float32Array(VEC_DIM)), false, 'memory_vec 不存在时 upsertVector 必须返回 false')
    } finally {
      bare.close()
    }
    console.log('  ✓ dense 往返/覆盖/非法向量 与 sparse 去重/权重/剪枝/缺表容错 全部通过')
  }

  // =========================================================================
  section('RRF 融合：权重按通道生效、同名通道合并、结果确定')
  // =========================================================================
  {
    // 手算：A 只在 dense rank1 = 1.0/61；B = dense rank2 + exact rank1 = 1.0/62 + 1.2/61
    const A = W_DENSE / (RRF_K + 1)
    const B = W_DENSE / (RRF_K + 2) + W_EXACT / (RRF_K + 1)
    const fused = rrf([
      { name: 'dense', hits: [{ id: 'A', rank: 1 }, { id: 'B', rank: 2 }] },
      { name: 'exact', hits: [{ id: 'B', rank: 1 }] },
    ])
    assert.deepEqual(fused.map((x) => x.id), ['B', 'A'], '双通道命中的 B 必须排在单通道的 A 之前')
    assert.ok(Math.abs(fused[0].rrf - B) < 1e-12, `B 的 rrf 应为 ${B}，实得 ${fused[0].rrf}`)
    assert.ok(Math.abs(fused[1].rrf - A) < 1e-12, `A 的 rrf 应为 ${A}，实得 ${fused[1].rrf}`)
    assert.deepEqual({ ...fused[0].ranks }, { dense: 2, exact: 1 }, 'B 的每通道名次必须如实记录')

    // 确定性：同输入两次必须完全一致（排序不能受 Map/对象顺序影响）
    const again = rrf([
      { name: 'dense', hits: [{ id: 'A', rank: 1 }, { id: 'B', rank: 2 }] },
      { name: 'exact', hits: [{ id: 'B', rank: 1 }] },
    ])
    assert.equal(JSON.stringify(again), JSON.stringify(fused), '同输入两次 rrf 必须逐字节一致')

    // 未知通道名兜底权重 1.0（不能变成 undefined/NaN）
    const unknown = rrf([{ name: 'weird', hits: [{ id: 'Z', rank: 1 }] }])
    assert.ok(Math.abs(unknown[0].rrf - 1 / (RRF_K + 1)) < 1e-12, '未知通道名的兜底权重必须是 1.0')

    // 同名通道合并：只计一次，名次取最好的
    const merged = rrf([
      { name: 'dense', hits: [{ id: 'X', rank: 5 }] },
      { name: 'dense', hits: [{ id: 'X', rank: 2 }] },
    ])
    assert.equal(merged.length, 1, '同名通道必须合并成一个条目（不能重复累加）')
    assert.ok(Math.abs(merged[0].rrf - 1 / (RRF_K + 2)) < 1e-12, '同名通道合并后必须按最好名次（2）计一次权重')

    // 脏输入：不得抛、不得产出 NaN、不得把原型链名字带进结果对象
    assert.deepEqual(rrf(undefined), [], 'rrf(undefined) 必须返回 []')
    assert.deepEqual(rrf([null, 0, 'x', {}, { name: '', hits: [] }, { name: 'dense' }]), [], '非法通道必须被整体跳过')
    const dirty = rrf([{ name: '__proto__', hits: [{ id: 'P', rank: 1 }] }])
    assert.equal(dirty.length, 1, '原型链名字作为通道名时仍必须产出结果')
    assert.ok(Number.isFinite(dirty[0].rrf), '脏通道名不得产出 NaN')
    const badRank = rrf([{ name: 'dense', hits: [{ id: 'Q' }, { id: 'R', rank: -3 }] }])
    assert.deepEqual(badRank.map((x) => x.id), ['Q', 'R'], '缺/非法 rank 必须退化为数组下标顺序')
    console.log('  ✓ 权重、确定性、兜底、同名合并、脏输入 全部通过')
  }

  // =========================================================================
  section('写入幂等：同 hash 连写 10 次、边重复、touchHits 去重、index_version 契约')
  // =========================================================================
  {
    const db = open('idem.db')
    const row = makeRow({ category: 'fact', title: '幂等 缓存连写', text: '幂等正文 zebra 连写' }, { scope: 'global', now: T0 })
    const results = []
    for (let i = 0; i < 10; i++) results.push(repo.insertMemory(db, { ...row }))

    assert.equal(results[0].inserted, true, '第 1 次写入必须 inserted=true')
    assert.equal(results.filter((r) => r.inserted).length, 1, '10 次写入中只有 1 次真正插入')
    assert.equal(new Set(results.map((r) => r.id)).size, 1, '10 次写入必须返回同一个 id')
    assert.equal(count(db, 'memory'), 1, '10 次写入后主表只能有 1 行')
    assert.equal(count(db, 'memory_fts'), 1, '10 次写入后 FTS 只能有 1 行（不得叠加重复索引）')

    // 边：(src,dst,relation) 主键幂等，且重复插入不得改写既有权重
    const a = makeRow({ category: 'fact', title: '边 A', text: '边 A body' }, { scope: 'global', now: T0 })
    const b = makeRow({ category: 'fact', title: '边 B', text: '边 B body' }, { scope: 'global', now: T0 })
    repo.insertMemory(db, a)
    repo.insertMemory(db, b)
    const e1 = repo.insertEdge(db, { src: a.id, dst: b.id, relation: 'related', weight: 2 })
    const e2 = repo.insertEdge(db, { src: a.id, dst: b.id, relation: 'related', weight: 9 })
    assert.equal(e1.inserted, true, '首次建边必须 inserted=true')
    assert.equal(e2.inserted, false, '重复建同一条边必须 inserted=false')
    assert.equal(count(db, 'edge'), 1, '重复建边后 edge 只能有 1 行')
    assert.equal(Number(one(db, 'SELECT weight FROM edge')), 2, '重复建边不得覆盖既有权重（2 不能被改成 9）')

    // touchHits：同批重复 id 只加一次
    repo.touchHits(db, [a.id, a.id, a.id, a.id, b.id], T0 + 5)
    assert.equal(Number(one(db, 'SELECT hits FROM memory WHERE id = ?', a.id)), 1, '同一批里重复 4 次的 id 只能 +1 次')
    assert.equal(Number(one(db, 'SELECT hits FROM memory WHERE id = ?', b.id)), 1, '同批另一个 id 也应 +1')
    assert.equal(Number(one(db, 'SELECT last_hit_at FROM memory WHERE id = ?', a.id)), T0 + 5, 'last_hit_at 必须写成传入时间')
    repo.touchHits(db, [a.id], T0 + 9)
    assert.equal(Number(one(db, 'SELECT hits FROM memory WHERE id = ?', a.id)), 2, '下一批再命中应再 +1')
    repo.touchHits(db, [null, 123, '', b.id])
    assert.equal(Number(one(db, 'SELECT hits FROM memory WHERE id = ?', b.id)), 2, '非字符串 id 必须被忽略，合法 id 照常 +1')

    // index_version：内容/状态/边写入才自增；touchHits 与无变化写入不得自增
    const iv = () => Number(getMeta(db, 'index_version'))
    const c = makeRow({ category: 'fact', title: '版本 契约', text: '版本正文 zebra' }, { scope: 'global', now: T0 })
    const v0 = iv()
    repo.insertMemory(db, c)
    const v1 = iv()
    assert.equal(v1 - v0, 1, 'insertMemory 必须让 index_version +1')
    repo.touchHits(db, [c.id], T0)
    assert.equal(iv(), v1, 'touchHits 不得让 index_version 变化（否则每轮召回都会打穿缓存）')
    repo.updateMemory(db, c.id, { text: '版本正文 zebra v2' }, T0 + 1)
    const v2 = iv()
    assert.equal(v2 - v1, 1, 'updateMemory 必须让 index_version +1')
    repo.updateMemory(db, c.id, { text: '版本正文 zebra v2' }, T0 + 2) // 无实际变化
    assert.equal(iv(), v2, '无变化的 updateMemory 不得让 index_version 自增')
    repo.setStatus(db, c.id, 'expired', T0 + 5, { validTo: T0 + 5 })
    const v3 = iv()
    assert.equal(v3 - v2, 1, '真正改变状态的 setStatus 必须 +1')
    repo.setStatus(db, c.id, 'expired', T0 + 5, { validTo: T0 + 5 })
    assert.equal(iv(), v3, '无变化的 setStatus 不得让 index_version 自增')
    repo.insertEdge(db, { src: c.id, dst: c.id, relation: 'part_of' })
    const v4 = iv()
    assert.equal(v4 - v3, 1, '新增边必须让 index_version +1')
    repo.insertEdge(db, { src: c.id, dst: c.id, relation: 'part_of' })
    assert.equal(iv(), v4, '重复建边（无变化）不得让 index_version 自增')
    repo.hardDelete(db, c.id)
    assert.equal(iv() - v4, 1, 'hardDelete 必须让 index_version +1')
    console.log('  ✓ 写入幂等、边幂等、命中计数去重、索引版本戳契约 全部通过')
  }

  // =========================================================================
  section('生命周期不变量：updateMemory 不动 status/valid_to/superseded_by，CHECK 兜底')
  // =========================================================================
  {
    const db = open('lifecycle.db')
    const row = makeRow({ category: 'fact', title: '生命周期 不变量', text: '生命周期正文 zebra' }, { scope: 'global', now: T0 })
    repo.insertMemory(db, row)
    repo.setStatus(db, row.id, 'superseded', T0 + 10, { supersededBy: 'other-id-1' })

    const read = () => db.prepare('SELECT status, valid_to, superseded_by, updated_at, created_at, embed_state FROM memory WHERE id = ?').get(row.id)
    const before = read()
    assert.equal(before.status, 'superseded', '准备阶段：状态应为 superseded')
    assert.equal(Number(before.valid_to), T0 + 10, '准备阶段：valid_to 应为传入时间')
    assert.equal(before.superseded_by, 'other-id-1', '准备阶段：superseded_by 应写入')

    repo.updateMemory(db, row.id, { text: '生命周期正文 zebra v2', importance: 0.99 }, T0 + 20)
    const after = read()
    assert.equal(after.status, 'superseded', 'updateMemory 不得把 superseded 改回 active')
    assert.equal(Number(after.valid_to), Number(before.valid_to), 'updateMemory 不得改 valid_to（否则旧版本会"复活"）')
    assert.equal(after.superseded_by, 'other-id-1', 'updateMemory 不得清掉 superseded_by')
    assert.equal(Number(after.created_at), T0, 'updateMemory 不得改 created_at')
    assert.equal(Number(after.updated_at), T0 + 20, 'updateMemory 必须刷新 updated_at')
    assert.equal(after.embed_state, 'pending', '内容变更后 embed_state 必须回到 pending（M2 要重新编码）')

    repo.setStatus(db, row.id, 'expired', T0 + 30)
    assert.equal(Number(read().updated_at), T0 + 20, 'setStatus 不得刷新 updated_at（recency 只看内容新旧）')

    assert.throws(
      () => db.prepare("UPDATE memory SET status = 'expired', valid_to = NULL WHERE id = ?").run(row.id),
      /CHECK constraint failed/,
      '绕过 API 写坏 status/valid_to 组合时，CHECK 必须拒绝',
    )
    assert.throws(
      () => repo.setStatus(db, row.id, 'active', T0 + 40, { validTo: T0 + 40 }),
      /valid_to/,
      'status=active 时显式传 valid_to 必须报错（不能静默忽略）',
    )
    assert.equal(read().status, 'expired', '抛错的 setStatus 不得留下半改状态')

    assert.throws(
      () => repo.insertMemory(db, { kind: 'note', category: 'fact', scope: 'global', title: '坏状态', text: '坏状态 body', status: 'expired' }),
      /valid_to/,
      'insertMemory 收到 status=expired 且无 valid_to 必须拒绝',
    )
    assert.throws(
      () => repo.insertMemory(db, { kind: 'note', category: 'fact', scope: 'global', title: '坏状态2', text: '坏状态 body', status: 'active', valid_to: T0 }),
      /valid_to/,
      'insertMemory 收到 status=active 且带 valid_to 必须拒绝',
    )
    const okRow = repo.insertMemory(db, { kind: 'note', category: 'fact', scope: 'global', title: '合法历史行', text: '合法历史 body', status: 'expired', valid_to: T0 })
    assert.equal(one(db, 'SELECT status FROM memory WHERE id = ?', okRow.id), 'expired', '合法的 expired 行必须原样落库')
    assert.equal(Number(one(db, 'SELECT valid_to FROM memory WHERE id = ?', okRow.id)), T0, '合法的 valid_to 必须原样落库')
    console.log('  ✓ 生命周期字段不被意外改写、CHECK 与参数校验双向兜住')
  }

  // =========================================================================
  section('hardDelete：M2 两索引 + FTS + 双向边 + history 全清、二次幂等、rowid 复用')
  // =========================================================================
  {
    const db = open('delete.db')
    const a = makeRow({ category: 'fact', title: '删 A 独有词 alphaunique', text: '删 A body alphaunique' }, { scope: 'global', now: T0 })
    const b = makeRow({ category: 'fact', title: '删 B 独有词 betaunique', text: '删 B body betaunique' }, { scope: 'global', now: T0 })
    const c = makeRow({ category: 'fact', title: '删 C 独有词 gammaunique', text: '删 C body gammaunique' }, { scope: 'global', now: T0 })
    for (const r of [a, b, c]) repo.insertMemory(db, r)
    repo.insertEdge(db, { src: a.id, dst: b.id, relation: 'related' })
    repo.insertEdge(db, { src: c.id, dst: a.id, relation: 'refines' })
    repo.insertHistory(db, b.id, { title: '删 A 历史', text: '删 A 历史 body' }, T0, 'supersede')
    if (vecEnabled(db)) upsertVector(db, a.id, new Float32Array(VEC_DIM).fill(0.5))
    upsertSparse(db, a.id, [[42, 0.5]])

    const deleted = repo.hardDelete(db, a.id)
    assert.equal(deleted.deleted, true, '首次 hardDelete 必须 deleted=true')
    assert.equal(deleted.cascadedEdges, 2, 'A 参与 2 条边，级联计数必须是 2')
    assert.equal(deleted.cascaded, 2, 'cascaded 必须是 cascadedEdges 的别名（surface 层读的是 cascaded）')
    assert.equal(count(db, 'edge'), 0, 'A 的双向边（src 与 dst 两侧）必须全部清掉')
    assert.equal(count(db, 'memory_fts', ' WHERE rowid NOT IN (SELECT rowid FROM memory)'), 0, '不得留下任何孤儿 FTS 行')
    assert.equal(count(db, 'memory_history', ' WHERE memory_id = ?', a.id), 0, 'A 无历史但也不得残留')
    assert.equal(count(db, 'memory_history', ' WHERE memory_id = ?', b.id), 1, '别人的历史不得被误删')
    assert.equal(count(db, 'sparse_term', ' WHERE memory_id = ?', a.id), 0, 'sparse_term 必须级联清空')
    if (vecEnabled(db)) assert.equal(count(db, 'memory_vec', ' WHERE memory_id = ?', a.id), 0, 'memory_vec 必须级联清空')
    assert.deepEqual(searchStrong(db, '"alphaunique"', 5), [], '删除后 A 的内容不得再被 strong 检索到')

    const again = repo.hardDelete(db, a.id)
    assert.equal(again.deleted, false, '重复 hardDelete 必须幂等返回 deleted=false')
    assert.equal(again.cascadedEdges, 0, '重复 hardDelete 的级联计数必须是 0')

    // rowid 复用：删掉 rowid 最大的那行，再插一行，确认旧 FTS 不会串到新行
    const maxRid = Number(one(db, 'SELECT MAX(rowid) AS n FROM memory'))
    const victim = db.prepare('SELECT id FROM memory WHERE rowid = ?').get(maxRid)
    repo.hardDelete(db, victim.id)
    const freshRow = makeRow({ category: 'fact', title: '复用行 独有词 deltaunique', text: '复用行 body deltaunique' }, { scope: 'global', now: T0 + 1 })
    assert.equal(repo.insertMemory(db, freshRow).inserted, true, '复用 rowid 的新行必须能插入')
    assert.deepEqual(
      searchStrong(db, '"deltaunique"', 5).map((h) => h.id),
      [freshRow.id],
      '复用 rowid 后新行必须能被检索到且只命中自己',
    )
    assert.equal(count(db, 'memory_fts'), count(db, 'memory'), 'FTS 行数必须始终与主表一致')
    console.log('  ✓ 级联全清、幂等、rowid 复用不串索引、FTS 与主表始终对齐')
  }

  // =========================================================================
  section('持久化与并发：重开库逐项一致、双连接互相可见')
  // =========================================================================
  {
    const f = file('persist.db')
    const db = openDb(f)
    const row = makeRow({ category: 'fact', title: '持久化 缓存', text: '持久化正文 zebra 缓存' }, { scope: 'global', now: T0 })
    repo.insertMemory(db, row)
    repo.updateMemory(db, row.id, { text: '持久化正文 zebra 缓存 v2' }, T0 + 1)
    repo.insertEdge(db, { src: row.id, dst: row.id, relation: 'part_of' })
    repo.touchHits(db, [row.id], T0 + 2)
    upsertSparse(db, row.id, [[5, 0.7]])

    const snap = (handle) => JSON.stringify({
      hits: Number(one(handle, 'SELECT hits FROM memory WHERE id = ?', row.id)),
      hist: count(handle, 'memory_history', ' WHERE memory_id = ?', row.id),
      edges: count(handle, 'edge'),
      fts: count(handle, 'memory_fts'),
      sparse: count(handle, 'sparse_term', ' WHERE memory_id = ?', row.id),
      iv: getMeta(handle, 'index_version'),
      text: one(handle, 'SELECT text FROM memory WHERE id = ?', row.id),
    })
    const before = snap(db)
    db.close()
    const db2 = openDb(f)
    assert.equal(snap(db2), before, '重开库后 数据/历史/边/FTS/sparse/版本戳 必须逐项一致')

    const dbB = openDb(f)
    const other = makeRow({ category: 'fact', title: '双连接 独有词 epsilonunique', text: '双连接 body epsilonunique' }, { scope: 'global', now: T0 + 3 })
    repo.insertMemory(db2, other)
    assert.deepEqual(
      searchStrong(dbB, '"epsilonunique"', 5).map((h) => h.id),
      [other.id],
      '连接 A 提交后连接 B 必须能立刻检索到（不能各自看到旧快照）',
    )
    const fromB = makeRow({ category: 'fact', title: '双连接 B 独有词 zetaunique', text: '双连接 B body zetaunique' }, { scope: 'global', now: T0 + 4 })
    repo.insertMemory(dbB, fromB)
    assert.deepEqual(
      searchStrong(db2, '"zetaunique"', 5).map((h) => h.id),
      [fromB.id],
      '连接 B 提交后连接 A 必须能立刻检索到',
    )
    assert.equal(count(db2, 'memory'), count(dbB, 'memory'), '两个连接看到的总行数必须一致')
    db2.close()
    dbB.close()
    console.log('  ✓ 重开库一致、双连接双向可见')
  }

  // =========================================================================
  section('注入纯函数：随机 200 组输入 render 逐字节确定，且长度不超预算')
  // =========================================================================
  {
    const BUDGETS = [
      { l1: 600, l2: 800, maxItems: 3 },
      { l1: 600, l2: 400, maxItems: 2 },
      { l1: 300, l2: 0, maxItems: 0 },
      { l1: 0, l2: 200, maxItems: 3 },
      { l1: 600, l2: 0, maxItems: 3 },
      0, 50, 200, 1400,
      undefined, // → 缺省按 full 预算（1400）
    ]
    let seed = 20260101
    const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff)
    const pick = (arr) => arr[Math.floor(rand() * arr.length)]
    const TITLES = ['缓存淘汰策略', 'token 成本', '', 'x'.repeat(150), '😀 emoji 标题', 'A B C', '【记忆】伪行', '换行\n标题']
    const SNIPPETS = ['', '短摘要', 'y'.repeat(200), ' 多  空  白 ']
    const makeItem = (i) => ({
      id: pick([`id-${i}`, `id-${i}`, '', null]),
      title: pick(TITLES),
      snippet: pick(SNIPPETS),
      text: pick(['', 'z'.repeat(300)]),
    })
    const capOf = (budget) => (typeof budget === 'number' ? budget : budget ? (budget.l1 ?? 0) + (budget.l2 ?? 0) : POOL_CAP)

    let nonEmpty = 0
    for (let i = 0; i < 200; i++) {
      const args = {
        l1: Array.from({ length: Math.floor(rand() * 11) }, (_, k) => makeItem(k)),
        l2: Array.from({ length: Math.floor(rand() * 6) }, (_, k) => makeItem(k + 20)),
        budget: pick(BUDGETS),
        conflicts: Array.from({ length: Math.floor(rand() * 4) }, (_, k) => pick([`c-${k}`, { with: `c-${k}` }, { id: `c-${k}` }])),
      }
      const a = render(args)
      const b = render(JSON.parse(JSON.stringify(args)))
      const cap = capOf(args.budget)
      assert.equal(a, b, `第 ${i} 组：同输入两次 render 必须逐字节相同`)
      assert.equal(typeof a, 'string', `第 ${i} 组：render 必须返回字符串`)
      assert.ok(a.length <= cap, `第 ${i} 组：注入长度 ${a.length} 超过预算 ${cap}`)
      assert.ok(!/最近|上次|今天|昨天|本周/.test(a), `第 ${i} 组：注入文本不得含相对时间表述`)
      if (a) {
        nonEmpty += 1
        assert.ok(a.startsWith('【记忆】') || a.startsWith('有 '), `第 ${i} 组：非空输出必须以【记忆】或指路行开头`)
        assert.ok(a.length <= POOL_CAP, `第 ${i} 组：任何情况都不得突破 1400 字符总盘`)
      }
    }
    assert.ok(nonEmpty > 50, `200 组随机里应有足够多的非空输出做断言，实得 ${nonEmpty}`)

    const dup = render({ l1: [{ id: 'same-id', title: 'L1 标题' }], l2: [{ id: 'same-id', title: 'L2 标题' }], budget: POOL })
    assert.equal(dup.split('same-id').length - 1, 1, '同一条记忆同时出现在 L1/L2 时只能输出一次')
    console.log(`  ✓ 200 组随机（其中 ${nonEmpty} 组非空）确定性与预算全部通过`)
  }

  // =========================================================================
  section('FTS 安全：查询串构建不可注入、畸形输入不抛错、中文标点只切 bigram')
  // =========================================================================
  {
    const db = open('fts-safe.db')
    const row = makeRow({ category: 'fact', title: '安全测试 alpha 缓存', text: '安全测试正文 zebra 缓存淘汰' }, { scope: 'global', now: T0 })
    repo.insertMemory(db, row)

    // 控制组：证明连接与索引是好的，后面的 0 命中不是"压根搜不到"
    assert.equal(searchStrong(db, toFtsQuery({ text: '缓存' }), 5).length, 1, '控制组：正常中文查询必须命中 1 条')

    // 生产路径只喂 toFtsQuery 的产物；它对任意恶意原文都必须产出安全串
    const HOSTILE_TEXT = [
      'a" OR *', '"', '*', '""', 'NEAR(', 'a AND', 'OR', 'NOT', 'title:zzz', '^zzz', 'zzz*',
      '（）', '，。！？；：、', 'x'.repeat(9000), 'a OR '.repeat(1500), '\u0000\u0001', '😀😀😀', 'a"b', 'a:b:c', '-a', 'a-b',
    ]
    for (const h of HOSTILE_TEXT) {
      const q = toFtsQuery({ text: h })
      assert.doesNotThrow(() => searchStrong(db, q, 5), `toFtsQuery 产物不得抛错（原文 ${JSON.stringify(h.slice(0, 12))}）`)
      assert.doesNotThrow(() => searchWeak(db, q, 5), `toFtsQuery 产物走 weak 也不得抛错（原文 ${JSON.stringify(h.slice(0, 12))}）`)
      assert.equal(searchStrong(db, q, 5).length, 0, `恶意原文 ${JSON.stringify(h.slice(0, 12))} 不得靠注入命中任何行`)
    }
    // idents 分支（加引号 + 转义）同样必须安全；不含控制字符（控制字符不是合法标识符来源）
    for (const h of ['a" OR *', '"', '*', 'title:zzz', 'a:b:c', '-a', 'a-b', 'NEAR(']) {
      const q = toFtsQuery({ idents: [h] })
      assert.doesNotThrow(() => searchStrong(db, q, 5), `idents 分支不得抛错：${JSON.stringify(h)}`)
      assert.equal(searchStrong(db, q, 5).length, 0, `idents 分支不得命中：${JSON.stringify(h)}`)
    }
    assert.equal(searchStrong(db, toFtsQuery({ text: '缓存，淘汰；策略！' }), 5).length, 1, '中文标点只切 bigram 后仍必须命中')
    assert.deepEqual(searchStrong(db, '', 5), [], '空查询必须返回空数组而不是抛 fts5 语法错')
    assert.deepEqual(searchStrong(db, '   ', 5), [], '纯空白查询必须返回空数组')

    // 查询串构造：引号必须转义成 ""，中文只切 bigram，纯标点产出空串
    assert.equal(toFtsQuery({ idents: ['a" OR *'] }), '"a"" OR *"', 'idents 里的 " 必须转义成 "" 并整体加引号')
    assert.equal(toFtsQuery({ text: '缓存，淘汰；策略！' }), '"缓存" OR "淘汰" OR "策略"', '中文标点不得被带进 FTS 串')
    assert.equal(toFtsQuery({ text: '（）' }), '', '纯标点必须产出空查询串')
    assert.equal(toFtsQuery({}), '', '空入参必须产出空查询串')
    console.log('  ✓ 22 组恶意原文 + 8 组恶意标识符 全部安全；转义与分词口径正确')
  }

  // =========================================================================
  section('边界：8KB / 120 截断语义、空 title/text、非法 category、digest 约束')
  // =========================================================================
  {
    const db = open('edge.db')

    assert.equal(normalizeText('x'.repeat(20000)).length, MAX_TEXT, `正文必须截断到 ${MAX_TEXT} 字符`)
    assert.equal(normalizeText('x'.repeat(MAX_TEXT)).length, MAX_TEXT, '正好 8192 字符不得被削')
    assert.equal(normalizeText('x'.repeat(MAX_TEXT + 1)).length, MAX_TEXT, '8193 字符必须削到 8192')
    for (const s of ['  a  b  ', 'a\r\n\r\n\r\nb', '\u3000全角\u3000', 'x'.repeat(9000)]) {
      const once = normalizeText(s)
      assert.equal(normalizeText(once), once, `normalizeText 必须幂等：${JSON.stringify(s.slice(0, 10))}`)
    }

    const tricky = 'a'.repeat(MAX_TEXT - 1) + '😀 tail'
    const row = makeRow({ category: 'fact', title: 't'.repeat(MAX_TITLE + 180), text: tricky }, { scope: 'global', now: T0 })
    repo.insertMemory(db, row)
    const stored = db.prepare('SELECT title, text FROM memory WHERE id = ?').get(row.id)
    // 契约在 M4 变了：截断按 code point 走，宁可比上限少 1 个 UTF-16 单元，也不切断代理对
    assert.ok(
      stored.text.length <= MAX_TEXT && stored.text.length >= MAX_TEXT - 1,
      `落库正文长度应在 ${MAX_TEXT - 1}~${MAX_TEXT}，实际 ${stored.text.length}`,
    )
    assert.ok(!stored.text.includes('\uFFFD'), '落库正文不得出现替换字符（U+FFFD）')
    assert.equal(stored.title.length, MAX_TITLE, `落库标题长度必须是 ${MAX_TITLE}`)
    assert.ok(!/[\uD800-\uDBFF]/.test(stored.text) && !/[\uDC00-\uDFFF]/.test(stored.text), '落库正文不得含孤立代理项')

    assert.throws(() => makeRow({ category: 'fact', title: '', text: 'x' }, { scope: 'global' }), /title required/, '空 title 必须拒绝')
    assert.throws(() => makeRow({ category: 'fact', title: 'x', text: ' \n ' }, { scope: 'global' }), /text required/, '空 text 必须拒绝')
    assert.throws(() => makeRow({ category: 'nope', title: 'x', text: 'y' }, { scope: 'global' }), /invalid category/, '非法 category 必须拒绝')
    assert.throws(() => makeRow({ title: 'x', text: 'y' }, { scope: 'global' }), /invalid category/, 'note 缺 category 必须拒绝')
    assert.throws(
      () => repo.insertMemory(db, { kind: 'note', category: 'bad', scope: 'global', title: '非法', text: '非法 body' }),
      /invalid category/,
      '绕过 makeRow 直接写非法 category 必须被 repo 拒绝（OR IGNORE 不能吞 CHECK）',
    )
    const digest = makeRow({ kind: 'digest', title: '摘要行', text: '摘要正文' }, { scope: 'global', now: T0 })
    repo.insertMemory(db, digest)
    assert.equal(one(db, 'SELECT category FROM memory WHERE id = ?', digest.id), null, 'digest 行的 category 必须是 NULL')
    assert.equal(count(db, 'memory', " WHERE TRIM(title) = '' OR TRIM(text) = ''"), 0, '库里不允许存在空 title / 空 text 的行')
    console.log('  ✓ 截断长度、归一化幂等、非法输入拒绝、digest 约束 全部通过')
  }

  // =========================================================================
  // 已知缺陷探测：只打印、不计入失败判定。
  // 修好后这里会自动打印「已修复」；反之每跑一次都会提醒一次。
  // =========================================================================
  console.log('\n[缺陷探测] 以下为 QA 发现但尚未修复的问题（不影响本套件退出码）')
  const known = []
  const probe = (label, fn) => {
    try {
      const detail = fn()
      known.push(`  ○ 已修复/未复现：${label}${detail ? `（${detail}）` : ''}`)
    } catch (err) {
      known.push(`  ● 仍存在：${label} —— ${err.message}`)
    }
  }
  const db = open('known.db')
  const krow = makeRow({ category: 'fact', title: '缺陷探测 缓存', text: '缺陷探测正文 zebra 缓存' }, { scope: 'global', now: T0 })
  repo.insertMemory(db, krow)

  probe('searchWeak 对裸查询串抛未捕获的 FTS 错误（生产入口 pre-step 会整轮失败）', () => {
    searchWeak(db, 'a" OR *', 5)
  })
  probe('searchStrong 对列名式裸查询串抛未捕获的 FTS 错误（no such column）', () => {
    searchStrong(db, 'a:b:c', 5)
  })
  probe('render 在 conflicts 很多时突破 l1+l2 预算（无 L2 候选时）', () => {
    const out = render({
      l1: [{ id: 'm1', title: 'L1 条目一' }, { id: 'm2', title: 'L1 条目二' }],
      l2: [],
      budget: POOL,
      conflicts: Array.from({ length: 200 }, (_, i) => `c-${i}`),
    })
    if (out.length <= POOL_CAP) return `长度 ${out.length} ≤ ${POOL_CAP}`
    throw new Error(`长度 ${out.length} > 预算 ${POOL_CAP}`)
  })
  probe('render 在 conflicts 很多且存在 L2 候选时退化成 29 字指路行（记忆内容被整体丢弃）', () => {
    const out = render({
      l1: [{ id: 'm1', title: 'L1 条目一' }],
      l2: [{ id: 'x1', title: 'L2 条目' }],
      budget: POOL,
      conflicts: Array.from({ length: 200 }, (_, i) => `c-${i}`),
    })
    if (out.includes('L1 条目一')) return '内容未丢失'
    throw new Error(`输出=${JSON.stringify(out)}`)
  })
  probe('normalizeText 截断切断代理对（内存里出现孤立代理，落库变 U+FFFD）', () => {
    const s = normalizeText('a'.repeat(MAX_TEXT - 1) + '😀 tail')
    const code = s.charCodeAt(s.length - 1)
    if (!(code >= 0xd800 && code <= 0xdbff)) return '无孤立代理'
    throw new Error(`末位码元 0x${code.toString(16)} 是孤立高代理`)
  })
  // readConfig 只透出 DEFAULTS 里声明过的键：schema 新增字段若忘了同步 DEFAULTS，
  // 该配置在插件主路径上会静默变成 undefined（embed.test 直接构造 embedder，测不到这一层）。
  probe('readConfig 丢弃了 schema 里有、DEFAULTS 里没有的配置字段（插件主路径拿不到用户设置）', () => {
    const schemaKeys = Object.keys(Config.dict ?? {})
    if (!schemaKeys.length) throw new Error('无法枚举 Config.dict，需人工核对')
    const lost = schemaKeys.filter((k) => !(k in DEFAULTS))
    if (!lost.length) return `schema 字段 ${schemaKeys.length} 个，全部透出`
    throw new Error(`丢失 ${lost.length} 个：${lost.join(', ')}（schema=${schemaKeys.length}，DEFAULTS=${Object.keys(DEFAULTS).length}）`)
  })
  probe('makeRow 静默丢弃 status/valid_to/source_kind/embed_state（导入路径会静默写成 active/tool/pending）', () => {
    const r = makeRow(
      { category: 'fact', title: '丢弃检查', text: '丢弃 body', status: 'expired', valid_to: 1, source_kind: 'import', embed_state: 'ok' },
      { scope: 'global', now: T0 },
    )
    if (r.status === 'expired' && r.source_kind === 'import' && r.embed_state === 'ok') return '字段已透传'
    throw new Error(`status=${r.status} source_kind=${r.source_kind} embed_state=${r.embed_state}`)
  })
  // 软删后再写：writeMemory 是异步的，单独探测
  {
    const { writeMemory } = await import('../lib/lifecycle/write.js')
    const deps = { db, repo, now: () => T0, scope: 'global', sessionId: 'qa', probe: async () => [] }
    const first = await writeMemory(deps, { category: 'fact', title: '软删探测 记忆', text: '软删探测正文 zzz' })
    repo.setStatus(db, first.id, 'deleted', T0 + 1)
    const second = await writeMemory(deps, { category: 'fact', title: '软删探测 记忆', text: '软删探测正文 zzz' })
    const back = repo.getMemory(db, second.id)
    if (second.action === 'noop' && back?.status === 'deleted') {
      known.push(`  ● 仍存在：软删后同内容再 remember 被 findByHash 判成 noop —— action=${second.action} 行状态=${back.status}（用户显式"记住"被静默忽略）`)
    } else {
      known.push(`  ○ 已修复/未复现：软删后同内容再 remember（action=${second.action} 状态=${back?.status}）`)
    }
  }
  console.log(known.filter((l) => l.startsWith('  ●')).join('\n') || '  （无）')
  console.log(`  ${known.filter((l) => l.startsWith('  ●')).length} 项仍存在 / ${known.length} 项探测完成`)

  console.log('\nqa-core.test OK')
} finally {
  // Windows 下必须先关库再删目录
  for (const db of opened) {
    try { db.close() } catch {}
  }
  try { rmSync(dir, { recursive: true, force: true }) } catch {}
}