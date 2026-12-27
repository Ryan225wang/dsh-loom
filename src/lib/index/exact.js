// exact 通道：FTS5 索引（title / keywords / text，trigram）。
//
// 两条与设计稿写法不同、但被 contentless 表和 store 的约定逼出来的实现细节：
//
// 1) `memory_fts` 是 `content=''`，**列值不可回读**（`SELECT id FROM memory_fts` 恒为 NULL），
//    而 contentless 表也不能按列删除（`DELETE ... WHERE id=?` 静默匹配 0 行，不报错）。
//    行身份只能靠 rowid。store 的约定是 **FTS 行 rowid == memory 行 rowid**
//    （见 store/repo.js: `SELECT m.id FROM memory_fts JOIN memory AS m ON m.rowid = memory_fts.rowid`）。
//    本模块沿用同一约定：写入时用 memory.rowid，搜索时 JOIN 回主表拿真 id。
//    ⇒ `upsertFts` 必须在 memory 行写完之后调用；`deleteFts` 必须在 memory 行删掉之前调用。
//
// 2) bm25 的权重按**列位置**绑定。设计稿写 `bm25(memory_fts, 3.0, 2.0, 1.0)`，
//    但表有 4 列（id UNINDEXED 在最前），只给 3 个权重时会落到 id/title/keywords，
//    title 实际只有 2.0。这里按列名展开成 4 个权重：id=0 / title=3 / keywords=2 / text=1。

import { K, bigramText } from '../core.js'

/** 列权重：id 不参与检索（UNINDEXED），恒 0；title 最高（R7）。 */
const COL_WEIGHTS = { id: 0, title: 3, keywords: 2, text: 1 }
const DEFAULT_WEIGHTS = '0.0, 3.0, 2.0, 1.0' // id, title, keywords, text

const STRONG_COLUMNS = ['title', 'keywords']
const WEAK_COLUMNS = ['text']

/** 同一连接只算一次权重表达式。 */
const weightCache = new WeakMap()

/**
 * 写入/覆盖一行的 FTS 索引：先删后插（contentless 表没有 UPSERT 语义）。
 * keywords = explicit + derived 拼接。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {object} row memory 行（makeRow 的产物或等价对象，必须已落库）
 */
export function upsertFts(db, row) {
  const id = row?.id == null ? '' : String(row.id)
  if (!id) throw new Error('upsertFts: row.id required')

  const rid = memoryRowid(db, id)
  if (rid === null) throw new Error(`upsertFts: 记忆不存在 ${id}（先写 memory 行再建索引）`)

  db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(rid)

  // M1 实际生效的分词口径：**原文入库 + unicode61（按字切）+ 查询用引号短语**。
  // 早期试过 trigram：中文 recall 只有 0.50（见 test/exp-tokenizer.mjs），已弃用。
  // 注意：生产中 FTS 由 store/repo.js 的 upsertFts 写入，本函数主要供测试与 M2 使用，
  // 两者必须保持同一存储口径——M1 遗留待办：合并成单一实现。
  const title = bigramText(row.title)
  const keywords = bigramText(list(row.keywords_explicit).join(' '))
  const text = bigramText(`${str(row.text)} ${list(row.keywords_derived).join(' ')}`)
  if (!title && !keywords && !text) return
  db.prepare(
    'INSERT INTO memory_fts(rowid, id, title, keywords, text) VALUES (?, ?, ?, ?, ?)',
  ).run(rid, id, title, keywords, text)
}

/**
 * 删除一行的 FTS 索引（按 rowid，contentless 表唯一的删除方式）。
 * 行不存在时静默返回。必须在主表行删除**之前**调用。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} id
 * @returns {number} 实际删除的 FTS 行数
 */
export function deleteFts(db, id) {
  if (id == null) return 0
  const rid = memoryRowid(db, String(id))
  if (rid === null) return 0
  return Number(db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(rid).changes)
}

/**
 * 强命中：只在 title / keywords 列匹配，可短路放行（admit）。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} q toFtsQuery() 的产物（引号已转义），或单个已加引号的词
 * @param {number} [k]
 * @returns {{id: string, rank: number}[]} rank 从 1 开始
 */
export function searchStrong(db, q, k, opts = {}) {
  return searchColumns(db, q, k, STRONG_COLUMNS, opts)
}

/**
 * 弱命中：只在 text 列匹配，参与计分但不放行。
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {string} q
 * @param {number} [k]
 * @returns {{id: string, rank: number}[]} rank 从 1 开始
 */
export function searchWeak(db, q, k, opts = {}) {
  return searchColumns(db, q, k, WEAK_COLUMNS, opts)
}

// --------------------------------------------------------------------------

function searchColumns(db, q, k, columns, opts = {}) {
  const query = str(q).trim()
  if (!query) return [] // MATCH '' 会抛 fts5 语法错误

  const limit = normalizeLimit(k)
  const match = `(${columns.map((c) => `${c}:(${query})`).join(' OR ')})`
  const sql = `SELECT m.id AS id, ${weightExpr(db)} AS score
               FROM memory_fts JOIN memory m ON m.rowid = memory_fts.rowid
               WHERE memory_fts MATCH ?
               ${opts.includeSuperseded === false ? "AND m.status = 'active'" : ''}
               ORDER BY score
               LIMIT ?`

  let rows
  try {
    rows = db.prepare(sql).all(match, limit)
  } catch {
    // 查询串来自调用方（可能是模型直拼）：任何 FTS5 语法错误都当作"没命中"。
    // 早先只匹配 /fts5|syntax error/，结果 `a" OR *` 报的 "unterminated string"
    // 会漏网并打断对话（qa-core 用例抓到的真实缺陷）。
    return []
  }
  return rows.map((row, i) => ({ id: row.id, rank: i + 1 })) // bm25 越负越好，ASC
}

function memoryRowid(db, id) {
  const row = db.prepare('SELECT rowid AS rid FROM memory WHERE id = ?').get(id)
  return row ? Number(row.rid) : null
}

function weightExpr(db) {
  const cached = weightCache.get(db)
  if (cached) return cached
  let weights = DEFAULT_WEIGHTS
  try {
    const cols = db.prepare('PRAGMA table_info(memory_fts)').all()
    if (cols.length) {
      weights = cols
        .map((c) => (COL_WEIGHTS[String(c.name)] ?? 1).toFixed(1))
        .join(', ')
    }
  } catch {
    // 建表前 / 非标准 FTS 表：用默认列序
  }
  const expr = `bm25(memory_fts, ${weights})`
  weightCache.set(db, expr)
  return expr
}

function normalizeLimit(k) {
  const n = Math.floor(Number(k))
  if (!Number.isFinite(n) || n <= 0) return K.OVERSAMPLE.exact
  return Math.min(n, 1000)
}

/** explicit + derived → 一个空格分隔的索引串。 */
function keywordText(row) {
  const seen = new Set()
  const out = []
  for (const w of [...list(row.keywords_explicit), ...list(row.keywords_derived)]) {
    const t = w.trim()
    const key = t.toLowerCase()
    if (!t || seen.has(key)) continue
    seen.add(key)
    out.push(t)
  }
  return out.join(' ')
}

function list(v) {
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string')
  if (typeof v === 'string' && v.trim()) {
    try {
      const parsed = JSON.parse(v)
      if (Array.isArray(parsed)) return parsed.filter((x) => typeof x === 'string')
    } catch {
      return []
    }
  }
  return []
}

function str(v) {
  return typeof v === 'string' ? v : v == null ? '' : String(v)
}
