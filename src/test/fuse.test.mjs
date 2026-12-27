// 融合（rrf）与边扩展（expand）的独立测试，不依赖 test/run.mjs。
//
//   node --experimental-sqlite test/fuse.test.mjs
//
// 前半段是纯函数；后半段用 openDb 建临时库 + insertEdge 造 refines / contradicts。
// 失败即抛错退出非零；全部通过最后打印 `fuse.test OK`。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { K, makeRow } from '../lib/core.js'
import { openDb } from '../lib/store/db.js'
import { insertEdge, insertMemory } from '../lib/store/repo.js'
import { rrf } from '../lib/retrieve/fuse.js'
import { expand } from '../lib/retrieve/expand.js'

const T0 = 1_767_225_600_000 // 2026-01-01T00:00:00Z：固定时间戳，测试不依赖真实时钟
const dir = mkdtempSync(path.join(tmpdir(), 'dsh-loom-fuse-'))

let db = null
let seq = 0

function step(label, fn) {
  fn()
  console.log(`  ✓ ${label}`)
}

/** 造一条记忆（edge 有外键，必先有 memory 行）；标题/正文带序号，避开 hash 唯一约束。 */
function memory(id) {
  seq += 1
  const res = insertMemory(
    db,
    makeRow(
      { id, category: 'fact', title: `${id} 标题 ${seq}`, text: `${id} 正文 ${seq}` },
      { scope: 'global', now: T0 + seq },
    ),
  )
  assert.equal(res.inserted, true, `insertMemory 失败：${id}`)
}

const ids = (list) => list.map((f) => f.id)
const RRF_K = K.RRF_K
const W = K.W

try {
  // =========================================================================
  // rrf：纯函数
  // =========================================================================

  step('三通道同 id：逐通道累加、只出现一次、ranks 记录各通道名次', () => {
    const out = rrf([
      { name: 'dense', hits: [{ id: 'x', rank: 1 }] },
      { name: 'sparse', hits: [{ id: 'x', rank: 2 }] },
      { name: 'exact', hits: [{ id: 'x', rank: 1 }] },
    ])
    assert.equal(out.length, 1)
    const want = W.dense / (RRF_K + 1) + W.sparse / (RRF_K + 2) + W.exact / (RRF_K + 1)
    assert.ok(Math.abs(out[0].rrf - want) < 1e-15, `rrf=${out[0].rrf}, want=${want}`)
    assert.deepEqual(out[0].ranks, { dense: 1, sparse: 2, exact: 1 })
  })

  step('单通道：正好是 w/(k+rank)', () => {
    const out = rrf([{ name: 'exact', hits: [{ id: 'a', rank: 3 }] }])
    assert.equal(out.length, 1)
    assert.equal(out[0].rrf, W.exact / (RRF_K + 3))
    assert.deepEqual(out[0].ranks, { exact: 3 })
  })

  step('空输入：空数组 / null / 空 hits / 坏 hit 都安全', () => {
    assert.deepEqual(rrf([]), [])
    assert.deepEqual(rrf(null), [])
    assert.deepEqual(rrf(undefined), [])
    assert.deepEqual(rrf([{ name: 'dense' }]), [])
    assert.deepEqual(rrf([{ name: 'dense', hits: [] }]), [])
    assert.deepEqual(rrf([{ name: 'dense', hits: [{ id: '', rank: 1 }] }]), [])
    assert.deepEqual(rrf([{ name: 'dense', hits: [{ id: 'a', rank: 1 }] }, null, 'x']).length, 1)
    // hits 不是数组：整条通道跳过，不影响其它通道
    assert.deepEqual(ids(rrf([{ name: 'dense', hits: 'nope' }])), [])
  })

  step('权重生效：exact 1.2 压过 dense 1.0；自定义权重可反转', () => {
    const base = rrf([
      { name: 'dense', hits: [{ id: 'dense1', rank: 1 }] },
      { name: 'exact', hits: [{ id: 'exact1', rank: 1 }] },
    ])
    assert.deepEqual(ids(base), ['exact1', 'dense1'])
    assert.equal(base[0].rrf, W.exact / (RRF_K + 1))

    const custom = rrf(
      [
        { name: 'dense', hits: [{ id: 'dense1', rank: 1 }] },
        { name: 'exact', hits: [{ id: 'exact1', rank: 1 }] },
      ],
      { weights: { dense: 2, exact: 0.5 } },
    )
    assert.deepEqual(ids(custom), ['dense1', 'exact1'])
    assert.equal(custom[0].rrf, 2 / (RRF_K + 1))
  })

  step('未知通道名：不进 weights 也用兜底权重，不产生 NaN', () => {
    const out = rrf([{ name: 'bm25', hits: [{ id: 'u', rank: 1 }] }])
    assert.equal(out.length, 1)
    assert.equal(out[0].rrf, 1 / (RRF_K + 1)) // 兜底权重 1.0
    assert.deepEqual(out[0].ranks, { bm25: 1 })
    assert.ok(Number.isFinite(out[0].rrf))

    // 原型链上的名字不能被当成权重（toString 会取到函数）
    const proto = rrf([{ name: 'toString', hits: [{ id: 'p', rank: 1 }] }])
    assert.equal(proto[0].rrf, 1 / (RRF_K + 1))
    assert.ok(Number.isFinite(proto[0].rrf))
  })

  step('确定性：同分按 id 升序，且与输入顺序无关', () => {
    const a = rrf([{ name: 'dense', hits: [{ id: 'b', rank: 1 }, { id: 'a', rank: 1 }] }])
    assert.deepEqual(ids(a), ['a', 'b'])
    const b = rrf([{ name: 'dense', hits: [{ id: 'a', rank: 1 }, { id: 'b', rank: 1 }] }])
    assert.deepEqual(ids(b), ['a', 'b'])
  })

  step('同通道内重复 id：只计一次，名次取最好的', () => {
    const out = rrf([{ name: 'dense', hits: [{ id: 'x', rank: 4 }, { id: 'x', rank: 2 }] }])
    assert.equal(out.length, 1)
    assert.equal(out[0].rrf, W.dense / (RRF_K + 2))
    assert.deepEqual(out[0].ranks, { dense: 2 })
  })

  step('同名通道（exactStrong + exactWeak 都叫 exact）：合并为一个通道', () => {
    const out = rrf([
      { name: 'exact', hits: [{ id: 'x', rank: 3 }] },
      { name: 'exact', hits: [{ id: 'x', rank: 1 }] },
    ])
    assert.equal(out.length, 1)
    assert.equal(out[0].rrf, W.exact / (RRF_K + 1))
    assert.deepEqual(out[0].ranks, { exact: 1 })
  })

  step('非法 rank：退化为数组下标 + 1（rank 从 1 开始）', () => {
    const out = rrf([{ name: 'dense', hits: [{ id: 'x', rank: 0 }, { id: 'y' }] }])
    const byId = new Map(out.map((f) => [f.id, f.rrf]))
    assert.equal(byId.get('x'), W.dense / (RRF_K + 1))
    assert.equal(byId.get('y'), W.dense / (RRF_K + 2))
  })

  step('k 可覆盖（默认 K.RRF_K）', () => {
    const out = rrf([{ name: 'dense', hits: [{ id: 'x', rank: 1 }] }], { k: 9 })
    assert.equal(out[0].rrf, W.dense / 10)
  })

  // =========================================================================
  // expand：真库
  // =========================================================================

  db = openDb(path.join(dir, 'loom.db'))

  step('expand：命中旧版 → 带回新版；不反向拉回更旧版', () => {
    memory('old')
    memory('new')
    memory('oldest')
    // refines 是 新 → 旧。故意让「更旧版」的边更新（created_at 更大）：
    // 若不做方向过滤，LIMIT 1 会先取到 oldest 而丢掉真正的 new。
    insertEdge(db, { src: 'new', dst: 'old', relation: 'refines', created_at: T0 + 3 })
    insertEdge(db, { src: 'old', dst: 'oldest', relation: 'refines', created_at: T0 + 9 })

    const fused = [{ id: 'old', rrf: 0.02, ranks: { exact: 1 } }]
    const out = expand(db, fused)

    assert.deepEqual(ids(out), ['old', 'new']) // old 0.02 > new 0.01，按分降序
    const brought = out.find((f) => f.id === 'new')
    assert.equal(brought.rrf, 0.02 * 0.5) // PLAN §2 L4：邻居 ×0.5
    assert.deepEqual(brought.ranks, { expanded: 'old' })
    assert.ok(!out.some((f) => f.id === 'oldest'), '命中旧版时不能反向拉到更旧版')
    assert.equal(fused.length, 1, '不得修改输入的 fused 数组')

    // 方向规则下推到 SQL 的证据：max=1 时预算给新版，而不是更新时间更近的更旧版
    assert.deepEqual(ids(expand(db, [{ id: 'old', rrf: 0.02, ranks: {} }], { max: 1 })), ['old', 'new'])
  })

  step('expand：命中新版 → 不带回旧版', () => {
    const out = expand(db, [{ id: 'new', rrf: 0.03, ranks: { dense: 1 } }])
    assert.deepEqual(ids(out), ['new'])
  })

  step('expand：contradicts 双向都带', () => {
    memory('c1')
    memory('c2')
    insertEdge(db, { src: 'c1', dst: 'c2', relation: 'contradicts' })
    assert.deepEqual(ids(expand(db, [{ id: 'c1', rrf: 0.01, ranks: {} }])).sort(), ['c1', 'c2'])
    assert.deepEqual(ids(expand(db, [{ id: 'c2', rrf: 0.01, ranks: {} }])).sort(), ['c1', 'c2'])
  })

  step('expand：只扩 fused 前 top 条', () => {
    const out = expand(
      db,
      [
        { id: 'c1', rrf: 0.02, ranks: {} },
        { id: 'old', rrf: 0.01, ranks: {} },
      ],
      { top: 1 },
    )
    // 只有 c1 被扩展（带回 c2）；old 没被扩展，所以 new 不出现
    assert.deepEqual(ids(out).sort(), ['c1', 'c2', 'old'])
  })

  step('expand：已存在于 fused 的 id 不重复加入', () => {
    const out = expand(
      db,
      [
        { id: 'c1', rrf: 0.02, ranks: {} },
        { id: 'c2', rrf: 0.01, ranks: {} },
      ],
      { top: 1 },
    )
    assert.equal(out.length, 2)
    assert.equal(out.filter((f) => f.id === 'c2').length, 1)
  })

  step('expand：超过 max 截断，结果与调用次数无关', () => {
    memory('seed')
    for (let i = 0; i < 7; i += 1) {
      memory(`kid${i}`)
      insertEdge(db, { src: `kid${i}`, dst: 'seed', relation: 'refines', created_at: T0 + i })
    }

    const one = expand(db, [{ id: 'seed', rrf: 0.01, ranks: {} }], { max: 5 })
    // LIMIT 5 取 created_at 最新的 kid6..kid2；输出按 id 升序 → kid2..kid6
    assert.deepEqual(ids(one), ['seed', 'kid2', 'kid3', 'kid4', 'kid5', 'kid6'])
    assert.deepEqual(ids(expand(db, [{ id: 'seed', rrf: 0.01, ranks: {} }], { max: 5 })), ids(one))

    // 默认 max = K.HOP_MAX（缺失时按 §19 的 5 兜底），同样只带 5 条
    assert.equal(expand(db, [{ id: 'seed', rrf: 0.01, ranks: {} }]).length, 6)
  })

  step('expand：多个种子指向同一邻居时只留一条、取较高分', () => {
    memory('p1')
    memory('p2')
    memory('shared')
    insertEdge(db, { src: 'p1', dst: 'shared', relation: 'contradicts' })
    insertEdge(db, { src: 'p2', dst: 'shared', relation: 'contradicts' })

    const out = expand(db, [
      { id: 'p1', rrf: 0.02, ranks: {} },
      { id: 'p2', rrf: 0.01, ranks: {} },
    ])
    const hits = out.filter((f) => f.id === 'shared')
    assert.equal(hits.length, 1)
    assert.equal(hits[0].rrf, 0.02 * 0.5)
    assert.deepEqual(hits[0].ranks, { expanded: 'p1' })
  })

  step('expand：默认只走 refines/contradicts，related 不扩', () => {
    memory('r1')
    memory('r2')
    insertEdge(db, { src: 'r1', dst: 'r2', relation: 'related' })
    assert.deepEqual(ids(expand(db, [{ id: 'r1', rrf: 0.01, ranks: {} }])), ['r1'])
    assert.deepEqual(
      ids(expand(db, [{ id: 'r1', rrf: 0.01, ranks: {} }], { relations: ['related'] })).sort(),
      ['r1', 'r2'],
    )
    // relations 显式收窄：只给 refines 时不扩 contradicts
    assert.deepEqual(ids(expand(db, [{ id: 'c1', rrf: 0.01, ranks: {} }], { relations: ['refines'] })), ['c1'])
  })

  step('expand：空 fused / 空边表 / 表不存在 / 查询失败 → 原样返回不抛', () => {
    assert.deepEqual(expand(db, []), [])
    assert.deepEqual(expand(db, null), [])

    const fused = [{ id: 'nobody', rrf: 0.01, ranks: { dense: 1 } }]

    const empty = openDb(path.join(dir, 'empty.db'))
    try {
      assert.deepEqual(expand(empty, fused), fused) // 边表为空
      empty.exec('DROP TABLE edge')
      assert.deepEqual(expand(empty, fused), fused) // 边表不存在
    } finally {
      empty.close()
    }

    const broken = {
      prepare() {
        throw new Error('no such table: edge')
      },
    }
    assert.deepEqual(expand(broken, fused), fused)

    const brokenAll = {
      prepare() {
        return {
          all() {
            throw new Error('query failed')
          },
        }
      },
    }
    assert.deepEqual(expand(brokenAll, fused), fused) // 查询失败：整体回退，部分结果也不要
  })

  step('expand：不修改输入（数组与元素都不动）', () => {
    const fused = [{ id: 'old', rrf: 0.02, ranks: { exact: 1 } }]
    const snapshot = JSON.stringify(fused)
    expand(db, fused)
    assert.equal(JSON.stringify(fused), snapshot)
    assert.deepEqual(Object.keys(fused[0].ranks), ['exact'])
  })

  console.log('fuse.test OK')
} finally {
  try {
    db?.close()
  } catch {
    // 关闭失败不影响测试结论
  }
  rmSync(dir, { recursive: true, force: true })
}