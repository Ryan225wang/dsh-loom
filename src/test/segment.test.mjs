// 切分规划：一节 = 一次提问 + 它的回答；超限滚到新文件而不是搬老内容。
import assert from 'node:assert/strict'
import { planSessionFiles, renderTurn, sectionTitle, SEGMENT_DEFAULTS } from '../lib/lifecycle/segment.js'

const T0 = Date.UTC(2026, 11, 3, 10, 0, 0)
const turn = (speaker, text, plus = 0) => ({ speaker, text, at: T0 + plus })
const convo = (n, prefix = '问题') => {
  const out = []
  for (let i = 0; i < n; i++) {
    out.push(turn('user', `${prefix}${i}：这条用户提问足够长，用来模拟真实对话。`))
    out.push(turn('assistant', `回答${i}：这是对应的助手回复，也足够长。`))
  }
  return out
}

// --- 1. 空输入 ---
{
  assert.deepEqual(planSessionFiles([]).files, [])
  assert.deepEqual(planSessionFiles(null).files, [])
  // 全是空白正文也视为空
  assert.deepEqual(planSessionFiles([{ speaker: 'user', text: '   ' }]).files, [])
}

// --- 2. 按用户发言切节：一问一答为一节 ---
{
  const { files } = planSessionFiles(convo(3), { sessionId: 'abcdef12' })
  assert.equal(files.length, 1)
  assert.equal(files[0].sections.length, 3, '三次提问应为三节')
  for (const s of files[0].sections) {
    assert.equal(s.turns, 2, '每节应含一问一答')
    assert.ok(s.body.includes('**用户**') && s.body.includes('**AI**'), '正文要标出说话人')
  }
  assert.ok(files[0].relPath.startsWith('sessions/'), '文件必须落在 sessions/ 下')
  assert.ok(files[0].relPath.includes('abcdef12'), '文件名要带会话 id 便于定位')
}

// --- 3. 单节轮数上限：长问答被强制切开 ---
{
  const long = []
  long.push(turn('user', '这是一个很长的问题。'))
  for (let i = 0; i < 20; i++) long.push(turn('assistant', `第 ${i} 段回答。`))
  const { files } = planSessionFiles(long, { maxTurnsPerSection: 6 })
  assert.ok(files[0].sections.length > 1, '超过单节轮数上限必须切节')
  for (const s of files[0].sections) assert.ok(s.turns <= 6, `每节不得超过 6 轮，实际 ${s.turns}`)
}

// --- 4. 文件滚动：不搬老内容，只开新文件 ---
{
  const { files } = planSessionFiles(convo(40), { sessionId: 'abcdef12', maxSectionsPerFile: 5 })
  assert.ok(files.length > 1, '超过每文件节数上限必须开新文件')
  assert.equal(files[0].sections.length, 5)
  assert.ok(files[0].relPath.endsWith('abcdef12.md'), '第一个文件不带序号')
  assert.ok(files[1].relPath.includes('abcdef12-2.md'), '第二个文件带 -2')
  assert.ok(files[2].relPath.includes('abcdef12-3.md'), '第三个文件带 -3')
  // 行号上限也要能触发滚动
  const byLines = planSessionFiles(convo(40), { sessionId: 'abcdef12', maxLinesPerFile: 60 })
  assert.ok(byLines.files.length > 1, '行数上限同样要触发滚动')
}

// --- 5. 跨天：新一天的文件名带自己的日期 ---
{
  const day1 = [turn('user', '第一天的问题。'), turn('assistant', '第一天的回答。')]
  const day2 = [
    { speaker: 'user', text: '第二天的问题。', at: T0 + 86400000 },
    { speaker: 'assistant', text: '第二天的回答。', at: T0 + 86400000 },
  ]
  const { files } = planSessionFiles([...day1, ...day2], { sessionId: 'sid00001', maxSectionsPerFile: 1 })
  assert.equal(files.length, 2)
  assert.notEqual(files[0].day, files[1].day, '跨天必须换文件（文件名带日期）')
  assert.ok(files[1].relPath.includes(files[1].day))
}

// --- 6. 渲染与标题 ---
{
  assert.equal(renderTurn({ speaker: 'user', text: '你好' }), '**用户**：你好')
  assert.equal(renderTurn({ speaker: 'assistant', text: '你好' }), '**AI**：你好')
  assert.equal(renderTurn({ speaker: 'user', text: 'a\r\nb' }), '**用户**：a\nb')
  assert.equal(sectionTitle([{ speaker: 'user', text: '第一句。第二句。' }]), '第一句。')
  assert.equal(sectionTitle([{ speaker: 'assistant', text: '只有回答。' }]), '只有回答。')
  assert.equal(sectionTitle([]), '(空)')
}

// --- 7. 会话 id 清洗：路径里不能出现怪字符 ---
{
  const { files } = planSessionFiles(convo(1), { sessionId: '../../etc/passwd' })
  assert.ok(!files[0].relPath.includes('..'), '会话 id 必须被清洗，不能带 ..')
  assert.ok(!files[0].relPath.includes('/etc'), '不能带路径分隔符内容')
}

// --- 8. DSH 的 session-<uuid> 前缀不能把前 8 位吃成 "session-"（2026-12-20 真机 bug）---
{
  const a = planSessionFiles(convo(1), { sessionId: 'session-41271f77-e4ab-4389-bdab-15ae1142487b' })
  const b = planSessionFiles(convo(1), { sessionId: 'session-71ee2cf0-5fb0-4452-89c7-3be4c71673ea' })
  const ra = a.files[0].relPath
  const rb = b.files[0].relPath
  assert.ok(ra.includes('41271f77'), '应取到 uuid 前 8 位，而不是 session-: ' + ra)
  assert.ok(rb.includes('71ee2cf0'), '另一个会话应取到自己的 uuid: ' + rb)
  assert.notEqual(ra, rb, '同一天两个 session- 前缀的会话绝不能共用同一个文件')
  assert.ok(!ra.includes('-session-.md'), '不应产生 session- 空后缀文件: ' + ra)
}

console.log('segment.test OK')
