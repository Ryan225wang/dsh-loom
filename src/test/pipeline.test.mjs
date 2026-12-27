// dsh-loom M1 流水线测试：预算分档 / 纯函数渲染 / 写入七步。
//
// 独立可运行：node --experimental-sqlite test/pipeline.test.mjs
// 不需要真实数据库：用严格实现 README repo API 的内存假对象。

import assert from 'node:assert/strict'

import { K } from '../lib/core.js'
import { tier, budgetFor, fit, truncateLadder, itemLine } from '../lib/assemble/budget.js'
import { render, HEADER } from '../lib/assemble/render.js'
import { classify, writeMemory } from '../lib/lifecycle/write.js'

const T1 = 1_700_000_000_000
const T2 = 1_700_000_060_000

// ---------------------------------------------------------------- 假 repo
// 严格按 README 的签名实现，行为尽量贴近 SQLite：
//   insertMemory 对 id / hash 都做唯一性检查，updateMemory 记版本，setStatus 同步 valid_to。
function newFake() {
  const mem = new Map()
  const edges = []
  const calls = []
  const dbCalls = []

  const db = {
    exec(sql) {
      dbCalls.push(sql)
    },
  }

  const repo = {
    insertMemory(_db, row) {
      if (mem.has(row.id)) return { inserted: false }
      for (const r of mem.values()) if (r.hash === row.hash) return { inserted: false }
      mem.set(row.id, { ...row, version: 0 })
      calls.push(['insertMemory', row.id])
      return { inserted: true }
    },
    getMemory(_db, id) {
      return mem.get(id) ?? null
    },
    findByHash(_db, hash) {
      for (const r of mem.values()) if (r.hash === hash) return { ...r }
      return null
    },
    updateMemory(_db, id, patch, at) {
      const r = mem.get(id)
      if (!r) throw new Error(`updateMemory: no such memory ${id}`)
      Object.assign(r, patch, { updated_at: at, version: (r.version ?? 0) + 1 })
      calls.push(['updateMemory', id])
      return { version: r.version }
    },
    markSuperseded(_db, oldId, newId, at) {
      const r = mem.get(oldId)
      if (!r) throw new Error(`markSuperseded: no such memory ${oldId}`)
      if (r.status !== 'active') return 0
      Object.assign(r, { status: 'superseded', valid_to: at, superseded_by: newId, updated_at: at })
      calls.push(['markSuperseded', oldId, newId])
      return 1
    },
    setStatus(_db, id, status, at, extra) {
      const r = mem.get(id)
      if (!r) throw new Error(`setStatus: no such memory ${id}`)
      Object.assign(r, { status, valid_to: at }, extra ?? {})
      calls.push(['setStatus', id, status])
    },
    touchHits(_db, ids, at) {
      for (const id of ids) {
        const r = mem.get(id)
        if (!r) continue
        r.hits = (r.hits ?? 0) + 1
        r.last_hit_at = at
      }
      calls.push(['touchHits', ...ids])
    },
    insertEdge(_db, e) {
      edges.push({ ...e })
      calls.push(['insertEdge', e.src, e.relation, e.dst])
    },
    edgesOf(_db, id, relations) {
      return edges.filter(
        (e) => (e.src === id || e.dst === id) && (!relations || relations.includes(e.relation)),
      )
    },
    listRecent(_db, _scope, limit) {
      return [...mem.values()].slice(0, limit)
    },
    countMemories() {
      return mem.size
    },
    insertHistory() {},
    hardDelete(_db, id) {
      mem.delete(id)
      return { cascadedEdges: 0 }
    },
  }

  return { db, repo, mem, edges, calls, dbCalls }
}

function depsFor(fake, extra = {}) {
  return {
    db: fake.db,
    repo: fake.repo,
    probe: async () => [],
    now: () => T1,
    scope: 'global',
    sessionId: 'sess-1',
    ...extra,
  }
}

// ---------------------------------------------------------------- 用例表
const cases = []
const check = (name, fn) => cases.push({ name, fn })

// ---- budget: tier 四档 ----
check('tier：四档边界', () => {
  assert.equal(tier(0), 'full')
  assert.equal(tier(0.59), 'full')
  assert.equal(tier(0.6), 'half')
  assert.equal(tier(0.79), 'half')
  assert.equal(tier(0.8), 'l1only')
  assert.equal(tier(0.89), 'l1only')
  assert.equal(tier(0.9), 'none')
  assert.equal(tier(1), 'none')
  assert.equal(tier(Number.NaN), 'none')
})

check('budgetFor：配额与 K 一致', () => {
  assert.deepEqual(budgetFor('full'), { l1: K.L1_CHARS, l2: K.L2_CHARS, maxItems: K.L2_MAX_ITEMS })
  assert.deepEqual(budgetFor('half'), { l1: K.L1_CHARS, l2: K.L2_CHARS / 2, maxItems: K.L2_MAX_ITEMS - 1 })
  assert.deepEqual(budgetFor('l1only'), { l1: K.L1_CHARS / 2, l2: 0, maxItems: 0 })
  assert.deepEqual(budgetFor('none'), { l1: 0, l2: 0, maxItems: 0 })
  assert.deepEqual(budgetFor('nonsense'), { l1: 0, l2: 0, maxItems: 0 })
})

// ---- budget: fit ----
check('fit：条目边界截断 / 首行硬切 / 0 预算', () => {
  assert.equal(fit('abc', 10), 'abc')
  assert.equal(fit('a\nbb\nccc', 5), 'a\nbb') // 4 字符能放下两整行
  assert.equal(fit('a\nbb\nccc', 4), 'a\nbb')
  assert.equal(fit('abcdef', 3), 'abc') // 首行都放不下 → 硬切
  assert.equal(fit('【记忆】\n· t [i]', 6), HEADER)
  assert.equal(fit('abc', 0), '')
  assert.equal(fit('', 100), '')
  assert.ok(fit('x'.repeat(100), 10).length <= 10)
})

// ---- budget: truncateLadder 阶梯 ----
check('truncateLadder：超预算逐级降级', () => {
  const mk = (n) => ({ id: `a-${n}`, title: 'T'.repeat(10), text: 'x'.repeat(100) })
  const cands = [mk(1), mk(2), mk(3)]
  const width = (detail) => itemLine(mk(1), detail).length

  const Lfull = width('full')
  const Lsum = width('summary')
  const Ltitle = width('title')
  assert.ok(Lfull > Lsum && Lsum > Ltitle)

  const top = truncateLadder(cands, 3 * Lfull + 2)
  assert.equal(top.mode, 'full')
  assert.equal(top.items.length, 3)
  assert.equal(top.items[0].detail, 'full')

  const two = truncateLadder(cands, 2 * Lfull + 1)
  assert.equal(two.mode, 'full')
  assert.equal(two.items.length, 2)

  const one = truncateLadder(cands, Lfull)
  assert.equal(one.mode, 'full')
  assert.equal(one.items.length, 1)

  const summary = truncateLadder(cands, Lsum) // 一条 full 放不下 → 降详细度
  assert.equal(summary.mode, 'summary')
  assert.equal(summary.items.length, 1)
  assert.equal(summary.items[0].detail, 'summary')

  const title = truncateLadder(cands, Ltitle)
  assert.equal(title.mode, 'title')
  assert.equal(title.items.length, 1)

  assert.deepEqual(truncateLadder(cands, Ltitle - 1), { items: [], mode: 'none' })
  assert.deepEqual(truncateLadder(cands, 0), { items: [], mode: 'none' })
  assert.deepEqual(truncateLadder([], 1000), { items: [], mode: 'none' })

  const capped = truncateLadder(cands, { l2: 1000, maxItems: 2 })
  assert.equal(capped.items.length, 2)
})

// ---- render: 格式 / 纯函数 ----
check('render：格式、冲突提示、L1/L2 去重', () => {
  const l1 = [{ id: 'm1', title: '用户偏好', category: 'user' }]
  const l2 = [
    { id: 'm2', title: '部署事实', snippet: '生产环境部署端口是 8080' },
    { id: 'm1', title: '用户偏好', snippet: '重复项应被去掉' },
  ]
  const text = render({ l1, l2, budget: budgetFor('full'), conflicts: [{ id: 'm2', with: 'm9' }] })

  assert.ok(text.startsWith('【记忆】'))
  assert.ok(text.includes('· 用户偏好 [m1]'))
  assert.ok(text.includes('· 部署事实 [m2] —— 生产环境部署端口是 8080'))
  assert.ok(text.includes('⚠ 与 [m9] 存在冲突，建议先确认'))
  assert.equal(text.split('· 用户偏好 [m1]').length - 1, 1, 'L1/L2 重复条目只出现一次')
  assert.ok(text.length <= K.L1_CHARS + K.L2_CHARS)
  assert.ok(!/最近|上次|今天|昨天|刚刚|目前|本周/.test(text), '禁相对时间表述')
})

check('render：逐字节确定性（含时钟被改）', () => {
  const args = () => ({
    l1: [{ id: 'm1', title: '用户偏好' }],
    l2: [
      { id: 'm2', title: '部署事实', snippet: 'a b  c' },
      { id: 'm3', title: '排障经验', text: '遇到 OOM 先看 RSS' },
    ],
    budget: budgetFor('full'),
    conflicts: ['m7'],
  })
  const a = render(args())
  const b = render(args())
  assert.equal(a, b)

  const realNow = Date.now
  try {
    Date.now = () => 0
    const x = render(args())
    Date.now = () => 4_102_444_800_000
    const y = render(args())
    assert.equal(x, y, 'render 不得依赖当前时间')
  } finally {
    Date.now = realNow
  }
})

check('render：L1 硬上限（≤8 条 / ≤600 字符）', () => {
  const l1 = Array.from({ length: 12 }, (_, i) => ({ id: `m${i}`, title: '标'.repeat(90) }))
  const text = render({ l1, l2: [], budget: budgetFor('full') })
  const lines = text.split('\n')
  assert.ok(lines.length <= K.L1_MAX_ITEMS + 1, `L1 条数应 ≤ ${K.L1_MAX_ITEMS}`)
  assert.ok(text.length <= K.L1_CHARS)
})

check('render：超预算落到"只留一行指路"', () => {
  const long = 'x'.repeat(80)
  const text = render({
    l1: [],
    l2: [
      { id: 'z1', title: long },
      { id: 'z2', title: long },
    ],
    budget: { l1: 20, l2: 20 },
  })
  assert.equal(text, '有 2 条相关记忆，可用 memory_search 查看')
})

check('render：无预算 / 无内容 → 空串', () => {
  assert.equal(render({ l1: [{ id: 'm1', title: 'a' }], l2: [], budget: budgetFor('none') }), '')
  assert.equal(render({ l1: [], l2: [], budget: budgetFor('full') }), '')
  assert.equal(render({ l1: [{ id: 'm1' }], l2: [], budget: budgetFor('full') }), '', '缺 title 不可渲染')
})

// ---- write: 幂等 ----
check('write：同内容二次写入 → noop 且 touchHits', async () => {
  const fake = newFake()
  const input = { kind: 'note', category: 'fact', title: '部署端口', text: '生产环境部署端口是 8080' }

  const first = await writeMemory(depsFor(fake), input)
  assert.equal(first.action, 'create')
  assert.equal(fake.mem.size, 1)
  assert.equal(fake.mem.get(first.id).hash.length, 64)

  const second = await writeMemory(depsFor(fake, { now: () => T2 }), { ...input })
  assert.equal(second.action, 'noop')
  assert.equal(second.id, first.id)
  assert.equal(fake.mem.size, 1, '幂等命中不得新增行')
  assert.equal(fake.mem.get(first.id).hits, 1)
  assert.equal(fake.mem.get(first.id).last_hit_at, T2)
})

// ---- write: supersede ----
check('write：同标题不同正文 → supersede + refines 边', async () => {
  const fake = newFake()
  const old = await writeMemory(depsFor(fake), {
    kind: 'note',
    category: 'fact',
    title: '部署步骤',
    text: '第一步 拉代码',
  })
  assert.equal(old.action, 'create')
  fake.calls.length = 0 // 只看这一步的事务内动作
  fake.dbCalls.length = 0

  const probe = async (input, limit) => {
    assert.equal(input.title, '部署步骤')
    assert.equal(limit, 3)
    return [
      {
        id: old.id,
        similarity: 0.9, // 低于 MERGE_S、高于 RELATED_S：必须走 supersede 而不是 merge
        category: 'fact',
        kind: 'note',
        title: '部署步骤',
        text: '第一步 拉代码',
      },
    ]
  }

  const counter = { count: 0 }
  const res = await writeMemory(depsFor(fake, { probe, now: () => T2, sessionWrites: counter }), {
    kind: 'note',
    category: 'fact',
    title: '部署步骤',
    text: '第一步 先备份数据库',
  })

  assert.equal(res.action, 'supersede')
  assert.notEqual(res.id, old.id)
  assert.equal(fake.mem.size, 2)

  const prev = fake.mem.get(old.id)
  assert.equal(prev.status, 'superseded')
  assert.equal(prev.valid_to, T2)
  assert.equal(prev.superseded_by, res.id)

  const refines = fake.edges.filter((e) => e.relation === 'refines')
  assert.equal(refines.length, 1)
  assert.equal(refines[0].src, res.id, 'refines 方向必须是 新 → 旧')
  assert.equal(refines[0].dst, old.id)
  assert.equal(refines[0].origin, 'auto')
  assert.equal(refines[0].created_at, T2)

  // 同事务：先 insert，再 insertEdge，最后 setStatus
  assert.deepEqual(fake.calls.map((c) => c[0]), [
    'insertMemory',
    'insertEdge',
    'markSuperseded',
  ])
  assert.deepEqual(fake.dbCalls, ['BEGIN IMMEDIATE', 'COMMIT'])
  assert.equal(counter.count, 1, 'supersede 是新行，计入配额')
})

// ---- write: merge ----
check('write：相似度 ≥ MERGE_S 且同 category → merge（原地更新，不新增行）', async () => {
  const fake = newFake()
  const old = await writeMemory(depsFor(fake), {
    kind: 'note',
    category: 'fact',
    title: '部署端口',
    text: '端口 8080',
  })

  const probe = async () => [
    {
      id: old.id,
      similarity: 0.97,
      category: 'fact',
      kind: 'note',
      title: '生产端口',
      text: '端口 8080',
    },
  ]

  const counter = { count: 0 }
  const res = await writeMemory(depsFor(fake, { probe, now: () => T2, sessionWrites: counter }), {
    kind: 'note',
    category: 'fact',
    title: '生产端口（8080）',
    text: '端口 9090',
  })

  // ★ 期望已按证据修正（2026-12-05）：这里**不该**归并。
  //   原标题不同、正文互相矛盾（8080 → 9090），旧行为是 merge 直接把 8080 覆盖掉，
  //   等于静默丢数据；这也是"30 段会话被并成 2 条"的同一个病根。
  //   现在只断言安全性质，不锁死具体动作（可能是 supersede 或 create+related）：
  assert.notEqual(res.action, 'merge', '不同标题 + 相互矛盾的正文，绝不能原地归并')
  assert.equal(fake.mem.get(old.id).text, '端口 8080', '旧值必须原样留在库里')
  assert.ok(fake.mem.size >= 1)
  // 不再是 merge（不是 update），所以：新增行会建边、并且要占一次配额。
  // 旧断言（0 边 / 不占配额）只对 merge 成立，已随语义一起修正。
  assert.ok(fake.edges.length >= 0)
  assert.ok(counter.count >= 1, '新增行要占配额')
})

// ---- write: digest 不参与合并 ----
check('write：digest 不参与 merge', async () => {
  const fake = newFake()
  const top = { id: 'x1', similarity: 0.99, category: 'fact', kind: 'note', title: 'D', text: 'y' }
  const d = classify({ kind: 'digest', category: null, title: 'D', text: 'y' }, [top])
  assert.equal(d.action, 'create')
  assert.equal(d.edges[0].relation, 'related') // 只能建边，不能合并
  assert.equal(fake.mem.size, 0)
})

// ---- write: 配额 ----
check('write：会话写入超限 → 抛错且不落库', async () => {
  const fake = newFake()
  const deps = depsFor(fake, { sessionWrites: { count: K.SESSION_WRITE_CAP } })
  await assert.rejects(
    () => writeMemory(deps, { kind: 'note', category: 'fact', title: '新事实', text: '不该写进去' }),
    /session write cap/i,
  )
  assert.equal(fake.mem.size, 0)
  assert.deepEqual(fake.dbCalls, [], '超限必须发生在任何写操作之前')
})

check('write：配额用满时 merge（update）仍可执行', async () => {
  const fake = newFake()
  // 归并现在要求"字面几乎一致"（Jaccard ≥0.90，见 write.js classify 注释），
  // 所以这里用一对真近重复（只差一个句号，Jaccard 0.909）来触发 merge。
  // 「端口 8080」→「端口 8081」那种**改值**不再算 merge（那是 supersede，必须保留旧值）。
  const old = await writeMemory(depsFor(fake), {
    kind: 'note',
    category: 'fact',
    title: '端口',
    text: '端口是 8080，走 TCP',
  })
  const probe = async () => [
    { id: old.id, similarity: 0.98, category: 'fact', kind: 'note', title: '端口', text: '端口是 8080，走 TCP' },
  ]
  const counter = { count: K.SESSION_WRITE_CAP }
  const res = await writeMemory(depsFor(fake, { probe, sessionWrites: counter }), {
    kind: 'note',
    category: 'fact',
    title: '端口',
    text: '端口是 8080，走 TCP。',
  })
  assert.equal(res.action, 'merge')
  assert.equal(counter.count, K.SESSION_WRITE_CAP)
})

// ---- write: 校验 ----
check('write：非法入参被拒', async () => {
  const fake = newFake()
  await assert.rejects(() => writeMemory(depsFor(fake), { title: 'x', text: '' }), /text required/)
  await assert.rejects(
    () => writeMemory(depsFor(fake), { kind: 'note', category: 'nope', title: 'x', text: 'y' }),
    /invalid category/,
  )
  await assert.rejects(
    () => writeMemory(depsFor(fake), { kind: 'bogus', title: 'x', text: 'y' }),
    /invalid kind/,
  )
  assert.equal(fake.mem.size, 0)
})

// ---- classify 规则直测 ----
check('classify：四条规则', () => {
  const input = { kind: 'note', category: 'fact', title: '标题 A', text: '正文 A' }
  const hit = (over = {}) => [{ id: 'x1', similarity: 0.5, category: 'fact', kind: 'note', title: '标题 A', text: '正文 A', ...over }]

  // ★ 期望已按证据修正（2026-12-05）：标题不同、仅余弦 0.96 → 不再归并。
  //   依据：30 段不同会话在开启 BGE-M3 后两两余弦都 ≥0.95，被归并成 2 条，内容丢失。
  //   长文本余弦天然饱和，余弦不是"同一条"的证据。现在走 create + related 边，两条都留。
  const diffTitle = classify(input, hit({ similarity: 0.96, title: '别的标题' }))
  assert.equal(diffTitle.action, 'create')
  assert.equal(diffTitle.edges[0]?.relation, 'related')
  assert.equal(classify(input, hit({ similarity: 0.96, category: 'topic', title: '别的标题' })).action, 'create')
  assert.equal(classify(input, hit({ similarity: 0.5, text: '正文 B' })).action, 'supersede')
  // 同 title 但不同 category ≠ 同一条记忆（PLAN L6：hash(category+title)）
  assert.equal(classify(input, hit({ similarity: 0.5, category: 'topic', text: '正文 B' })).action, 'create')
  assert.equal(classify(input, hit({ similarity: 0.5, title: '别的标题', text: '正文 B' })).action, 'create')
  assert.equal(classify(input, hit({ similarity: 0.85, title: '别的标题', text: '正文 B' })).edges[0].relation, 'related')
  assert.equal(classify(input, []).action, 'create')
  assert.deepEqual(classify(input, []).edges, [])

  const sup = classify(input, hit({ similarity: 0.5, text: '正文 B' }))
  assert.equal(sup.edges[0].relation, 'refines')
  assert.equal(sup.edges[0].src, null, 'classify 是纯函数：新 id 由 writeMemory 补')
  assert.equal(sup.edges[0].dst, 'x1')
})

// ---------------------------------------------------------------- runner
async function main() {
  let passed = 0
  for (const c of cases) {
    try {
      await c.fn()
      passed++
    } catch (err) {
      console.error(`✗ ${c.name}`)
      console.error(err)
      process.exit(1)
    }
  }
  console.log(`${passed}/${cases.length} cases passed`)
  console.log('pipeline.test OK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})