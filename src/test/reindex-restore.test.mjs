// 2026-12-27：reindexAll 保留 active+superseded；restoreAll 补 FTS 并置 pending（prune 后）
import assert from 'node:assert/strict'
import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { makeRow } from '../lib/core.js'
import { searchStrong } from '../lib/index/exact.js'

const db = openDb(':memory:')
const T = Date.now()
const add = (id, title, text) => repo.insertMemory(db, makeRow({ id, category: 'fact', title, text }, { scope: 'global', now: T }))
add('rr-active', 'activetoken current', 'active current fact.')
add('rr-sup', 'historictoken old', 'old superseded fact.')
add('rr-arch', 'archivedtoken old', 'archived hidden fact.')
db.prepare("UPDATE memory SET status='superseded', valid_to=? WHERE id='rr-sup'").run(T)
db.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=? WHERE id='rr-arch'").run(T)
db.exec('DELETE FROM memory_fts')
const n = repo.reindexAll(db)
assert.equal(n, 2, 'reindexAll 应索引 active+superseded，不索引 archived')
assert.equal(db.prepare('SELECT count(*) n FROM memory_fts').get().n, 2)
assert.equal(searchStrong(db, '"activetoken"', 5).length, 1, 'active 应可搜')
assert.equal(searchStrong(db, '"historictoken"', 5).length, 1, 'superseded 应保留在 FTS（includeSuperseded 契约）')
assert.equal(searchStrong(db, '"historictoken"', 5, { includeSuperseded: false }).length, 0, '默认检索不应拿 superseded 占候选')
assert.equal(searchStrong(db, '"archivedtoken"', 5).length, 0, 'archived 不应在 FTS')

const out = repo.restoreAllArchived(db)
assert.equal(out.restored, 1)
const row = db.prepare("SELECT status, stage, valid_to, embed_state FROM memory WHERE id='rr-arch'").get()
assert.equal(row.status, 'active')
assert.equal(row.stage, 'active')
assert.equal(row.valid_to, null)
assert.equal(row.embed_state, 'pending', '恢复后必须 pending，交给 indexRow/backfill 补向量')
assert.equal(searchStrong(db, '"archivedtoken"', 5).length, 1, '恢复时应补回 FTS')
db.close()
console.log('reindex-restore.test OK')
