// 独立偏好层：偏好与长期指令单独一块，不再混在事实里。
//
// 为什么单独一层：
//   1. "我要什么样的回答" 与 "世界是什么样" 是两类信息，检索词也不重叠
//      —— 问"推荐个酒店"时，"用户喜欢高层"这条在词法上完全匹配不上
//   2. 偏好需要常驻，不需要每次检索都可能漏
//
// 设计取舍：偏好块给**固定小预算**（PREF_CHARS），按时间倒序取最新的几条，
// 不参与打分竞争——它是"背景"，不是"证据"。

import { looksLikePreference } from '../core.js'

/**
 * 判断一条写入是否应标记为偏好（纯函数，便于单测）。
 * @param {{title?:string,text?:string,directive?:boolean,category?:string}} input
 */
export function isPreferenceInput(input) {
  return looksLikePreference(input)
}

/**
 * 取注入用的偏好行：active + directive=1，按时间倒序，最多 max 条。
 * 同一 key（title 归一）只留最新一条，避免"重复说过的偏好"占满预算。
 */
export function selectPreferences(db, { max = 3, scope = 'global' } = {}) {
  if (!db) return []
  let rows = []
  try {
    rows = db
      .prepare(
        `SELECT id, title, text, created_at AS createdAt, hits
           FROM memory
          WHERE status = 'active' AND directive = 1 AND (scope = ? OR scope = 'global')
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(scope, Math.max(1, max * 4))
  } catch {
    return []
  }
  const seen = new Set()
  const out = []
  for (const r of rows) {
    const key = String(r.title ?? '').trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(r)
    if (out.length >= max) break
  }
  return out
}

/** 渲染偏好块（纯函数）。空输入返回空串。 */
export function renderPreferences(rows, maxChars = 420) {
  if (!Array.isArray(rows) || !rows.length) return ''
  let text = ''
  for (const r of rows) {
    const body = String(r.text ?? r.title ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
    if (!body) continue
    const line = `\n- ${body}`
    if (text.length + line.length > maxChars) break
    text += line
  }
  return text ? `${text}` : ''
}