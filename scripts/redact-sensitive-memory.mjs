// 扫描 memory 表并用治理层 redactSensitive 脱敏；默认 dry-run，--apply 才写库。
// 用法: node --experimental-sqlite scripts/redact-sensitive-memory.mjs [--apply]
// 会先 VACUUM INTO 备份到 ~/.dsh/memory/backups/loom-<timestamp>-pre-redact.db。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { detectSensitive, redactSensitive } from '../src/lib/governance/redact.js'
import { memoryHash } from '../src/lib/core.js'
import * as repo from '../src/lib/store/repo.js'

const APPLY = process.argv.includes('--apply')
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dbFile = path.join(home, 'memory', 'loom.db')
const db = new DatabaseSync(dbFile)
db.exec('PRAGMA busy_timeout = 5000')
const rows = db.prepare('SELECT id, kind, category, title, text, embed_text, status FROM memory').all()
const hits = []
for (const r of rows) {
  const all = `${r.title ?? ''}\n${r.text ?? ''}\n${r.embed_text ?? ''}`
  if (!detectSensitive(all)) continue
  hits.push(r)
}
console.log(JSON.stringify({ dryRun: !APPLY, scanned: rows.length, sensitive: hits.length, ids: hits.map((r) => r.id) }))
if (!APPLY || !hits.length) { db.close(); process.exit(0) }

const backupDir = path.join(home, 'memory', 'backups')
fs.mkdirSync(backupDir, { recursive: true })
const backup = path.join(backupDir, `loom-${new Date().toISOString().replace(/[:.]/g, '-')}-pre-redact.db`)
db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`)
console.log('backup', backup)

let changed = 0
const now = Date.now()
for (const r of hits) {
  const title = redactSensitive(r.title ?? '')
  const text = redactSensitive(r.text ?? '')
  const embedText = r.embed_text ? redactSensitive(r.embed_text) : r.embed_text
  if (title === r.title && text === r.text && embedText === r.embed_text) continue
  const hash = memoryHash({ kind: r.kind, category: r.category, title, text })
  db.prepare('UPDATE memory SET title = ?, text = ?, embed_text = ?, hash = ?, embed_state = ?, updated_at = ? WHERE id = ?')
    .run(title, text, embedText, hash, 'pending', now, r.id)
  try { repo.upsertFts(db, db.prepare('SELECT * FROM memory WHERE id = ?').get(r.id)) } catch {}
  changed++
}
console.log(JSON.stringify({ changed, backup }))
db.close()
