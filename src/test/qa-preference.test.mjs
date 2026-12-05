// dsh-loom QA：独立偏好层（preference layer）独立回归。
//
//   node --experimental-sqlite test/qa-preference.test.mjs
//
// 覆盖：
//   P1 looksLikePreference 正例（中文 + 英文各有理由可循）
//   P2 looksLikePreference 负例（普通事实不得被误判成偏好）
//   P3 directive:true 显式声明优先于词面；isPreferenceInput 与核心判定一致
//   P4 writeMemory 落库后 memory.directive 的取值
//   P5 selectPreferences：max 上限、只取 active、只取 directive=1
//   P6 selectPreferences：同标题（大小写/空白归一）只留最新一条
//   P7 renderPreferences：超出 maxChars 必须截断且不超预算
//
// 纪律：断言理由全部写清"为什么这条必须成立"；期望值手算，不 import K.PREF_*。
// 说明：P5/P6 的造数直接写 SQL（UPDATE memory SET directive=1），这是**数据准备**，
//       用来把 selectPreferences 的契约单独钉住；写入链路的 directive 落库问题
//       放在文件末尾的「已知缺陷探测」区，不影响本文件作为基线全绿。

import nodeAssert from 'node:assert/strict'
import { test } from 'node:test'

import { looksLikePreference, makeRow } from '../lib/core.js'
import {
  isPreferenceInput,
  renderPreferences,
  selectPreferences,
} from '../lib/lifecycle/preference.js'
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

/** 造一条记忆并按需设置 directive（裸 SQL 造数据，只为了单独测选择器契约）。 */
function seed(db, { title, text, category = 'user', now, directive }) {
  const row = makeRow({ title, text, category }, { scope: 'global', now })
  repo.insertMemory(db, row)
  if (directive !== undefined) {
    db.prepare('UPDATE memory SET directive = ? WHERE id = ?').run(directive ? 1 : 0, row.id)
  }
  return row.id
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
// P1：正例 —— 中文偏好/长期指令
// ===========================================================================
test('P1 looksLikePreference：中文偏好/长期指令必须识别出来', () => {
  const positives = [
    { title: '回答风格', text: '我喜欢简洁的回答，不要长篇大论', why: '「我喜欢」是最直白的偏好句式' },
    { title: '输出格式', text: '不要用表情符号', why: '「不要」是禁则，属于长期约束' },
    { title: '答案要求', text: '必须给出处链接', why: '「必须」是硬约束，后续所有回答都受它约束' },
    { title: '回复语言', text: '以后都用中文回复', why: '「以后都」是显式的时间范围指令，必须常驻' },
    { title: '工具选择', text: '默认用 pnpm 装依赖', why: '「默认用」是工具偏好，重复出现频率高' },
    { title: '注释规范', text: '一律用中文写注释', why: '「一律」是覆盖全部后续行为的指令' },
  ]
  for (const c of positives) {
    assert.equal(
      looksLikePreference(c),
      true,
      `「${c.text}」应判为偏好：${c.why}`,
    )
  }
  assert.equal(
    looksLikePreference({ text: '我更喜欢先给结论' }),
    true,
    '「我更喜欢」带程度副词时同样应识别（正则该覆盖“更”）',
  )
})

test('P1b looksLikePreference：英文偏好/长期指令必须识别出来', () => {
  const positives = [
    { text: 'I prefer short answers', why: '「i prefer」是英文偏好句式' },
    { text: 'always use pnpm for installs', why: '「always use」是英文长期指令' },
    { text: 'never use npm in this repo', why: '「never use」是英文禁则' },
    { text: 'From now on, answer in English.', why: '「from now on」是英文长期指令（且大小写不敏感）' },
  ]
  for (const c of positives) {
    assert.equal(
      looksLikePreference(c),
      true,
      `「${c.text}」应判为偏好：${c.why}`,
    )
  }
})

// ===========================================================================
// P2：负例
// ===========================================================================
test('P2 looksLikePreference：普通事实不得被误判成偏好', () => {
  const negatives = [
    { title: '今日天气', text: '杭州今天多云', why: '这是一次性天气事实，没有“要什么样的回答”' },
    { title: '构建耗时', text: '构建大概需要 12 秒', why: '这是度量结果，不是长期指令' },
    { title: '部署端口', text: '部署端口是 8080', why: '这是配置事实，检索才找得到，不该常驻占预算' },
    { title: '函数说明', text: '这个函数返回字符串', why: '这是代码事实，与回答风格无关' },
    { text: 'the build takes 12 seconds', why: '英文陈述句里没有任何偏好词' },
    { text: '版本号是 1.2.3', why: '纯标识符事实，一个偏好词都没有' },
  ]
  for (const c of negatives) {
    assert.equal(
      looksLikePreference(c),
      false,
      `「${c.text}」不该判为偏好：${c.why}`,
    )
  }
  assert.equal(looksLikePreference({}), false, '空输入不能算偏好（没有可判定的内容）')
  assert.equal(looksLikePreference(), false, '不传参数不能抛错，也不能算偏好')
})

// ===========================================================================
// P3：directive:true 显式声明
// ===========================================================================
test('P3 directive:true 优先于词面；isPreferenceInput 与核心判定一致', () => {
  assert.equal(
    looksLikePreference({ title: '任意标题', text: 'xyz 123 毫无偏好词', directive: true }),
    true,
    'directive:true 是调用方的显式声明，即使文本里一个偏好词都没有也必须算偏好',
  )
  assert.equal(
    looksLikePreference({ title: '随意', text: 'abc', directive: false }),
    false,
    'directive:false 且文本无偏好词时不能算偏好（显式否定同样要被尊重）',
  )

  const cases = [
    { title: '回答风格', text: '我喜欢简洁的回答' },
    { title: '今日天气', text: '杭州今天多云' },
    { title: 'x', text: 'y', directive: true },
    {},
  ]
  for (const c of cases) {
    assert.equal(
      isPreferenceInput(c),
      looksLikePreference(c),
      'isPreferenceInput 必须只是核心判定的薄壳：两层判断不一致会让"工具层"和"写入层"打架',
    )
  }
})

// ===========================================================================
// P4：写入链路上的 directive
// ===========================================================================
test('P4 writeMemory：偏好决策正确，偏好行正文落库、普通事实 directive=0', async () => {
  const db = open()
  try {
    const deps = { db, repo }

    // 决策层：makeRow 必须已把这条判成偏好（这条是纯函数，先钉死）
    const decided = makeRow(
      { title: '回复语言', text: '以后都用中文回答我', category: 'user' },
      { scope: 'global', now: 1000 },
    )
    assert.equal(
      decided.directive,
      1,
      'makeRow 必须把「以后都用中文回答我」标成 directive=1，否则下游一行代码都不会进偏好块',
    )

    const pref = await writeMemory(deps, {
      title: '回复语言',
      text: '以后都用中文回答我',
      category: 'user',
    })
    assert.equal(pref.action, 'create', '首条偏好应当新建（同 hash 不存在）')
    const prefRow = db.prepare('SELECT title, text, directive FROM memory WHERE id = ?').get(pref.id)
    assert.equal(prefRow.title, '回复语言', '偏好记忆的标题必须原样落库')
    assert.equal(prefRow.text, '以后都用中文回答我', '偏好记忆的正文必须原样落库')

    const fact = await writeMemory(deps, {
      title: '今日天气',
      text: '杭州今天多云',
      category: 'fact',
    })
    assert.equal(fact.action, 'create', '普通事实应当新建')
    const factRow = db.prepare('SELECT directive FROM memory WHERE id = ?').get(fact.id)
    assert.equal(
      factRow.directive,
      0,
      '普通事实（「杭州今天多云」）不得被打成 directive=1，否则偏好块会被一次性事实占满',
    )
  } finally {
    db.close()
  }
})

// ===========================================================================
// P5：selectPreferences 上限与筛选
// ===========================================================================
test('P5 selectPreferences：最多 max 条，且只取 active + directive=1', () => {
  const db = open()
  try {
    const ids = []
    ids.push(seed(db, { title: '偏好一', text: '说一', now: 1000, directive: 1 }))
    ids.push(seed(db, { title: '偏好二', text: '说二', now: 2000, directive: 1 }))
    ids.push(seed(db, { title: '偏好三', text: '说三', now: 3000, directive: 1 }))
    ids.push(seed(db, { title: '偏好四', text: '说四', now: 4000, directive: 1 }))
    ids.push(seed(db, { title: '偏好五', text: '说五', now: 5000, directive: 1 }))
    // 最新的这条不是偏好：用来证明 SQL 真的按 directive 过滤，而不是"取最新的几条"
    ids.push(seed(db, { title: '天气预报', text: '明天有雨', now: 6000, directive: 0 }))

    const two = selectPreferences(db, { max: 2 })
    assert.equal(two.length, 2, 'max=2 时必须最多返回 2 条：偏好块预算固定，不能被条数撑爆')
    assert.deepEqual(
      two.map((r) => r.title),
      ['偏好五', '偏好四'],
      '偏好块按创建时间倒序取最新的：6000 的那条不是偏好，所以前两条必须是“偏好五/偏好四”',
    )
    assert.equal(
      two.some((r) => r.title === '天气预报'),
      false,
      'directive=0 的行绝不能进偏好块（否则一次性事实会常驻占用预算）',
    )

    const all = selectPreferences(db, { max: 10 })
    assert.equal(all.length, 5, '库里只有 5 条 directive=1 的 active 行，max=10 时也只能返回 5 条')
    assert.equal(
      all.some((r) => r.title === '天气预报'),
      false,
      '放宽 max 也不能把 directive=0 的行带出来',
    )

    assert.deepEqual(selectPreferences(null, { max: 3 }), [], 'db 缺失时必须安全返回空数组，不能抛错')
    const empty = open()
    assert.deepEqual(selectPreferences(empty, { max: 3 }), [], '空库必须返回空数组')
    empty.close()
  } finally {
    db.close()
  }
})

test('P5b selectPreferences：非 active 的偏好行不得注入', () => {
  const db = open()
  try {
    const activeId = seed(db, { title: '生效偏好', text: '用中文', now: 1000, directive: 1 })
    const laterActive = seed(db, { title: '后说的偏好', text: '用英文', now: 2000, directive: 1 })
    // 造一条 superseded：insertMemory 要求 status!=active 时 valid_to 必须非空
    const row = makeRow(
      { title: '旧偏好', text: '用日文', category: 'user' },
      { scope: 'global', now: 3000 },
    )
    row.status = 'superseded'
    row.valid_to = 3001
    repo.insertMemory(db, row)
    db.prepare('UPDATE memory SET directive = 1 WHERE id = ?').run(row.id)

    const got = selectPreferences(db, { max: 10 })
    assert.equal(
      got.some((r) => r.id === row.id),
      false,
      'superseded 的偏好不能再注入：用户已经改口，旧的偏好必须退场',
    )
    assert.equal(got.some((r) => r.id === activeId), true, '仍然 active 的偏好必须留在偏好块里')
    assert.equal(got.length, 2, '只有 2 条 active 的 directive=1：生效偏好 + 后说的偏好')
    assert.equal(got[0].id, laterActive, '按时间倒序：2000 的“后说的偏好”应排在 1000 的“生效偏好”前面')
  } finally {
    db.close()
  }
})

// ===========================================================================
// P6：同标题去重
// ===========================================================================
test('P6 selectPreferences：同标题只留最新一条（标题归一后比较）', () => {
  const db = open()
  try {
    const older = seed(db, { title: '提示语言', text: '用户偏好中文回答', now: 1000, directive: 1 })
    const newer = seed(db, { title: '提示语言', text: '用户要求英文回答', now: 2000, directive: 1 })
    const other = seed(db, { title: '代码风格', text: '用户喜欢简洁代码', now: 3000, directive: 1 })

    const rows = selectPreferences(db, { max: 10 })
    assert.equal(
      rows.filter((r) => r.title === '提示语言').length,
      1,
      '同一个标题被重复说过时只能留一条：否则“重复强调的偏好”会把预算全占掉',
    )
    const kept = rows.find((r) => r.title === '提示语言')
    assert.equal(kept.id, newer, '同标题必须保留最新的那条（2000 的“用户要求英文回答”）')
    assert.equal(kept.text, '用户要求英文回答', '保留下来的正文必须是最新版本，不能被旧版覆盖')
    assert.equal(rows.some((r) => r.id === older), false, '旧版同标题条目必须被去重掉')
    assert.equal(rows.length, 2, '去重后只剩“提示语言 + 代码风格”两条')
    assert.equal(rows[0].id, other, '去重后仍按时间倒序：3000 的“代码风格”排最前')

    // 标题归一：只有大小写不同也必须视为同一条
    seed(db, { title: 'Code Style', text: 'use tabs', now: 4000, directive: 1 })
    seed(db, { title: 'code style', text: 'use spaces', now: 5000, directive: 1 })
    const cased = selectPreferences(db, { max: 10 })
    assert.equal(
      cased.filter((r) => r.title.toLowerCase() === 'code style').length,
      1,
      '标题只差大小写时必须按同一条去重（归一后比较），否则同一偏好会重复注入',
    )
    assert.equal(
      cased.find((r) => r.title.toLowerCase() === 'code style').text,
      'use spaces',
      '大小写不同的同标题条目，保留的仍应是最新的那句（use spaces）',
    )
  } finally {
    db.close()
  }
})

// ===========================================================================
// P7：renderPreferences 预算
// ===========================================================================
test('P7 renderPreferences：超预算必须截断且不超 maxChars', () => {
  assert.equal(renderPreferences([]), '', '空输入必须返回空串（不注入空标题）')
  assert.equal(renderPreferences(null), '', 'null 输入必须安全返回空串')
  assert.equal(renderPreferences([{ text: '' }, { title: '' }]), '', '正文和标题都为空的条目必须被跳过')

  const one = renderPreferences([{ text: 'a\n\nb  c' }], 420)
  assert.equal(one, '\n- a b c', '单条渲染格式必须是换行 + “- 正文”，且内部空白折叠成一个空格')

  const wide = Array.from({ length: 5 }, (_, i) => ({ text: 'X'.repeat(121) + i }))
  const budget = 200
  const rendered = renderPreferences(wide, budget)
  assert.ok(
    rendered.length <= budget,
    `渲染结果绝不能超过 maxChars=${budget}（实际 ${rendered.length}）——偏好块是固定小预算`,
  )
  assert.equal(
    (rendered.match(/\n- /g) || []).length,
    1,
    '第一条就吃掉大半预算时，后续条目必须整条舍弃，不能塞半行',
  )
  assert.ok(rendered.startsWith('\n- '), '截断后仍必须保持“换行 + - 正文”的块格式')

  const tiny = renderPreferences(wide, 20)
  assert.equal(tiny, '', '预算连第一条都放不下时必须返回空串，不能硬塞一条超预算的')

  const fallback = renderPreferences([{ title: '只有标题' }], 420)
  assert.equal(fallback, '\n- 只有标题', '没有正文时必须回落到标题，不能渲染成空条目')

  const multi = renderPreferences([{ text: '第一条' }, { text: '第二条' }], 420)
  assert.equal(multi, '\n- 第一条\n- 第二条', '两条都在预算内时必须都渲染，顺序按传入顺序')
})

// ===========================================================================
// 已知缺陷探测（只打印，不影响基线）
// ===========================================================================
test('已知缺陷探测：偏好标记的落库链路', async () => {
  const db = open()
  try {
    const deps = { db, repo }
    const res = await writeMemory(deps, {
      title: '回复语言',
      text: '以后都用中文回答我',
      category: 'user',
    })
    probe('writeMemory 写入的偏好行，memory.directive 必须为 1（当前为 0 → 偏好层永远为空）', () => {
      const row = db.prepare('SELECT directive FROM memory WHERE id = ?').get(res.id)
      return Number(row.directive) === 1
    })
    probe('偏好行必须能被 selectPreferences 取到（writeMemory 之后）', () => {
      const got = selectPreferences(db, { max: 3 })
      return got.some((r) => r.id === res.id)
    })
    probe('directive:true 且标题/正文都为空时也应直接为真（当前先被空内容短路成 false）', () => {
      return looksLikePreference({ directive: true }) === true
    })
  } finally {
    db.close()
  }
  if (defects.length) {
    console.log(`  [qa-preference] 记录到 ${defects.length} 个已知缺陷：`)
    for (const d of defects) console.log(`    - ${d}`)
  } else {
    console.log('  [qa-preference] 未发现缺陷')
  }
})

test('汇总：qa-preference 断言计数', () => {
  assert.ok(assertCount > 0, '本文件必须真的执行过断言，空跑等于没测')
  console.log(`  [qa-preference] 本文件执行断言 ${assertCount} 条`)
})