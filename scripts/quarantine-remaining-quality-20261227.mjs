// 2026-12-27 第四轮质量评审：归档剩余低质量 observation/digest 以及 4 条疑似仍含凭据的旧 heuristic 线索。
// 默认 dry-run；--apply 先备份再归档（不删除，可 restore）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { bumpIndexVersion } from '../src/lib/store/db.js'

const APPLY = process.argv.includes('--apply')
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dir = path.join(home, 'memory')
const db = new DatabaseSync(path.join(dir, 'loom.db'))
db.exec('PRAGMA busy_timeout = 5000')
const idsObs = db.prepare("SELECT id FROM memory WHERE status='active' AND kind='observation' AND (coalesce(speaker,'') <> 'user' OR substr(id,1,8) IN ('20261204','20261205'))").all().map((r) => r.id)
const idsDigest = db.prepare("SELECT id FROM memory WHERE status='active' AND kind='digest'").all().map((r) => r.id)
const idsCred = ['20261204T1504-0d308d4c', '20261204T1504-2ad78cca', '20261204T1504-a71b61e5', '20261204T1504-bc4bcef7']
  .filter((id) => db.prepare("SELECT 1 x FROM memory WHERE id=? AND status='active'").get(id))
const ids = [...new Set([...idsObs, ...idsDigest, ...idsCred])]
console.log(JSON.stringify({ dryRun: !APPLY, observations: idsObs.length, digests: idsDigest.length, suspectedCredentialNotes: idsCred.length, total: ids.length, active: db.prepare("SELECT count(*) n FROM memory WHERE status='active'").get().n }))
if (!APPLY || !ids.length) { db.close(); process.exit(0) }
const backupDir = path.join(dir, 'backups'); fs.mkdirSync(backupDir, { recursive: true })
const backup = path.join(backupDir, `loom-${new Date().toISOString().replace(/[:.]/g, '-')}-pre-extra-quarantine.db`)
db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`)
const now = Date.now()
const upd = db.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=COALESCE(valid_to, ?), updated_at=? WHERE id=? AND status='active'")
db.exec('BEGIN')
try {
  for (const id of ids) upd.run(now, now, id)
  bumpIndexVersion(db)
  db.exec('COMMIT')
} catch (err) { try { db.exec('ROLLBACK') } catch {} ; throw err }
console.log(JSON.stringify({ archived: ids.length, active: db.prepare("SELECT count(*) n FROM memory WHERE status='active'").get().n, backup }))
db.close()
