// 从 GC 备份恢复被删的记忆（幂等：按 hash 去重，已存在的不重复写）。
//
// 用法：node --experimental-sqlite scripts/restore-gc-backup.mjs <backup.jsonl> [--dry]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/lib/store/db.js'
import * as repo from '../src/lib/store/repo.js'

const file = process.argv[2]
const dry = process.argv.includes('--dry')
if (!file) { console.error('用法: node restore-gc-backup.mjs <backup.jsonl> [--dry]'); process.exit(1) }

const db = openDb(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'))
const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean)
console.log(`备份 ${lines.length} 条`)

let restored = 0, skipped = 0, failed = 0
for (const line of lines) {
  let row
  try { row = JSON.parse(line) } catch { failed++; continue }
  if (repo.findByHash(db, row.hash)) { skipped++; continue }
  if (dry) { restored++; continue }
  try {
    // 只回填行本身；向量/实体/边由插件的启动回填补齐。
    // ★ 但必须把 embed_state 改成 'pending'：备份里的 'ok' 说的是"删之前有向量"，
    //   而恢复时向量并没有一起回来——不改就会被当成已编码，永远补不上。
    const res = repo.insertMemory(db, { ...row, embed_state: 'pending' })
    if (res?.inserted) restored++
    else skipped++
  } catch (err) {
    failed++
    if (failed <= 3) console.error('  失败:', err?.message?.slice(0, 100))
  }
}
console.log(`恢复 ${restored} · 已存在跳过 ${skipped} · 失败 ${failed}${dry ? '（dry-run，未写入）' : ''}`)
console.log('当前记忆总数:', db.prepare('SELECT count(*) c FROM memory').get().c)
db.close()