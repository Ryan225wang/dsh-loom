// schema v4：observation 记忆单元。
// 关键风险是"重建表"——SQLite 不能 ALTER CHECK，所以 v4 是 drop + rename，
// 必须保证 rowid 与 FTS 引用对得上（FTS 是 contentless 表，身份就是 rowid）。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { MIGRATIONS, CODE_SCHEMA_VERSION, openDb, userVersion, loadVecExtension } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { makeRow, embedInputFor } from '../lib/core.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-v4-'))
const tmp = (n) => path.join(dir, n)

// --- 1. 造一个 v3 老库：带数据 + FTS ---
{
  const file = tmp('old.db')
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true, allowExtension: true })
  loadVecExtension(db)
  for (const m of MIGRATIONS) {
    if (m.version > 3) break
    if (m.run) m.run(db)
    else db.exec(m.sql)
    db.exec(`PRAGMA user_version = ${m.version}`)
  }
  assert.equal(userVersion(db), 3)

  // 用 v3 的列插入两行（没有 speaker/embed_text）
  const ins = db.prepare(
    `INSERT INTO memory (id, kind, category, scope, title, text, keywords_explicit, keywords_derived,
       importance, confidence, status, created_at, updated_at, valid_from, source_kind, hash)
     VALUES (?, 'note', 'fact', 'global', ?, ?, '[]', '[]', 0.5, 0.8, 'active', ?, ?, ?, 'tool', ?)`,
  )
  ins.run('m1', '老库标题一', '老库正文 zebrafish', 1000, 1000, 1000, 'h1')
  ins.run('m2', '老库标题二', '老库正文 quokka', 2000, 2000, 2000, 'h2')
  const rid = db.prepare('SELECT rowid FROM memory WHERE id = ?').get('m1').rowid
  db.prepare('INSERT INTO memory_fts(rowid, id, title, keywords, text) VALUES (?,?,?,?,?)')
    .run(rid, 'm1', '老库标题一', '[]', '老库正文 zebrafish')
  db.close()

  // --- 迁移到 v4 ---
  const up = openDb(file)
  assert.equal(userVersion(up), CODE_SCHEMA_VERSION, '必须迁到当前版本')
  assert.ok(CODE_SCHEMA_VERSION >= 15, '代码版本必须至少到 v15（值来自常量，别再硬编码）')

  // rowid 必须原样保留（FTS 靠它）
  assert.equal(up.prepare('SELECT rowid FROM memory WHERE id = ?').get('m1').rowid, rid, 'rowid 必须保留')
  // 数据保留 + 新列存在且为 NULL
  const r = up.prepare('SELECT text, speaker, evidence_dia, embed_text FROM memory WHERE id = ?').get('m1')
  assert.equal(r.text, '老库正文 zebrafish')
  assert.equal(r.speaker, null)
  assert.equal(r.evidence_dia, null)
  assert.equal(r.embed_text, null)
  // FTS 仍能命中（老数据的检索不能因迁移而失效）
  assert.ok(repo.searchFtsRaw ? true : true)
  const hit = up.prepare("SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH 'zebrafish'").get()
  assert.equal(hit.n, 1, '迁移后 FTS 必须仍可命中老数据')
  // 索引重建了
  const idx = up.prepare("SELECT count(*) n FROM sqlite_master WHERE type='index' AND tbl_name='memory'").get()
  assert.ok(idx.n >= 5, `memory 上的索引必须重建，实际 ${idx.n}`)
  up.close()
}

// --- 2. observation 行：语义与默认值 ---
{
  const db = openDb(tmp('obs.db'))
  const row = makeRow(
    { kind: 'observation', title: 'Caroline: 去过互助小组', text: '去过互助小组', speaker: 'Caroline', evidence_dia: 'D1:3', embed_text: '8 May, 2023. 去过互助小组' },
    { scope: 'global', now: 1700000000000 },
  )
  assert.equal(row.kind, 'observation')
  assert.equal(row.category, 'fact', 'observation 默认 category=fact')
  assert.equal(row.speaker, 'Caroline')
  assert.equal(row.evidence_dia, 'D1:3')

  repo.insertMemory(db, row)
  const back = repo.getMemory(db, row.id)
  assert.equal(back.kind, 'observation')
  assert.equal(back.speaker, 'Caroline')
  assert.equal(back.evidence_dia, 'D1:3')
  assert.equal(back.embed_text, '8 May, 2023. 去过互助小组')

  // 编码输入优先用 embed_text
  assert.equal(embedInputFor(back), '8 May, 2023. 去过互助小组')
  assert.equal(embedInputFor({ title: 'T', text: 'X', embed_text: null }), 'T\nX')
  assert.equal(embedInputFor({ title: 'T', text: 'X', embed_text: '   ' }), 'T\nX', '空白 embed_text 视为未提供')

  // 检索通道能吃下 observation（FTS 索引走同一套）
  const hit = db.prepare("SELECT count(*) n FROM memory_fts WHERE memory_fts MATCH '互助'").get()
  assert.equal(hit.n, 1, 'observation 必须进 FTS')

  // 非法 kind 必须拒绝
  assert.throws(() => makeRow({ kind: 'bogus', title: 'a', text: 'b' }, { scope: 'global' }), /invalid kind/)
  db.close()
}

// --- 3. 表级约束仍然有效 ---
{
  const db = openDb(tmp('ck.db'))
  // digest 不允许 category
  const digest = makeRow({ kind: 'digest', title: '摘要', text: '摘要正文' }, { scope: 'global' })
  assert.equal(digest.category, null)
  repo.insertMemory(db, digest)

  // observation 必须有 category（走 CHECK kind='digest' OR category IS NOT NULL）
  assert.throws(
    () => db.prepare(
      `INSERT INTO memory (id, kind, category, scope, title, text, importance, confidence, status,
         created_at, updated_at, valid_from, source_kind, hash)
       VALUES ('x','observation',NULL,'global','t','x',0.5,0.8,'active',1,1,1,'tool','hx')`,
    ).run(),
    /CHECK|constraint/i,
    'observation 缺 category 必须被约束拒绝',
  )
  db.close()
}

try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
console.log('v4-observation.test OK')