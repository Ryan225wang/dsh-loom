// 通道层独立测试：dense（sqlite-vec vec0）+ sparse（倒排）。
//
//   node --experimental-sqlite test/channels.test.mjs
//
// 失败即抛错退出非零；全过逐条打印 ✓，最后打印 `channels.test OK`。
// 用 openDb 建临时库（os.tmpdir()），跑完删除。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { K, makeRow } from '../lib/core.js'

// 通道层单测只验证"排序 / shape / 剪枝"，不验证检索策略：
// 距离与分数阈值属于 rank 之前的策略层（见 m2-e2e 的阈值用例），这里关掉。
K.VEC_MAX_DISTANCE = Infinity
K.SPARSE_MIN_SCORE = -Infinity
import { VEC_DIM, openDb, vecEnabled } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import * as dense from '../lib/index/dense.js'
import * as sparse from '../lib/index/sparse.js'

const T0 = 1_767_225_600_000 // 固定时间戳（2026-01-01T00:00:00Z），测试不依赖真实时钟

const dir = mkdtempSync(path.join(tmpdir(), 'dsh-loom-channels-'))
const dbPath = path.join(dir, 'loom.db')

let db = null
let seq = 0

/** 造一条 memory 行：通道约定「先有 memory 行再写索引」，这里如实遵守。 */
function mem(id) {
  seq += 1
  const row = makeRow(
    {
      id,
      category: 'fact',
      title: `${id} 通道测试 ${seq}`,
      text: `${id} 正文 unique-${seq} 通道`,
    },
    { scope: 'channels', now: T0 },
  )
  const res = repo.insertMemory(db, row)
  assert.equal(res.inserted, true, `测试前置：memory 行 ${id} 应写入成功`)
  return id
}

/** 单位向量：与 e0 的余弦为 cos，其余能量放在第 i 维。 */
function blend(cos, i = 1) {
  const v = new Float32Array(VEC_DIM)
  v[0] = cos
  v[i] = Math.sqrt(Math.max(0, 1 - cos * cos))
  return v
}

const E0 = blend(1)

/** 某条记忆在稀疏表里占多少行。 */
function sparseRows(id) {
  const row = db.prepare('SELECT count(*) AS c FROM sparse_term WHERE memory_id = ?').get(id)
  return Number(row.c)
}

const ids = (hits) => hits.map((h) => h.id)
const ranks = (hits) => hits.map((h) => h.rank)

try {
  db = openDb(dbPath)
  for (const id of ['m0', 'm1', 'm2', 'm3', 'm4', 's1', 's2', 's3', 's4', 's6']) mem(id)

  // ---------------------------------------------------------------- dense

  // 扩展可加载时才断言 KNN 语义；不可加载时只跑降级路径（套件仍然可移植）。
  const hasVec = vecEnabled(db)
  if (!hasVec) console.log('· sqlite-vec 不可用：跳过 dense 功能断言，仅验证降级')

  if (hasVec) test('dense: 5 条向量 KNN 距离升序、rank 从 1 开始', () => {
    // 乱序写入，验证顺序来自 SQL 而不是插入序
    assert.equal(dense.upsertVector(db, 'm2', blend(0.6)), true)
    assert.equal(dense.upsertVector(db, 'm4', blend(0.0)), true)
    assert.equal(dense.upsertVector(db, 'm0', blend(1.0)), true)
    assert.equal(dense.upsertVector(db, 'm3', blend(0.3)), true)
    assert.equal(dense.upsertVector(db, 'm1', blend(0.9)), true)

    const hits = dense.searchVectors(db, E0, 5)
    assert.deepEqual(ids(hits), ['m0', 'm1', 'm2', 'm3', 'm4'])
    assert.deepEqual(ranks(hits), [1, 2, 3, 4, 5])
    // shape 固定：只有 id / rank，方便 RRF 直接吃
    assert.deepEqual(hits[0], { id: 'm0', rank: 1 })

    // k 生效且按距离截断
    assert.deepEqual(ids(dense.searchVectors(db, E0, 2)), ['m0', 'm1'])
    // k 缺省 → K.OVERSAMPLE.dense，仍返回全部 5 条
    assert.equal(dense.searchVectors(db, E0).length, 5)
  })

  if (hasVec) test('dense: 同 id 覆盖写不产生重复行', () => {
    // vec0 不支持 INSERT OR REPLACE（实测报 UNIQUE constraint），实现是「先删后插」
    assert.equal(dense.upsertVector(db, 'm4', blend(0.5)), true)
    const c = db.prepare('SELECT count(*) AS c FROM memory_vec WHERE memory_id = ?').get('m4')
    assert.equal(Number(c.c), 1)
    // m4 从最远挪到 m2 与 m3 之间
    assert.deepEqual(ids(dense.searchVectors(db, E0, 5)), ['m0', 'm1', 'm2', 'm4', 'm3'])
  })

  if (hasVec) test('dense: deleteVector 之后查不到，rank 连续无洞', () => {
    assert.equal(dense.deleteVector(db, 'm2'), 1)
    const hits = dense.searchVectors(db, E0, 10)
    assert.deepEqual(ids(hits), ['m0', 'm1', 'm4', 'm3'])
    assert.deepEqual(ranks(hits), [1, 2, 3, 4])
    // 幂等：再删一次返回 0
    assert.equal(dense.deleteVector(db, 'm2'), 0)
  })

  test('dense: 错误维度 / 非法向量不抛，返回 []', () => {
    assert.deepEqual(dense.searchVectors(db, new Float32Array(3), 5), [])
    assert.deepEqual(dense.searchVectors(db, [1, 2, 3], 5), [])
    assert.deepEqual(dense.searchVectors(db, new Array(VEC_DIM).fill(NaN), 5), [])
    assert.deepEqual(dense.searchVectors(db, null, 5), [])
    assert.deepEqual(dense.searchVectors(db, E0, 0), dense.searchVectors(db, E0, K.OVERSAMPLE.dense))
    // 写入侧同口径：不抛、不落库
    assert.equal(dense.upsertVector(db, 'm0', new Float32Array(8)), false)
    assert.equal(dense.upsertVector(db, 'm0', null), false)
    assert.equal(dense.upsertVector(db, '', E0), false)
  })

  test('dense 降级: 没有扩展的连接返回 []、写入 no-op，全程不抛', () => {
    const bare = new DatabaseSync(':memory:') // 不加载 sqlite-vec，也没有 memory_vec 表
    try {
      assert.equal(vecEnabled(bare), false)
      assert.deepEqual(dense.searchVectors(bare, E0, 5), [])
      assert.equal(dense.upsertVector(bare, 'ghost', E0), false)
      assert.equal(dense.deleteVector(bare, 'ghost'), 0)
    } finally {
      bare.close()
    }
  })

  // --------------------------------------------------------------- sparse

  test('sparse: 空表返回 []', () => {
    assert.deepEqual(sparse.searchSparse(db, [[10, 1.0]], 10), [])
  })

  test('sparse: 写入后按查询项聚合，得分降序、rank 从 1 开始', () => {
    assert.equal(sparse.upsertSparse(db, 's1', [[10, 1.0], [20, 0.5], [30, 0.25]]), 3)
    assert.equal(sparse.upsertSparse(db, 's2', [[10, 0.4], [20, 0.9]]), 2)
    assert.equal(sparse.upsertSparse(db, 's3', [[10, 0.2]]), 1)

    // score: s1 = 1.0+0.5 = 1.5 > s2 = 0.4+0.9 = 1.3 > s3 = 0.2
    const hits = sparse.searchSparse(db, [[10, 1.0], [20, 1.0]], 10)
    assert.deepEqual(ids(hits), ['s1', 's2', 's3'])
    assert.deepEqual(ranks(hits), [1, 2, 3])
    assert.deepEqual(hits[0], { id: 's1', rank: 1 })

    // 只命中一个 term：s3 排第一
    assert.deepEqual(ids(sparse.searchSparse(db, [[30, 1.0]], 10)), ['s1'])
    // k 截断
    assert.deepEqual(ids(sparse.searchSparse(db, [[10, 1.0], [20, 1.0]], 1)), ['s1'])
  })

  test('sparse: 查询项权重逐项生效（真实稀疏点积）', () => {
    assert.equal(sparse.upsertSparse(db, 's4', [[10, 0.3], [20, 0.3]]), 2)
    // 查询权重 10→1.0 / 20→5.0：s1 = 1.0+2.5 = 3.5，s2 = 0.4+4.5 = 4.9，
    // s4 = 0.3+1.5 = 1.8，s3 = 0.2  ⇒ s2 反超 s1（等权时 s1 才第一）
    const hits = sparse.searchSparse(db, [[10, 1.0], [20, 5.0]], 10)
    assert.deepEqual(ids(hits), ['s2', 's1', 's4', 's3'])
  })

  test('sparse: 查询项为空 / 全在剪枝线下 返回 []', () => {
    assert.deepEqual(sparse.searchSparse(db, [], 10), [])
    assert.deepEqual(sparse.searchSparse(db, null, 10), [])
    assert.deepEqual(sparse.searchSparse(db, undefined, 10), [])
    assert.deepEqual(sparse.searchSparse(db, [[10, 0.01], [20, K.SPARSE_MIN_W - 0.001]], 10), [])
    assert.deepEqual(sparse.searchSparse(db, [[], [null, null], ['x', 'y']], 10), [])
    // 边界：等于 MIN_W 的项保留
    assert.equal(sparse.searchSparse(db, [[10, K.SPARSE_MIN_W]], 10).length, 4)
  })

  test('sparse: 同一 id 重复写入不产生重复行（先删后插）', () => {
    assert.equal(sparse.upsertSparse(db, 's1', [[10, 0.8], [10, 0.7]]), 1) // 同 term 取最大权重
    assert.equal(sparseRows('s1'), 1)
    // 旧 term 20/30 已被清掉
    assert.deepEqual(ids(sparse.searchSparse(db, [[20, 1.0]], 10)), ['s2', 's4'])
    assert.deepEqual(sparse.searchSparse(db, [[30, 1.0]], 10), [])
    assert.equal(sparseRows('s2'), 2) // 其他记忆不受影响
  })

  test('sparse: 文档侧按 K.SPARSE_DOC_TERMS 截断', () => {
    const pairs = []
    for (let i = 0; i < K.SPARSE_DOC_TERMS + 50; i++) pairs.push([1000 + i, 1 - i * 0.001])
    assert.equal(sparse.upsertSparse(db, 's4', pairs), K.SPARSE_DOC_TERMS)
    assert.equal(sparseRows('s4'), K.SPARSE_DOC_TERMS)
    // 留下的正好是权重最高的前 100 项：[1000, 1100)
    const top = db.prepare(
      'SELECT term_id FROM sparse_term WHERE memory_id = ? ORDER BY weight DESC LIMIT 1',
    ).get('s4')
    assert.equal(Number(top.term_id), 1000)
    const kept = db.prepare('SELECT count(*) AS c FROM sparse_term WHERE memory_id = ? AND term_id = ?')
    assert.equal(Number(kept.get('s4', 1099).c), 1)
    assert.equal(Number(kept.get('s4', 1100).c), 0)
  })

  test('sparse: 查询侧按 K.SPARSE_QUERY_TERMS 截断（第 41 项不参与）', () => {
    assert.equal(sparse.upsertSparse(db, 's6', [[1040, 1.0]]), 1) // 只命中第 41 个查询项
    const pairs = []
    for (let i = 0; i < K.SPARSE_QUERY_TERMS + 1; i++) pairs.push([1000 + i, 1 - i * 0.01])
    const hits = sparse.searchSparse(db, pairs, 100)
    assert.ok(ids(hits).includes('s4'), 's4 命中前 40 项中的全部')
    assert.ok(!ids(hits).includes('s6'), '第 41 项（term 1040）被截断掉')
  })

  test('sparse: deleteSparse 幂等，写入空数组等价于清空', () => {
    // s2 是唯一还带 term 20 的记忆（s1 已重写成单 term，s4 已被截断成 1000+ 段）
    assert.equal(sparse.deleteSparse(db, 's2'), 2)
    assert.equal(sparse.deleteSparse(db, 's2'), 0)
    assert.deepEqual(sparse.searchSparse(db, [[20, 1.0]], 10), [])

    assert.equal(sparse.upsertSparse(db, 's1', []), 0)
    assert.equal(sparseRows('s1'), 0)
    // term 10 只剩 s3
    assert.deepEqual(ids(sparse.searchSparse(db, [[10, 1.0]], 10)), ['s3'])
  })

  test('sparse 降级: 表不存在时查询返回 []、写入 no-op，全程不抛', () => {
    const bare = new DatabaseSync(':memory:') // 没有 sparse_term 表
    try {
      assert.deepEqual(sparse.searchSparse(bare, [[10, 1.0]], 10), [])
      assert.equal(sparse.upsertSparse(bare, 'ghost', [[10, 1.0]]), 0)
      assert.equal(sparse.deleteSparse(bare, 'ghost'), 0)
    } finally {
      bare.close()
    }
  })

  console.log('channels.test OK')
} finally {
  try {
    db?.close()
  } catch {
    // 已关闭/未打开都无所谓
  }
  rmSync(dir, { recursive: true, force: true })
}

// --------------------------------------------------------------------------

function test(name, fn) {
  try {
    fn()
    console.log(`✓ ${name}`)
  } catch (err) {
    err.message = `[${name}] ${err.message}`
    throw err
  }
}