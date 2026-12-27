// 2026-12-21：由于 segment.js 的 sid.slice(0,8) 把 `session-<uuid>` 截成 `session-`，
// 同一天多个会话共用 `sessions/YYYY-MM-DD-session-.md`。doc.session_id 只代表首个写入者，
// 会让“排除本会话 block”失效。修文件名后，历史共享 doc 的 session_id 一律置 NULL（不可归属）。
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'))
const DRY = process.argv.includes('--dry')
const rows = db.prepare("SELECT id, path, session_id FROM doc WHERE path GLOB 'sessions/????-??-??-session-*'").all()
const shared = rows.filter((r) => /^sessions\/\d{4}-\d{2}-\d{2}-session-/.test(r.path))
console.log('shared legacy docs:', shared.length)
for (const r of shared) console.log(' ', r.path, '| old session_id:', r.session_id)
if (!DRY && shared.length) {
  const q = db.prepare('UPDATE doc SET session_id = NULL WHERE id = ?')
  for (const r of shared) q.run(r.id)
  console.log('set session_id=NULL for', shared.length, 'docs')
}
db.close()
