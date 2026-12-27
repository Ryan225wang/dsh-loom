// dsh-loom 治理层：审计日志。
// 依据：design/03-DATA.md §2.8（audit 表）、design/04-IMPL.md §18、SRS FR-23/24、TEST 无独立用例（随写入/GC 验证）。
//
// 契约：
//   record(db, {event, memoryId?, sessionId?, detail?, at?}) → number|null  新行 id；跳过/失败为 null
//   listRecent(db, limit) → row[]                                        按 at DESC
//   prune(db, days, now?) → number                                       删除条数
//
// 两条硬约束：
// 1. **永不抛**。v1 老库没有 audit 表；如果审计写失败把 remember 搞挂，治理层就成了故障源。
//    表不存在 / 库已关 / SQL 错误统一吞掉并返回 null / [] / 0。
// 2. detail 用 JSON.stringify，落库长度上限 2000，超出截断并带 "[truncated:N]" 标记。
//    截断后的字符串不是合法 JSON —— 这是有意的：看到标记就知道原文更长，别把残缺 JSON 当真。
//
// event 取值（不强制校验，兼容未来扩展）：write|update|delete|inject|trust|redact|gc。

/** detail 落库上限（字符）。 */
export const DETAIL_MAX = 2000

/** 默认保留天数，与 design/03-DATA.md §2.8 一致。 */
export const DEFAULT_RETENTION_DAYS = 30

/** listRecent 默认条数。 */
export const DEFAULT_LIMIT = 20

/** 已知事件名（仅作文档/校验参考，record 不拒绝未知事件）。 */
export const EVENTS = Object.freeze(['write', 'update', 'delete', 'inject', 'trust', 'redact', 'gc'])

const DAY_MS = 86_400_000

/** 表不存在、库不可用等一律视为"没有审计"；绝不向外抛。 */
function unavailable(db) {
  return !db || typeof db.prepare !== 'function'
}

/** detail → JSON 文本（≤ DETAIL_MAX，超限截断并带标记）。 */
function encodeDetail(detail) {
  if (detail === undefined || detail === null) return null
  let text
  try {
    text = JSON.stringify(detail)
  } catch {
    // 循环引用 / BigInt：保留类型与可读字符串，别让审计拖垮业务写
    try {
      text = JSON.stringify({ error: 'detail not serializable', text: String(detail) })
    } catch {
      text = null
    }
  }
  if (typeof text !== 'string') return null
  if (text.length <= DETAIL_MAX) return text

  const marker = `…[truncated:${text.length}]`
  return text.slice(0, Math.max(0, DETAIL_MAX - marker.length)) + marker
}

/**
 * 记一条审计。表不存在时静默返回 null（v1 老库兼容）。
 *
 * @param {object} db node:sqlite 连接
 * @param {{event: string, memoryId?: string, sessionId?: string, detail?: any, at?: number}} entry
 * @returns {number|null} 新行 id
 */
export function record(db, entry = {}) {
  if (unavailable(db) || !entry || typeof entry !== 'object') return null
  const event = typeof entry.event === 'string' ? entry.event.trim() : ''
  if (!event) return null

  const rawAt = Number(entry.at)
  const at = Number.isFinite(rawAt) && rawAt > 0 ? Math.trunc(rawAt) : Date.now()
  const memoryId = entry.memoryId ?? entry.memory_id ?? null
  const sessionId = entry.sessionId ?? entry.session_id ?? null

  try {
    const res = db
      .prepare('INSERT INTO audit (at, event, memory_id, session_id, detail) VALUES (?, ?, ?, ?, ?)')
      .run(at, event, memoryId, sessionId, encodeDetail(entry.detail))
    const id = res?.lastInsertRowid
    return id === undefined || id === null ? null : Number(id)
  } catch {
    return null
  }
}

/**
 * 最近 N 条审计，`at DESC, id DESC`（同一毫秒内后写的在前）。
 * 表不存在时返回 []。
 *
 * @param {object} db
 * @param {number} [limit] 默认 20；<=0 返回 []
 * @returns {Array<{id:number, at:number, event:string, memory_id:string|null,
 *                  session_id:string|null, detail:string|null}>}
 */
export function listRecent(db, limit = DEFAULT_LIMIT) {
  const n = Number(limit)
  const take = Number.isFinite(n) ? Math.trunc(n) : DEFAULT_LIMIT
  if (take <= 0 || unavailable(db)) return []
  try {
    const rows = db
      .prepare(
        'SELECT id, at, event, memory_id, session_id, detail FROM audit ORDER BY at DESC, id DESC LIMIT ?',
      )
      .all(take)
    return rows.map((row) => ({ ...row }))
  } catch {
    return []
  }
}

/**
 * 删除 `at < now - days*24h` 的审计行。语义与 lifecycle/decay 的 pruneAudit 一致；
 * 不复用那边是为了守住依赖方向（governance 不依赖 lifecycle）。
 * 表不存在时返回 0。
 *
 * @param {object} db
 * @param {number} [days] 默认 30；非法值回退默认
 * @param {number} [now] 仅测试注入时钟；缺省 Date.now()
 * @returns {number} 删除条数
 */
export function prune(db, days = DEFAULT_RETENTION_DAYS, now = Date.now()) {
  if (unavailable(db)) return 0
  const rawDays = Number(days)
  const span = Number.isFinite(rawDays) && rawDays >= 0 ? rawDays : DEFAULT_RETENTION_DAYS
  const rawNow = Number(now)
  const at = Number.isFinite(rawNow) && rawNow > 0 ? rawNow : Date.now()
  try {
    const res = db.prepare('DELETE FROM audit WHERE at < ?').run(at - span * DAY_MS)
    return Number(res.changes ?? 0)
  } catch {
    return 0
  }
}