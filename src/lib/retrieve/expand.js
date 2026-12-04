// 边扩展（design/04-IMPL.md §8，PLAN §2 L4，方向规则见 REVIEW-2 N-7）。
//
// 只沿 refines / contradicts 走一跳：得分 = 父项 rrf × decay，去重后与原 fused 合并。
//
// 方向规则（本模块最关键的一处语义）：
//   edge 表里 `refines` 存的是 **新 → 旧**（src = 新版，dst = 旧版）。
//   扩展只允许「从旧找到新」：
//     - 种子是 dst（旧版）→ 邻居 src 是更新版 → 保留（命中旧版时带回新版）；
//     - 种子是 src（新版）→ 邻居 dst 是旧版 → 丢弃（反向拉回旧版会把已废弃信息重新注入）。
//   这条规则同时下推到了 SQL（refines 只匹配 dst = ?），否则 LIMIT 的预算会被
//   反向边吃掉，真正的新版可能在第 max+1 行而拿不到；循环里再兜一层判断，
//   防止手写/迁移数据出现方向异常。`contradicts` 双向都保留。
//
// 失败路径：db 不可用 / edge 表不存在 / 查询抛错 → **原样返回输入，不抛**。
// 本模块不 import lib/index/*，也不看 memory 表（状态过滤仍是 rank.js 的事）。

import { K } from '../core.js'
import { compareFused } from './fuse.js'

const DEFAULT_RELATIONS = ['refines', 'contradicts']
const DEFAULT_TOP = 5
/** K 里可能还没补这两项（04-IMPL §19 要求），缺失时按同值兜底，不让模块崩。 */
const DEFAULT_HOP_MAX = 5
const DEFAULT_HOP_DECAY = 0.5

/**
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{id: string, rrf: number, ranks?: Record<string, number>}[]} fused
 * @param {{relations?: string[], max?: number, decay?: number, top?: number}} [opts]
 *   relations 缺省 ['refines','contradicts']；max 缺省 K.HOP_MAX（每个种子的邻居上限）；
 *   decay 缺省 K.HOP_DECAY；top 缺省 5（只扩展 fused 前 top 条）
 * @returns {{id: string, rrf: number, ranks: Record<string, number>}[]}
 *   原 fused 全部保留 + 扩展项；按 rrf 降序、同分按 id 升序。扩展项的
 *   `ranks.expanded` 记录它来自哪个父项 id。
 */
export function expand(db, fused, opts = {}) {
  const list = Array.isArray(fused) ? fused : []
  const passthrough = () => list.slice()

  if (!list.length || !db || typeof db.prepare !== 'function') return passthrough()

  const o = opts ?? {}
  const relations = normalizeRelations(o.relations)
  if (!relations.length) return passthrough()

  const top = normalizeCount(o.top, DEFAULT_TOP)
  const max = normalizeCount(o.max ?? K.HOP_MAX, DEFAULT_HOP_MAX)
  const decay = normalizeNumber(o.decay ?? K.HOP_DECAY, DEFAULT_HOP_DECAY)
  if (top === 0 || max === 0) return passthrough()

  // 已在 fused 里的 id（含 top 之外的）一律不再重复加入
  const known = new Set()
  for (const item of list) {
    if (typeof item?.id === 'string' && item.id) known.add(item.id)
  }

  const query = edgeQuery(relations)
  let stmt
  try {
    stmt = db.prepare(query.sql)
  } catch {
    return passthrough() // edge 表不存在（M1 之前的库 / 未迁移）
  }

  const extra = new Map() // id -> Fused
  try {
    for (const seed of list.slice(0, top)) {
      const seedId = typeof seed?.id === 'string' ? seed.id : ''
      if (!seedId) continue

      const parent = Number(seed.rrf)
      const score = (Number.isFinite(parent) ? parent : 0) * decay
      const rows = stmt.all(...query.params(seedId), max)

      for (const row of rows) {
        const relation = String(row.relation)
        const fromSrc = row.src === seedId
        const fromDst = row.dst === seedId
        if (!fromSrc && !fromDst) continue // (src=?) OR (dst=?) 之后不该出现

        // refines：src = 新版、dst = 旧版。种子是新版（fromSrc）→ 邻居是旧版，必须丢弃。
        if (relation === 'refines' && fromSrc && !fromDst) continue

        const id = fromSrc ? row.dst : row.src
        if (typeof id !== 'string' || !id) continue
        if (known.has(id)) continue

        const prev = extra.get(id)
        if (!prev || beats(score, seedId, prev)) {
          extra.set(id, { id, rrf: score, ranks: { expanded: seedId } })
        }
      }
    }
  } catch {
    return passthrough() // 查询失败：整体回退，部分结果也不要
  }

  const out = list.slice()
  for (const item of extra.values()) out.push(item)
  return out.sort(compareFused)
}

// ---------------------------------------------------------------------------

/** 同一邻居被多个种子带回时：分高者留；同分取 id 码位小的父项（与输入顺序无关）。 */
function beats(score, parentId, prev) {
  if (score !== prev.rrf) return score > prev.rrf
  return parentId < prev.ranks.expanded
}

/**
 * 构造一次查询：relation IN (...) 且
 *   refines 只认 dst = ?（种子是旧版），其余关系双向 (src = ? OR dst = ?)。
 */
function edgeQuery(relations) {
  const inList = relations.map(() => '?').join(', ')
  const hasRefines = relations.includes('refines')
  const direction = hasRefines
    ? "AND ((relation <> 'refines' AND (src = ? OR dst = ?)) OR (relation = 'refines' AND dst = ?))"
    : 'AND (src = ? OR dst = ?)'
  const sql =
    'SELECT src, dst, relation FROM edge' +
    ` WHERE relation IN (${inList}) ${direction}` +
    ' ORDER BY created_at DESC, src ASC, dst ASC, relation ASC' +
    ' LIMIT ?'
  // 占位符顺序：relation IN (...) 在前，方向参数在后；LIMIT 由调用方追加
  const params = hasRefines
    ? (id) => [...relations, id, id, id]
    : (id) => [...relations, id, id]
  return { sql, params }
}

function normalizeRelations(relations) {
  if (relations === undefined || relations === null) return DEFAULT_RELATIONS.slice()
  const list = Array.isArray(relations) ? relations : [relations]
  const out = []
  for (const rel of list) {
    if (typeof rel !== 'string') continue
    const name = rel.trim()
    if (name && !out.includes(name)) out.push(name)
  }
  return out
}

function normalizeCount(value, fallback) {
  const n = normalizeNumber(value, fallback)
  const int = Math.floor(n)
  return int < 0 ? 0 : int
}

function normalizeNumber(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}