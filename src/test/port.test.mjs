// dsh-loom 导入/导出独立测试（不依赖 test/run.mjs）。
//
//   node --experimental-sqlite test/port.test.mjs
//
// 失败即抛错退出非零；全部通过最后打印 `port.test OK`。
// 用真库（node:sqlite 临时文件）+ 真 repo，不做 mock。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { makeRow, memoryHash } from '../lib/core.js'
import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { exportJsonl, importJsonl, redactRow } from '../lib/lifecycle/port.js'

const T0 = 1_767_225_600_000 // 固定时间戳（2026-01-01T00:00:00Z），测试不依赖真实时钟
const SECRET = 'sk-abcdefghijklmnop'

const dir = mkdtempSync(path.join(tmpdir(), 'dsh-loom-port-'))
const handles = []

function open(name) {
  const db = openDb(path.join(dir, `${name}.db`))
  handles.push(db)
  return db
}

/** 造一条 note：名字唯一，便于断言顺序与内容。 */
function seedNote(name, at = T0, over = {}) {
  return makeRow(
    {
      category: 'fact',
      title: `${name} title`,
      text: `${name} body content`,
      ...over,
    },
    { scope: 'global', now: at },
  )
}

function step(label, fn) {
  fn()
  console.log(`  ✓ ${label}`)
}

try {
  // -------------------------------------------------------------------------
  // 1. 三条记忆 → 导出 → 行数 / 可 parse / created_at 升序
  // 故意按时间倒序插入，证明导出排序来自 created_at 而不是 rowid。
  let exported = ''
  const dbA = open('a')
  const rowA = seedNote('alpha', T0)
  const rowB = seedNote('beta', T0 + 1_000)
  const rowC = seedNote('gamma', T0 + 2_000)
  for (const row of [rowC, rowA, rowB]) repo.insertMemory(dbA, row)

  step('导出：3 行 JSONL、逐行可 JSON.parse、按 created_at 升序、末行无换行', () => {
    exported = exportJsonl(dbA)
    assert.equal(typeof exported, 'string')
    assert.ok(!exported.endsWith('\n'), '末行不得带换行')
    const lines = exported.split('\n')
    assert.equal(lines.length, 3)

    const parsed = lines.map((line) => JSON.parse(line)) // 逐行都必须能 parse
    assert.deepEqual(parsed.map((r) => r.id), [rowA.id, rowB.id, rowC.id])
    assert.deepEqual(parsed.map((r) => r.created_at), [T0, T0 + 1_000, T0 + 2_000])
    assert.deepEqual(parsed.map((r) => r.title), ['alpha title', 'beta title', 'gamma title'])
    // 每行都是一条完整 memory 行（幂等键与必要列都在）
    for (const row of parsed) {
      assert.equal(typeof row.hash, 'string')
      assert.equal(typeof row.kind, 'string')
      assert.equal(typeof row.scope, 'string')
    }
  })

  // -------------------------------------------------------------------------
  // 2. 清空库 → 导入同一份 → inserted=3，id 与内容一致
  step('导入：清空库后 inserted=3，id/title/text/hash/created_at 与导出前一致', () => {
    for (const row of [rowA, rowB, rowC]) repo.hardDelete(dbA, row.id)
    assert.equal(repo.countMemories(dbA, null), 0)

    const res = importJsonl(dbA, repo, exported)
    assert.deepEqual(res, { inserted: 3, skipped: 0, failed: [] })
    assert.equal(repo.countMemories(dbA, null), 3)

    for (const origin of [rowA, rowB, rowC]) {
      const back = repo.getMemory(dbA, origin.id)
      assert.ok(back, `id 必须保留：${origin.id}`)
      assert.equal(back.title, origin.title)
      assert.equal(back.text, origin.text)
      assert.equal(back.hash, origin.hash)
      assert.equal(back.created_at, origin.created_at)
      assert.equal(back.updated_at, origin.updated_at)
      assert.equal(back.category, origin.category)
      assert.equal(back.scope, origin.scope)
      assert.equal(back.keywords_explicit, origin.keywords_explicit)
      assert.equal(back.embed_state, 'pending', '导入后必须待重编码')
    }
  })

  // -------------------------------------------------------------------------
  step('幂等：同一份再导入一次 → inserted=0、skipped=3、failed=0', () => {
    const res = importJsonl(dbA, repo, exported)
    assert.equal(res.inserted, 0)
    assert.equal(res.skipped, 3)
    assert.equal(res.failed.length, 0)
    assert.equal(repo.countMemories(dbA, null), 3, '幂等导入不得新增行')
  })

  // -------------------------------------------------------------------------
  // 3. 容错：1 行坏 JSON + 1 行缺 title → 只这 2 行失败，其余照常入库
  step('容错：坏 JSON + 缺 title → failed=2，其余 3 条仍成功', () => {
    const dbB = open('b')
    const missingTitle = JSON.stringify({ kind: 'note', category: 'fact', text: 'title is missing' })
    const broken = `${exported}\n{not json\n${missingTitle}`

    const res = importJsonl(dbB, repo, broken)
    assert.equal(res.inserted, 3)
    assert.equal(res.skipped, 0)
    assert.equal(res.failed.length, 2)
    assert.deepEqual(res.failed.map((f) => f.line), [4, 5], '行号按物理行、1 起算')
    assert.match(res.failed[0].reason, /JSON 解析失败/)
    assert.match(res.failed[1].reason, /title/)
    assert.equal(repo.countMemories(dbB, null), 3)
    for (const origin of [rowA, rowB, rowC]) {
      assert.ok(repo.getMemory(dbB, origin.id), '好行必须落库')
    }
  })

  // -------------------------------------------------------------------------
  step('容错：schema 冲突行（invalid category）→ failed，整批不中断', () => {
    const dbC = open('c')
    const bad = JSON.stringify({ kind: 'note', category: 'bogus', title: 'x', text: 'y' })
    const good = JSON.stringify({ kind: 'note', category: 'fact', title: 'ok row', text: 'ok body' })

    const res = importJsonl(dbC, repo, `${bad}\n${good}`)
    assert.equal(res.inserted, 1)
    assert.equal(res.failed.length, 1)
    assert.equal(res.failed[0].line, 1)
    assert.match(res.failed[0].reason, /invalid category/)
    assert.equal(repo.countMemories(dbC, null), 1)
  })

  // -------------------------------------------------------------------------
  step('同批重复：hash 相同只进一条，另一条 skipped', () => {
    const dbD = open('d')
    const lines = exported.split('\n')
    const res = importJsonl(dbD, repo, [lines[0], lines[1], lines[0]].join('\n'))
    assert.equal(res.inserted, 2)
    assert.equal(res.skipped, 1)
    assert.equal(res.failed.length, 0)
    assert.equal(repo.countMemories(dbD, null), 2)
  })

  // -------------------------------------------------------------------------
  // 4. 脱敏：默认脱敏，redact:false 保留原文
  step('脱敏：默认导出替换 sk-/password= 凭证，redact:false 保留原文', () => {
    const dbE = open('e')
    const secretRow = makeRow(
      {
        category: 'fact',
        title: 'credential record',
        text: `deploy uses ${SECRET} and password=hunter2 for auth`,
        keywords: [SECRET],
      },
      { scope: 'global', now: T0 },
    )
    repo.insertMemory(dbE, secretRow)

    const masked = exportJsonl(dbE)
    assert.ok(!masked.includes(SECRET), '默认导出不得出现明文 sk- 密钥')
    assert.ok(!masked.includes('hunter2'), '默认导出不得出现明文密码')
    assert.ok(masked.includes('[REDACTED]'), '命中处应替换为 [REDACTED]')

    const maskedRow = JSON.parse(masked)
    assert.equal(maskedRow.id, secretRow.id, '脱敏不改结构字段')
    assert.equal(maskedRow.hash, secretRow.hash)
    assert.deepEqual(JSON.parse(maskedRow.keywords_explicit), ['[REDACTED]'])
    assert.ok(!maskedRow.keywords_derived.includes(SECRET), 'keywords_derived 也必须脱敏')

    const raw = exportJsonl(dbE, { redact: false })
    assert.ok(raw.includes(SECRET), 'redact:false 必须保留原文')
    assert.ok(raw.includes('hunter2'))

    // redactRow 是纯函数：返回脱敏副本，不修改入参（DB 行）
    const fromDb = repo.getMemory(dbE, secretRow.id)
    const copy = redactRow(fromDb)
    assert.ok(!copy.text.includes(SECRET))
    assert.ok(fromDb.text.includes(SECRET), 'redactRow 不得修改入参')
    assert.equal(copy.id, fromDb.id)
    assert.equal(copy.hash, fromDb.hash)
    assert.equal(copy.embed_state, fromDb.embed_state)
  })

  // -------------------------------------------------------------------------
  // 5. 导入不改 id：同 id 不同 hash → failed，且不覆盖已有行
  step('不覆盖已有 id：同 id 不同 hash → failed（ID_CONFLICT），原行原样保留', () => {
    const dbF = open('f')
    const origin = seedNote('conflict', T0)
    repo.insertMemory(dbF, origin)

    const { hash: _dropHash, ...base } = origin
    const hijack = JSON.stringify({ ...base, title: 'hijacked title', text: 'hijacked body' })

    const res = importJsonl(dbF, repo, hijack)
    assert.equal(res.inserted, 0)
    assert.equal(res.failed.length, 1)
    assert.equal(res.failed[0].line, 1)
    assert.match(res.failed[0].reason, /ID_CONFLICT/)

    const after = repo.getMemory(dbF, origin.id)
    assert.equal(after.title, origin.title, '已有 id 的内容不得被覆盖')
    assert.equal(after.text, origin.text)
    assert.equal(after.hash, origin.hash)
    assert.equal(repo.countMemories(dbF, null), 1)
  })

  // -------------------------------------------------------------------------
  // 6. 补齐必要字段：缺 hash 时重算、embed_state=pending、缺 scope 用 opts.scope
  step('补齐：缺 hash 用 memoryHash 重算，embed_state=pending，scope 取 opts.scope', () => {
    const dbG = open('g')
    const line = JSON.stringify({
      kind: 'note',
      category: 'fact',
      title: 'recomputed hash',
      text: 'hash was missing',
    })
    const res = importJsonl(dbG, repo, line, { scope: 'proj-x', now: T0 })
    assert.equal(res.inserted, 1)
    assert.equal(res.failed.length, 0)

    const row = dbG.prepare('SELECT * FROM memory').get()
    assert.equal(row.scope, 'proj-x')
    assert.equal(row.embed_state, 'pending')
    assert.equal(
      row.hash,
      memoryHash({ kind: 'note', category: 'fact', title: 'recomputed hash', text: 'hash was missing' }),
    )

    // 空 scope 过滤导出返回空串（不是 '\n'）
    assert.equal(exportJsonl(dbG, { scope: 'nope' }), '')
    // scope 过滤只导出命中的行
    assert.equal(exportJsonl(dbG, { scope: 'proj-x' }).split('\n').length, 1)
  })

  // -------------------------------------------------------------------------
  step('digest / 非 active 行：往返保持 kind、category、status、valid_to；导出可复现', () => {
    const dbI = open('i')
    const digest = makeRow(
      { kind: 'digest', title: 'digest title', text: 'digest body' },
      { scope: 'global', now: T0 },
    )
    const expired = seedNote('expired', T0)
    repo.insertMemory(dbI, digest)
    repo.insertMemory(dbI, expired)
    repo.setStatus(dbI, expired.id, 'expired', T0 + 5_000)

    const text = exportJsonl(dbI)
    assert.equal(text, exportJsonl(dbI), '同一库两次导出必须逐字节一致')

    const dbJ = open('j')
    // 故意用 CRLF：导入要容忍 Windows 换行
    const res = importJsonl(dbJ, repo, text.replace(/\n/g, '\r\n'))
    assert.equal(res.inserted, 2)
    assert.equal(res.failed.length, 0)

    const digestBack = repo.getMemory(dbJ, digest.id)
    assert.equal(digestBack.kind, 'digest')
    assert.equal(digestBack.category, null)
    const expiredBack = repo.getMemory(dbJ, expired.id)
    assert.equal(expiredBack.status, 'expired')
    assert.equal(expiredBack.valid_to, T0 + 5_000)
  })

  // -------------------------------------------------------------------------
  step('空文本与尾随换行：不产生失败，空行被忽略', () => {
    const dbH = open('h')
    assert.equal(exportJsonl(dbH), '', '空库导出必须是空串')

    const res = importJsonl(dbH, repo, `${exported}\n\n`)
    assert.equal(res.inserted, 3)
    assert.equal(res.failed.length, 0, '尾随空行不得记 failed')
  })

  console.log('port.test OK')
} finally {
  for (const db of handles) {
    try {
      db.close()
    } catch {
      // 已关闭/未打开都无所谓
    }
  }
  rmSync(dir, { recursive: true, force: true })
}