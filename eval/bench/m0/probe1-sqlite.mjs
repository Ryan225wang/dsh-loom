// M0 probe 1: SQLite 能力面（版本 / FTS5 / contentless 删除 / 扩展加载）
import { DatabaseSync } from 'node:sqlite'

const out = {}
const db = new DatabaseSync(':memory:', { allowExtension: true })

out.sqlite_version = db.prepare('select sqlite_version() as v').get().v

// --- FTS5 + trigram ---
try {
  db.exec(`create virtual table t using fts5(title, body, tokenize='trigram')`)
  db.exec(`insert into t values('缓存设计','我们讨论过 KV cache 的容量问题')`)
  const hit = db.prepare(`select title from t where t match ?`).all('KV cache')
  const miss2 = db.prepare(`select title from t where t match ?`).all('缓存')  // 两字词：trigram 预期失明
  out.fts5_trigram = { ok: true, hit3: hit.length, hit2: miss2.length }
} catch (e) {
  out.fts5_trigram = { ok: false, err: e.message }
}

// --- contentless 表 ---
try {
  db.exec(`create virtual table c1 using fts5(a, content='')`)
  out.contentless_basic = { ok: true }
} catch (e) {
  out.contentless_basic = { ok: false, err: e.message }
}

let c1delete
try {
  db.exec(`insert into c1(rowid,a) values(1,'hello world')`)
  db.exec(`delete from c1 where rowid=1`)
  c1delete = { ok: true }
} catch (e) {
  c1delete = { ok: false, err: e.message }
}
out.contentless_plain_delete = c1delete

// --- contentless_delete=1 ---
try {
  db.exec(`create virtual table c2 using fts5(a, content='', contentless_delete=1)`)
  db.exec(`insert into c2(rowid,a) values(1,'hello world')`)
  db.exec(`delete from c2 where rowid=1`)
  out.contentless_delete_opt = { ok: true, rows: db.prepare('select count(*) n from c2').get().n }
} catch (e) {
  out.contentless_delete_opt = { ok: false, err: e.message }
}

// --- 'delete' 命令式删除（旧版本兜底） ---
try {
  db.exec(`insert into c1(rowid,a) values(2,'legacy row')`)
  db.exec(`insert into c1(c1, rowid, a) values('delete', 2, 'legacy row')`)
  out.contentless_delete_cmd = { ok: true, rows: db.prepare('select count(*) n from c1').get().n }
} catch (e) {
  out.contentless_delete_cmd = { ok: false, err: e.message }
}

// --- 扩展加载能力（不指定具体扩展，先看 API 是否存在） ---
out.loadExtension_api = typeof db.loadExtension === 'function'

console.log(JSON.stringify(out, null, 2))