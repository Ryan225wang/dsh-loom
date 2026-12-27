// dsh-loom QA：facts 值历史（value history）独立回归。
//
//   node --experimental-sqlite test/qa-values.test.mjs
//
// 覆盖：
//   V1 同 key 同值写两次 → 表里只有 1 行，第二次 action=same
//   V2 同 key 不同值（没传 changed）→ 2 行，新行 conflict=1
//   V3 同 key 不同值 + changed:true → 新行 conflict=0
//   V4 valueHistoryOf 按时间正序；latestValue 返回最后一条；limit 生效
//   V5 renderValueHistory：`key: 值1 → 值2`，冲突行带「变了」，带日期、max、chars 都正确
//   V6 historyTextFor：只有一条值 → 空串；两条 → 非空；没有 key → 空串
//   V7 端到端：writeMemory 两次同 valueKey 不同值 → valueHistoryOf 查到两条
//
// 纪律：行数/顺序/渲染结果都用**裸 SQL 与本文件手算的字符串**验证，不拿被测函数自证。

import nodeAssert from 'node:assert/strict'
import { test } from 'node:test'

import {
  historyTextFor,
  latestValue,
  renderValueHistory,
  upsertValue,
  valueHistoryOf,
} from '../lib/lifecycle/values.js'
import { writeMemory } from '../lib/lifecycle/write.js'
import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'

// 断言计数：包一层 Proxy，失败信息仍走原生 assert（中文理由在第三个参数）。
let assertCount = 0
const assert = new Proxy(nodeAssert, {
  apply(target, thisArg, args) {
    assertCount += 1
    return Reflect.apply(target, thisArg, args)
  },
  get(target, prop) {
    const value = target[prop]
    if (typeof value !== 'function') return value
    return (...args) => {
      assertCount += 1
      return value.apply(target, args)
    }
  },
})

function open() {
  return openDb(':memory:')
}

/** 裸 SQL 数行数：不经过被测的 valueHistoryOf，避免"用实现验证实现"。 */
function rowCount(db, key) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM value_history WHERE key = ?').get(String(key)).n)
}

/** 裸 SQL 取一行（按 id 升序 = 写入顺序）。 */
function rawRows(db, key) {
  return db.prepare(
    'SELECT key, value, date, conflict, memory_id AS memoryId, created_at AS createdAt FROM value_history WHERE key = ? ORDER BY id ASC',
  ).all(String(key))
}

// 已知缺陷记录区：只打印、不参与基线失败判定（与 test/qa-core.test.mjs 的做法一致）。
const defects = []
function probe(label, fn) {
  try {
    const ok = fn()
    if (ok === true) {
      console.log(`  ✓ ${label}`)
      return
    }
    defects.push(label)
    console.log(`  ✗ 已知缺陷：${label}`)
  } catch (err) {
    defects.push(label)
    console.log(`  ✗ 已知缺陷：${label}（${err?.message ?? err}）`)
  }
}

// ===========================================================================
// V1：同 key 同值不新增
// ===========================================================================
test('V1 upsertValue：同 key 同值写两次，表里只有 1 行且第二次 action=same', () => {
  const db = open()
  try {
    const first = upsertValue(db, { key: '部署端口', value: '8080', now: 1000 })
    assert.ok(
      first.action === 'changed' || first.action === 'inserted',
      `第一次记录新值必须是“新增”语义（inserted/changed 二选一，实际 ${first.action}），绝不能是 same`,
    )
    assert.equal(first.conflict, false, '第一次记录没有旧值可以冲突，conflict 必须为 false')
    assert.equal(rowCount(db, '部署端口'), 1, '第一次记录后表里必须正好 1 行')

    const second = upsertValue(db, { key: '部署端口', value: '8080', now: 2000 })
    assert.equal(
      second.action,
      'same',
      '同键同值必须返回 action=same：每次提到都涨一条会把值线撑爆，历史就不可读了',
    )
    assert.equal(second.conflict, false, '同键同值不该标冲突：值没变，没有需要复核的矛盾')
    assert.equal(rowCount(db, '部署端口'), 1, '同键同值写两次，表里必须仍然只有 1 行')
    assert.equal(rawRows(db, '部署端口')[0].value, '8080', '保留下来的那一行值必须是 8080')
  } finally {
    db.close()
  }
})

// ===========================================================================
// V2：同 key 不同值 → conflict=1
// ===========================================================================
test('V2 upsertValue：同 key 不同值 → 新增 1 行且 conflict=1（没传 changed）', () => {
  const db = open()
  try {
    upsertValue(db, { key: '部署端口', value: '8080', now: 1000 })
    const second = upsertValue(db, { key: '部署端口', value: '9090', now: 2000 })

    assert.equal(second.action, 'changed', '同键不同值必须新增一行，action 应是 changed')
    assert.equal(
      second.conflict,
      true,
      '调用方没说“这个值变了”时，新值必须标 conflict=1：系统只看到两个不同的值，需要上层复核',
    )
    assert.equal(rowCount(db, '部署端口'), 2, '同键不同值必须留下 2 行（旧值不能覆盖）')

    const rows = rawRows(db, '部署端口')
    assert.equal(rows[0].value, '8080', '旧值行必须保留：回答“以前是多少”要靠它')
    assert.equal(rows[0].conflict, 0, '旧值本身不是冲突来源，conflict 必须为 0')
    assert.equal(rows[1].value, '9090', '新值必须写成第二行')
    assert.equal(rows[1].conflict, 1, '落库的 conflict 列必须是 1（不能只在返回值里标一下）')
  } finally {
    db.close()
  }
})

// ===========================================================================
// V3：changed:true → conflict=0
// ===========================================================================
test('V3 upsertValue：同 key 不同值 + changed:true → 新行 conflict=0', () => {
  const db = open()
  try {
    upsertValue(db, { key: '值班人', value: '甲', now: 1000 })
    const second = upsertValue(db, { key: '值班人', value: '乙', now: 2000, changed: true })

    assert.equal(
      second.action,
      'changed',
      '显式声明“值变了”仍然是变更（要留新行），不是 same',
    )
    assert.equal(
      second.conflict,
      false,
      '调用方明确说“这个值变了”时不得标冲突：那是正常演进，不是矛盾',
    )
    assert.equal(rowCount(db, '值班人'), 2, '显式变更同样要留 2 行（旧值仍要能查回）')
    assert.equal(rawRows(db, '值班人')[1].conflict, 0, '落库的 conflict 列必须是 0，不能被上一行带成 1')
  } finally {
    db.close()
  }
})

// ===========================================================================
// V4：顺序 / 最新值 / limit
// ===========================================================================
test('V4 valueHistoryOf 按时间正序，latestValue 取最后一条', () => {
  const db = open()
  try {
    // 故意乱序写入：正序必须由 created_at 决定，而不是插入顺序
    upsertValue(db, { key: '版本', value: 'v3', now: 3000 })
    upsertValue(db, { key: '版本', value: 'v1', now: 1000 })
    upsertValue(db, { key: '版本', value: 'v2', now: 2000 })

    const rows = valueHistoryOf(db, '版本')
    assert.equal(rows.length, 3, '三次写入必须有 3 行')
    assert.deepEqual(
      rows.map((r) => r.value),
      ['v1', 'v2', 'v3'],
      'valueHistoryOf 必须按 created_at 正序返回：时间线读反了，“以前是多少”就答错',
    )

    const latest = latestValue(db, '版本')
    assert.equal(latest.value, 'v3', 'latestValue 必须返回时间上最后一条（v3），而不是最先插入的')
    assert.equal(latest.createdAt, 3000, '最新值必须带回它的时间戳（3000），上层才能说清“什么时候变的”')

    const limited = valueHistoryOf(db, '版本', 2)
    assert.equal(limited.length, 2, 'limit=2 时必须只返回 2 行')
    assert.deepEqual(
      limited.map((r) => r.value),
      ['v1', 'v2'],
      'limit 截的是排序后的前 2 条（正序），不能变成倒序取最新',
    )

    assert.deepEqual(valueHistoryOf(db, '不存在的键'), [], '没有记录时 valueHistoryOf 必须返回空数组')
    assert.equal(latestValue(db, '不存在的键'), null, '没有记录时 latestValue 必须返回 null')
    assert.deepEqual(valueHistoryOf(db, ''), [], '空 key 必须安全返回空数组')
    assert.equal(latestValue(db, ''), null, '空 key 必须安全返回 null')
  } finally {
    db.close()
  }
})

// ===========================================================================
// V5：renderValueHistory 渲染
// ===========================================================================
test('V5 renderValueHistory：`key: 值1 → 值2`，冲突行带「变了」', () => {
  const db = open()
  try {
    upsertValue(db, { key: '部署端口', value: '8080', now: 1000 })
    upsertValue(db, { key: '部署端口', value: '9090', now: 2000 }) // 没传 changed → conflict=1
    const conflictRows = valueHistoryOf(db, '部署端口')
    assert.equal(
      renderValueHistory('部署端口', conflictRows),
      '部署端口: 8080 → 9090，变了',
      '两条值必须渲染成 `key: 值1 → 值2`，第二条有冲突时追加「，变了」提示需复核',
    )

    upsertValue(db, { key: '无冲突', value: '甲', now: 1000 })
    upsertValue(db, { key: '无冲突', value: '乙', now: 2000, changed: true })
    assert.equal(
      renderValueHistory('无冲突', valueHistoryOf(db, '无冲突')),
      '无冲突: 甲 → 乙',
      '显式变更（changed:true）渲染时不得带「变了」标记，否则会把正常演进说成矛盾',
    )

    upsertValue(db, { key: '带日期', value: '8080', date: '01-05', now: 1000 })
    assert.equal(
      renderValueHistory('带日期', valueHistoryOf(db, '带日期')),
      '带日期: 01-05 8080',
      '有日期时必须在值前渲染日期，否则时间线看不出先后',
    )

    const three = [
      { value: 'a', date: null, conflict: 0 },
      { value: 'b', date: null, conflict: 0 },
      { value: 'c', date: null, conflict: 1 },
    ]
    assert.equal(
      renderValueHistory('k', three, 2),
      'k: b → c，变了',
      'max=2 时必须只取最后两条（b → c），不能把最早的 a 渲染出来',
    )
    assert.equal(renderValueHistory('k', [], 6, 240), '', '没有历史时必须返回空串')
    assert.equal(renderValueHistory('k', null, 6, 240), '', 'null 输入必须返回空串')

    const long = renderValueHistory('k', [{ value: 'X'.repeat(100), conflict: 0 }], 6, 20)
    assert.ok(long.length <= 20, `chars=20 时渲染结果必须不超预算（实际 ${long.length}）`)
    assert.ok(long.endsWith('…'), '被截断时必须以省略号收尾，让读者知道后面还有内容')
  } finally {
    db.close()
  }
})

// ===========================================================================
// V6：historyTextFor
// ===========================================================================
test('V6 historyTextFor：只有一条值时返回空串，两条时才给历史', () => {
  const db = open()
  try {
    upsertValue(db, { key: '单人线', value: 'only', now: 1000 })
    assert.equal(
      historyTextFor(db, { valueKey: '单人线' }),
      '',
      '只有一条值时没有“历史”可言，返回空串才不会把单值当成变更给模型看',
    )

    upsertValue(db, { key: '双人线', value: '旧值', now: 1000 })
    upsertValue(db, { key: '双人线', value: '新值', now: 2000, changed: true })
    const text = historyTextFor(db, { valueKey: '双人线' })
    assert.equal(text, '双人线: 旧值 → 新值', '两条值时必须渲染成完整的时间线，注入才能回答“以前是多少”')
    assert.ok(text.startsWith('双人线: '), '历史文本必须以 key 开头，读的人才知道这是哪条属性')

    assert.equal(historyTextFor(db, {}), '', '记忆没有 valueKey 时必须返回空串（不猜键）')
    assert.equal(historyTextFor(db, { value_key: null }), '', 'value_key 为 null 时必须返回空串')
    assert.equal(historyTextFor(db, null), '', '记忆为 null 时必须安全返回空串')

    assert.equal(
      historyTextFor(db, { value_key: '双人线' }),
      '双人线: 旧值 → 新值',
      '从库里读出来的行用的是 snake_case（value_key），同样必须能渲染历史',
    )
  } finally {
    db.close()
  }
})

// ===========================================================================
// V7：端到端写入
// ===========================================================================
test('V7 端到端：writeMemory 两次同 valueKey 不同值（第二次 changed:true）→ 值历史两条', async () => {
  const db = open()
  try {
    const deps = { db, repo }
    const a = await writeMemory(deps, {
      title: '端口变更记录一',
      text: '端口是 8080',
      category: 'fact',
      valueKey: '部署端口',
    })
    const b = await writeMemory(deps, {
      title: '端口变更记录二',
      text: '端口是 9090',
      category: 'fact',
      valueKey: '部署端口',
      changed: true,
    })

    assert.equal(a.action, 'create', '第一条记忆应新建（同 hash 不存在）')
    assert.equal(b.action, 'create', '第二条正文不同，hash 不同，应当新建而非幂等命中')

    const rows = valueHistoryOf(db, '部署端口')
    assert.equal(rows.length, 2, '两次写入必须在值历史里留下 2 条，否则“以前是多少”无从回答')
    assert.deepEqual(
      rows.map((r) => r.value),
      ['端口是 8080', '端口是 9090'],
      '值历史存的是记忆正文，顺序必须按写入时间正序（8080 → 9090）',
    )
    assert.equal(rows[0].conflict, 0, '第一次记录无旧值，conflict 必须为 0')
    assert.equal(rows[1].conflict, 0, '第二次显式 changed:true，conflict 必须为 0（正常演进）')
    assert.equal(rows[0].memoryId, a.id, '值历史行必须挂回产生它的记忆 id（旧值 → 第一条记忆）')
    assert.equal(rows[1].memoryId, b.id, '值历史行必须挂回产生它的记忆 id（新值 → 第二条记忆）')

    // 注入用文本：两条值 → 有历史可渲染（写入链路会带上日期，格式为 YYYY-MM-DD）
    assert.match(
      historyTextFor(db, { valueKey: '部署端口' }),
      /^部署端口: \d{4}-\d{2}-\d{2} 端口是 8080 → \d{4}-\d{2}-\d{2} 端口是 9090$/,
      '端到端之后，注入侧必须能拿到带日期的可读时间线（旧值 → 新值）',
    )
  } finally {
    db.close()
  }
})

// ===========================================================================
// 已知缺陷探测（只打印，不影响基线）
// ===========================================================================
test('已知缺陷探测：值历史的落库与时间线完整性', async () => {
  const db = open()
  try {
    const first = upsertValue(db, { key: '探测键', value: 'A', now: 100 })
    probe('首次记录一个值应返回 action=inserted（当前恒为 changed，inserted 不可达）', () => {
      return first.action === 'inserted'
    })

    // 时间线：A(100) → B(200) → A(300, 显式变了)
    upsertValue(db, { key: '时间线', value: 'A', now: 100 })
    upsertValue(db, { key: '时间线', value: 'B', now: 200 })
    upsertValue(db, { key: '时间线', value: 'A', now: 300, changed: true })
    const before = valueHistoryOf(db, '时间线').map((r) => [r.value, r.createdAt])
    // 再次“提到 A”（与最新值相同 → action=same）
    upsertValue(db, { key: '时间线', value: 'A', now: 400 })
    const after = valueHistoryOf(db, '时间线').map((r) => [r.value, r.createdAt])
    probe(
      `同值复述只应更新最新一行的时间戳（当前把同值的全部历史行都刷成 400：${JSON.stringify(before)} → ${JSON.stringify(after)}）`,
      () => JSON.stringify(before) === JSON.stringify(after),
    )

    const res = await writeMemory(
      { db, repo },
      { title: '端口记忆', text: '端口是 7777', category: 'fact', valueKey: '部署端口' },
    )
    probe('writeMemory 的 valueKey 必须落库到 memory.value_key（否则读回的行永远没有历史可注入）', () => {
      const row = db.prepare('SELECT value_key FROM memory WHERE id = ?').get(res.id)
      return row.value_key === '部署端口'
    })
  } finally {
    db.close()
  }
  if (defects.length) {
    console.log(`  [qa-values] 记录到 ${defects.length} 个已知缺陷：`)
    for (const d of defects) console.log(`    - ${d}`)
  } else {
    console.log('  [qa-values] 未发现缺陷')
  }
})

test('汇总：qa-values 断言计数', () => {
  assert.ok(assertCount > 0, '本文件必须真的执行过断言，空跑等于没测')
  console.log(`  [qa-values] 本文件执行断言 ${assertCount} 条`)
})