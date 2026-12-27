// 清理重复的项目行（重跑 group-threads 会为同名项目再建一条）。
//
// 做法：同名项目保留"挂线索最多的那条"（并列取最新），
//       把其余行的 part_of 边改指向保留行，再把它们标成 superseded（不硬删）。
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/lib/store/db.js'

const DRY = process.argv.includes('--dry')
const db = openDb(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'))

const groups = db.prepare(`
  SELECT title, count(*) c FROM memory
  WHERE title LIKE '项目：%' AND status = 'active'
  GROUP BY title HAVING c > 1 ORDER BY c DESC
`).all()
console.log(`重复项目标题 ${groups.length} 组`)

const countEdges = (id) => Number(
  db.prepare("SELECT count(*) c FROM edge WHERE relation = 'part_of' AND dst = ?").get(id)?.c ?? 0,
)

let merged = 0, moved = 0
for (const g of groups) {
  const rows = db.prepare(
    "SELECT id, created_at FROM memory WHERE title = ? AND status = 'active' ORDER BY created_at DESC",
  ).all(g.title)
  if (rows.length < 2) continue
  // 保留：挂线索最多者，并列取最新
  const ranked = rows.map((r) => ({ ...r, edges: countEdges(r.id) }))
    .sort((a, b) => b.edges - a.edges || b.created_at - a.created_at)
  const keep = ranked[0]
  for (const r of ranked.slice(1)) {
    if (!DRY) {
      // 把 part_of 从旧项目改指到保留项目（先插后删，避免中间态丢线索）
      const links = db.prepare("SELECT src FROM edge WHERE relation = 'part_of' AND dst = ?").all(r.id)
      for (const l of links) {
        try {
          db.prepare(
            `INSERT OR IGNORE INTO edge (src, dst, relation, origin, weight, created_at)
             VALUES (?, ?, 'part_of', 'manual', 1, ?)`,
          ).run(l.src, keep.id, Date.now())
          moved++
        } catch {}
      }
      db.prepare("DELETE FROM edge WHERE relation = 'part_of' AND dst = ?").run(r.id)
      db.prepare("UPDATE memory SET status = 'superseded', superseded_by = ?, valid_to = ? WHERE id = ?")
        .run(keep.id, Date.now(), r.id)
    }
    merged++
  }
}

console.log(`${DRY ? '（dry-run）' : ''}合并重复项目 ${merged} 条 · 改指线索边 ${moved} 条`)
console.log('项目数:', db.prepare("SELECT count(*) c FROM memory WHERE title LIKE '项目：%' AND status='active'").get().c)
console.log('边:', JSON.stringify(db.prepare('SELECT relation, count(*) c FROM edge GROUP BY relation').all()))
db.close()