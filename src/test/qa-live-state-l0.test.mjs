// dsh-loom QA-LIVE ③：状态机（merge / revive / GC）与 L0 会话文件层
//
//   node --experimental-sqlite test/qa-live-state-l0.test.mjs
//
// 覆盖的真实缺陷：
//   S1 归并（merge）路径算了 score 抬权却没落库（updateMemory 不认 score）
//   S2 归并路径丢弃 directive → 偏好永远进不了【偏好】块
//   S3 归并路径丢弃 value_key → 值历史写进了库，但注入侧永远读不到
//   S4 复活（revived）不复位 stage → 工具说"复活成功"，检索仍然查不到
//   S5 L0：单条消息较长（≈3000 字）时 transcript 窗口永远装不满 4 条 → 整个会话的原文永不落盘
//   S6 L0：窗口滑走后 last_l0_n 游标永久卡死 → 会话后半段的原文再也不会写
//   S9 GC：pickVictims 先取 archived 行、再被 filter 丢掉 → 条数超限时隔离动作空转
//
// 已探测、无缺陷（绿）：
//   S7 同一事件重复投递不会重复计数（尾部去重）
//   S8 非文本块 / 空消息被跳过
//   S10 archived 不计入 maxItems；quarantineCap:0 会强制回收隔离区
//
// 疑似（依赖 pre-step 的 messages 语义，已在用例里标注）：
//   S11 rememberTranscript 只和"尾部一条"比较 → 多消息批会整批重复入 transcript

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-qa-live-state-'))
// 安全闸：DSH_HOME 必须是临时目录，绝不碰线上库 ~/.dsh/memory/loom.db
assert.ok(home.startsWith(os.tmpdir()), `QA 只允许临时目录，实际 ${home}`)
assert.notEqual(path.resolve(home), path.resolve(os.homedir(), '.dsh'), 'QA 不得使用线上 DSH_HOME')
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const repo = await import('../lib/store/repo.js')
const { openDb } = await import('../lib/store/db.js')
const { gc } = await import('../lib/lifecycle/decay.js')
const { selectPreferences } = await import('../lib/lifecycle/preference.js')

const tools = new Map()
const commands = new Map()
const hooks = new Map()
apply(
  {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (commands.set(d.name, d), () => {}) },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { fn() },
    get: () => undefined,
  },
  {
    enabled: true, embedBackend: 'off', autoInject: false,
    observeProvider: '', observeModel: '',
  },
)

const db = openDb(path.join(home, 'memory', 'loom.db'))
const memoryDir = path.join(home, 'memory')
const remember = tools.get('memory_remember').handler
const search = tools.get('memory_search').handler
const cmd = commands.get('memory').handler
const preStep = hooks.get('agent/pre-step')
const sessionEvent = hooks.get('session/event')

const step = (sid, messages = []) =>
  preStep({ agent: { id: sid }, messages, turn: 1, step: 1 }, async () => ({ kind: 'enter', messages }))
const msgEvent = (role, text) => ({
  type: role === 'user' ? 'user/message' : 'assistant/message',
  data: { message: { role, content: [{ type: 'text', text }] } },
})
const sessionChunks = (sid) =>
  Number(db.prepare(
    'SELECT COUNT(*) AS n FROM chunk c JOIN doc d ON d.id = c.doc_id WHERE d.session_id = ?',
  ).get(sid).n)
const cursorOf = (sid) => db.prepare('SELECT * FROM session_cursor WHERE session_id = ?').get(sid)

// ---------------------------------------------------------------------------
// S1-S3：归并路径的字段丢失
// ---------------------------------------------------------------------------

test('S1 归并必须把 score / score_source 的抬权写进库（MERGE_BOOST 不能只算不存）', async () => {
  const a = await remember({ category: 'fact', title: '部署端口', text: '部署端口是 8080，走内网', score: 0.5 })
  const before = repo.getMemory(db, a.id)
  // 近乎逐字相同（只多一个句号）→ classify 判 merge（write.js:120 的 nearDup 分支）
  const b = await remember({ category: 'fact', title: '部署端口', text: '部署端口是 8080，走内网。', score: 0.9 })
  const after = repo.getMemory(db, a.id)
  console.log('    merge 前', { score: before.score, src: before.score_source }, '→ 后', { score: after.score, src: after.score_source })
  assert.equal(b.action, 'merge', `准备阶段：应判 merge，实际 ${b.action}`)
  assert.equal(b.id, a.id, '准备阶段：merge 必须复用原 id')
  // 为什么算缺陷：write.js 在 merge 分支里算好了
  //   patch.score = min(1, base + K.MERGE_BOOST) 与 score_source='merge'（write.js:340-342），
  //   但 repo.updateMemory 只处理 title/text/keywords/importance/confidence/pinned（repo.js:343-474），
  //   未知 patch 键被静默忽略 —— "归并即抬权"这条设计从未生效。
  assert.ok(after.score > before.score, `归并后评分应上升（base+${0.05}），实际 ${before.score} → ${after.score}（抬权被丢弃）`)
  assert.equal(after.score_source, 'merge', `归并后 score_source 应为 'merge'，实际 ${after.score_source}`)
})

test('S2 归并必须保留 directive：显式声明的偏好不能被静默降级', async () => {
  const a = await remember({ category: 'fact', title: '回答风格', text: '回答先给一句话结论，然后再说依据，并给出必要的背景说明和参考链接', score: 0.8 })
  assert.equal(repo.getMemory(db, a.id).directive, 0, '准备阶段：第一条不是偏好')
  const b = await remember({
    category: 'fact', title: '回答风格', text: '回答先给一句话结论，然后再说依据，并给出必要的背景说明和参考链接。', score: 0.9, directive: true,
  })
  const row = repo.getMemory(db, a.id)
  console.log('    merge:', b.action, 'directive =', row.directive, '偏好池 =', selectPreferences(db, { max: 5 }).map((r) => r.title))
  assert.equal(b.action, 'merge', `准备阶段：应判 merge，实际 ${b.action}`)
  // 为什么算缺陷：directive 明确传给写入管道，normalizeInput 也算出了 1（write.js:218），
  // 但 mergePatch（write.js:223-233）没有带 directive，updateMemory 也不认识它。
  // 结果是"用户显式声明的偏好"在归并时被丢弃，偏好块（常驻注入）永远看不到它。
  assert.equal(row.directive, 1, '归并后 directive 必须为 1（实际 0：偏好在归并路径被丢弃）')
  assert.ok(
    selectPreferences(db, { max: 5 }).some((r) => r.id === a.id),
    '偏好池必须包含这条记忆（实际不包含：directive 丢失导致常驻偏好失效）',
  )
})

test('S3 归并必须保留 value_key，否则值历史写了却永远读不到', async () => {
  const a = await remember({ category: 'fact', title: '服务端口', text: '服务端口固定是 8080，只监听内网地址，改动前必须同步运维和网关配置', score: 0.8 })
  const b = await remember({
    category: 'fact', title: '服务端口', text: '服务端口固定是 8080，只监听内网地址，改动前必须同步运维和网关配置。', score: 0.9, valueKey: '部署 · 端口',
  })
  const row = repo.getMemory(db, a.id)
  const values = db.prepare('SELECT key, value FROM value_history').all()
  console.log('    merge:', b.action, 'value_key =', row.value_key, 'value_history =', values.length, '条')
  assert.equal(b.action, 'merge', `准备阶段：应判 merge，实际 ${b.action}`)
  assert.ok(values.length > 0, '准备阶段：归并分支确实写了 value_history（write.js:346-357）')
  // 为什么算缺陷：值历史的注入入口是 historyTextFor(db, row) —— 它读的是 row.value_key。
  // 归并写了 value_history 却没把 key 落到 memory.value_key 上，
  // 于是"同一属性线的时间线"永远不会被渲染，用户以为记下了、实际读不到。
  assert.equal(row.value_key, '部署 · 端口', '归并后 value_key 必须落地（实际 null → 值历史不可见）')
})

// ---------------------------------------------------------------------------
// S4：复活（revived）与 stage
// ---------------------------------------------------------------------------

test('S4 复活必须把 stage 复位，否则"已复活"的记忆仍然检索不到', async () => {
  const a = await remember({ category: 'fact', title: '复活验证', text: '复活验证正文 缓存 设计 zebra', score: 0.9 })
  // 造出"被软删、且 stage 已被 sweepDormant 标成 archived"的真实组合：
  // sweepDormant（lifecycle/events.js:80）只改 stage 不改 status，
  // 之后用户 /memory forget 就得到 status=deleted + stage=archived。
  db.prepare("UPDATE memory SET status='deleted', stage='archived', valid_to=? WHERE id=?").run(Date.now(), a.id)

  const revived = await remember({ category: 'fact', title: '复活验证', text: '复活验证正文 缓存 设计 zebra', score: 0.9 })
  const row = repo.getMemory(db, a.id)
  console.log('    revive:', revived.action, { status: row.status, stage: row.stage })
  assert.equal(revived.action, 'revived', `准备阶段：同 hash 的非 active 行应复活，实际 ${revived.action}`)

  // 为什么算缺陷：write.js:273-281 只调 setStatus(active)（清 valid_to / superseded_by），
  // 没有把 stage 复位成 'active'。而检索侧 retrieve/rank.js:41 会跳过 stage==='archived' 的行，
  // 于是工具返回 "revived"（成功）但这条记忆对所有检索永久不可见 —— 典型的"说谎式成功"。
  // 对照：GC 的 restoreArchived 明确写了 stage='active'（repo.js:250）。
  assert.equal(row.stage, 'active', `复活后 stage 必须回到 active（实际 ${row.stage}：行已 active 但仍被检索层跳过）`)

  const hits = await search('复活验证 zebra')
  assert.ok(hits.some((h) => h.id === a.id), '复活后的记忆必须能被 memory_search 找到（实际找不到）')

  // 附带证据：restore 也不管它（因为它 status 是 active，不在隔离区）
  const restored = await cmd(`restore ${a.id}`)
  assert.match(restored, /不在隔离区/, `准备阶段：restore 应报"不在隔离区"，实际 ${restored}`)
})

// ---------------------------------------------------------------------------
// S5 / S6：L0 会话文件层
// ---------------------------------------------------------------------------

test('S5 L0：较长消息（≈3000 字/条）也必须能落盘，不能因为窗口装不满 4 条就永不写', async () => {
  const sid = 'sess-long-live'
  await step(sid)
  const big = '长'.repeat(3000)
  for (let i = 0; i < 6; i++) sessionEvent({ id: sid }, msgEvent(i % 2 ? 'assistant' : 'user', `长消息${i}-${big}`))
  await step(sid)

  const chunks = sessionChunks(sid)
  console.log('    6 条长消息后 chunk 数 =', chunks, 'cursor =', cursorOf(sid)?.last_l0_n)
  // 为什么算缺陷：rememberTranscript 把 transcript 按 12000 字符截断（index.js:826-829），
  // 单条 3003 字时窗口只能放 3 条，永远到不了 K.CAPTURE_MIN_TURNS=4；
  // 而 L0 的触发条件正是 turns.length >= 4（index.js:1354、955）。
  // 结果：粘贴长日志 / 长代码的会话，原文层（会话扩展 + 检索的原始证据）**一条都不写**，
  // 且 /memory capture 也不会报任何异常（它只报"未配置模型"）。
  assert.ok(chunks > 0, `长消息会话也必须有 chunk 落盘，实际 ${chunks}（整段对话被永久丢弃）`)
})

test('S6 L0：200 条窗口写满后，后来的消息仍必须继续落盘（游标不能永久卡死）', async () => {
  const sid = 'sess-window-live'
  await step(sid)
  for (let i = 0; i < 220; i++) {
    sessionEvent({ id: sid }, msgEvent(i % 2 ? 'assistant' : 'user', `批量消息${i} 缓存 设计 正文`))
  }
  await step(sid)
  const c1 = sessionChunks(sid)
  const cur1 = cursorOf(sid)
  console.log('    220 条后 chunk =', c1, 'last_l0_n =', cur1?.last_l0_n)
  assert.ok(c1 > 0, '准备阶段：窗口写满后应至少落盘过一次')
  assert.ok(Number(cur1?.last_l0_n) >= 200, `准备阶段：游标应推进到 200，实际 ${cur1?.last_l0_n}`)

  for (let i = 0; i < 8; i++) {
    sessionEvent({ id: sid }, msgEvent('user', `溢出后消息${i} 缓存 设计 正文`))
  }
  await step(sid)
  const c2 = sessionChunks(sid)
  console.log('    再 8 条后 chunk =', c2, 'last_l0_n =', cursorOf(sid)?.last_l0_n)
  // 为什么算缺陷：last_l0_n 是"数组绝对下标"，而 transcript 是**滑动窗口**
  // （index.js:829 的 turns.shift()）。窗口长度封顶 200 后，游标停在 200，
  // turns.length - last_l0_n 恒为 0，永远达不到 4 → 该会话后半段原文永久丢失。
  // 同一游标也被 observation 抽取复用（last_capture_n），配了模型后同样会停摆。
  assert.ok(c2 > c1, `写满窗口后新消息仍必须落盘，实际 chunk 数停在 ${c1}（游标 ${cursorOf(sid)?.last_l0_n} 卡死）`)
})

// ---------------------------------------------------------------------------
// S9 / S10：GC 的选取与上限口径
// ---------------------------------------------------------------------------

function freshDb() {
  fs.mkdirSync(path.join(home, 'gc'), { recursive: true })
  return openDb(path.join(home, 'gc', `gc-${Math.random().toString(16).slice(2)}.db`))
}
function insertRaw(db, id, importance) {
  repo.insertMemory(db, {
    id, kind: 'note', category: 'fact', scope: 'global',
    title: `t-${id}`, text: `正文-${id}`, hash: `hash-${id}`, importance,
  })
}

test('S9 GC：条数超限时必须隔离 active 行，不能因为隔离区已有行就空转', () => {
  const db2 = freshDb()
  insertRaw(db2, 'a', 0.1)
  insertRaw(db2, 'b', 0.2)
  insertRaw(db2, 'c', 0.9)
  // 预先存在 1 条隔离行（正常运维态：隔离区默认阈值 50，远没到回收线）
  db2.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=1 WHERE id='a'").run()
  const activeBefore = Number(db2.prepare("SELECT COUNT(*) n FROM memory WHERE status='active'").get().n)
  assert.equal(activeBefore, 2, '准备阶段：active 应为 2')

  const r = gc(db2, { maxItems: 1, backupDir: path.join(home, 'gc-bk'), quarantineCap: 500 })
  const activeAfter = Number(db2.prepare("SELECT COUNT(*) n FROM memory WHERE status='active'").get().n)
  console.log('    gc:', r, 'active', activeBefore, '→', activeAfter)
  // 为什么算缺陷：pickVictims 按 archived → expired → superseded → active 取行（decay.js:289-297），
  // 隔离分支随后把 archived 的行 filter 掉（decay.js:401-404）。
  // 于是当 need 小于等于"已有隔离行数"时，取到的全是 archived → 全部被过滤 → victims 为空，
  // gc 返回 {quarantined:0, phase:null}，而 overItems 仍为 true。
  // 默认隔离阈值是 max(50, floor(maxItems*0.1))，maxItems 默认 20000 → 2000；
  // 这意味着**只要隔离区非空**，一次只超 1 条的库就永远降不下来。
  assert.equal(r.overItems, true, '准备阶段：应判定为条数超限')
  assert.equal(activeAfter, 1, `条数超限时必须隔离 1 条 active（实际 active 仍为 ${activeAfter}，gc 空转）`)
  db2.close()
})

test('S10 已探测、无缺陷：archived 不计入 maxItems；quarantineCap:0 会强制回收隔离区', () => {
  const db2 = freshDb()
  insertRaw(db2, 'x1', 0.5)
  insertRaw(db2, 'x2', 0.5)
  insertRaw(db2, 'x3', 0.5)
  db2.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=1 WHERE id IN ('x1','x2')").run()
  // active=1 < maxItems=5，archived=2 → 不得做任何事（隔离区不当条目占额度）
  const idle = gc(db2, { maxItems: 5, backupDir: path.join(home, 'gc-bk') })
  assert.equal(idle.deleted, 0, '未超限时不得删除')
  assert.equal(idle.quarantined, 0, '未超限时不得隔离（archived 不占 maxItems）')
  assert.equal(Number(db2.prepare("SELECT COUNT(*) n FROM memory WHERE status='archived'").get().n), 2, '隔离区应原样保留')

  // quarantineCap:0 → 即使没超限也回收隔离区
  const forced = gc(db2, { maxItems: 100, backupDir: path.join(home, 'gc-bk2'), quarantineCap: 0 })
  assert.equal(forced.deleted, 2, `quarantineCap:0 应回收 2 条隔离行，实际 ${forced.deleted}`)
  assert.equal(Number(db2.prepare("SELECT COUNT(*) n FROM memory WHERE status='archived'").get().n), 0, '隔离区应被清空')
  db2.close()
})

test('S12 GC：隔离区达到 quarantineCap 时应当独立触发回收（当前该分支是死代码）', () => {
  const db3 = freshDb()
  insertRaw(db3, 'y1', 0.5)
  insertRaw(db3, 'y2', 0.5)
  insertRaw(db3, 'y3', 0.5)
  db3.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=1 WHERE id IN ('y1','y2')").run()
  const r = gc(db3, { maxItems: 100, backupDir: path.join(home, 'gc-bk3'), quarantineCap: 2 })
  const left = Number(db3.prepare("SELECT COUNT(*) n FROM memory WHERE status='archived'").get().n)
  console.log('    隔离区 2/2，gc =', r, '剩余隔离行 =', left)
  // 为什么算缺陷：gc() 的注释（decay.js:364-366）写明"触发条件：隔离区超阈值"，
  // 但函数在算 shouldRecycle 之前就先因"未超条目/字节上限"early return（decay.js:354-356），
  // 于是 `archivedCount >= quarantineCap` 这个条件只有在已经超限的那次调用里才可能为真，
  // 是事实上的死代码。后果：隔离区一旦攒起来，只要库不再超限就再也不会被回收，
  // 默认 quarantineCap=2000 相当于形同虚设（只能靠运维手动传 quarantineCap:0）。
  assert.equal(r.overItems, false, '准备阶段：本用例故意不超条目上限')
  assert.equal(left, 0, `隔离区达到 2/2 上限应被回收，实际仍剩 ${left} 条（cap 检查是死代码）`)
  db3.close()
})

// ---------------------------------------------------------------------------
// S7 / S8：已探测、无缺陷
// ---------------------------------------------------------------------------

test('S7 已探测、无缺陷：同一会话事件重复投递不会重复计数', async () => {
  const sid = 'sess-dup-live'
  await step(sid)
  for (let i = 0; i < 4; i++) sessionEvent({ id: sid }, msgEvent(i % 2 ? 'assistant' : 'user', `正常消息${i} 缓存`))
  await step(sid)
  const c1 = sessionChunks(sid)
  assert.ok(c1 > 0, '准备阶段：4 条消息应触发一次 L0')
  // 同一条事件连投两次：尾部去重应把它吞掉
  sessionEvent({ id: sid }, msgEvent('user', '重复消息 缓存 设计'))
  sessionEvent({ id: sid }, msgEvent('user', '重复消息 缓存 设计'))
  await step(sid)
  const c2 = sessionChunks(sid)
  // 注意：这里只断言"没有因为重复投递而多出一整轮"；尾部去重对连续重复有效。
  assert.equal(c2, c1, `连续重复投递不得产生新的 chunk（${c1} → ${c2}）`)
})

test('S8 已探测、无缺陷：非文本块 / 空消息被跳过，不污染 transcript', async () => {
  const sid = 'sess-empty-live'
  await step(sid)
  sessionEvent({ id: sid }, { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'image', url: 'x' }] } } })
  sessionEvent({ id: sid }, { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '   ' }] } } })
  sessionEvent({ id: sid }, { type: 'user/message', data: { message: { role: 'user', content: [] } } })
  sessionEvent({ id: sid }, { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'tool_use' }] } } })
  await step(sid)
  assert.equal(sessionChunks(sid), 0, '只有非文本/空消息时不得落盘')
  assert.equal(cursorOf(sid), undefined, '只有非文本/空消息时不得创建游标')
})

// ---------------------------------------------------------------------------
// S11：疑似缺陷 —— 尾部去重对"多消息批"不足
// ---------------------------------------------------------------------------

test('S11【疑似】同一批 messages 重复进入 pre-step 时，不得整批重复写入 transcript', async () => {
  const sid = 'sess-batch-live'
  await step(sid)
  // 先通过会话事件落进两条真实消息（transcript = [U, A]）
  sessionEvent({ id: sid }, msgEvent('user', '批量去重标记-用户'))
  sessionEvent({ id: sid }, msgEvent('assistant', '批量去重标记-助手'))
  // 再模拟"pre-step 的 messages 里带着这一批消息"（宿主语义：本步进入的消息批）
  await step(sid, [
    { role: 'user', content: [{ type: 'text', text: '批量去重标记-用户' }] },
    { role: 'assistant', content: [{ type: 'text', text: '批量去重标记-助手' }] },
  ])
  // 再补两条**不同的**消息：L0 的触发条件是"未写缓冲 ≥ 4 条"，
  // 重复投递被正确去重后缓冲仍是 2 条，不补真正的对话就不会落盘（这不是缺陷）。
  sessionEvent({ id: sid }, msgEvent('user', '补足轮次-用户二'))
  sessionEvent({ id: sid }, msgEvent('assistant', '补足轮次-助手二'))
  await step(sid) // 触发 L0 落盘

  const docs = db.prepare("SELECT id, path FROM doc WHERE session_id = ?").all(sid)
  assert.ok(docs.length > 0, '准备阶段：应有会话文件落盘')
  const text = docs.map((d) => fs.readFileSync(path.join(memoryDir, d.path), 'utf8')).join('\n')
  // 只数**正文行**：会话文件每节的标题也会重复首句，按整串数会得到 2（标题+正文）。
  const occurrences = (text.match(/\*\*用户\*\*：批量去重标记-用户/g) ?? []).length
  console.log('    会话文件里"批量去重标记-用户"出现次数 =', occurrences)
  // 为什么算缺陷（标疑似的理由）：rememberTranscript 只把新消息和**最后一条**比较
  // （index.js:821-823）。当一批 ≥2 条消息再次进入 pre-step（多步 turn 里很常见），
  // 第一条与尾部不同 → 又被 push 一次，整批重复。
  // 一旦宿主确实这样传 messages，L0 会重复落盘、observation 会重复抽取（重复计费/重复记忆）。
  assert.equal(occurrences, 1, `同一条用户消息在会话文件里只应出现 1 次，实际 ${occurrences} 次（尾部去重覆盖不到多消息批）`)
})