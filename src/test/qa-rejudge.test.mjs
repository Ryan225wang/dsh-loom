// dsh-loom QA：读时重判（read-time re-judgment）独立回归。
//
//   node --experimental-sqlite test/qa-rejudge.test.mjs
//
// 覆盖：
//   A1 批量判定请求只用 id=cN 引用候选，绝不出现位置引用（位置引用会削弱区分度）
//   A2 解析器能吃下纯 JSON / ```json 围栏 / 前后带废话的 JSON
//   A3 非法或缺失条目一律降级为 null，绝不抛错（判分不能把检索拖垮）
//   A4 并分 final = base + 0.45·needed − 0.35·superseded，并 clamp 到 [0,1]
//   A5 判不到的条目得分必须一字不动（调用失败不能反而改动排序）
//   A6 空输入不抛错
//
// 纪律：期望值按需求手算写死；权重与上限**不从 lib/core.js 的 K import**，
//       否则就是"用实现验证实现"（K.REJUDGE_W_NEEDED 改了测试还绿）。

import nodeAssert from 'node:assert/strict'
import { test } from 'node:test'

import { buildJudgePrompt, parseJudgeResponse, applyJudgements } from '../lib/retrieve/rejudge.js'

// ---- 需求文档给定的契约，手写在测试里 ----
const W_NEEDED = 0.45
const W_SUPERSEDED = 0.35
const JUDGE_MAX = 12
const ITEM_CHARS = 300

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

/** 浮点断言：期望值手算，只容 1e-9 的二进制表示误差。 */
function near(actual, expected, msg) {
  assert.ok(
    typeof actual === 'number' && Math.abs(actual - expected) < 1e-9,
    `${msg}（手算期望 ${expected}，实际 ${actual}）`,
  )
}

// ===========================================================================
// A1：候选一律用 id=cN 引用
// ===========================================================================
test('A1 buildJudgePrompt：每个候选都以 id=cN 出现，且无任何位置引用', () => {
  const candidates = [
    { text: '部署端口是 8080' },
    { title: '旧端口记录' }, // 只有 title 时必须回落到 title，不能渲染成空条目
    { text: '  多   空格   文本 ' },
  ]
  const req = buildJudgePrompt('部署端口现在是多少', candidates)

  assert.equal(req.count, 3, '三个候选就应判三条：count 必须等于实际送进判定的条数')
  assert.deepEqual(req.ids, ['c0', 'c1', 'c2'], 'id 必须是从 c0 起的连续序号，解析阶段靠它回填')
  assert.equal(typeof req.system, 'string', 'system 必须是字符串')
  assert.ok(req.system.length > 0, 'system 不能为空，否则模型没有判定协议可用')
  assert.equal(typeof req.user, 'string', 'user 必须是字符串')

  for (let i = 0; i < candidates.length; i += 1) {
    assert.ok(
      req.user.includes(`id=c${i}:`),
      `第 ${i} 个候选必须以 id=c${i}: 的显式 id 形式出现在 user 文本里`,
    )
  }
  assert.ok(req.user.includes('部署端口是 8080'), '候选正文必须原样进入 user 文本，模型才判得到内容')
  assert.ok(req.user.includes('旧端口记录'), '没有 text 的候选必须回落到 title，不能是空条目')
  assert.ok(
    req.user.includes('多 空格 文本'),
    '正文里的连续空白必须折叠成单个空格，避免把 token 浪费在排版上',
  )
  assert.equal(req.user.includes('多   空格'), false, '折叠后不得残留原来的多空格片段')

  // 位置引用：candidates[0] / item 1 / 第 1 条 / #1 都是明确禁止的形态。
  const POSITIONAL = /(candidates?\s*\[|\bitems?\s*#?\s*\d|第\s*\d+\s*[条个]|#\s*\d+|\[\s*\d+\s*\])/i
  assert.equal(
    POSITIONAL.test(req.user),
    false,
    '候选必须只用 id=cN 引用：位置引用（candidates[0]/第 1 条/#1）会显著削弱判定区分度',
  )

  // 条目行数必须与 count 一致（多一条会让模型判到不存在的候选）
  const itemLines = req.user.split('\n').filter((line) => line.startsWith('- id='))
  assert.equal(itemLines.length, 3, 'user 里的条目行数必须等于 count，不能虚增也不能漏项')
  for (const line of itemLines) {
    assert.match(line, /^- id=c\d+: /, '每条条目行的格式必须是 `- id=cN: 正文`')
  }
})

test('A1b buildJudgePrompt：max / itemChars / 默认上限与默认截断长度', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ text: `候选正文-${i}` }))

  const capped = buildJudgePrompt('q', many, { max: 2 })
  assert.equal(capped.count, 2, 'opts.max=2 时必须只判 2 条（成本纪律：一次调用不无限扩）')
  assert.deepEqual(capped.ids, ['c0', 'c1'], 'max 截断后 id 仍从 c0 连续编号')
  assert.equal(capped.user.includes('候选正文-2'), false, '超过 opts.max 的候选不得出现在提示里')

  const byDefault = buildJudgePrompt('q', many)
  assert.equal(byDefault.count, JUDGE_MAX, '默认上限是 12 条：超过 12 个候选时默认只判前 12 个')
  assert.equal(byDefault.user.includes('id=c11:'), true, '默认上限应包含第 12 个候选（c0..c11）')
  assert.equal(byDefault.user.includes('id=c12:'), false, '默认上限必须挡住第 13 个候选（c12）')

  const long = 'A'.repeat(80) + 'TAIL-MUST-BE-CUT'
  const short = buildJudgePrompt('q', [{ text: long }], { itemChars: 8 })
  assert.ok(short.user.includes('id=c0: AAAAAAAA'), 'itemChars=8 时必须保留前 8 个字符')
  assert.equal(short.user.includes('AAAAAAAAA'), false, 'itemChars=8 时第 9 个字符起必须被截掉')
  assert.equal(short.user.includes('TAIL-MUST-BE-CUT'), false, '尾部必须整段截掉，不能只截一部分')

  const defaultChars = buildJudgePrompt('q', [{ text: `${'B'.repeat(ITEM_CHARS)}TAIL-ALSO-CUT` }])
  assert.ok(
    defaultChars.user.includes(`id=c0: ${'B'.repeat(ITEM_CHARS)}`),
    '不传 itemChars 时默认保留前 300 字符',
  )
  assert.equal(defaultChars.user.includes('TAIL-ALSO-CUT'), false, '默认 300 字符之后的正文必须被截掉')

  const empty = buildJudgePrompt('没有候选', [])
  assert.equal(empty.count, 0, '空候选时 count 必须是 0（不能凭空判一条）')
  assert.deepEqual(empty.ids, [], '空候选时 ids 必须是空数组')
  assert.equal(empty.user.includes('- id='), false, '空候选时 user 里不得出现任何条目行')
})

// ===========================================================================
// A2：解析三种常见返回形态
// ===========================================================================
test('A2 parseJudgeResponse：纯 JSON / ```json 围栏 / 前后带废话都能解析', () => {
  const pure = '{"c0":{"n":1,"s":0},"c1":{"n":0,"s":1}}'
  const a = parseJudgeResponse(pure, 2)
  assert.equal(a.length, 2, '返回数组长度必须等于 count，调用方可按位置回填')
  assert.deepEqual(a[0], { needed: 1, superseded: 0 }, '纯 JSON：c0 应解析为 needed=1、superseded=0')
  assert.deepEqual(a[1], { needed: 0, superseded: 1 }, '纯 JSON：c1 应解析为 needed=0、superseded=1')

  const fenced = '```json\n{"c0":{"n":0.8,"s":0.2},"c1":{"n":0.3,"s":0.7}}\n```'
  const b = parseJudgeResponse(fenced, 2)
  assert.deepEqual(b[0], { needed: 0.8, superseded: 0.2 }, '```json 围栏：c0 的数值必须原样解析出来')
  assert.deepEqual(b[1], { needed: 0.3, superseded: 0.7 }, '```json 围栏：c1 的数值必须原样解析出来')

  const plainFence = '```\n{"c0":{"n":0.25,"s":0.75}}\n```'
  const c = parseJudgeResponse(plainFence, 1)
  assert.deepEqual(c[0], { needed: 0.25, superseded: 0.75 }, '不带 json 标记的 ``` 围栏也必须能解析')

  const chatty =
    'Sure! Here is the JSON you asked for: {"c0":{"n":0.5,"s":0.5}} Hope that helps.'
  const d = parseJudgeResponse(chatty, 1)
  assert.deepEqual(d[0], { needed: 0.5, superseded: 0.5 }, '前后带自然语言废话时仍必须捞出中间的 JSON')

  const multiline = '结果如下：\n{\n  "c0": {"n": 1, "s": 0}\n}\n以上。'
  const e = parseJudgeResponse(multiline, 1)
  assert.deepEqual(e[0], { needed: 1, superseded: 0 }, '带换行与缩进的 JSON 也必须能解析')

  // 字符串数字应被 Number() 吃下（模型经常把概率写成 "1"）
  const strNum = '{"c0":{"n":"1","s":"0"}}'
  const f = parseJudgeResponse(strNum, 1)
  assert.deepEqual(f[0], { needed: 1, superseded: 0 }, '概率写成字符串 "1"/"0" 时也要转成数字')
})

// ===========================================================================
// A3：非法 / 缺失条目 → null，不抛错
// ===========================================================================
test('A3 parseJudgeResponse：非法条目降级为 null 且不抛错', () => {
  const badValue = '{"c0":{"n":"abc","s":2}}'
  const a = parseJudgeResponse(badValue, 1)
  assert.equal(a.length, 1, '即使数值非法，也必须返回长度 count 的数组')
  assert.deepEqual(
    a[0],
    { needed: null, superseded: 1 },
    'n 不是数字 → needed 记 null（判不到）；s=2 越界 → 夹到 1',
  )

  const missing = '{"c1":{"n":0.4}}'
  const b = parseJudgeResponse(missing, 2)
  assert.equal(b[0], null, '模型漏判的条目必须是 null，不能伪造一个默认判定')
  assert.deepEqual(b[1], { needed: 0.4, superseded: null }, '只给 n 的条目：superseded 必须是 null')

  const nonObject = '{"c0":"oops"}'
  const c = parseJudgeResponse(nonObject, 1)
  assert.equal(c[0], null, '条目不是对象时必须是 null，不能把字符串当判定结果')

  const negative = '{"c0":{"n":-1,"s":5}}'
  const d = parseJudgeResponse(negative, 1)
  assert.deepEqual(d[0], { needed: 0, superseded: 1 }, '概率越界必须夹到 [0,1]：-1 → 0，5 → 1')

  assert.doesNotThrow(() => parseJudgeResponse('totally not json', 3), '解析失败绝不能抛错')
  const e = parseJudgeResponse('totally not json', 3)
  assert.deepEqual(e, [null, null, null], '整体解析失败时每一项都必须是 null')

  assert.doesNotThrow(() => parseJudgeResponse('', 2), '空字符串不能抛错')
  assert.deepEqual(parseJudgeResponse('', 2), [null, null], '空字符串 → 全 null')

  assert.doesNotThrow(() => parseJudgeResponse(null, 2), 'null 返回不能抛错')
  assert.deepEqual(parseJudgeResponse(null, 2), [null, null], 'null 返回 → 全 null')

  assert.doesNotThrow(() => parseJudgeResponse('{"c0":{"n":1,"s":0}}', 0), 'count=0 不能抛错')
  assert.deepEqual(parseJudgeResponse('{"c0":{"n":1,"s":0}}', 0), [], 'count=0 时返回空数组')
})

// ===========================================================================
// A4：并分公式与 clamp
// ===========================================================================
test('A4 applyJudgements：final = base + 0.45·needed − 0.35·superseded，并 clamp 到 [0,1]', () => {
  // 0.5 + 0.45×1 − 0.35×0 = 0.95
  const up = applyJudgements([{ id: 'a', score: 0.5 }], [{ needed: 1, superseded: 0 }])
  near(up[0].score, 0.95, 'base=0.5、needed=1、superseded=0 → 0.5+0.45 = 0.95')
  assert.deepEqual(up[0].rejudged, { needed: 1, superseded: 0 }, '并分结果必须把判定原样带回，供上层审计')

  // 0.5 + 0.45×0 − 0.35×1 = 0.15
  const down = applyJudgements([{ id: 'b', score: 0.5 }], [{ needed: 0, superseded: 1 }])
  near(down[0].score, 0.15, 'base=0.5、needed=0、superseded=1 → 0.5−0.35 = 0.15')

  // 0.5 + 0.45×0.5 − 0.35×0.5 = 0.55
  const mid = applyJudgements([{ id: 'c', score: 0.5 }], [{ needed: 0.5, superseded: 0.5 }])
  near(mid[0].score, 0.55, 'base=0.5、needed=0.5、superseded=0.5 → 0.5+0.225−0.175 = 0.55')

  // clamp 上限：0.9 + 0.45 = 1.35 → 1
  const hi = applyJudgements([{ id: 'd', score: 0.9 }], [{ needed: 1, superseded: 0 }])
  assert.equal(hi[0].score, 1, 'base=0.9、needed=1 时 1.35 必须夹到 1，不能溢出 1')

  // clamp 下限：0.1 − 0.35 = −0.25 → 0
  const lo = applyJudgements([{ id: 'e', score: 0.1 }], [{ needed: 0, superseded: 1 }])
  assert.equal(lo[0].score, 0, 'base=0.1、superseded=1 时 −0.25 必须夹到 0，不能出现负分')

  // 单边判定：另一侧为 null 时按 0 处理
  const onlyNeeded = applyJudgements([{ id: 'f', score: 0.5 }], [{ needed: 1, superseded: null }])
  near(onlyNeeded[0].score, 0.95, 'superseded 为 null 时按 0 处理 → 0.5+0.45 = 0.95')
  const onlySuperseded = applyJudgements([{ id: 'g', score: 0.5 }], [{ needed: null, superseded: 1 }])
  near(onlySuperseded[0].score, 0.15, 'needed 为 null 时按 0 处理 → 0.5−0.35 = 0.15')

  // 必须是新数组、且不改原对象（否则会污染调用方缓存/排序基线）
  const input = [{ id: 'h', score: 0.5 }]
  const out = applyJudgements(input, [{ needed: 1, superseded: 0 }])
  assert.notEqual(out, input, 'applyJudgements 必须返回新数组，不能原地改调用方的候选列表')
  assert.equal(input[0].score, 0.5, '原始候选对象不得被改写（score 必须还是 0.5）')
  assert.equal(out[0].id, 'h', '并分后必须保留候选原有字段（id 不能丢）')
})

// ===========================================================================
// A5：null 判定 → 得分不变
// ===========================================================================
test('A5 applyJudgements：判不到的候选项得分必须一字不动', () => {
  const out = applyJudgements(
    [{ id: 'a', score: 0.5 }, { id: 'b', score: 0.7 }],
    [null, { needed: 1, superseded: 0 }],
  )
  assert.equal(out[0].score, 0.5, '判定为 null 时得分必须原样保留：判分失败不能反而改动排序')
  assert.equal(out[0].rejudged, null, '判定为 null 的条目必须带 rejudged=null，明确标出"没判到"')
  near(out[1].score, 1, 'b 的判定有效：0.7+0.45=1.15 → 夹到 1')

  // 判定数组比候选短：多出来的候选同样原样保留
  const short = applyJudgements(
    [{ id: 'a', score: 0.2 }, { id: 'b', score: 0.9 }],
    [{ needed: 1, superseded: 0 }],
  )
  assert.equal(short[1].score, 0.9, '判定条数不足时，未覆盖的候选得分必须保持原值')
  assert.equal(short[1].rejudged, null, '未覆盖的候选必须标 rejudged=null')

  // 判定为空数组：整批原样返回（此时"一个都没判到"，得分必须与原值一致）
  const none = applyJudgements([{ id: 'a', score: 0.42 }], [])
  assert.equal(none[0].score, 0.42, '没有任何判定时，得分必须与原值一致')
  assert.equal(none[0].id, 'a', '整批没判时也必须原样带回候选（id 不能丢）')
  assert.doesNotThrow(() => applyJudgements([{ id: 'a', score: 0.42 }], []), '空判定数组不能抛错')
})

// ===========================================================================
// A6：空输入不抛错
// ===========================================================================
test('A6 applyJudgements：空输入不抛错', () => {
  assert.doesNotThrow(() => applyJudgements([], []), '空候选 + 空判定不能抛错')
  assert.deepEqual(applyJudgements([], []), [], '空候选必须返回空数组')
  assert.doesNotThrow(
    () => applyJudgements([], [{ needed: 1, superseded: 0 }]),
    '空候选但给了判定也不能抛错（长度对不上是常态）',
  )
  assert.deepEqual(applyJudgements([], [{ needed: 1, superseded: 0 }]), [], '空候选时任何判定都不该凭空造出候选')
  assert.doesNotThrow(() => applyJudgements(null, []), '候选为 null 也不能抛错')
  assert.deepEqual(applyJudgements(null, []), [], '候选为 null 时退化为空数组')
})

test('汇总：qa-rejudge 断言计数', () => {
  assert.ok(assertCount > 0, '本文件必须真的执行过断言，空跑等于没测')
  console.log(`  [qa-rejudge] 本文件执行断言 ${assertCount} 条`)
})