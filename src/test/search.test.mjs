// 检索层集成测试：真 SQLite（临时文件）+ 最小 memory 表 + contentless FTS5。
// 跑法：node --experimental-sqlite test/search.test.mjs
// 失败即抛错 → 退出码非零；全过打印 "search.test OK"。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { K, extractKeywords } from '../lib/core.js'
import { deleteFts, searchStrong, searchWeak, upsertFts } from '../lib/index/exact.js'
import { toFtsQuery } from '../lib/core.js'

// 新契约：调用方传入分词后的 FTS 串（中文 bigram）
const q = (text) => toFtsQuery({ text })
import { buildQuery } from '../lib/retrieve/query.js'
import { admit, mmr, rank } from '../lib/retrieve/rank.js'

const NOW = 1_765_000_000_000 // 固定"现在"，避免时间相关抖动
const DAY = 86_400_000

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-search-'))
const dbFile = path.join(tmpDir, 'memory.db')
let db

/** 最小版 03-DATA §2.2 + §2.7（字段与顺序对齐生产 DDL，含 id UNINDEXED 列）。 */
const SCHEMA = `
CREATE TABLE memory (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL,
  category          TEXT,
  scope             TEXT NOT NULL,
  title             TEXT NOT NULL,
  text              TEXT NOT NULL,
  keywords_explicit TEXT NOT NULL DEFAULT '[]',
  keywords_derived  TEXT NOT NULL DEFAULT '[]',
  importance        REAL NOT NULL DEFAULT 0.5,
  status            TEXT NOT NULL DEFAULT 'active',
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  valid_from        INTEGER NOT NULL,
  valid_to          INTEGER,
  pinned            INTEGER NOT NULL DEFAULT 0
);
CREATE VIRTUAL TABLE memory_fts USING fts5(
  id UNINDEXED,
  title, keywords, text,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);
`

const SEEDS = [
  {
    id: 'm1',
    title: '缓存淘汰策略',
    text: '容量满时用 LRU 淘汰最久未用的条目',
    scope: 'global',
    category: 'lesson',
    importance: 0.8,
    age: 1 * DAY,
    keywords: [],
  },
  {
    id: 'm2',
    title: '数据库连接池配置',
    text: '连接池上限 32，空闲 60 秒回收',
    scope: 'global',
    category: 'fact',
    importance: 0.6,
    age: 3 * DAY,
    keywords: [],
  },
  {
    id: 'm3',
    title: '构建脚本修复',
    text: '打包阶段报错，最后定位到缺依赖',
    scope: 'global',
    category: 'lesson',
    importance: 0.7,
    age: 5 * DAY,
    keywords: ['ERR_4471'], // 标识符进 keywords：只有它能走到 strong
  },
  {
    id: 'm4',
    title: '缓存淘汰策略（旧版）',
    text: '早期版本：只按容量淘汰',
    scope: 'global',
    category: 'lesson',
    importance: 0.5,
    age: 30 * DAY,
    keywords: [],
    status: 'superseded',
  },
  {
    id: 'm5',
    title: '项目缓存淘汰约定',
    text: '本项目统一：缓存淘汰走 LRU',
    scope: 'project:abc',
    category: 'topic',
    importance: 0.4,
    age: 2 * DAY,
    keywords: [],
  },
  {
    id: 'm6',
    title: '一次故障复盘',
    text: '复盘：缓存淘汰策略没配 TTL，内存持续上涨', // 只在正文里出现，用于 weak
    scope: 'global',
    category: 'fact',
    importance: 0.5,
    age: 4 * DAY,
    keywords: [],
  },
]

try {
  db = new DatabaseSync(dbFile)
  db.exec(SCHEMA)

  const insert = db.prepare(`
    INSERT INTO memory (id, kind, category, scope, title, text,
                        keywords_explicit, keywords_derived, importance,
                        status, created_at, updated_at, valid_from, valid_to)
    VALUES (?, 'note', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)

  for (const s of SEEDS) {
    const at = NOW - s.age
    const status = s.status ?? 'active'
    insert.run(
      s.id,
      s.category,
      s.scope,
      s.title,
      s.text,
      JSON.stringify(s.keywords ?? []),
      JSON.stringify(extractKeywords(`${s.title} ${s.text}`)),
      s.importance,
      status,
      at,
      at,
      at,
      status === 'active' ? null : NOW - 10 * DAY,
    )
  }

  // 索引：store 的写入流水线在插入主表后建索引（FTS rowid 取 memory.rowid）
  for (const s of SEEDS) {
    const row = db.prepare('SELECT * FROM memory WHERE id = ?').get(s.id)
    upsertFts(db, row)
  }

  // ---- 0) contentless 前提：列值读不出来，行身份只能靠 rowid -----------------
  test('contentless 表读不到 id 列，靠 rowid + JOIN 主表还原', () => {
    const first = db.prepare('SELECT id, rowid FROM memory_fts LIMIT 1').get()
    assert.equal(first.id, null)
    assert.ok(first.rowid > 0)
    // FTS 行 rowid == memory 行 rowid（store 写入与检索共用的约定）
    const paired = db
      .prepare('SELECT count(*) AS c FROM memory_fts JOIN memory m ON m.rowid = memory_fts.rowid')
      .get()
    assert.equal(paired.c, SEEDS.length)
  })

  // ---- 1) 强命中：title / keywords -------------------------------------------
  test('三字以上词命中 title → strong，rank 从 1 开始', () => {
    const hits = searchStrong(db, q('缓存淘汰'), 10)
    assert.deepEqual(hits.map((h) => h.id).sort(), ['m1', 'm4', 'm5'])
    assert.deepEqual(hits.map((h) => h.rank), [1, 2, 3])
  })

  test('两字词可以命中（bigram 预切分，不再是 trigram 的盲区）', () => {
    const hits = searchStrong(db, q('缓存'), 10)
    assert.ok(hits.some((h) => h.id === 'm1'), `两字词应命中 m1，实得 ${JSON.stringify(hits)}`)
  })

  test('正文命中只走 weak，不进 strong', () => {
    const strong = searchStrong(db, q('缓存淘汰'), 10).map((h) => h.id)
    const weak = searchWeak(db, q('缓存淘汰'), 10).map((h) => h.id)
    assert.equal(strong.includes('m6'), false, '标题/关键词里没有该词，不应进 strong')
    assert.ok(weak.includes('m6'), '只出现在正文时由 weak 命中')
  })

  test('标识符 ERR_4471 命中 strong（keywords 列）', () => {
    const hits = searchStrong(db, q('ERR_4471'), 10)
    assert.deepEqual(hits.map((h) => h.id), ['m3'])
    assert.equal(hits[0].rank, 1)
  })

  test('空查询不抛错，返回空', () => {
    assert.deepEqual(searchStrong(db, '', 10), [])
    assert.deepEqual(searchWeak(db, '   ', 10), [])
  })

  test('坏语法当作没命中（模型直接拼查询时不打断对话）', () => {
    assert.deepEqual(searchStrong(db, '"未闭合', 10), [])
    assert.deepEqual(searchStrong(db, 'a" OR *', 10), []) // 05-TEST A-4
  })

  // ---- 2) buildQuery ---------------------------------------------------------
  test('buildQuery 只取最近 2 条 + 抽标识符 + ftsQuery 非空', () => {
    const q = buildQuery([
      { role: 'user', content: '第一句先忽略' },
      { role: 'user', content: '第二句' },
      { role: 'user', content: '上次改过的 ERR_4471 构建脚本在哪' },
    ])
    assert.ok(!q.text.includes('第一句先忽略'))
    assert.ok(q.text.includes('第二句'))
    assert.ok(q.idents.includes('ERR_4471'))
    assert.equal(q.wantsHistory, true) // 命中 "上次" / "改过"
    assert.ok(q.ftsQuery.length > 0)
    assert.deepEqual(q.keywords, extractKeywords(q.text)) // 契约字段保持原样
    assert.equal(buildQuery('今天天气不错').wantsHistory, false)
    assert.equal(buildQuery([]).ftsQuery, '')
  })

  test('buildQuery 的中文查询能真的命中 strong（3-gram 补充切片）', () => {
    const q = buildQuery('缓存淘汰策略还需要再调吗')
    const hits = searchStrong(db, q.ftsQuery, 10)
    assert.ok(hits.some((h) => h.id === 'm1'), `expect m1 in ${JSON.stringify(hits)}`)
  })

  // ---- 3) rank 的过滤与打分 ---------------------------------------------------
  test('rank 过滤：scope 只留 global/project 匹配，superseded 默认丢', () => {
    const cands = [
      { id: 'm1', rank: 1 },
      { id: 'm4', rank: 2 },
      { id: 'm5', rank: 3 },
    ]
    const kept = rank({ db, candidates: cands, scope: 'global', now: NOW })
    assert.deepEqual(kept.map((c) => c.id), ['m1'])
    assert.equal(kept[0].row.title, '缓存淘汰策略')

    const withOld = rank({ db, candidates: cands, scope: 'global', includeSuperseded: true, now: NOW })
    assert.deepEqual(withOld.map((c) => c.id), ['m1', 'm4'])

    // 当前库就是 project 时，global 行也可见（跨库共享）
    const proj = rank({ db, candidates: cands, scope: 'project:abc', now: NOW })
    assert.deepEqual(proj.map((c) => c.id), ['m1', 'm5'])
  })

  test('rank 过滤 seen（Set / 数组两种形态）', () => {
    const cands = [
      { id: 'm1', rank: 1 },
      { id: 'm2', rank: 2 },
    ]
    assert.deepEqual(
      rank({ db, candidates: cands, scope: 'global', seen: new Set(['m1']), now: NOW }).map((c) => c.id),
      ['m2'],
    )
    assert.deepEqual(
      rank({ db, candidates: cands, scope: 'global', seen: ['m2'], now: NOW }).map((c) => c.id),
      ['m1'],
    )
  })

  test('rank 丢掉主表不存在的 id，并按 final 降序', () => {
    const cands = [
      { id: 'ghost', rank: 1 },
      { id: 'm2', rank: 2 },
      { id: 'm1', rank: 3 },
    ]
    const kept = rank({ db, candidates: cands, scope: 'global', now: NOW })
    // exact 项只差 0.0003，importance(.8 vs .6) + recency 足以反超——这正是微调项的意义
    assert.deepEqual(kept.map((c) => c.id), ['m1', 'm2'])
    assert.equal(kept.some((c) => c.id === 'ghost'), false)
    for (let i = 1; i < kept.length; i++) assert.ok(kept[i - 1].final >= kept[i].final)
  })

  test('rank 的 final = W.exact/(RRF_K+rank) + A_IMP*价值分位 + B_REC*recency', () => {
    // 单条候选时分位退化为 0.5（中性）——绝对分数不再直接乘 A_IMP，
    // 否则 0.35~0.50 的窄带只能贡献 0.004 的跨度，等于常数。
    const [c] = rank({ db, candidates: [{ id: 'm2', rank: 1 }], scope: 'global', now: NOW })
    const want =
      K.W.exact / (K.RRF_K + 1) +
      K.A_IMP * 0.5 +
      K.B_REC * Math.exp(-3 / K.TAU.fact)
    assert.ok(Math.abs(c.final - want) < 1e-12, `${c.final} != ${want}`)
    assert.equal(c.relValue, 0.5, '单条候选时分位必须是 0.5')
  })

  test('rank 的价值分位：多条候选时分数高的排前面', () => {
    const got = rank({
      db,
      candidates: [{ id: 'm1', rank: 1 }, { id: 'm2', rank: 2 }, { id: 'm3', rank: 3 }],
      scope: 'global', now: NOW,
    })
    // 分位在 0~1 之间均匀分布，且 id 不重复
    const vals = got.map((x) => x.relValue).sort((a, b) => a - b)
    assert.equal(vals[0], 0)
    assert.equal(vals[vals.length - 1], 1)
    assert.equal(new Set(got.map((x) => x.id)).size, got.length)
  })

  // ---- 4) admit / mmr --------------------------------------------------------
  test('admit：有强命中直接放行', () => {
    assert.equal(admit([], 1), true)
    assert.equal(admit([{ final: 0 }], 2), true)
  })

  test('admit：无强命中且 top1 低于 θ → false', () => {
    assert.equal(admit([], 0), false)
    assert.equal(admit([{ final: K.THETA / 2 }], 0), false)
    assert.equal(admit([{ final: K.THETA }], 0), true)
  })

  test('mmr：标题近似重复只留一条，其余按分数取', () => {
    const cands = [
      { id: 'a', final: 1.0, row: { title: '缓存淘汰策略' } },
      { id: 'b', final: 0.99, row: { title: '缓存淘汰策略' } }, // 同一个标题 → 重复
      { id: 'c', final: 0.5, row: { title: '数据库连接池配置' } },
      { id: 'd', final: 0.4, row: { title: '构建脚本修复' } },
    ]
    const picked = mmr(cands, 3)
    assert.deepEqual(picked.map((c) => c.id), ['a', 'c', 'd'])
    assert.equal(mmr(cands, 10).length, 3) // 池子取干就停，不补重复项
  })

  // ---- 5) 索引维护 -----------------------------------------------------------
  test('upsertFts 幂等：重复写入不产生重复命中', () => {
    const row = db.prepare('SELECT * FROM memory WHERE id = ?').get('m2')
    upsertFts(db, row)
    upsertFts(db, row)
    assert.deepEqual(searchStrong(db, q('数据库连接池'), 10).map((h) => h.id), ['m2'])
    const n = db.prepare('SELECT count(*) AS c FROM memory_fts').get()
    assert.equal(n.c, SEEDS.length)
  })

  test('deleteFts 后搜不到（contentless 只能按 rowid 删）', () => {
    assert.equal(deleteFts(db, 'm2'), 1)
    assert.deepEqual(searchStrong(db, q('数据库连接池'), 10), [])
    assert.equal(deleteFts(db, 'm2'), 0) // 再删一次不抛错、也不误删
    assert.equal(deleteFts(db, 'ghost'), 0)

    // 删完还能重新加回来
    const row = db.prepare('SELECT * FROM memory WHERE id = ?').get('m2')
    upsertFts(db, row)
    assert.deepEqual(searchStrong(db, q('数据库连接池'), 10).map((h) => h.id), ['m2'])
  })

  test('keywords = explicit + derived 一起进索引', () => {
    // m3 的 explicit 只有 ERR_4471；derived 里的中文 bigram 不该让它变成强命中
    assert.deepEqual(searchStrong(db, q('构建脚本'), 10).map((h) => h.id), ['m3']) // title
    assert.deepEqual(searchStrong(db, q('打包阶段'), 10), []) // 只在正文
  })

  test('upsertFts 接受 makeRow 形态（keywords_* 为数组）', () => {
    const row = db.prepare('SELECT * FROM memory WHERE id = ?').get('m2')
    upsertFts(db, { ...row, keywords_explicit: ['FOO_BAR'], keywords_derived: ['数据库'] })
    assert.deepEqual(searchStrong(db, q('FOO_BAR'), 10).map((h) => h.id), ['m2'])
    upsertFts(db, row) // 还原
    assert.deepEqual(searchStrong(db, q('FOO_BAR'), 10), [])
  })

  test('主表行不存在时 upsertFts 显式失败（rowid 无处可取）', () => {
    assert.throws(() => upsertFts(db, { id: 'ghost', title: 'x', text: 'y' }), /记忆不存在/)
  })

  test('与 store 的写入路径互通：按 memory.rowid 直接写 FTS 也能搜到', () => {
    const rid = db.prepare('SELECT rowid AS rid FROM memory WHERE id = ?').get('m6').rid
    db.prepare(
      'INSERT OR REPLACE INTO memory_fts(rowid, id, title, keywords, text) VALUES (?,?,?,?,?)',
    ).run(rid, 'm6', '一次故障复盘', '复盘 故障', 'store 侧写入路径')
    assert.deepEqual(searchStrong(db, q('一次故障'), 10).map((h) => h.id), ['m6'])
    upsertFts(db, db.prepare('SELECT * FROM memory WHERE id = ?').get('m6')) // 还原索引
  })
} finally {
  try {
    db?.close()
  } catch {
    /* ignore */
  }
  fs.rmSync(tmpDir, { recursive: true, force: true })
}

console.log('search.test OK')

// --------------------------------------------------------------------------

function test(name, fn) {
  try {
    fn()
  } catch (err) {
    err.message = `[${name}] ${err.message}`
    throw err
  }
}