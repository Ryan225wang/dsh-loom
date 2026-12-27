// 项目级线索：把多条线索归到一个"项目"下（thread --part_of--> project）。
//
// 为什么需要：线索是按窗口抽的"单件事"（机柜设计 / 部署 HAOS / 监控栈），
// 用户问"讲一下自建服务器搭建过程"时，需要的是一个**项目**把这几条串起来。
//
// 用现成的 part_of 关系，不新增表、不新增 category：
//   项目本身也是一条 memory（category='topic'，标题前缀「项目：」）
//   线索 → 项目：edge(part_of, origin=manual)
import { K } from '../lib/core.js'

export const PROJECT_PROMPT = [
  'You are given a list of "threads" — short names of goal-driven pieces of work a user did.',
  'Group them into PROJECTS: a project is a larger thing that several threads belong to.',
  'Rules:',
  '- Only group threads that clearly belong to the same larger effort.',
  '- A project usually has 2-8 threads. Leave a thread ungrouped if it stands alone.',
  '- Do NOT invent projects for generic topics (misc, other, general).',
  '- Project name: short noun phrase (<= 16 chars), e.g. "自建服务器", "记忆插件", "机柜制作".',
  'Output ONLY JSON: {"projects":[{"name":"","goal":"","threads":["<thread title without the 线索：prefix>"]}]}',
].join('\n')

export function parseProjects(reply) {
  const m = String(reply ?? '').match(/\{[\s\S]*\}/)
  if (!m) return []
  let json
  try { json = JSON.parse(m[0]) } catch { return [] }
  const out = []
  for (const p of Array.isArray(json?.projects) ? json.projects : []) {
    const name = String(p?.name ?? '').trim().slice(0, 40)
    const threads = (Array.isArray(p?.threads) ? p.threads : [])
      .map((s) => String(s ?? '').trim()).filter(Boolean)
    if (!name || threads.length < 2) continue
    out.push({ name, goal: String(p?.goal ?? '').trim().slice(0, 200), threads })
  }
  return out
}

/** 项目自己也是一条记忆，便于被检索到（问"家里服务器"时应先命中项目）。 */
export function projectRow(p, ctx = {}) {
  return {
    title: `项目：${p.name}`,
    text: [
      `目标：${p.goal || '（未记录）'}`,
      `包含 ${p.threads.length} 条线索：`,
      ...p.threads.map((t, i) => `${i + 1}. ${t}`),
    ].join('\n'),
    category: 'topic',
    keywords: ['project', '项目', p.name],
    importance: 0.8,
    // 注意：writeMemory 不认识 summary / sessionId（它们不是 memory 列），
    // 以前会被静默丢弃，现在会被 UNKNOWN_FIELD 挡下（P1 的守卫）。
    // 项目页的标题已经承担了"摘要"作用，这里不再产出。
  }
}

/** 线索挂到项目上。用 part_of（已在 RELATIONS 里，不需要新关系）。 */
export function linkThreadToProject(db, threadId, projectId, now = Date.now()) {
  if (!db || !threadId || !projectId) return 0
  try {
    const r = db.prepare(
      `INSERT OR IGNORE INTO edge (src, dst, relation, origin, weight, created_at)
       VALUES (?, ?, 'part_of', 'manual', 1, ?)`,
    ).run(threadId, projectId, Number(now))
    return Number(r.changes ?? 0)
  } catch { return 0 }
}

/** 某条线索属于哪个项目（可能没有）。 */
export function projectOfThread(db, threadId) {
  try {
    return db
      .prepare("SELECT dst FROM edge WHERE relation = 'part_of' AND src = ? LIMIT 1")
      .get(threadId)?.dst ?? null
  } catch { return null }
}

/** 项目下所有线索 id（按 part_of 边）。 */
export function threadsOfProject(db, projectId) {
  try {
    return db
      .prepare("SELECT src FROM edge WHERE relation = 'part_of' AND dst = ?")
      .all(projectId)
      .map((r) => r.src)
  } catch { return [] }
}