// sparse 通道：倒排表 `sparse_term` 的写入与查询（纯 SQL，不依赖 sqlite-vec）。
//
// 剪枝口径（PLAN §2 L3 / K）：
//   文档侧 —— 同 term 去重（取最大权重）→ 权重降序 → 截断到 K.SPARSE_DOC_TERMS = 100；
//   查询侧 —— 丢弃 < K.SPARSE_MIN_W 的项 → 权重降序 → 截断到 K.SPARSE_QUERY_TERMS = 40。
// 两侧都只有权重 > 0 的项才进表/进查询（BGE-M3 的 sparse 权重恒非负，0 权重等于没命中）。
//
// 与设计稿 03-DATA §6 的一处差异：那里的示例 SQL 写作 `SUM(weight * ?)`，只有一个标量参数，
// 会让所有查询项共用一个权重——等于把查询权重整段丢掉（BGE-M3 的 sparse 权重是逐 token 的，
// 04-IMPL §5 也写明「权重随行绑定，用 CASE 或参数化 IN + 临时表」）。这里按 04-IMPL 落地：
//   SUM(weight * CASE term_id WHEN ? THEN ? … ELSE 0 END)
// 查询项权重全为 1 时，上式退化成 `SUM(weight * 1)`，与 §6 示例完全一致；
// 权重不等时才是真正稀疏点积。RRF 只吃 rank，score 绝对值不影响融合。
//
// 容错：表为空 → `[]`；表不存在（v2 之前的库 / 没迁移的连接）→ `[]` 或 no-op，绝不抛。
// 通道层不 JOIN memory 表、不做 scope/status 过滤——那是 retrieve/rank.js 的事。

import { K } from '../core.js'
import { tx } from '../store/db.js'

/**
 * 写入/覆盖一条记忆的稀疏索引：同 id 先删后插（去重 + 截断 + 原子）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id memory_id
 * @param {Array<[number, number]>} pairs [[termId, weight], ...]（可重复、可乱序）
 * @returns {number} 实际写入的 term 行数（0 = 没有可用 term / 表不存在）
 */
export function upsertSparse(db, id, pairs) {
  const key = keyOf(id)
  if (!key) return 0

  const terms = prune(pairs, K.SPARSE_DOC_TERMS, 0)

  try {
    return tx(db, () => {
      db.prepare('DELETE FROM sparse_term WHERE memory_id = ?').run(key)
      if (!terms.length) return 0 // 新文档没有 term：等价于删掉旧索引
      const ins = db.prepare(
        'INSERT INTO sparse_term(memory_id, term_id, weight) VALUES (?, ?, ?)',
      )
      for (const [term, w] of terms) ins.run(key, term, w)
      return terms.length
    })
  } catch {
    // 表不存在（未迁移的连接）：这条记忆没有稀疏索引，不打断写入流水线。
    return 0
  }
}

/**
 * 删除一条记忆的全部倒排项。行不存在返回 0。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {number} 实际删除的行数
 */
export function deleteSparse(db, id) {
  const key = keyOf(id)
  if (!key) return 0
  try {
    return Number(db.prepare('DELETE FROM sparse_term WHERE memory_id = ?').run(key).changes)
  } catch {
    return 0
  }
}

/**
 * 稀疏点积：只在查询 term 命中的记忆上聚合 `Σ doc_weight × query_weight`，得分降序。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {Array<[number, number]>} queryPairs
 * @param {number} [k] 省略/非法时取 K.OVERSAMPLE.sparse
 * @returns {{id: string, rank: number}[]} rank 从 1 开始
 */
export function searchSparse(db, queryPairs, k, opts = {}) {
  const terms = prune(queryPairs, K.SPARSE_QUERY_TERMS, K.SPARSE_MIN_W)
  if (!terms.length) return [] // 没有可用查询项：直接空，别发一条 IN () 的坏 SQL

  const limit = normalizeLimit(k)
  const caseSql = terms.map(() => 'WHEN ? THEN ?').join(' ')
  const inSql = terms.map(() => '?').join(', ')
  const activeFilter = opts.includeSuperseded === false ? "AND m.status = 'active'" : ''
  const sql = `SELECT memory_id AS id,
                      SUM(weight * CASE term_id ${caseSql} ELSE 0 END) AS score
               FROM sparse_term JOIN memory m ON m.id = sparse_term.memory_id
               WHERE term_id IN (${inSql}) ${activeFilter}
               GROUP BY memory_id
               ORDER BY score DESC, id ASC
               LIMIT ?`

  const params = []
  for (const [term, w] of terms) params.push(term, w)
  for (const [term] of terms) params.push(term)
  params.push(limit)

  try {
    // 每行绑定自己的查询权重：CASE 的占位符按 SQL 文本顺序排在 IN 之前。
    return db
      .prepare(sql)
      .all(...params)
      // 稀疏点积同样无上界归一：低于阈值说明只是零散词面重合，不该算命中。
      // Infinity 表示不截断；只有 NaN/undefined 回落到默认。
      .filter((row) => {
        const min = Number.isNaN(opts.minScore) || opts.minScore === undefined
          ? K.SPARSE_MIN_SCORE
          : Number(opts.minScore)
        return Number.isNaN(min) || Number(row.score) >= min
      })
      .map((row, i) => (opts.withScore ? { id: String(row.id), rank: i + 1, score: Number(row.score) } : { id: String(row.id), rank: i + 1 }))
  } catch {
    return []
  }
}

// --------------------------------------------------------------------------

/**
 * 剪枝：termId 去重（同 term 取最大权重）→ 权重降序 → 取前 maxTerms 项。
 * @param {Iterable<[number, number]>} pairs
 * @param {number} maxTerms
 * @param {number} minW 低于该权重丢弃；文档侧传 0 表示只丢非正权重
 * @returns {Array<[number, number]>}
 */
function prune(pairs, maxTerms, minW) {
  const best = new Map() // termId -> weight
  for (const pair of list(pairs)) {
    const term = toTerm(pair?.[0])
    const w = toWeight(pair?.[1])
    if (term === null || w === null) continue
    if (minW > 0 ? w < minW : w <= 0) continue
    const prev = best.get(term)
    if (prev === undefined || w > prev) best.set(term, w) // 同 term 只保留最大权重
  }
  return [...best].sort((a, b) => b[1] - a[1]).slice(0, maxTerms)
}

function list(pairs) {
  if (Array.isArray(pairs)) return pairs
  if (pairs instanceof Map) return [...pairs]
  if (pairs && typeof pairs[Symbol.iterator] === 'function' && typeof pairs !== 'string') {
    return [...pairs]
  }
  return []
}

function toTerm(v) {
  const n = Number(v)
  return Number.isInteger(n) && Number.isSafeInteger(n) ? n : null
}

function toWeight(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

function keyOf(id) {
  if (id == null) return ''
  return String(id).trim()
}

/** k 归一化：缺省/非法 → fallback；上限 1000（与 exact / dense 一致）。 */
function normalizeLimit(k) {
  const n = Math.floor(Number(k))
  if (!Number.isFinite(n) || n <= 0) return K.OVERSAMPLE.sparse
  return Math.min(n, 1000)
}
