// 2026-12-27：把 archived/expired/deleted 从 FTS/向量/稀疏索引中移除。
// ★ superseded 必须保留：includeSuperseded / “上次改过什么”的历史检索仍要用它。
// 旧归档只被 rank 过滤但仍占 exact/dense top-k（archived 1001 条 ≈ 43% 索引）。
// 默认 dry-run；--apply 先备份。恢复 archived 后需重跑 /memory reindex（或下次全量重建）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb, bumpIndexVersion } from '../src/lib/store/db.js'

const APPLY = process.argv.includes('--apply')
const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const dir = path.join(home, 'memory')
// openDb 会加载 sqlite-vec 扩展；直接 new DatabaseSync 没有 vec0 模块，memory_vec 查询会报错。
const db = openDb(path.join(dir, 'loom.db'))
const rows = db.prepare("SELECT id, rowid, status FROM memory WHERE status NOT IN ('active','superseded')").all()
const count = (t) => { try { return db.prepare(`SELECT count(*) n FROM ${t}`).get().n } catch { return -1 } }
console.log(JSON.stringify({ dryRun: !APPLY, inactive: rows.length, before: { memory_fts: count('memory_fts'), memory_vec: count('memory_vec'), sparse_term: count('sparse_term') } }))
if (!APPLY || !rows.length) { db.close(); process.exit(0) }
const backupDir = path.join(dir, 'backups'); fs.mkdirSync(backupDir, { recursive: true })
const backup = path.join(backupDir, `loom-${new Date().toISOString().replace(/[:.]/g, '-')}-pre-prune-indexes.db`)
db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`)
const delFts = db.prepare('DELETE FROM memory_fts WHERE rowid = ?')
const delVec = db.prepare('DELETE FROM memory_vec WHERE memory_id = ?')
const delSparse = db.prepare('DELETE FROM sparse_term WHERE memory_id = ?')
let fts = 0, vec = 0, sparse = 0
db.exec('BEGIN')
try {
  for (const r of rows) {
    try { fts += Number(delFts.run(r.rowid).changes ?? 0) } catch {}
    try { vec += Number(delVec.run(r.id).changes ?? 0) } catch {}
    try { sparse += Number(delSparse.run(r.id).changes ?? 0) } catch {}
  }
  bumpIndexVersion(db)
  db.exec('COMMIT')
} catch (err) { try { db.exec('ROLLBACK') } catch {} ; throw err }
console.log(JSON.stringify({ deleted: { fts, vec, sparse }, after: { memory_fts: count('memory_fts'), memory_vec: count('memory_vec'), sparse_term: count('sparse_term') }, backup }))
db.close()
