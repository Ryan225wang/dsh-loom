// 推理链：结论 → 前提（derived_from）+ 前提失效时的传播。
//
// 解决的是"当初推对了，现在前提变了，结论没人撤销"：
//   CGNAT（前提）被 superseded → "只能内网穿透"（结论）仍 active，还会被复述。
//
// 设计原则（与机制 C 一致）：**只标记，不删除**。
//   前提失效 → 结论写 stale_reason，正文一个字不改；
//   注入时追加"此结论基于已失效的前提 X"，人一眼能看出这条要重新评估。
//
// 失败模式是温和的：
//   漏建边 = 维持现状（不传播）
//   误建边 = 多标一条 stale，可见、可改、可清
import { K } from '../core.js'

/** 结论 → 前提 的依赖边。origin 用 manual：这是模型/人显式声明的推理关系。 */
export function linkDerivation(db, conclusionId, premiseIds, now = Date.now()) {
  if (!db || !conclusionId) return 0
  const ids = (Array.isArray(premiseIds) ? premiseIds : [premiseIds])
    .map((x) => String(x ?? '').trim())
    .filter((x) => x && x !== conclusionId)
  let n = 0
  for (const pid of ids) {
    try {
      db.prepare(
        `INSERT OR IGNORE INTO edge (src, dst, relation, origin, weight, created_at)
         VALUES (?, ?, 'derived_from', 'manual', 1, ?)`,
      ).run(conclusionId, pid, Number(now))
      n++
    } catch { /* 前提不存在（外键）就跳过 */ }
  }
  return n
}

/** 读出某条前提推导出的结论。 */
export function conclusionsOf(db, premiseId) {
  try {
    return db
      .prepare("SELECT src FROM edge WHERE relation = 'derived_from' AND dst = ?")
      .all(premiseId)
      .map((r) => r.src)
  } catch { return [] }
}

/**
 * 前提失效后，把由它推出的结论标 stale。
 * @returns {number} 被标记的结论条数
 */
export function propagateStale(db, premiseId, reason, now = Date.now()) {
  if (!db || !premiseId) return 0
  const ids = conclusionsOf(db, premiseId)
  if (!ids.length) return 0
  let n = 0
  const text = String(reason ?? '').slice(0, 200) || '前提已失效'
  for (const id of ids) {
    try {
      const r = db
        .prepare(
          `UPDATE memory SET stale_reason = ?, updated_at = ?
            WHERE id = ? AND status = 'active' AND (stale_reason IS NULL OR stale_reason = '')`,
        )
        .run(text, Number(now), id)
      n += Number(r.changes ?? 0)
    } catch { /* 忽略单条失败 */ }
  }
  return n
}

/** 前提被取代时的完整动作：先标结论，再让检索缓存失效。 */
export function onPremiseSuperseded(db, premiseId, { reason, now = Date.now(), bumpVersion } = {}) {
  const n = propagateStale(db, premiseId, reason, now)
  if (n > 0 && typeof bumpVersion === 'function') bumpVersion(db)
  return n
}

/** 注入时的提示语；没有 stale_reason 返回空串。 */
export function staleNote(row) {
  const why = String(row?.stale_reason ?? '').trim()
  if (!why) return ''
  return `【已失效的推理】此结论基于的前提已变更：${why}`
}

export const STALE_PREFIX = '【已失效的推理】'