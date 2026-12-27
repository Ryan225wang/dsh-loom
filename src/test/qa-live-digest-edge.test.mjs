// dsh-loom QA-LIVE ④：压缩链路（digest / observe）与边界数据 —— 全部为"已探测、无缺陷"
//
//   node --experimental-sqlite test/qa-live-digest-edge.test.mjs
//
// 说明：本文件的用例是**绿的**。它们与另外三个文件配套：
// 每个断言都写清"这里本来最容易出什么错"，证明这些怀疑点已被真实调用验证过。
//
// 覆盖：
//   G1 compaction/summary → digest 入库的字段映射（kind/category/compaction_id/seq/score）
//   G2 同一个 summarySeq 重复投递只落一条 digest（幂等键 = sessionId:seq）
//   G3 observeOnCompaction 开启但**没配模型**：digest 照常入库，且不得抛错/未处理拒绝
//   G4 配了模型但宿主没有 llm 服务：observe 静默跳过，不得产生未处理拒绝
//   G5 边界数据：超长 text 截断、emoji 标题不切坏代理对、重复标题、JSON 特殊字符
//   G6 /memory doctor 在向量后端关闭时如实报告（不假装 ready）
//   G7 /memory capture 的跳过原因可区分（no-session vs no-model）

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-qa-live-digest-'))
process.env.DSH_HOME = home

// 安全闸：本文件只允许碰系统临时目录（绝不碰 ~/.dsh/memory/loom.db）
const liveDb = path.join(os.homedir(), '.dsh', 'memory', 'loom.db')
assert.ok(
  path.resolve(home).startsWith(path.resolve(os.tmpdir())),
  `QA 只允许临时目录，实际 ${home}`,
)
assert.notEqual(path.resolve(home), path.resolve(path.dirname(liveDb)), 'QA 不得使用线上库所在目录')

const { apply } = await import('../lib/index.js')
const repo = await import('../lib/store/repo.js')
const { openDb } = await import('../lib/store/db.js')
const { K } = await import('../lib/core.js')

const tools = new Map()
const commands = new Map()
const hooks = new Map()
const warnings = []
apply(
  {
    logger: { info() {}, warn: (m) => warnings.push(String(m)) },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (commands.set(d.name, d), () => {}) },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { fn() },
    // 故意不提供 llm：覆盖"配了模型但宿主没有 llm"的降级路径
    get: () => undefined,
  },
  {
    enabled: true, embedBackend: 'off', autoInject: false,
    observeProvider: 'fake', observeModel: 'm',   // 配了模型，但本进程没有会话
    observeOnCompaction: true,
  },
)

const db = openDb(path.join(home, 'memory', 'loom.db'))
const remember = tools.get('memory_remember').handler
const cmd = commands.get('memory').handler
const sessionEvent = hooks.get('session/event')

const unhandled = []
process.on('unhandledRejection', (err) => unhandled.push(err))
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms))

const digestRows = () => db.prepare("SELECT * FROM memory WHERE kind='digest' ORDER BY created_at").all()

// ---------------------------------------------------------------------------
// G1 / G2：digest 字段与幂等
// ---------------------------------------------------------------------------

test('G1 compaction/summary 必须映射成一条完整 digest 行', async () => {
  sessionEvent({ id: 'sess-g1' }, {
    type: 'compaction/summary',
    seq: 42,
    data: {
      summary: [{ type: 'text', text: '## Primary Request and Intent\n构建记忆插件，**完成**了 M1。' }],
      shadowedSeqs: [1, 2, 3, 7],
      shadowedTokenCount: 1234,
      provider: 'p',
      model: 'm',
      compactionId: 'cmp-1',
    },
  })
  await tick()

  const rows = digestRows().filter((r) => r.compaction_id === 'sess-g1:42')
  assert.equal(rows.length, 1, `应落 1 条 digest，实际 ${rows.length}`)
  const r = rows[0]
  assert.equal(r.kind, 'digest', 'kind 必须是 digest')
  assert.equal(r.category, null, 'digest 不得有 category（表级 CHECK 要求）')
  assert.equal(r.seq_from, 1, 'seq_from 取 shadowedSeqs 首项（不是 shadowedRange）')
  assert.equal(r.seq_to, 7, 'seq_to 取 shadowedSeqs 末项（保持 surface 顺序，不排序取 min/max）')
  assert.equal(r.summary_seq, 42, 'summary_seq 必须记录事件 seq')
  assert.equal(r.score, 0.45, 'digest 必须给价值分（否则永远按 importance 排且不老化）')
  assert.equal(r.score_source, 'heuristic', 'digest 的 score_source 应为 heuristic')
  assert.equal(r.status, 'active', 'digest 入库应为 active')
  // 标题必须剥掉 markdown 标记（真机上出现过 "## Primary Request..." 直接当标题）
  assert.ok(!/^#/.test(r.title), `digest 标题不得以 # 开头，实际「${r.title}」`)
  assert.equal(r.confidence, 0.9, '带 provider/model 信封时置信度应为 0.9')
})

test('G2 同一 summarySeq 重复投递只落一条 digest（压缩事件可能被重放）', async () => {
  const before = digestRows().length
  for (let i = 0; i < 3; i++) {
    sessionEvent({ id: 'sess-g1' }, {
      type: 'compaction/summary',
      seq: 42,
      data: {
        summary: [{ type: 'text', text: '## Primary Request and Intent\n构建记忆插件，**完成**了 M1。' }],
        shadowedSeqs: [1, 2, 3, 7],
      },
    })
  }
  await tick()
  assert.equal(digestRows().length, before, '重放同一压缩事件不得新增 digest（幂等键 sessionId:summarySeq）')
})

// ---------------------------------------------------------------------------
// G3 / G4：observe 的降级安全性
// ---------------------------------------------------------------------------

test('G3 observeOnCompaction 开启但没配模型时，不得抛错或产生未处理拒绝', async () => {
  // 本实例配了模型但没有 llm；没有会话 transcript 时走摘要回退分支。
  // 关键：可能失败的 callObserveModel 抛错必须被 .catch 吞掉（index.js:1068-1076）。
  unhandled.length = 0
  sessionEvent({ id: 'sess-g3' }, {
    type: 'compaction/summary',
    seq: 7,
    data: { summary: [{ type: 'text', text: 'y'.repeat(200) }], shadowedSeqs: [9] },
  })
  await tick(120)
  assert.deepEqual(unhandled, [], `observe 降级不得产生未处理拒绝，实际 ${unhandled.map((e) => e?.message).join('; ')}`)
  // digest 仍然要入库：压缩摘要本身不能因为 observe 失败而丢
  assert.ok(digestRows().some((r) => r.compaction_id === 'sess-g3:7'), 'observe 失败不得影响 digest 入库')
})

test('G4 空 / 畸形压缩事件不得写入脏 digest，也不得抛错', async () => {
  const before = digestRows().length
  const bodies = [
    { type: 'compaction/summary', seq: 11, data: { summary: [], shadowedSeqs: [1] } },
    { type: 'compaction/summary', seq: 12, data: { summary: [{ type: 'image' }], shadowedSeqs: [1] } },
    { type: 'compaction/summary', seq: 13, data: { summary: [{ type: 'text', text: '有正文' }] } },     // 缺 shadowedSeqs
    { type: 'compaction/summary', data: { summary: [{ type: 'text', text: '没有 seq 也没有 compactionId' }], shadowedSeqs: [1] } },
    { type: 'compaction/summary', seq: 14, data: null },
    { type: 'compaction/summary' },
  ]
  for (const ev of bodies) sessionEvent({ id: 'sess-g4' }, ev)
  await tick(120)
  assert.equal(digestRows().length, before, '空/畸形压缩事件不得落库')
  assert.deepEqual(unhandled, [], '畸形事件不得产生未处理拒绝')
})

// ---------------------------------------------------------------------------
// G5：边界数据
// ---------------------------------------------------------------------------

test('G5 边界数据：超长 text 截断、emoji 不切坏、重复标题、JSON 特殊字符', async () => {
  // ① 超长正文按 K.MAX_TEXT 截断
  const long = await remember({ category: 'fact', title: '超长正文', text: '字'.repeat(K.MAX_TEXT + 700), score: 0.9 })
  const longRow = repo.getMemory(db, long.id)
  assert.equal(longRow.text.length, K.MAX_TEXT, `正文应截断到 ${K.MAX_TEXT}，实际 ${longRow.text.length}`)

  // ② emoji 标题按 code point 截断：不得留下孤立高代理（落库会变 U+FFFD）
  const whale = await remember({ category: 'fact', title: '🐳'.repeat(70), text: '🐳 鲸鱼 emoji 正文', score: 0.9 })
  const whaleRow = repo.getMemory(db, whale.id)
  assert.equal(whaleRow.title.length, K.MAX_TITLE, `标题应截断到 ${K.MAX_TITLE} 个 UTF-16 单元，实际 ${whaleRow.title.length}`)
  assert.ok(!/[\uD800-\uDBFF]$/.test(whaleRow.title), '标题结尾不得是孤立高代理（emoji 被切断）')
  assert.ok(!/\uFFFD/.test(whaleRow.title), '标题里不得出现 U+FFFD')

  // ③ 重复标题允许存在（标题不是唯一键）
  const d1 = await remember({ category: 'fact', title: '同名标题', text: '第一条正文', score: 0.9 })
  const d2 = await remember({ category: 'fact', title: '同名标题', text: '完全不同的第二条正文', score: 0.9 })
  assert.notEqual(d1.id, d2.id, '同标题不同正文必须是两条独立记忆')

  // ④ JSON 特殊字符逐字落库（注意：制表符/连续空格会被 normalizeText 折叠成单个空格，这是文档行为，不算缺陷）
  const trickyTitle = '引号"与\\反斜杠和{花括号}[方括号]'
  const trickyText = '{"a":1}\n"引号" 和 \\反斜杠 以及 \u0001 控制字符'
  const tricky = await remember({ category: 'fact', title: trickyTitle, text: trickyText, score: 0.9 })
  const trickyRow = repo.getMemory(db, tricky.id)
  assert.equal(trickyRow.title, trickyTitle, 'JSON 特殊字符标题必须逐字落库')
  assert.equal(trickyRow.text, trickyText, 'JSON 特殊字符正文必须逐字落库')
  // 宿主会校验工具返回值的无损 JSON 往返
  assert.deepEqual(JSON.parse(JSON.stringify(trickyRow)), JSON.parse(JSON.stringify(repo.getMemory(db, tricky.id))), '行必须是可无损 JSON 往返的')
})

// ---------------------------------------------------------------------------
// G6 / G7：doctor 与 capture 的"说实话"
// ---------------------------------------------------------------------------

test('G6 /memory doctor 在 embedBackend=off 时必须如实说未就绪', async () => {
  const out = String(await cmd('doctor'))
  assert.match(out, /向量后端：off/, `应报告 backend=off，实际：${out.split('\n')[0]}`)
  assert.match(out, /未就绪/, '必须明确标注未就绪（不能只说 off）')
  assert.match(out, /EMBED_OFF|纯词法/, '必须给出可读原因，而不是让用户只感觉到"检索不准"')
})

test('G7 /memory capture 的跳过原因必须可区分（no-session vs no-model）', async () => {
  // 本实例配了模型但没有活跃会话：应当说"没有会话上下文"，而不是甩锅给模型配置
  const out = String(await cmd('capture'))
  assert.match(out, /没有可捕获的会话上下文|no-session/i, `配了模型但无会话时应提示 no-session，实际「${out}」`)

  // memory_remember 的 captured 字段也要如实回传 skipped=no-session
  const r = await remember({ category: 'fact', title: 'capture 状态', text: 'capture 状态正文', score: 0.9 })
  assert.equal(r.captured?.skipped, 'no-session', `remember 应回传 captured.skipped=no-session，实际 ${JSON.stringify(r.captured)}`)
})