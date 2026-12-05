// dsh-loom M2 回归：降级链 / 阈值护栏 / 跨语言注入 / 级联 / 幂等 / 注入确定性
//
//   node --experimental-sqlite test/qa-m2.test.mjs
//
// 每一条都对应 M2 接线后"没人守就会悄悄坏掉"的行为：
//   1) 降级链      —— 没装 sqlite-vec 的机器上，memory_search 仍必须命中词法、不得抛。
//   2) 阈值护栏    —— 向量距离远 + 词法不重合的记忆不得被注入（VEC_MAX_DISTANCE 的效果）。
//   3) 跨语言注入  —— 英文查询靠 dense 命中中文记忆；注入文本非空、标题/ID 齐全（toBrief(c.row)）。
//   4) 级联清理    —— hardDelete 后 memory_vec 与 sparse_term 都不得留残留。
//   5) 写入幂等    —— 同内容写 3 次，两个索引各自只有 1 行。
//   6) 注入确定性  —— 同一份库状态，两次注入逐字节相同。
//   7) 迟到补建    —— 先迁到 v3、后装扩展的库，openDb 必须补出 memory_vec。
//
// 不依赖真实模型：降级档用 off + 屏蔽 loadExtension，正向档用 embedBackend='stub'。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { CODE_SCHEMA_VERSION, migrate, openDb, userVersion, vecEnabled } from '../lib/store/db.js'
import { searchVectors, upsertVector } from '../lib/index/dense.js'
import { createStubEmbedder } from '../lib/embed/stub.js'
import { apply } from '../lib/index.js'

const VEC_DIM = 1024
const T0 = 1_767_225_600_000
const roots = []
const cleanup = []
const tmp = (tag) => {
  const d = mkdtempSync(path.join(tmpdir(), `loom-qa-m2-${tag}-`))
  roots.push(d)
  return d
}

/** 装一个假 ctx，跑 apply()，返回可用的工具/钩子。 */
function mount(home, config) {
  process.env.DSH_HOME = home
  const tools = new Map()
  const hooks = new Map()
  const commands = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (commands.set(d.name, d), () => {}) },
    on: (evt, fn) => (hooks.set(evt, fn), () => {}),
    effect: (fn) => {
      const d = fn()
      cleanup.push(d)
      return () => {}
    },
  }
  apply(ctx, config)
  return {
    call: (name, args) => tools.get(name).handler(args),
    preStep: hooks.get('agent/pre-step'),
    command: commands.get('memory'),
    dbFile: path.join(home, 'memory', 'loom.db'),
  }
}

/** 用只读连接看插件真正的库状态（不经过插件自己的封装；不加载 vec 扩展）。 */
function inspect(file, fn) {
  const raw = new DatabaseSync(file)
  try {
    return fn(raw)
  } finally {
    raw.close()
  }
}

/** 同上，但加载 sqlite-vec（查 memory_vec 必须用它，否则报 no such module: vec0）。 */
function inspectDb(file, fn) {
  const db = openDb(file)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}

function one(db, sql, ...args) {
  const row = db.prepare(sql).get(...args)
  return row ? Object.values(row)[0] : undefined
}

/** 模拟一台没装 sqlite-vec 的机器：让 loadExtension 失败，vecEnabled 随之为 false。 */
function withoutVecExtension(fn) {
  const proto = DatabaseSync.prototype
  const original = proto.loadExtension
  proto.loadExtension = function patched() {
    throw new Error('simulated: sqlite-vec unavailable')
  }
  try {
    return fn()
  } finally {
    proto.loadExtension = original
  }
}

/** 从 pre-step 的决策里取注入文本。 */
function injectedText(decision) {
  return decision.messages.at(-1).content.map((b) => b.text ?? '').join('')
}

let passed = 0
function ok(label) {
  passed += 1
  console.log(`  ✓ ${label}`)
}

try {
  // =========================================================================
  console.log('\n[1] 降级链：没装 sqlite-vec 的机器上 memory_search 仍命中词法、不抛')
  // =========================================================================
  {
    const home = tmp('degraded')
    const app = withoutVecExtension(() => mount(home, { enabled: true, embedBackend: 'off', autoInject: true }))

    // 插件落库的库必须是"降级形态"：没有 memory_vec，meta 如实记 0
    const shape = inspect(app.dbFile, (raw) => ({
      version: userVersion(raw),
      hasVec: !!raw.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_vec'").get(),
      flag: (raw.prepare("SELECT value FROM meta WHERE key = 'vec_enabled'").get() || {}).value,
    }))
    assert.equal(shape.version, CODE_SCHEMA_VERSION, '降级环境下 schema 仍必须是当前版本')
    assert.equal(shape.hasVec, false, '降级环境下不得建 memory_vec')
    assert.equal(shape.flag, '0', '降级环境下 meta.vec_enabled 必须写 0')

    const r = await app.call('memory_remember', {
      category: 'fact',
      title: '降级档 缓存淘汰策略',
      text: '容量满时按 LRU 淘汰最久未用的缓存条目。',
    })
    assert.ok(r.id, '降级环境下写入必须成功')

    // 词法检索必须可用：中文 bigram 命中 title/text
    assert.doesNotThrow(async () => app.call('memory_search', { query: '缓存 淘汰' }), '降级环境下 memory_search 不得抛错')
    const hits = await app.call('memory_search', { query: '缓存 淘汰' })
    assert.ok(Array.isArray(hits), 'memory_search 必须返回数组')
    assert.equal(hits.length, 1, `降级环境下词法必须命中 1 条，实得 ${hits.length}`)
    assert.equal(hits[0].id, r.id, '降级环境下命中的必须是刚写入那条')

    // 首轮注入也必须照常工作（L1/L2 都走词法）
    const messages = [{ role: 'user', content: [{ type: 'text', text: '缓存淘汰策略怎么做的' }] }]
    const d = await app.preStep({ agent: { id: 'deg-1' }, messages }, async () => ({ kind: 'enter', messages }))
    assert.equal(d.kind, 'enter', '降级环境下 pre-step 必须返回 enter')
    assert.ok(injectedText(d).includes(r.id), '降级环境下注入必须带上词法命中那条')

    // 无关查询不得硬塞（词法阈值仍要起作用）
    const miss = await app.call('memory_search', { query: '报销流程 发票' })
    assert.deepEqual(miss, [], '降级环境下不相关查询必须返回空，不得把整库倒出来')
    ok('降级形态建库 + 词法写入/检索/注入全部可用；无关查询仍为空')
  }

  // =========================================================================
  console.log('\n[2][3][4][5][6] stub 后端：阈值护栏 / 跨语言注入 / 级联 / 幂等 / 确定性')
  // =========================================================================
  const home = tmp('stub')
  const app = mount(home, { enabled: true, embedBackend: 'stub', autoInject: true })
  const call = app.call

  const cache = await call('memory_remember', {
    category: 'fact',
    title: '缓存淘汰策略',
    text: '容量满时用 LRU 淘汰最久未用的缓存条目。',
  })
  const dbpool = await call('memory_remember', {
    category: 'fact',
    title: '数据库连接池',
    text: '连接池上限 32，空闲 60 秒回收。',
  })
  assert.ok(cache.id && dbpool.id, '前置：两条记忆都必须写入成功')

  // 等索引落地（remember 内部已 await indexRow，这里只做一次确认）
  const indexed = inspectDb(app.dbFile, (raw) => ({
    vec: Number(one(raw, 'SELECT COUNT(*) AS n FROM memory_vec')),
    sparse: Number(one(raw, 'SELECT COUNT(*) AS n FROM sparse_term')),
    ok: Number(one(raw, "SELECT COUNT(*) AS n FROM memory WHERE embed_state = 'ok'")),
  }))
  assert.equal(indexed.vec, 2, `stub 后端下两条记忆都必须写进 memory_vec，实得 ${indexed.vec}`)
  assert.ok(indexed.sparse > 0, 'stub 后端下 sparse 索引必须写入')
  assert.equal(indexed.ok, 2, 'stub 后端下两条记忆的 embed_state 必须变成 ok')

  const query = 'cache eviction policy 是怎么定的'
  const messages = [{ role: 'user', content: [{ type: 'text', text: query }] }]
  const decision = await app.preStep({ agent: { id: 'm2-1' }, messages }, async () => ({ kind: 'enter', messages }))
  assert.equal(decision.kind, 'enter', 'pre-step 必须返回 enter')
  const text = injectedText(decision)

  /** [3] 跨语言：词法完全不重合，靠 dense 命中中文记忆。 */
  {
    assert.ok(text.length > 0, '跨语言查询必须触发注入（注入文本不得为空）')
    assert.ok(text.includes(cache.id), `注入必须包含 dense 命中的中文记忆 id，实得：${JSON.stringify(text)}`)
    assert.ok(text.includes('缓存淘汰策略'), '注入必须带上有意义的标题（toBrief 必须吃 row 而不是排序候选）')
    assert.ok(!text.includes('undefined'), `注入文本不得出现 undefined，实得：${JSON.stringify(text)}`)
    assert.ok(text.startsWith('【记忆】'), '注入文本必须以【记忆】开头')
    ok('跨语言查询注入非空、含目标 id 与标题、无 undefined')
  }

  /** [2] 阈值护栏：数据库那条与查询正交（距离 1.414 > 0.6），不得被注入。 */
  {
    assert.ok(!text.includes(dbpool.id), `向量距离远的无关记忆不得被注入，实得：${JSON.stringify(text)}`)
    // 反证：把距离阈值放开到 10，这条无关记忆必须出现在 dense 候选里 ——
    // 证明它没被注入是因为 VEC_MAX_DISTANCE，而不是被别的过滤顺手丢了。
    const emb = createStubEmbedder()
    await emb.load()
    const [queryVec] = await emb.embed([query])
    const relaxed = inspectDb(app.dbFile, (db) => searchVectors(db, queryVec.dense, 10, { maxDistance: 10 }))
    assert.ok(relaxed.some((h) => h.id === dbpool.id), '反证失败：放开阈值后无关记忆仍在候选外，说明拦截另有来源')
    const strict = inspectDb(app.dbFile, (db) => searchVectors(db, queryVec.dense, 10))
    assert.ok(!strict.some((h) => h.id === dbpool.id), '默认阈值下无关记忆必须不在候选里')
    assert.ok(strict.some((h) => h.id === cache.id), '默认阈值下目标记忆必须在候选里')

    const vecHits = await call('memory_search', { query })
    assert.ok(vecHits.some((h) => h.id === cache.id), 'memory_search 也必须能靠 dense 召回目标')
    assert.ok(!vecHits.some((h) => h.id === dbpool.id), 'memory_search 不得返回距离远的无关记忆')
    ok('距离阈值把正交记忆挡在候选之外（注入与 memory_search 两条路径都成立）')
  }

  /** [5] 写入幂等：同内容写 3 次，两个索引各 1 行。 */
  {
    const same = { category: 'fact', title: '幂等 三条索引', text: '同一内容写三次，索引只能有一份。' }
    const r1 = await call('memory_remember', same)
    const r2 = await call('memory_remember', same)
    const r3 = await call('memory_remember', same)
    assert.equal(r2.action, 'noop', '第 2 次写入必须 noop')
    assert.equal(r3.action, 'noop', '第 3 次写入必须 noop')
    assert.equal(new Set([r1.id, r2.id, r3.id]).size, 1, '三次写入必须返回同一个 id')
    const counts = inspectDb(app.dbFile, (raw) => ({
      mem: Number(one(raw, 'SELECT COUNT(*) AS n FROM memory WHERE id = ?', r1.id)),
      vec: Number(one(raw, 'SELECT COUNT(*) AS n FROM memory_vec WHERE memory_id = ?', r1.id)),
      sparse: Number(one(raw, 'SELECT COUNT(*) AS n FROM sparse_term WHERE memory_id = ?', r1.id)),
    }))
    assert.equal(counts.mem, 1, '同内容三次写入后主表只能有 1 行')
    assert.equal(counts.vec, 1, '同内容三次写入后 memory_vec 只能有 1 行')
    assert.ok(counts.sparse >= 1, '同内容三次写入后 sparse_term 必须仍有索引')
    const perTerm = inspect(app.dbFile, (raw) => raw.prepare('SELECT term_id, COUNT(*) AS n FROM sparse_term WHERE memory_id = ? GROUP BY term_id').all(r1.id))
    assert.ok(perTerm.every((x) => Number(x.n) === 1), 'sparse_term 同一 term 不得出现重复行（主键应拦住）')
    ok('同内容三次写入：memory_vec 1 行、sparse_term 每 term 1 行')
  }

  /** [4] 级联：hardDelete 后 memory_vec 与 sparse_term 都不得残留。 */
  {
    const victim = await call('memory_remember', {
      category: 'fact',
      title: '级联 待删除',
      text: '这条用来验证物理删除会把两个 M2 索引一起带走。',
    })
    const before = inspectDb(app.dbFile, (raw) => ({
      vec: Number(one(raw, 'SELECT COUNT(*) AS n FROM memory_vec WHERE memory_id = ?', victim.id)),
      sparse: Number(one(raw, 'SELECT COUNT(*) AS n FROM sparse_term WHERE memory_id = ?', victim.id)),
    }))
    assert.ok(before.vec >= 1, '前置：删除前 memory_vec 必须有该 id')
    assert.ok(before.sparse >= 1, '前置：删除前 sparse_term 必须有该 id')

    const res = await call('memory_forget', { id: victim.id, hard: true })
    assert.equal(res.ok, true, '物理删除必须成功')
    const after = inspectDb(app.dbFile, (raw) => ({
      mem: Number(one(raw, 'SELECT COUNT(*) AS n FROM memory WHERE id = ?', victim.id)),
      vec: Number(one(raw, 'SELECT COUNT(*) AS n FROM memory_vec WHERE memory_id = ?', victim.id)),
      sparse: Number(one(raw, 'SELECT COUNT(*) AS n FROM sparse_term WHERE memory_id = ?', victim.id)),
      fts: Number(one(raw, 'SELECT COUNT(*) AS n FROM memory_fts WHERE rowid NOT IN (SELECT rowid FROM memory)')),
    }))
    assert.equal(after.mem, 0, 'hardDelete 后主表不得残留')
    assert.equal(after.vec, 0, 'hardDelete 后 memory_vec 不得残留')
    assert.equal(after.sparse, 0, 'hardDelete 后 sparse_term 不得残留')
    assert.equal(after.fts, 0, 'hardDelete 后不得留下孤儿 FTS 行')
    ok('hardDelete 同时清掉 memory_vec / sparse_term / FTS / 主表')
  }

  /** [6] 注入确定性：同一份库状态、两个新会话，注入文本必须逐字节相同。 */
  {
    const once = (agentId) => app.preStep(
      { agent: { id: agentId }, messages: [{ role: 'user', content: [{ type: 'text', text: '缓存 淘汰 LRU' }] }] },
      async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: '缓存 淘汰 LRU' }] }] }),
    ).then(injectedText)
    const a = await once('det-a')
    const b = await once('det-b')
    assert.ok(a.length > 0, '确定性检查需要一个非空注入文本')
    assert.equal(a, b, '同一库状态下两次注入必须逐字节相同（注入路径不得引入时钟/随机顺序）')
    assert.ok(!/最近|上次|今天|昨天/.test(a), '注入文本不得含相对时间表述')
    ok('M2 注入路径逐字节确定，且不含相对时间')
  }

  // =========================================================================
  console.log('\n[7] 迟到补建：先迁到 v3、后装扩展的库，openDb 必须补出 memory_vec')
  // =========================================================================
  {
    const file = path.join(tmp('late'), 'loom.db')
    // 模拟"当年没装 sqlite-vec"：裸连接迁移到 v3（无扩展 → 不建 vec 表）
    const raw = new DatabaseSync(file, { enableForeignKeyConstraints: true, allowExtension: true })
    migrate(raw)
    const degraded = {
      version: userVersion(raw),
      hasVec: !!raw.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_vec'").get(),
      flag: (raw.prepare("SELECT value FROM meta WHERE key = 'vec_enabled'").get() || {}).value,
    }
    raw.close()
    assert.equal(degraded.version, CODE_SCHEMA_VERSION, '前置：库必须已经迁移到当前版本')
    assert.equal(degraded.hasVec, false, '前置：无扩展时不得有 memory_vec')
    assert.equal(degraded.flag, '0', '前置：meta 必须记 0')

    // 现在装上了扩展：openDb 必须补建，而不是因为"版本已经 3"就跳过
    const db = openDb(file)
    try {
      assert.equal(vecEnabled(db), true, '有扩展时 openDb 必须报告 vecEnabled=true')
      const hasVec = !!db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_vec'").get()
      assert.equal(hasVec, true, 'openDb 必须在扩展可用但表缺失时补建 memory_vec')
      assert.equal(one(db, "SELECT value FROM meta WHERE key = 'vec_enabled'"), '1', '补建后 meta.vec_enabled 必须改成 1')
      assert.equal(one(db, "SELECT value FROM meta WHERE key = 'vec_dim'"), String(VEC_DIM), '补建后必须记录 vec_dim')

      db.prepare("INSERT INTO memory(id,kind,category,scope,title,text,keywords_explicit,keywords_derived,importance,status,created_at,updated_at,valid_from,source_kind,embed_state,hash) VALUES(?,?,?,?,?,?,'[]','[]',0.6,'active',?,?,?,'tool','ok','h1')")
        .run('m-late', 'note', 'fact', 'global', '迟到补建', '迟到补建 body', T0, T0, T0)
      assert.equal(upsertVector(db, 'm-late', new Float32Array(VEC_DIM).fill(0.1)), true, '补建出的表必须能写向量')
      assert.equal(Number(one(db, 'SELECT COUNT(*) AS n FROM memory_vec')), 1, '补建出的表必须能查到刚写的向量')
    } finally {
      db.close()
    }
    ok('v3 先落地、扩展后安装：重开即补建 memory_vec 并写入正确 meta')
  }

  console.log(`\n${passed} cases passed`)
  console.log('qa-m2.test OK')
} finally {
  for (const d of cleanup) {
    try { if (typeof d === 'function') d() } catch {}
  }
  try { delete process.env.DSH_HOME } catch {}
  for (const d of roots) {
    try { rmSync(d, { recursive: true, force: true }) } catch {}
  }
}