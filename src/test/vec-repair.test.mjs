// 回归：库先迁到 v3、后装扩展时，memory_vec 必须被补建出来。
// 场景来自 channels 的实测复现：vecEnabled=true 但表缺失 → dense 静默恒空。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

import { openDb, vecEnabled, ensureVecTable, loadVecExtension } from '../lib/store/db.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-vec-'))
const file = path.join(dir, 't.db')

// 1) 正常建库：应该有 memory_vec
const db1 = openDb(file)
assert.equal(vecEnabled(db1), true, '本机应能加载 sqlite-vec')
const has1 = db1.prepare("SELECT name FROM sqlite_master WHERE name='memory_vec'").get()
assert.ok(has1, '首建库应创建 memory_vec')

// 2) 模拟"扩展后装"：把表拆掉，重开库，ensureVecTable 应补建
db1.exec('DROP TABLE memory_vec')
db1.close()

const db2 = openDb(file)
const has2 = db2.prepare("SELECT name FROM sqlite_master WHERE name='memory_vec'").get()
assert.ok(has2, '重开库必须补建 memory_vec（否则 dense 永远静默为空）')
db2.close()

// 3) ensureVecTable 幂等：已存在时不报错
const db3 = new DatabaseSync(file, { allowExtension: true })
loadVecExtension(db3)
assert.equal(ensureVecTable(db3), true)
assert.equal(ensureVecTable(db3), true)
db3.close()

// 4) 无扩展时 ensureVecTable 返回 false 且不抛
const plain = new DatabaseSync(':memory:')
plain.exec('CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT)')
assert.equal(ensureVecTable(plain), false)
plain.close()

fs.rmSync(dir, { recursive: true, force: true })
console.log('vec-repair.test OK')