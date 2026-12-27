// 实体层：抽取、关联、锚定检索。
//
// 为什么需要它：多跳是最弱的一类（0.073~0.201）。现有 memory↔memory 相似边几乎为空，
// 而且相似边找回来的是"本来就相似"的记忆——正是单查询也能捞到的那些。
// 实体边不同：它把"同一个东西的不同方面"连起来，那才是多跳要的第二段证据。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { openDb, CODE_SCHEMA_VERSION } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { makeRow } from '../lib/core.js'
import { extractEntities, entityId, linkEntities, queryEntities, searchByEntity } from '../lib/index/entity.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-ent-'))
const db = openDb(path.join(dir, 'loom.db'))
const T0 = Date.UTC(2026, 11, 3)

// --- 1. schema v8 ---
{
  assert.ok(CODE_SCHEMA_VERSION >= 8)
  const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  assert.ok(t.includes('entity') && t.includes('memory_entity'))
}

// --- 2. 抽取：该抽的抽到，不该抽的别抽 ---
{
  const e = extractEntities('sqlite-vec 的 ERR_MODULE_NOT_FOUND 是因为没装 optionalDependency；改用 npm install --omit=dev。')
  assert.ok(e.includes('ERR_MODULE_NOT_FOUND'), `应抽出错误码，实际 ${JSON.stringify(e)}`)
  assert.ok(e.includes('optionalDependency'), `应抽出驼峰标识，实际 ${JSON.stringify(e)}`)

  // 引号内的术语最可信
  const q = extractEntities('报错信息是「Cannot find module sqlite-vec」')
  assert.ok(q.some((x) => x.includes('Cannot find module')), `应抽引号内内容，实际 ${JSON.stringify(q)}`)

  // 虚词、常见词不能当实体
  const junk = extractEntities('the and but for with that this from you your')
  assert.equal(junk.length, 0, `虚词不得成为实体，实际 ${JSON.stringify(junk)}`)

  // 中文虚词
  assert.ok(!extractEntities('我们应该先做这个，然后再做那个').includes('我们'))
}

// --- 3. 归一化与去重 ---
{
  assert.equal(entityId('FTS5'), entityId('fts5'), '大小写不同的同一实体必须归一')
  const e = extractEntities('FTS5 fts5 FTS5')
  assert.equal(e.length, 1, `同一个实体重复出现只应产出 1 个，实际 ${JSON.stringify(e)}`)
}

// --- 4. 关联与锚定检索 ---
{
  const a = makeRow({ category: 'fact', title: 'sqlite-vec 平台包缺失', text: 'ERR_MODULE_NOT_FOUND 是因为 sqlite-vec-windows-x64 没装。' }, { scope: 'global', now: T0 })
  const b = makeRow({ category: 'fact', title: '打包方式', text: '要用 npm install --omit=dev，否则 sqlite-vec 的原生包缺失。' }, { scope: 'global', now: T0 })
  const c = makeRow({ category: 'fact', title: '无关记忆', text: '今天讨论的是记忆分层与检索策略。' }, { scope: 'global', now: T0 })
  for (const r of [a, b, c]) repo.insertMemory(db, r)
  for (const r of [a, b, c]) linkEntities(db, r.id, `${r.title}\n${r.text}`, T0)

  const linked = db.prepare('SELECT count(*) c FROM memory_entity').get().c
  assert.ok(linked > 0, '必须建立记忆↔实体关联')

  // 用查询里的实体去锚定：应该召回 a 和 b，而不是 c
  const eids = queryEntities(db, 'sqlite-vec 原生包缺失怎么修')
  assert.ok(eids.length > 0, '查询应命中实体')
  const hits = searchByEntity(db, eids, 10)
  const ids = hits.map((h) => h.id)
  assert.ok(ids.includes(a.id), '应召回提到该实体的记忆 a')
  assert.ok(ids.includes(b.id), '应召回提到该实体的记忆 b')
  assert.ok(!ids.includes(c.id), '无关记忆不得被实体通道拉进来')

  // 稀有实体权重 > 常见实体权重（实体抑制项）
  assert.ok(hits[0].weight > 0 && hits[0].weight <= 1, '权重必须落在 (0,1]')
}

// --- 5. 幂等：重复关联不产生重复行 ---
{
  const r = makeRow({ category: 'fact', title: '幂等检查', text: 'FTS5 的 unicode61 分词器在中文上不可用。' }, { scope: 'global', now: T0 })
  repo.insertMemory(db, r)
  linkEntities(db, r.id, r.text, T0)
  const before = db.prepare('SELECT count(*) c FROM memory_entity WHERE memory_id = ?').get(r.id).c
  linkEntities(db, r.id, r.text, T0)
  const after = db.prepare('SELECT count(*) c FROM memory_entity WHERE memory_id = ?').get(r.id).c
  assert.equal(after, before, '重复 linkEntities 不得产生重复关联')
}

// --- 6. 空输入不炸 ---
{
  assert.deepEqual(searchByEntity(db, [], 10), [])
  assert.deepEqual(searchByEntity(db, null, 10), [])
  assert.equal(linkEntities(db, 'mem_none', ''), 0)
  assert.ok(Array.isArray(queryEntities(db, 'FTS5')))
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
console.log('entity.test OK')