// observation 抽取的确定性部件（不调 LLM）
import assert from 'node:assert/strict'
import {
  OBSERVATION_PROMPT,
  buildObservationInput,
  parseObservations,
  embedTextOf,
  observationRows,
} from '../lib/lifecycle/observe.js'

// --- 1. 输入格式与 LoCoMo 官方一致 ---
{
  const input = buildObservationInput({
    when: '1:56 pm on 8 May, 2023',
    turns: [
      { diaId: 'D1:1', speaker: 'Caroline', text: 'I went to a support group' },
      { diaId: 'D1:2', speaker: 'Melanie', text: 'That is great' },
    ],
  })
  assert.ok(input.startsWith('CONVERSATION: 1:56 pm on 8 May, 2023'), '首行必须是会话日期')
  assert.ok(input.includes('[D1:1] Caroline said, "I went to a support group"'), '每轮要带 dia_id 与说话人')
  assert.equal(input.split('\n').length, 3, '一行日期 + 两行对话')

  // 引号必须转义，否则拼出的 JSON 会坏
  const q = buildObservationInput({ when: '', turns: [{ diaId: 'D1:1', speaker: 'A', text: 'he said "hi"' }] })
  assert.ok(q.includes('\\"hi\\"'), '正文里的双引号必须转义')

  // 空输入返回空串（上层据此跳过调用）
  assert.equal(buildObservationInput({ turns: [] }), '')
  assert.equal(buildObservationInput({}), '')
}

// --- 2. 解析：围栏 / 废话 / 脏数据都要容忍 ---
{
  const raw = '```json\n{"Caroline": [["attended a support group", "D1:3"], ["plans to continue her education", "D1:9"]], "Melanie": [["painted a sunrise", "D1:14"]]}\n```'
  const items = parseObservations(raw)
  assert.equal(items.length, 3)
  assert.deepEqual(items[0], {
    speaker: 'Caroline', fact: 'attended a support group', dia: 'D1:3',
    diaCount: 1,   // 单来源也带计数，便于统计"多来源占比"
  })

  // 前后有废话
  assert.equal(parseObservations('Sure! Here it is:\n{"A": [["x", "D1:1"]]}\nHope that helps').length, 1)

  // 脏数据要丢，不能抛
  const dirty = '{"A": [["ok", "D1:1"], ["", "D1:2"], "notarray", ["only-one"], [123, "D1:3"]], "B": "nope"}'
  const kept = parseObservations(dirty)
  assert.equal(kept.length, 1, '空串/非数组/长度不足/非字符串都必须丢弃')
  assert.equal(kept[0].fact, 'ok')

  // 完全无法解析 → 空数组，不抛
  assert.deepEqual(parseObservations('no json here'), [])
  assert.deepEqual(parseObservations(null), [])
}

// --- 3. 日期只进 embedding，不进正文 ---
{
  assert.equal(embedTextOf('painted a sunrise', '1:56 pm on 8 May, 2023'), '1:56 pm on 8 May, 2023. painted a sunrise')
  assert.equal(embedTextOf('painted a sunrise', ''), 'painted a sunrise')

  const rows = observationRows(
    [{ speaker: 'Caroline', fact: 'attended a support group', dia: 'D1:3' }],
    { when: '8 May, 2023', sessionId: 's1', now: 1700000000000 },
  )
  assert.equal(rows.length, 1)
  assert.equal(rows[0].text, 'attended a support group', '正文不得含日期（否则注入里出现两次）')
  assert.ok(rows[0].embedText.startsWith('8 May, 2023.'), 'embedding 输入必须带日期')
  assert.equal(rows[0].evidenceDia, 'D1:3', '必须保留来源对话轮')
  assert.equal(rows[0].speaker, 'Caroline')
  assert.ok(rows[0].title.startsWith('Caroline: '), '标题带说话人便于注入时识别归属')

  // 缺说话人时给 unknown，不能让 undefined 进注入
  const r2 = observationRows([{ speaker: '', fact: 'x', dia: 'D1:1' }], {})
  assert.equal(r2[0].speaker, 'unknown')
  assert.deepEqual(observationRows([], {}), [])
  assert.deepEqual(observationRows(null, {}), [])
}

// --- 4. prompt 必须保留官方三条约束 ---
{
  assert.ok(/each speaker/i.test(OBSERVATION_PROMPT), '要按说话人分桶')
  assert.ok(/dialogue id/i.test(OBSERVATION_PROMPT), '要标注来源对话轮')
  assert.ok(/JSON/i.test(OBSERVATION_PROMPT), '要声明输出格式')
  assert.ok(/conversation dynamics/i.test(OBSERVATION_PROMPT), '要排除对话动态类空话')
  assert.ok(/15-80 words/i.test(OBSERVATION_PROMPT), '要约束单条粒度（mem0 风格：上下文完整而非原子）')
  assert.ok(/absolute dates/i.test(OBSERVATION_PROMPT), '要求把相对时间转成绝对日期（时序类收益全靠这条）')
}

// --- 多来源聚合：schema 改成数组后，必须能把多个 dia 合并存下来 ---
{
  const reply = '{"Caroline": [["runs 5k every morning and swims on weekends", ["D1:2","D1:4"]], ["has a dog", ["D2:1"]]]}'
  const items = parseObservations(reply)
  assert.equal(items.length, 2)
  const merged = items.find((x) => x.fact.includes('swims'))
  assert.equal(merged.dia, 'D1:2,D1:4', `多来源应逗号分隔存下，实际 ${merged.dia}`)
  assert.equal(merged.diaCount, 2, '必须记录来源数')
  assert.equal(items.find((x) => x.fact.includes('dog')).diaCount, 1)

  // 落库时来源数要透传（评分加权与诊断都依赖它）
  const rows = observationRows(items, { when: '2023-05-08' })
  assert.equal(rows.find((r) => r.text.includes('swims')).diaCount, 2, '行里必须带上来源数')
}

console.log('observe.test OK')