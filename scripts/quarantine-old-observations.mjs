// 2026-12-27 质量回放后：把 12-06 批量 observation（1001 条）移入 archived（不删除、可 restore），
// 清掉它们对候选池的污染。默认 dry-run，--apply 才写。
// 用法: node --experimental-sqlite scripts/quarantine-old-observations.mjs [--apply]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bumpIndexVersion } from '../src/lib/store/db.js'

const APPLY = process.argv.includes('--apply')
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dir = path.join(home, 'memory')
const file = path.join(dir, 'loom.db')
const db = new DatabaseSync(file)
db.exec('PRAGMA busy_timeout = 5000')
const where = "kind = 'observation' AND status = 'active' AND substr(id, 1, 8) = '20261206'"
const rows = db.prepare(`SELECT id FROM memory WHERE ${where}`).all()
console.log(JSON.stringify({ dryRun: !APPLY, targeting: rows.length, active: db.prepare("SELECT count(*) n FROM memory WHERE status='active'").get().n }))
if (!APPLY || !rows.length) { db.close(); process.exit(0) }
const backupDir = path.join(dir, 'backups'); fs.mkdirSync(backupDir, { recursive: true })
const backup = path.join(backupDir, `loom-${new Date().toISOString().replace(/[:.]/g, '-')}-pre-quarantine-observations.db`)
db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`)
const now = Date.now()
db.exec('BEGIN')
try {
  db.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=COALESCE(valid_to, ?), updated_at=? WHERE " + where).run(now, now)
  bumpIndexVersion(db)
  db.exec('COMMIT')
} catch (err) { try { db.exec('ROLLBACK') } catch {} ; throw err }
console.log(JSON.stringify({ archived: rows.length, active: db.prepare("SELECT count(*) n FROM memory WHERE status='active'").get().n, backup }))
db.close()
