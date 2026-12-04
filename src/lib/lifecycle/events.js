// 事件日志的读写 + 批量强度计算。
//
// 设计原则：**所有写都在一个函数里**（recordEvent），所有读都走纯函数（strengthFrom），
// 中间不缓存、不落可变字段。这样 S/R 永远能从日志重算，不会出现"字段和事实不一致"。
import { strengthFrom, lifeStage } from './strength.js'

/** 记录一条事件。同类型同秒去重，避免一次检索里重复记。 */
export function recordEvent(db, memoryId, type, at = Date.now(), weight = null) {
  if (!db || !memoryId) return 0
  try {
    const dup = db.prepare(
      'SELECT id FROM memory_event WHERE memory_id = ? AND type = ? AND at = ?',
    ).get(memoryId, type, Number(at))
    if (dup) return 0
    db.prepare('INSERT INTO memory_event (memory_id, type, at, weight) VALUES (?,?,?,?)')
      .run(memoryId, type, Number(at), weight == null ? null : Number(weight))
    return 1
  } catch {
    return 0
  }
}

/** 批量读事件。一次查完，避免 N+1。 */
export function eventsFor(db, ids) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean)
  const map = new Map()
  if (!list.length) return map
  const CH = 400
  for (let i = 0; i < list.length; i += CH) {
    const slice = list.slice(i, i + CH)
    const sql = `SELECT memory_id, type, at, weight FROM memory_event
                  WHERE memory_id IN (${slice.map(() => '?').join(',')}) ORDER BY at`
    for (const r of db.prepare(sql).all(...slice)) {
      if (!map.has(r.memory_id)) map.set(r.memory_id, [])
      map.get(r.memory_id).push({ type: r.type, at: Number(r.at), weight: r.weight })
    }
  }
  return map
}

/** 给一批行算 {S, R, stage}。没有事件的行 S=R=0、stage 由调用方决定回退。 */
export function strengthsFor(db, ids, now = Date.now()) {
  const map = eventsFor(db, ids)
  const out = new Map()
  for (const id of ids) {
    const events = map.get(id) ?? []
    if (!events.length) { out.set(id, { S: 0, R: 0, stage: 'unknown', hasEvents: false }); continue }
    const s = strengthFrom(events, now)
    out.set(id, { ...s, stage: lifeStage(s), hasEvents: true })
  }
  return out
}

/**
 * 把"该休眠的"标成 dormant。
 *
 * 注意：**不删除、不改正文**。dormant 只是"默认不注入"，仍可在 deep 模式检索到。
 * 硬删除只在 dropped_users / 隐私 / 明确矛盾时发生（那些走 deleteMemory）。
 */
export function sweepDormant(db, { now = Date.now(), limit = 500 } = {}) {
  let rows = []
  try {
    rows = db.prepare(
      "SELECT id FROM memory WHERE status = 'active' AND stage = 'active' ORDER BY updated_at ASC LIMIT ?",
    ).all(limit)
  } catch {
    return { dormant: 0, archived: 0 }
  }
  if (!rows.length) return { dormant: 0, archived: 0 }
  const st = strengthsFor(db, rows.map((r) => r.id), now)
  let dormant = 0, archived = 0
  // 只动 stage，不动 status：status 讲"还作不作数"，stage 讲"提不提取得出来"
  const setDormant = db.prepare("UPDATE memory SET stage = 'dormant' WHERE id = ? AND stage = 'active'")
  for (const r of rows) {
    const v = st.get(r.id)
    if (!v?.hasEvents) continue          // 没有事件历史的老记忆不动（兼容迁移）
    if (v.stage === 'dormant') { try { if (setDormant.run(r.id).changes > 0) dormant++ } catch {} }
    else if (v.stage === 'archived') {
      try {
        if (db.prepare("UPDATE memory SET stage = 'archived' WHERE id = ?").run(r.id).changes > 0) archived++
      } catch {}
    }
  }
  return { dormant, archived }
}