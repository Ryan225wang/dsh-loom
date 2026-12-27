// 2026-12-20 记忆质量修复的线上数据清洗（可重复运行）。
//
//  1) 用新的 looksLikePreference 重新判定 active directive=1 → 仍误标的改回 directive=0；
//  2) 所有 active digest 用新 digestFromEvent（脱敏 + 去临时小节 + 限 1200 字）重写（幂等）；
//  3) 5 条 score=NULL 的 observation 补上 heuristicScore（保持 score 字段不变量）。
//
// 用法: node --experimental-sqlite scripts/repair-quality-20261220.mjs [--dry]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const SRC = pathToFileURL(path.join(here, '../src/lib')).href
const DB = path.join(os.homedir(), '.dsh', 'memory', 'loom.db')
const DRY = process.argv.includes('--dry')
const { looksLikePreference } = await import(`${SRC}/core.js`)
const { digestFromEvent, DIGEST_TEXT_MAX } = await import(`${SRC}/lifecycle/digest.js`)
const { detectSensitive } = await import(`${SRC}/governance/redact.js`)
const { heuristicScore } = await import(`${SRC}/lifecycle/score.js`)
const repo = await import(`${SRC}/store/repo.js`)
const audit = await import(`${SRC}/governance/audit.js`)

const db = new DatabaseSync(DB)
const now = Date.now()
let changed = 0

// 1) directive 误标清回
const ds = db.prepare("SELECT id,kind,category,speaker,title,text,directive FROM memory WHERE status='active' AND directive=1").all()
for (const r of ds) {
  if (looksLikePreference({ ...r, directive: undefined })) continue
  console.log('demote directive:', r.id, r.kind, '|', r.title.slice(0, 60))
  if (!DRY) {
    db.prepare('UPDATE memory SET directive = 0 WHERE id = ?').run(r.id)
    audit.record(db, { event: 'dream', memoryId: r.id, detail: { action: 'quality-20261220-demote-directive', kind: r.kind } })
  }
  changed++
}

// 2) 所有 active digest 重写（旧 4 条 8192 字 + 近期 2 条都过一遍；幂等）
for (const { id } of db.prepare("SELECT id FROM memory WHERE status='active' AND kind='digest'").all()) {
  const cur = repo.getMemory(db, id)
  if (!cur) continue
  const row = digestFromEvent(
    { summary: [{ type: 'text', text: cur.text }], shadowedSeqs: [1], summarySeq: 1, provider: 'p', model: 'm' },
    'repair-20261220',
  )
  if (!row) { console.log('digest build failed', id); continue }
  const digestChanged = cur.title !== row.title || cur.text !== row.text
  console.log('digest:', id, cur.text.length, '->', row.text.length, '| sensitive?', !!detectSensitive(row.text), '| changed?', digestChanged)
  if (digestChanged) {
    if (!DRY) repo.updateMemory(db, id, { title: row.title, text: row.text }, now)
    changed++
  }
}

// 3) 补全库 active 里所有 score=NULL（observation + 旧 note；按同一套 heuristicScore）
const nulls = db.prepare("SELECT id,kind,category,title,text FROM memory WHERE status='active' AND score IS NULL").all()
for (const r of nulls) {
  const item = String(r.text ?? '').replace(/^\d{4}-\d{2}-\d{2}: /, '')
  const score = heuristicScore({ category: r.category || 'fact', title: String(r.title).slice(0, 40), text: item })
  console.log('score null:', r.id, r.kind, '->', score.toFixed(3))
  if (!DRY) db.prepare('UPDATE memory SET score = ?, score_source = ? WHERE id = ?').run(score, 'heuristic', r.id)
  changed++
}

console.log(`done: ${changed} changes${DRY ? ' (dry)' : ''}; active directive=1 now:`, db.prepare("SELECT count(*) n FROM memory WHERE status='active' AND directive=1").get().n)
db.close()
