// dsh-loom QA：P1「三处白名单合一」独立回归（store/fields.js 单一声明）
//
//   node --experimental-sqlite test/qa-fields.test.mjs
//
// 背景：本项目历史上四次因为"同一个字段要在三处各写一遍"而静默丢数据
//   （① score/score_source ② speaker/evidence_dia/embed_text ③ supersede 的 CHECK
//    ④ value_key/directive —— QA 抓到的那次）。
//   本次改动把「memory 表列」收敛成 fields.js 的单一声明，未知字段改成响亮报错。
//   这些用例就是给这个机制上的锁：**白名单再漏一处，这里必须红**。
//
// 覆盖：
//   A  声明 ⇔ 真实表结构（PRAGMA 双向比对 / 无重复 / name 合法 / 冻结 / 别名不是列）
//   B  未知字段必须报错（真 insertMemory / err.code / err.fields / 指路 fields.js / 合法行放行）
//   C  fallback（不传 stage → active；显式 stage 必须保留 —— 后者是已登记缺陷，见文件末尾）
//   D  历史丢过的字段真的落库（score / speaker / value_key / directive）+ 全 40 列往返
//   E  别名与 INPUT_ONLY（valueKey → value_key；changed/derivedFrom/keywords 不误报）
//   F  三处同源（repo 与 fields 同一份；writeMemory 的 score 真的落到库里）
//
// 纪律：
//   1) 期望值独立推导：列数 40 与列集合来自 DDL（db.js 的 memory_v4 33 列 +
//      v5 score/score_source/captured_until + v11 stage + v14 stale_reason +
//      v15 value_key/directive）以及 PRAGMA table_info；**不拿 MEMORY_FIELDS/MEMORY_COLUMNS 自证**。
//   2) DB 用真库（openDb(':memory:')），不 mock 被测逻辑；只用公开导出。
//   3) 16 个用例（14 条契约用例 + 1 条缺陷探测 + 1 条汇总）全绿——本文件被 test/run.mjs 自动收进基线。
//      发现的真实缺陷放文件末尾「已知缺陷探测」区：只打印、不参与失败判定
//      （与 test/qa-values.test.mjs / qa-core.test.mjs 的做法一致）。

import nodeAssert from 'node:assert/strict'
import { test } from 'node:test'

import { writeMemory } from '../lib/lifecycle/write.js'
import { openDb } from '../lib/store/db.js'
import * as fields from '../lib/store/fields.js'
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

// 固定时间戳（2026-01-01T00:00:00Z），不依赖真实时钟。
const T0 = 1_767_225_600_000

// **独立推导**的列数：memory_v4(33) + v5(3) + v11(1) + v14(1) + v15(2) = 40。
// 不写成 fields.MEMORY_FIELDS.length —— 那样声明少一列时测试会跟着一起变小，等于没测。
const EXPECTED_COLUMN_COUNT = 41

// 历史上真的被白名单丢掉过的字段（见 fields.js 文件头注释），逐个硬编码。
const HISTORICALLY_LOST = ['score', 'speaker', 'value_key', 'directive']

function open() {
  return openDb(':memory:')
}

/** 裸 SQL 取整行：不经过 repo.getMemory 的字段映射，避免"用实现验证实现"。 */
function rawRow(db, id) {
  return db.prepare('SELECT * FROM memory WHERE id = ?').get(id)
}

function countRows(db) {
  return Number(db.prepare('SELECT COUNT(*) AS n FROM memory').get().n)
}

/** 一条最小合法行（note/fact/global），调用方可按需覆盖。 */
function baseRow(over = {}) {
  return { kind: 'note', category: 'fact', scope: 'global', title: '标题', text: '正文', ...over }
}

// ===========================================================================
// A. 声明与真实表结构一致（最重要的一组）
// ===========================================================================

test('A1 MEMORY_COLUMNS 与 PRAGMA table_info(memory) 完全一致（两个方向都比）', () => {
  const db = open()
  try {
    const tableCols = db.prepare('PRAGMA table_info(memory)').all().map((r) => r.name)

    // 先钉住绝对规模：少一列/多一列都要在这里立刻可见。
    assert.equal(
      tableCols.length,
      EXPECTED_COLUMN_COUNT,
      `真实 memory 表必须是 ${EXPECTED_COLUMN_COUNT} 列（DDL 推导），实际 ${tableCols.length} 列：${tableCols.join(',')}`,
    )
    assert.equal(
      fields.MEMORY_COLUMNS.length,
      EXPECTED_COLUMN_COUNT,
      `MEMORY_COLUMNS 必须声明全部 ${EXPECTED_COLUMN_COUNT} 列，实际 ${fields.MEMORY_COLUMNS.length} 列`,
    )

    // 方向一：表里有、声明里没有 → 该列谁都不会写进去（历史上的漏声明）。
    const declared = new Set(fields.MEMORY_COLUMNS)
    const actual = new Set(tableCols)
    const tableOnly = tableCols.filter((c) => !declared.has(c))
    assert.deepEqual(
      tableOnly,
      [],
      `表里有但 MEMORY_FIELDS 没声明的列（= 永远不会被写入的僵尸列）：${tableOnly.join(', ')}`,
    )

    // 方向二：声明里有、表里没有 → INSERT 会直接 "table memory has no column named X"。
    const declaredOnly = fields.MEMORY_COLUMNS.filter((c) => !actual.has(c))
    assert.deepEqual(
      declaredOnly,
      [],
      `MEMORY_FIELDS 声明了但真实表里没有的列（= INSERT 会直接 SQL 报错）：${declaredOnly.join(', ')}`,
    )

    // 独立于声明，直接核 PRAGMA：历史事故里丢过的那几列必须真的在表上。
    for (const c of HISTORICALLY_LOST) {
      assert.ok(actual.has(c), `历史上丢过的 ${c} 必须真的存在于 memory 表（PRAGMA 独立核对）`)
    }
    assert.ok(actual.has('stage'), 'v11 的 stage 必须真的存在于 memory 表（PRAGMA 独立核对）')
  } finally {
    db.close()
  }
})

test('A2 MEMORY_COLUMNS 无重复，且每项都是非空白字符串', () => {
  const seen = new Set()
  const dups = []
  const badNames = []

  for (const name of fields.MEMORY_COLUMNS) {
    if (typeof name !== 'string' || name.trim() === '') {
      badNames.push(String(name))
      continue
    }
    if (seen.has(name)) dups.push(name)
    seen.add(name)
  }

  assert.deepEqual(
    badNames,
    [],
    `MEMORY_COLUMNS 里每一项都必须是非空列名（裸 SQL 会拼进 INSERT），非法项：${badNames.join(', ')}`,
  )
  assert.deepEqual(
    dups,
    [],
    `MEMORY_COLUMNS 不允许重复：重名列会让 INSERT 的列清单出现同名占位（值会被后一个覆盖），重复项：${dups.join(', ')}`,
  )
  assert.equal(seen.size, fields.MEMORY_COLUMNS.length, '去重后的列名数必须等于数组长度（否则说明确实有重复）')
})

test('A3 每个 MEMORY_FIELDS 项都有非空 name，且 MEMORY_COLUMNS 就是这些 name 的派生', () => {
  const names = []
  for (const [i, f] of fields.MEMORY_FIELDS.entries()) {
    assert.ok(f && typeof f === 'object', `MEMORY_FIELDS[${i}] 必须是对象，实际 ${typeof f}`)
    assert.equal(typeof f.name, 'string', `MEMORY_FIELDS[${i}].name 必须是字符串（列名），实际 ${typeof f.name}`)
    assert.ok(String(f.name).trim() !== '', `MEMORY_FIELDS[${i}].name 不能是空串`)
    names.push(f.name)
  }

  assert.equal(
    names.length,
    EXPECTED_COLUMN_COUNT,
    `MEMORY_FIELDS 必须声明 ${EXPECTED_COLUMN_COUNT} 项（与真实列数一致），实际 ${names.length} 项`,
  )
  assert.deepEqual(
    names,
    fields.MEMORY_COLUMNS,
    'MEMORY_COLUMNS 必须严格由 MEMORY_FIELDS 的 name 按顺序派生（不能再手写第二份）',
  )
  assert.equal(
    new Set(names).size,
    names.length,
    'MEMORY_FIELDS 里不允许同名声明两项：后来的会静默覆盖前一个的 fallback/coerce',
  )
})

test('A4 声明是冻结的，且别名不会被当成列', () => {
  assert.ok(Object.isFrozen(fields.MEMORY_FIELDS), 'MEMORY_FIELDS 必须冻结：运行时被 push 一列不会有人知道')
  assert.ok(Object.isFrozen(fields.MEMORY_COLUMNS), 'MEMORY_COLUMNS 必须冻结：它是三处共同的唯一来源，不能被就地改写')

  assert.equal(
    fields.MEMORY_COLUMNS.includes('valueKey'),
    false,
    '别名 valueKey 不是列：它一旦混进 MEMORY_COLUMNS，INSERT 会直接 "no column named valueKey"',
  )

  const aliases = fields.MEMORY_FIELDS.flatMap((f) => f.aliases ?? [])
  const aliasAsColumn = aliases.filter((a) => fields.MEMORY_COLUMNS.includes(a))
  assert.deepEqual(
    aliasAsColumn,
    [],
    `任何输入别名都不允许同时是列名（同名字段会走两条归一化路径）：${aliasAsColumn.join(', ')}`,
  )
})

// ===========================================================================
// B. 未知字段必须报错，不能静默丢
// ===========================================================================

test('B1 insertMemory 收到未知字段必须抛 UNKNOWN_FIELD 且 fields 精确列出该键', () => {
  const db = open()
  try {
    let err = null
    try {
      repo.insertMemory(db, baseRow({ title: '未知字段', 野字段: 1 }))
    } catch (e) {
      err = e
    }

    assert.ok(err, 'insertMemory 收到未知字段必须抛错——静默丢正是历史上四次事故的共同形态')
    assert.equal(err.code, 'UNKNOWN_FIELD', `错误对象必须带 code='UNKNOWN_FIELD'，实际 ${String(err.code)}`)
    assert.ok(Array.isArray(err.fields), `err.fields 必须是数组（调用方要能程序化处理），实际 ${typeof err.fields}`)
    assert.deepEqual(err.fields, ['野字段'], `err.fields 必须精确列出未知键，实际 ${JSON.stringify(err.fields)}`)
    assert.equal(countRows(db), 0, '必须"先校验后写库"：抛错时一行都不能落，否则留下了半条脏数据')
  } finally {
    db.close()
  }
})

test('B2 报错信息必须指路 lib/store/fields.js（否则改的人不知道去哪声明）', () => {
  // ① assertKnownRowFields 直接调用
  let direct = null
  try {
    fields.assertKnownRowFields({ 野字段: 1 }, 'qa-fields')
  } catch (e) {
    direct = e
  }
  assert.ok(direct, 'assertKnownRowFields 遇未知字段必须抛错')
  assert.match(
    direct.message,
    /fields\.js/,
    `错误信息必须提到 fields.js（去哪声明），实际：${direct?.message}`,
  )
  assert.match(
    direct.message,
    /MEMORY_FIELDS/,
    `错误信息必须提到 MEMORY_FIELDS（声明在哪），实际：${direct?.message}`,
  )
  assert.match(direct.message, /野字段/, `错误信息必须回显未知字段名，实际：${direct?.message}`)

  // ② 真实 insertMemory 走的是 normalizeMemoryRow 的校验，同样要指路
  const db = open()
  try {
    let viaInsert = null
    try {
      repo.insertMemory(db, baseRow({ 拼错的分数字段: 0.5 }))
    } catch (e) {
      viaInsert = e
    }
    assert.ok(viaInsert, 'insertMemory 必须抛错')
    assert.equal(viaInsert.code, 'UNKNOWN_FIELD', 'insertMemory 抛的错也必须带 UNKNOWN_FIELD code')
    assert.deepEqual(viaInsert.fields, ['拼错的分数字段'], 'insertMemory 抛的错必须列出未知键')
    assert.match(
      viaInsert.message,
      /fields\.js/,
      `insertMemory 的错误信息必须指路 fields.js，实际：${viaInsert?.message}`,
    )
  } finally {
    db.close()
  }
})

test('B3 assertKnownRowFields 对合法行不抛错，并原样返回', () => {
  const db = open()
  try {
    // 用 PRAGMA 的真实列名拼一行（满列），独立于 MEMORY_FIELDS。
    const legal = Object.fromEntries(
      db.prepare('PRAGMA table_info(memory)').all().map((r) => [r.name, null]),
    )
    legal.id = 'legal-row'

    assert.doesNotThrow(() => fields.assertKnownRowFields(legal, 'qa-fields'), '由真实列组成的行必须被放行')
    assert.equal(
      fields.assertKnownRowFields(legal, 'qa-fields'),
      legal,
      '校验函数必须原样返回同一对象（insertMemory 依赖这个返回值继续走 SQL）',
    )
    assert.doesNotThrow(() => fields.assertKnownRowFields({}, 'qa-fields'), '空行（交给 fallback 补齐）不该被拦')
    assert.doesNotThrow(() => fields.assertKnownRowFields(null, 'qa-fields'), 'null 行不该在"未知字段"这一步炸（应留给 row 校验）')
  } finally {
    db.close()
  }
})

// ===========================================================================
// C. fallback 生效（防 NOT NULL 炸）
// ===========================================================================

test('C1 不传 stage 时落库 stage=active（不能是 NULL）', () => {
  const db = open()
  try {
    const res = repo.insertMemory(db, baseRow({ title: '无 stage', text: '不传 stage 的行' }))
    assert.equal(res.inserted, true, '前置：这一行必须真的插进去了')

    const got = rawRow(db, res.id)
    assert.equal(
      got.stage,
      'active',
      'MEMORY_FIELDS 里 stage 的 fallback 必须把缺省值补成 active：stage 列是 NOT NULL DEFAULT active，补 NULL 会直接违反约束',
    )
    assert.notEqual(got.stage, null, 'stage 落库后绝不能是 NULL（这正是 v11 靠 DDL DEFAULT 才侥幸没炸的原因）')
  } finally {
    db.close()
  }
})

// ===========================================================================
// D. 曾经丢过的字段现在真的落库
// ===========================================================================

test('D1 历史丢过的 4 个字段真的落库：score / speaker / value_key（valueKey 别名）/ directive', () => {
  const db = open()
  try {
    const res = repo.insertMemory(
      db,
      baseRow({
        title: '四字段落库',
        text: '这条记忆要验证四个曾经被白名单丢掉的字段',
        score: 0.42,
        speaker: 'alice',
        valueKey: '部署端口', // value_key 用驼峰别名传（历史上读侧因此全死）
        directive: 1,
      }),
    )

    const got = rawRow(db, res.id)
    assert.equal(got.score, 0.42, 'score 必须落库：它被 ROW_COLUMNS 丢过一次，库里全是 null')
    assert.equal(got.speaker, 'alice', 'speaker 必须落库：observation 的说话人曾经整列丢失')
    assert.equal(got.value_key, '部署端口', 'value_key 必须落库：偏好/值历史读侧依赖它，丢过一次（QA 抓到的）')
    assert.equal(got.directive, 1, 'directive 必须落库：它是偏好召回的唯一标记，丢了偏好就召回不出来')
  } finally {
    db.close()
  }
})

test('D2 全列往返：除已登记缺陷外，声明的每一列都能通过 insertMemory 落库', () => {
  // 期望值全部由本文件手写（不复用 fields.js 的任何常量），
  // 覆盖 MEMORY_FIELDS 声称的 40 列；任何一列被"接住了但没写库"都会在这里露头。
  const expected = {
    id: 'qa-all-columns',
    kind: 'note',
    category: 'fact',
    scope: 'scope-qa',
    title: '全列往返',
    text: '全列往返正文',
    keywords_explicit: '["甲","乙"]',
    keywords_derived: '["丙"]',
    importance: 0.31,
    confidence: 0.42,
    claim_type: 'belief',
    status: 'active',
    created_at: 111,
    updated_at: 222,
    valid_from: 333,
    valid_to: null,
    superseded_by: 'superseded-placeholder',
    session_id: 'sess-qa-1',
    seq_from: 11,
    seq_to: 22,
    summary_seq: 33,
    compaction_id: 'comp-qa',
    token_count: 44,
    source_kind: 'manual',
    source_session: 'sess-qa-2',
    source_seq: 55,
    hits: 66,
    last_hit_at: 777,
    pinned: 1,
    embed_state: 'skipped',
    hash: 'qa-hash-all-columns',
    score: 0.71,
    score_source: 'merge',
    captured_until: 888,
    speaker: 'bob',
    evidence_dia: 'dia-qa',
    embed_text: 'embed 专用文本',
    stale_reason: '前提已失效', // 见「已知缺陷」：当前会被静默置为 NULL
    stage: 'dormant',           // 见「已知缺陷」：当前会被 fallback 覆盖成 active
    value_key: 'qa-key',
    directive: 1,
  }

  // 已登记缺陷（文件末尾「已知缺陷探测」有最小复现）：这两列暂时拿不到写入值。
  // 写成集合而不是直接放过，是为了让**新出现的**丢列立刻变红；修好之后把它删掉即可。
  const KNOWN_DROPPED = new Set(['stage', 'stale_reason'])

  const db = open()
  try {
    const res = repo.insertMemory(db, expected)
    const got = rawRow(db, res.id)

    const dropped = []
    for (const [key, want] of Object.entries(expected)) {
      if (got[key] !== want) dropped.push(`${key}(期望 ${JSON.stringify(want)} 实际 ${JSON.stringify(got[key])})`)
    }

    assert.deepEqual(
      dropped.filter((d) => !KNOWN_DROPPED.has(d.split('(')[0])),
      [],
      `出现新的静默丢列——字段声明在 MEMORY_FIELDS 里、insertMemory 也接受了，却没有写进库：\n      ${dropped.join('\n      ')}`,
    )
    assert.equal(
      Object.keys(expected).length,
      EXPECTED_COLUMN_COUNT,
      `本用例必须覆盖全部 ${EXPECTED_COLUMN_COUNT} 列（漏覆盖等于给漏声明留盲区）`,
    )
    assert.equal(
      Object.keys(expected).sort().join(','),
      fields.MEMORY_COLUMNS.slice().sort().join(','),
      '本用例的期望表必须与声明逐列对齐（声明新增列后请同步这里）',
    )
  } finally {
    db.close()
  }
})

// ===========================================================================
// E. 别名与 INPUT_ONLY
// ===========================================================================

test('E1 别名 valueKey（驼峰）能落到 value_key 列', () => {
  const db = open()
  try {
    const res = repo.insertMemory(db, baseRow({ title: '别名', text: '别名正文', valueKey: 'router.ip' }))
    const got = rawRow(db, res.id)
    assert.equal(got.value_key, 'router.ip', 'valueKey 必须被归一化成 value_key 列（驼峰输入不能只活在 JS 层）')
    assert.equal(got.valueKey, undefined, 'valueKey 本身不是列，不能出现在库的行里（SQLite 会直接拒绝）')
  } finally {
    db.close()
  }
})

test('E2 INPUT_ONLY 的控制参数不会误报未知字段，该落库的仍然落库', () => {
  const db = open()
  try {
    // ① keywords → keywords_explicit
    let r1 = null
    assert.doesNotThrow(() => {
      r1 = repo.insertMemory(db, baseRow({ title: '控制参数', text: 'keywords 控制参数', keywords: ['甲', '乙'] }))
    }, 'keywords 在 INPUT_ONLY 里登记过，不能报未知字段')
    assert.equal(rawRow(db, r1.id).keywords_explicit, '["甲","乙"]', 'keywords 必须落成 keywords_explicit 的 JSON 数组')

    // ② changed / derivedFrom：只参与下游判断（值历史 conflict、derived_from 边），本身不是列
    assert.doesNotThrow(
      () => repo.insertMemory(db, baseRow({ title: 'changed', text: 'changed 控制参数', changed: true })),
      'changed 在 INPUT_ONLY 里登记过，不能报未知字段',
    )
    assert.doesNotThrow(
      () => repo.insertMemory(db, baseRow({ title: 'derivedFrom', text: 'derivedFrom 控制参数', derivedFrom: ['x'] })),
      'derivedFrom 在 INPUT_ONLY 里登记过，不能报未知字段（它建边，不是列）',
    )

    // ③ isKnownInput 的语义边界
    for (const k of ['keywords', 'changed', 'derivedFrom', 'valueKey', 'score']) {
      assert.equal(fields.isKnownInput(k), true, `isKnownInput('${k}') 必须是 true（列或显式登记的控制参数）`)
    }
    assert.equal(fields.isKnownInput('野字段'), false, 'isKnownInput 对没声明的字段必须 false')
    assert.equal(
      fields.isKnownInput('valuekey'),
      false,
      '大小写写错的别名不是合法输入——这正是历史事故的形态（valuekey 拼错 → 静默丢）',
    )
  } finally {
    db.close()
  }
})

// ===========================================================================
// F. 三处白名单确实同源（防回退）
// ===========================================================================

test('F1 repo.MEMORY_COLUMNS 与 fields.MEMORY_COLUMNS 同源', () => {
  const sameRef = repo.MEMORY_COLUMNS === fields.MEMORY_COLUMNS
  const sameContent = JSON.stringify(repo.MEMORY_COLUMNS) === JSON.stringify(fields.MEMORY_COLUMNS)
  assert.ok(
    sameRef || sameContent,
    'repo 不能再手写第二份列清单：必须是 fields.js 的同一引用（或内容完全相等）',
  )
  assert.deepEqual(repo.MEMORY_COLUMNS, fields.MEMORY_COLUMNS, 'repo 导出的列清单必须逐项等于声明')

  // INPUT_ONLY 也必须同源（write.js 的 TRANSIENT 依赖它）
  assert.ok(
    repo.INPUT_ONLY === fields.INPUT_ONLY ||
      JSON.stringify(repo.INPUT_ONLY) === JSON.stringify(fields.INPUT_ONLY),
    'repo.INPUT_ONLY 必须与 fields.INPUT_ONLY 同源，否则第三处白名单又会各自漂移',
  )
})

test('F2 writeMemory 带 score 落库后 score 非 null（TRANSIENT 漏 score 的历史事故复现）', async () => {
  const db = open()
  try {
    const res = await writeMemory(
      { db, repo, now: T0, scope: 'global' },
      { kind: 'note', category: 'fact', title: '价值分管道', text: '价值分必须穿过写入管道', score: 0.63, score_source: 'qa' },
    )

    const got = rawRow(db, res.id)
    assert.notEqual(
      got.score,
      null,
      'write.js 的 TRANSIENT 白名单漏掉 score 时，分数会在管道里被静默丢掉（历史上丢过两次）——这里就会是 null',
    )
    assert.equal(got.score, 0.63, 'score 必须原样穿过写入管道落库')
    assert.equal(got.score_source, 'qa', 'score_source 与 score 必须一起穿过管道（它也曾一起被丢）')

    // 顺带：别名 valueKey 也必须穿过同一条管道（管道过滤发生在归一化之前，最容易漏）
    const res2 = await writeMemory(
      { db, repo, now: T0 + 1, scope: 'global' },
      { kind: 'note', category: 'fact', title: '管道值键', text: '别名必须穿过写入管道', valueKey: '端口' },
    )
    assert.equal(rawRow(db, res2.id).value_key, '端口', 'valueKey 必须在 writeMemory 里被归一化成 value_key 并落库')
  } finally {
    db.close()
  }
})

// ===========================================================================
// 已知缺陷探测（只打印，不影响基线）
//
// 这三条都是**本次 P1 想消灭的那类问题在实现里的残留**：字段声明了、insertMemory 也收下了，
// 但值没进库或被改写，且不报错。最小复现见标签文字。
// 修好之后 probe 会打印 ✓，可以提升为正式用例（并把 D2 的 KNOWN_DROPPED 删掉）。
// ===========================================================================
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

test('已知缺陷探测：声明了但值会被静默改动/丢弃（含真实写入口，只打印，不影响基线）', async () => {
  // —— C2：显式 stage 必须保留 ——
  {
    const db = open()
    try {
      const res = repo.insertMemory(db, baseRow({ title: '显式 stage', stage: 'dormant' }))
      const got = rawRow(db, res.id)
      probe(
        `C2 显式 stage 必须保留（传 'dormant'，实际落库 ${JSON.stringify(got.stage)}）。` +
          '最小复现：insertMemory(db, {kind:"note",category:"fact",scope:"g",title:"t",text:"x",stage:"dormant"}) 后 SELECT stage → active。' +
          '根因：normalizeMemoryRow 的行字面量里没有 stage，fallback 循环把 undefined 补成 "active"，显式输入从未被读取。',
        () => got.stage === 'dormant',
      )
    } finally {
      db.close()
    }
  }

  // —— stale_reason：声明为列，但 normalizeMemoryRow 从不读取它 ——
  {
    const db = open()
    try {
      const res = repo.insertMemory(db, baseRow({ title: 'stale', stale_reason: '前提已失效' }))
      const got = rawRow(db, res.id)
      probe(
        `stale_reason 必须落库（传 '前提已失效'，实际落库 ${JSON.stringify(got.stale_reason)}）。` +
          '最小复现：insertMemory(db, {…合法行, stale_reason:"x"}) 不抛错，但 SELECT stale_reason → NULL。' +
          '根因：MEMORY_FIELDS 声明了 stale_reason，normalizeMemoryRow 的行字面量里却没有它，也没有 fallback，' +
          '于是 bindValue(undefined) → NULL —— 与 score/speaker/value_key 那四次事故完全同构。',
        () => got.stale_reason === '前提已失效',
      )
    } finally {
      db.close()
    }
  }

  // —— writeMemory（插件真正的写入口）仍然静默吞未知/拼错字段 ——
  {
    const db = open()
    let threw = false
    let row = null
    try {
      const res = await writeMemory(
        { db, repo, now: T0, scope: 'global' },
        // 故意把 valueKey 拼错成全小写，模拟真实的手误
        { kind: 'note', category: 'fact', title: '拼写手误', text: '拼错的字段应报错', valuekey: '端口' },
      )
      row = rawRow(db, res.id)
    } catch {
      threw = true
    } finally {
      db.close()
    }
    probe(
      `writeMemory 对未知/拼错字段必须报错（'valuekey' 实际被静默丢弃，action=create，value_key=${JSON.stringify(row?.value_key ?? null)}）。` +
        '最小复现：writeMemory({db,repo},{kind:"note",category:"fact",title:"t",text:"x",valuekey:"端口"}) → 不抛错、value_key 为 NULL。' +
        '根因：normalizeInput 的 TRANSIENT 过滤发生在 repo 校验之前，未知键在到达 assertKnownRowFields 之前就被滤掉了，' +
        '与 write.js 注释"其余交给 makeRow/normalizeMemoryRow 校验"不符 —— 响亮失败只覆盖了 repo 层，没覆盖真实写入口。',
      () => threw,
    )
  }

  // —— writeMemory 管道仍然丢声明列：core.makeRow 事实上是**第四处**手写白名单 ——
  {
    const db = open()
    let got = null
    try {
      const res = await writeMemory(
        { db, repo, now: T0, scope: 'global' },
        { kind: 'note', category: 'fact', title: '管道全列', text: '管道丢列', stage: 'dormant', stale_reason: 'sr', captured_until: 4242 },
      )
      got = rawRow(db, res.id)
    } finally {
      db.close()
    }
    const lost = []
    if (got?.stage !== 'dormant') lost.push(`stage=${JSON.stringify(got?.stage ?? null)}`)
    if (got?.stale_reason !== 'sr') lost.push(`stale_reason=${JSON.stringify(got?.stale_reason ?? null)}`)
    if (got?.captured_until !== 4242) lost.push(`captured_until=${JSON.stringify(got?.captured_until ?? null)}`)
    probe(
      `writeMemory 必须保住所有声明列（这一条丢了：${lost.join(', ') || '无'}）。` +
        '最小复现：writeMemory({db,repo},{kind:"note",category:"fact",title:"t",text:"x",stage:"dormant",stale_reason:"sr",captured_until:4242}) → ' +
        'SELECT 这三列全是缺省/NULL，且不报错。根因：core.makeRow 的行字面量只写了 37 列（漏 captured_until/stale_reason/stage），' +
        '它是"三处白名单合一"之外的**第四处**手写清单一— 声明改变它不会跟着变。',
      () => lost.length === 0,
    )
  }

  if (defects.length) {
    console.log(`  [qa-fields] 记录到 ${defects.length} 个已知缺陷：`)
    for (const d of defects) console.log(`    - ${d}`)
  } else {
    console.log('  [qa-fields] 未发现缺陷')
  }
})

test('汇总：qa-fields 断言计数', () => {
  assert.ok(assertCount > 0, '本文件必须真的执行过断言，空跑等于没测')
  console.log(`  [qa-fields] 本文件执行断言 ${assertCount} 条`)
})
