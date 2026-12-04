// 线索单元（thread）的解析与渲染。
// 期望值全部写死，不复用被测函数的中间结果。
import assert from 'node:assert/strict'
import { parseThreads, renderThread, threadRow } from '../lib/lifecycle/threads.js'

// --- 1. 正常解析 ---
{
  const reply = `\`\`\`json
{"threads":[{"title":"家庭服务器搭建","goal":"把家里那台服务器搭起来","status":"ongoing",
"t_start":"2026-11-01","t_end":"","nodes":[
{"kind":"request","gist":"选定机柜尺寸"},{"kind":"blocker","gist":"内宽超标，改成19英寸兼容"},
{"kind":"result","gist":"装机柜并上架"}],"outcome":"机柜已上架","open_questions":["UPS 断电脚本"]}]}
\`\`\``
  const list = parseThreads(reply)
  assert.equal(list.length, 1, '围栏与废话要能容忍')
  const t = list[0]
  assert.equal(t.title, '家庭服务器搭建')
  assert.equal(t.status, 'ongoing')
  assert.equal(t.nodes.length, 3)
  assert.equal(t.open_questions[0], 'UPS 断电脚本')
}

// --- 2. 只有一步不成"线"，必须丢弃 ---
{
  const one = '{"threads":[{"title":"x","goal":"y","nodes":[{"kind":"request","gist":"只有一步"}]}]}'
  assert.equal(parseThreads(one).length, 0, '少于两步的应丢弃，否则退化成碎片的另一种包装')
}

// --- 3. 缺 title/goal 的丢弃；脏 status 回退 ongoing ---
{
  const bad = '{"threads":[{"title":"","goal":"y","nodes":[{"gist":"a"},{"gist":"b"}]},{"title":"ok","goal":"y","status":"weird","nodes":[{"gist":"a"},{"gist":"b"}]}]}'
  const list = parseThreads(bad)
  assert.equal(list.length, 1, '缺 title 的丢弃')
  assert.equal(list[0].status, 'ongoing', '非法 status 回退为 ongoing')
}

// --- 4. 渲染：目标/状态/经过/结论都要出现，节点带序号 ---
{
  const text = renderThread({
    title: 't', goal: '把服务器搭起来', status: 'blocked',
    t_start: '2026-11-01', t_end: '2026-12-04',
    nodes: [{ kind: 'request', gist: '第一步' }, { kind: 'pivot', gist: '改方案' }],
    outcome: '卡在 UPS', open_questions: ['买 UPS'],
  })
  assert.ok(text.includes('目标：把服务器搭起来'), '必须含目标')
  assert.ok(text.includes('状态：blocked'), '必须含状态')
  assert.ok(text.includes('1. [request] 第一步'), '节点要带序号与类型')
  assert.ok(text.includes('结论：卡在 UPS'), '必须含结论')
  assert.ok(text.includes('待办：买 UPS'), '必须含待办')
}

// --- 5. 落库行：标题带「线索：」前缀，category 用 fact（不新开 category） ---
{
  const row = threadRow({ title: '家庭服务器', goal: 'g', status: 'done', nodes: [{ gist: 'a' }, { gist: 'b' }], outcome: 'o' })
  assert.equal(row.title, '线索：家庭服务器', '前缀用于检索与人眼识别')
  assert.equal(row.category, 'fact', 'memory 表 CHECK 只有四值，不新增 category')
  assert.ok(row.keywords.includes('thread'), '关键词里要能识别出这是线索')
}

console.log('threads.test OK')

// --- 6. 推理链：结论 → 前提 的建边与失效传播 ---
{
  const { DatabaseSync } = await import('node:sqlite')
  const { openDb } = await import('../lib/store/db.js')
  const { linkDerivation, conclusionsOf, propagateStale } = await import('../lib/lifecycle/derivation.js')
  const db = openDb(':memory:')
  const ins = db.prepare(
    `INSERT INTO memory (id, kind, category, scope, title, text, status, stage, created_at, updated_at, valid_from, source_kind, hash)
     VALUES (?, 'note', 'fact', 'global', ?, ?, 'active', 'active', ?, ?, ?, 'tool', ?)`,
  )
  ins.run('p1', '前提：家里是 CGNAT', 'CGNAT 导致端口映射不可行', 1, 1, 1, 'h1')
  ins.run('c1', '结论：只能内网穿透', '因为 CGNAT，只能用 Tailscale', 1, 1, 1, 'h2')

  assert.equal(linkDerivation(db, 'c1', ['p1']), 1, '应建立 结论→前提 的 derived_from 边')
  assert.deepEqual(conclusionsOf(db, 'p1'), ['c1'], '应能反查由该前提推出的结论')

  // 前提失效 → 结论被标 stale（不删除、不改正文）
  const n = propagateStale(db, 'p1', '前提「家里是 CGNAT」已在 2026-12-04 被取代')
  assert.equal(n, 1, '应标记 1 条结论为 stale')
  const row = db.prepare("SELECT text, stale_reason, status FROM memory WHERE id = 'c1'").get()
  assert.equal(row.status, 'active', '只标记不删除：status 仍为 active')
  assert.ok(row.text.includes('Tailscale'), '正文一个字都不改')
  assert.ok(String(row.stale_reason).includes('CGNAT'), '必须记录失效原因')
  db.close()
}

console.log('derivation.test OK')
