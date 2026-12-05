// 值历史：facts 的 `key · attribute` 时间线。
//
// 与 supersede 的分工：
//   supersede  —— 一条**记忆**被新版本取代（旧行保留，正文不动）
//   value_history —— 一条**属性**的值随时间变化（同键多值，矛盾显式标注）
//
// 为什么两者都要：supersede 回答"这条还在不在"，值历史回答"以前是多少、什么时候变的"。
// 后者是多跳/知识更新类问题的标准形态，只有 valid_to 是答不出来的。

/** 取某条属性线的全部值（时间正序）。 */
export function valueHistoryOf(db, key, limit = 20) {
  if (!db || !key) return []
  try {
    return db
      .prepare(
        `SELECT value, date, conflict, memory_id AS memoryId, created_at AS createdAt
           FROM value_history WHERE key = ? ORDER BY created_at ASC, id ASC LIMIT ?`,
      )
      .all(String(key), Math.max(1, limit))
  } catch {
    return []
  }
}

/** 某条属性线的最新值（没有则 null）。 */
export function latestValue(db, key) {
  if (!db || !key) return null
  try {
    return (
      db
        .prepare('SELECT value, date, created_at AS createdAt FROM value_history WHERE key = ? ORDER BY created_at DESC, id DESC LIMIT 1')
        .get(String(key)) ?? null
    )
  } catch {
    return null
  }
}

/**
 * 记录一个值。
 *
 * 行为约定（与 Mnemon 的 facts 一致）：
 *   · 同键、同值 → 不重复记（只更新日期），避免"每次提到都涨一条"
 *   · 同键、不同值 → 记一条新值；若调用方没显式说明"是变化"，
 *     标 conflict=1 —— 意思是"用户没说它变了，但值不一样了"，供上层提示复核
 *
 * @returns {{action:'inserted'|'same'|'changed', conflict:boolean}}
 */
export function upsertValue(db, { key, value, date = null, memoryId = null, changed = false, now = Date.now() } = {}) {
  const k = String(key ?? '').trim()
  const v = String(value ?? '').trim()
  if (!db || !k || !v) return { action: 'same', conflict: false }

  const prev = latestValue(db, k)
  if (prev && String(prev.value).trim() === v) {
    // 值没变：只更新**最新那一行**的日期。
    // ★ 早先写成 WHERE key AND value，会把历史上所有同值行一起搬到今天，
    //   时间线直接失真（QA 的 BUG-4：A→B→A→复述A，第一条 A 被搬到最后）。
    try {
      db.prepare('UPDATE value_history SET date = COALESCE(?, date) WHERE id = (SELECT id FROM value_history WHERE key = ? ORDER BY created_at DESC, id DESC LIMIT 1)').run(
        date ? String(date) : null, k,
      )
    } catch { /* 更新失败不影响主流程 */ }
    return { action: 'same', conflict: false }
  }

  const conflict = prev ? !changed : false
  try {
    db.prepare(
      'INSERT INTO value_history (key, value, date, conflict, memory_id, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(k, v, date ? String(date) : null, conflict ? 1 : 0, memoryId, Number(now))
  } catch {
    return { action: 'same', conflict: false }
  }
  // 三态：首次记录是 'inserted'，之后才是 'changed'（JSDoc 一直这么写，实现此前没做到）
  return { action: prev ? 'changed' : 'inserted', conflict }
}

/**
 * 把一条值历史渲染成一行人类可读文本。
 * 例：`部署端口: 8080（01-05）→ 9090（03-02，变了）`
 */
export function renderValueHistory(key, rows, max = 6, chars = 240) {
  if (!Array.isArray(rows) || !rows.length) return ''
  const shown = rows.slice(-Math.max(1, max))
  const parts = shown.map((r, i) => {
    const d = String(r.date ?? '').trim()
    const mark = i > 0 && Number(r.conflict) === 1 ? '，变了' : ''
    return `${d ? `${d} ` : ''}${String(r.value).slice(0, 40)}${mark}`
  })
  let text = `${key}: ${parts.join(' → ')}`
  if (text.length > chars) text = text.slice(0, Math.max(0, chars - 1)) + '…'
  return text
}

/** 给注入用：取某条记忆自己的值历史行（若它有 value_key）。 */
export function historyTextFor(db, memory, max = 6, chars = 240) {
  const key = memory?.valueKey ?? memory?.value_key
  if (!key) return ''
  const rows = valueHistoryOf(db, key, max + 1)
  // 少于两条就没有"历史"可言
  if (rows.length < 2) return ''
  return renderValueHistory(key, rows, max, chars)
}