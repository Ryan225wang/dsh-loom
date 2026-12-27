// dense 通道：sqlite-vec 的 vec0 KNN。
//
// 三处与设计稿写法不同、但被 sqlite-vec（pre-v1）的实测行为逼出来的细节：
//
// 1) **vec0 不支持 `INSERT OR REPLACE`**：会报 `UNIQUE constraint failed on memory_vec
//    primary key`（M2 实测）。因此 upsert = 先 DELETE 再 INSERT，两步用 store 的 `tx()`
//    包成原子操作（嵌套调用走 SAVEPOINT，见 store/db.js）。
//
// 2) **`vecEnabled(db)` 不是充分条件**：v3 迁移在扩展缺失时只写 meta、不建表；而扩展可以
//    在库建好之后才装上（或反之）。所以每个入口都要同时容忍「扩展不可用」和「表不存在」
//    ——只判 vecEnabled 会在第二种情况里抛 `no such table`。本模块一律以 `false` / `[]`
//    收场，绝不抛。
//
// 3) **查询向量必须是 float[1024]**（VEC_DIM）：维度对不上时 sqlite-vec 会在 bind/执行阶段
//    报错。召回链路不能因为一条坏向量中断，所以进 SQL 之前先做长度 + 有限性校验；
//    维度从表的 DDL 里读一次并缓存（表还没建时退回 VEC_DIM）。
//
// 返回 shape 与 exact.js 对齐：`[{ id, rank }]`，rank 从 1 开始，供 retrieve/fuse 的 RRF 使用。
// 通道层不 JOIN memory 表、不做 scope/status 过滤——那是 retrieve/rank.js 的事。

import { K } from '../core.js'
import { VEC_DIM, tx, vecEnabled } from '../store/db.js'

/** 每个连接只解析一次 vec0 表的维度。 */
const dimCache = new WeakMap()

/**
 * 写入/覆盖一条向量（先删后插：vec0 没有 UPSERT 语义）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id memory_id
 * @param {Float32Array|number[]} dense 长度必须等于表声明的维度
 * @returns {boolean} 是否写入成功（扩展不可用 / 维度不对 / 表不存在 → false）
 */
export function upsertVector(db, id, dense) {
  const key = keyOf(id)
  if (!key || !vecEnabled(db)) return false

  const vec = toVec(db, dense)
  if (vec === null) return false

  try {
    tx(db, () => {
      db.prepare('DELETE FROM memory_vec WHERE memory_id = ?').run(key)
      db.prepare('INSERT INTO memory_vec(memory_id, embedding) VALUES (?, ?)').run(key, vec)
    })
    return true
  } catch {
    // 表不存在（扩展后装/先装）或约束拒绝：当这条记忆没有向量，不打断写入流水线。
    return false
  }
}

/**
 * 删除一条向量。行为幂等：行不存在、扩展不可用、表不存在都返回 0。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {number} 实际删除的行数
 */
export function deleteVector(db, id) {
  const key = keyOf(id)
  if (!key || !vecEnabled(db)) return 0
  try {
    return Number(db.prepare('DELETE FROM memory_vec WHERE memory_id = ?').run(key).changes)
  } catch {
    return 0
  }
}

/**
 * KNN：按余弦距离升序（向量应已 L2 归一化）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Float32Array|number[]} query
 * @param {number} [k] 省略/非法时取 K.OVERSAMPLE.dense
 * @returns {{id: string, rank: number}[]} rank 从 1 开始；结果不足 k 条时按实际条数返回
 */
export function searchVectors(db, query, k, opts = {}) {
  if (!vecEnabled(db)) return []

  const vec = toVec(db, query)
  if (vec === null) return []

  // vec0 的 KNN 没有距离阈值：给它 k 就一定会返回 k 条，再远的邻居也照样返回。
  // 所以这里必须自带截断，否则向量通道会把整库都当候选（M2 实测：无关记忆拿到 rank 2）。
  //
  // 量纲：vec0 的 float[N] 默认返回 **L2 距离**，不是 cosine distance（qa 实测：
  // cos=1 → 0.000、cos=0.9 → 0.447、cos=0.5 → 1.000、cos=0 → 1.414）。
  // 因此阈值按 L2 表达，换算关系 loss=√(2-2cos)：L2 0.6 ⇔ cos 0.82，L2 1.0 ⇔ cos 0.5。
  // Infinity 表示"不截断"，只有 NaN/undefined 才回落到默认值。
  const maxDistance = Number.isNaN(opts.maxDistance) || opts.maxDistance === undefined
    ? K.VEC_MAX_DISTANCE
    : Number(opts.maxDistance)

  const requested = normalizeLimit(k)
  // 默认 active-only 时 superseded 仍可能占用 KNN top-k；取双倍再过滤并截回 requested。
  const fetchK = opts.includeSuperseded === false ? Math.min(1000, requested * 2) : requested
  try {
    let rows = db
      .prepare(
        `SELECT memory_id AS id, distance
         FROM memory_vec
         WHERE embedding MATCH ? AND k = ?
         ORDER BY distance`,
      )
      .all(vec, fetchK)
    // 2026-12-27 第六轮：默认查询过滤 superseded（rank 本会过滤，但 top-k 配额被占）。
    // vec0 的 KNN 后再做一次 active 过滤；includeSuperseded=true（历史查询）时保留全部。
    if (opts.includeSuperseded === false && rows.length) {
      const ids = [...new Set(rows.map((r) => String(r.id)))]
      const marks = ids.map(() => '?').join(',')
      const active = new Set(db.prepare(`SELECT id FROM memory WHERE status = 'active' AND id IN (${marks})`).all(...ids).map((r) => String(r.id)))
      rows = rows.filter((r) => active.has(String(r.id)))
    }
    return rows.slice(0, requested)
      .filter((row) => !(maxDistance < Number.POSITIVE_INFINITY) || row.distance <= maxDistance)
      .map((row, i) => {
        const out = { id: String(row.id), rank: i + 1 }
        // 写时 probe / threads 需要真实 L2 距离换算 cosine；默认 shape 保持 {id,rank}。
        if (opts.withDistance === true) out.distance = Number(row.distance)
        return out
      })
  } catch {
    return []
  }
}

// --------------------------------------------------------------------------

/**
 * 归一化成 sqlite-vec 接受的向量参数（JSON 数组文本），并校验维度与有限性。
 * @returns {string|null} null = 非法向量，调用方按“没有结果”处理
 */
function toVec(db, v) {
  const arr = toArray(v)
  if (arr === null) return null

  const dim = vectorDim(db)
  if (arr.length !== dim) return null

  const out = new Array(dim)
  for (let i = 0; i < dim; i++) {
    const n = Number(arr[i])
    if (!Number.isFinite(n)) return null // NaN/Infinity 会被 stringify 成 null，直接挡掉
    out[i] = n
  }
  return JSON.stringify(out)
}

/** Float32Array / 任意 TypedArray / number[] → 数组；其他一律 null。 */
function toArray(v) {
  if (v == null) return null
  if (Array.isArray(v)) return v
  if (ArrayBuffer.isView(v) && typeof v.length === 'number') return v
  return null
}

/** 表声明的维度（`embedding float[N]`），解析失败时退回 VEC_DIM。 */
function vectorDim(db) {
  const cached = dimCache.get(db)
  if (cached) return cached

  let dim = VEC_DIM
  try {
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'memory_vec'").get()
    const m = /float\s*\[\s*(\d+)\s*\]/i.exec(String(row?.sql ?? ''))
    const n = m ? Number(m[1]) : NaN
    if (Number.isInteger(n) && n > 0) dim = n
  } catch {
    // 表还没建（无扩展的降级库）：用代码常量；随后的 SQL 会失败并被吞成 []
  }
  dimCache.set(db, dim)
  return dim
}

function keyOf(id) {
  if (id == null) return ''
  const s = String(id).trim()
  return s
}

/** k 归一化：缺省/非法 → fallback；上限 1000（与 exact 通道一致）。 */
function normalizeLimit(k) {
  const n = Math.floor(Number(k))
  if (!Number.isFinite(n) || n <= 0) return K.OVERSAMPLE.dense
  return Math.min(n, 1000)
}
