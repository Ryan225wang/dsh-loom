// M0 probe 2: sqlite-vec 能力面（加载 / vec0 建表 / KNN / 事务 / WAL）
import { DatabaseSync } from 'node:sqlite'
import * as sqliteVec from 'sqlite-vec'
import { rmSync, existsSync } from 'node:fs'

const out = {}
const file = './probe2.db'
if (existsSync(file)) rmSync(file)

const db = new DatabaseSync(file, { allowExtension: true })
out.wal_before = db.prepare('pragma journal_mode').get().journal_mode
db.exec('pragma journal_mode = WAL')

// --- 加载扩展 ---
try {
  db.loadExtension(sqliteVec.getLoadablePath())
  out.loadExtension = { ok: true }
} catch (e) {
  out.loadExtension = { ok: false, err: e.message }
}

out.vec_version = (() => {
  try { return db.prepare('select vec_version() v').get().v } catch { return null }
})()

// --- 建表：text 主键形态 ---
const vecOf = (n) => Array.from({ length: 8 }, (_, i) => Math.sin(n * (i + 1)))

try {
  db.exec('create virtual table v1 using vec0(memory_id text primary key, embedding float[8])')
  out.vec0_text_pk = { ok: true }
} catch (e) {
  out.vec0_text_pk = { ok: false, err: e.message }
}

// --- 写入 + KNN ---
try {
  const ins = db.prepare('insert into v1(memory_id, embedding) values (?, ?)')
  for (let i = 1; i <= 5; i++) ins.run(`m${i}`, JSON.stringify(vecOf(i)))
  const q = JSON.stringify(vecOf(1))
  const hits = db.prepare('select memory_id, distance from v1 where embedding match ? and k = 3 order by distance').all(q)
  out.knn = { ok: true, hits }
} catch (e) {
  out.knn = { ok: false, err: e.message }
}

// --- 事务：回滚后向量不可见 ---
try {
  db.exec('begin')
  db.prepare('insert into v1(memory_id, embedding) values (?,?)').run('rollback_me', JSON.stringify(vecOf(9)))
  db.exec('rollback')
  const n = db.prepare('select count(*) n from v1').get().n
  out.tx_rollback = { ok: n === 5, count: n }
} catch (e) {
  out.tx_rollback = { ok: false, err: e.message }
}

// --- 事务：提交后可见 ---
try {
  db.exec('begin')
  db.prepare('insert into v1(memory_id, embedding) values (?,?)').run('commit_me', JSON.stringify(vecOf(7)))
  db.exec('commit')
  const n = db.prepare('select count(*) n from v1').get().n
  out.tx_commit = { ok: n === 6, count: n }
} catch (e) {
  out.tx_commit = { ok: false, err: e.message }
}

// --- 删除 / 更新 ---
try {
  db.prepare('delete from v1 where memory_id = ?').run('commit_me')
  const n = db.prepare('select count(*) n from v1').get().n
  out.delete_ok = { ok: n === 5, count: n }
} catch (e) {
  out.delete_ok = { ok: false, err: e.message }
}

// --- 与普通表同事务（关键：业务表 + 向量表一起回滚）---
try {
  db.exec('create table if not exists biz(id text primary key)')
  db.exec('begin')
  db.prepare('insert into biz values(?)').run('b1')
  db.prepare('insert into v1(memory_id, embedding) values (?,?)').run('b1', JSON.stringify(vecOf(2)))
  db.exec('rollback')
  const nb = db.prepare('select count(*) n from biz').get().n
  const nv = db.prepare("select count(*) n from v1 where memory_id='b1'").get().n
  out.mixed_tx = { ok: nb === 0 && nv === 0, biz: nb, vec: nv }
} catch (e) {
  out.mixed_tx = { ok: false, err: e.message }
}

out.wal_after = db.prepare('pragma journal_mode').get().journal_mode
db.close()

// --- 第二链接：确认落盘可见 ---
try {
  const db2 = new DatabaseSync(file, { allowExtension: true })
  db2.loadExtension(sqliteVec.getLoadablePath())
  out.reopen = { ok: true, vec_rows: db2.prepare('select count(*) n from v1').get().n }
  db2.close()
} catch (e) {
  out.reopen = { ok: false, err: e.message }
}

console.log(JSON.stringify(out, null, 2))