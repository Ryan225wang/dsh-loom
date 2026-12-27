// QA 探针：M2 阈值效果测量 + 4 项修复的独立复核（探索性输出，无断言）
// 跑法：node --experimental-sqlite test/qa-threshold.probe.mjs
// 注意：run.mjs 只收 *.test.mjs，本文件不会被基线执行。

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { K, makeRow } from '../lib/core.js'
import { openDb, getMeta, migrate, userVersion, vecEnabled } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { searchStrong, searchWeak } from '../lib/index/exact.js'
import { searchSparse, upsertSparse } from '../lib/index/sparse.js'
import { searchVectors, upsertVector } from '../lib/index/dense.js'

const dir = mkdtempSync(path.join(tmpdir(), 'qa-thr-'))
const T0 = 1_767_225_600_000
const VEC_DIM = 1024
const out = []
const say = (s) => { out.push(s); console.log(s) }

// ---------------------------------------------------------------------------
say('\n=========== A. dense 距离阈值：实际度量 + 召回/噪声曲线 ===========')
// 真单位向量：v=(cos, sin, 0…)，与查询 e0 的余弦严格等于 cos
const UNIT = (cos) => {
  const v = new Float32Array(VEC_DIM)
  v[0] = cos
  v[1] = Math.sqrt(Math.max(0, 1 - cos * cos))
  return v
}
{
  const db = openDb(path.join(dir, 'metric.db'))
  const mkrow = (n) => makeRow({ category: 'fact', title: `m${n}`, text: `m${n} body` }, { scope: 'global', now: T0 })
  const q = mkrow('q')
  repo.insertMemory(db, q)
  upsertVector(db, q.id, UNIT(1))
  for (const c of [0.9, 0.5, 0]) {
    const p = mkrow(`p${c}`)
    repo.insertMemory(db, p)
    upsertVector(db, p.id, UNIT(c))
  }
  const raw = db.prepare('SELECT memory_id, distance FROM memory_vec WHERE embedding MATCH ? AND k = 10 ORDER BY distance')
    .all(JSON.stringify([...UNIT(1)]))
  say('  查询与各向量真实余弦 = 1 / 0.9 / 0.5 / 0（单位向量）')
  for (const r of raw) {
    const row = repo.getMemory(db, r.memory_id)
    say(`    ${row.title.padEnd(6)} distance=${r.distance.toFixed(6)}`)
  }
  say('  → 若为 cosine distance：0.1 / 0.5 / 1.0；若为 L2：0.4472 / 1.0 / 1.4142；若为 L2²：0.2 / 1.0 / 2.0')
  db.close()
}

// 召回/噪声曲线：造 9 条余弦各异的向量，跑不同 maxDistance
{
  const COS = [1.0, 0.99, 0.95, 0.90, 0.85, 0.80, 0.70, 0.50, 0.00]
  const db = openDb(path.join(dir, 'thr.db'))
  for (const c of COS) {
    const r = makeRow({ category: 'fact', title: `cos-${c}`, text: `cos ${c} body` }, { scope: 'global', now: T0 })
    repo.insertMemory(db, r)
    upsertVector(db, r.id, UNIT(c))
  }
  say('  数据：9 条记忆，与查询的真实余弦 = ' + COS.join(' / '))
  say('  （满意召回 = cos≥0.9 的 4 条；噪声 = cos≤0.5 的 2 条）')
  say('  ┌──────────┬────────┬────────┬────────┬───────────────────────────────┐')
  say('  │ 阈值     │ 返回数 │ 漏召回 │  噪声  │ 实际放行的 cos                │')
  say('  ├──────────┼────────┼────────┼────────┼───────────────────────────────┤')
  for (const t of [0.1, 0.2, 0.3, 0.447, 0.6, 0.8, 0.894, 1.0, 1.2, Infinity]) {
    const hits = searchVectors(db, UNIT(1), 20, { maxDistance: t })
    const cosList = hits.map((h) => repo.getMemory(db, h.id).title.replace('cos-', ''))
    const recalled = cosList.filter((x) => Number(x) >= 0.9).length
    const noise = cosList.filter((x) => Number(x) <= 0.5).length
    const label = t === Infinity ? 'Infinity' : t.toFixed(3)
    say(`  │ ${label.padEnd(8)} │ ${String(hits.length).padStart(6)} │ ${String(4 - recalled).padStart(6)} │ ${String(noise).padStart(6)} │ ${cosList.join(', ').slice(0, 29).padEnd(29)}│`)
  }
  say('  └──────────┴────────┴────────┴────────┴───────────────────────────────┘')
  say('  注：Infinity 行之所以等于默认阈值，是因为实现用 Number.isFinite 判断："不设上限"传 Infinity 会回落默认值')
  // 换算：实测度量下的等价余弦
  const d = K.VEC_MAX_DISTANCE
  say(`  当前默认 K.VEC_MAX_DISTANCE = ${d}`)
  say(`    若度量是 cosine distance → 等价 cos ≥ ${(1 - d).toFixed(3)}`)
  say(`    若度量是 L2              → 等价 cos ≥ ${(1 - (d * d) / 2).toFixed(3)}`)
  db.close()
}

// ---------------------------------------------------------------------------
say('\n=========== B. sparse 绝对分阈值：是否尺度不变 ===========')
{
  const db = openDb(path.join(dir, 'sparse.db'))
  const mk = (n) => makeRow({ category: 'fact', title: `s${n}`, text: `s${n} body` }, { scope: 'global', now: T0 })
  const docs = [0.1, 0.25, 0.3, 0.5, 0.9, 2.0].map((w) => ({ w, row: mk(w) }))
  for (const { w, row } of docs) {
    repo.insertMemory(db, row)
    upsertSparse(db, row.id, [[7, w]])
  }
  say('  文档权重：' + docs.map((d) => d.w).join(' / ') + '（查询 term 7）')
  for (const qw of [1.0, 0.5, 0.1]) {
    const got = searchSparse(db, [[7, qw]], 10).map((h) => Number(repo.getMemory(db, h.id).title.replace('s', '')))
    say(`  查询权重 ${qw.toFixed(1)} → 放行 ${got.length} 条（分数 ${docs.filter((d) => d.w * qw >= K.SPARSE_MIN_SCORE).map((d) => (d.w * qw).toFixed(2)).join(', ') || '无'}）；阈值 ${K.SPARSE_MIN_SCORE} 是绝对分`)
  }
  say(`  → 同一批文档，只因查询权重从 1.0 降到 0.1，召回从 4 条塌到 0 条：绝对分阈值对权重尺度敏感`)
  db.close()
}

// ---------------------------------------------------------------------------
say('\n=========== C. 修复#2 pre-step 注入文本（toBrief(c.row)）===========')
{
  const home = mkdtempSync(path.join(tmpdir(), 'qa-fix2-'))
  process.env.DSH_HOME = home
  const { apply } = await import('../lib/index.js')
  const tools = new Map()
  const hooks = new Map()
  const ctx = {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); return () => d },
  }
  apply(ctx, { enabled: true, embedBackend: 'stub', autoInject: true })
  const call = (n, a) => tools.get(n).handler(a)
  const x = await call('memory_remember', { category: 'fact', title: '缓存淘汰策略', text: '容量满时用 LRU 淘汰最久未用的缓存条目。' })
  const y = await call('memory_remember', { category: 'fact', title: '数据库连接池', text: '连接池上限 32，空闲 60 秒回收。' })
  const pre = hooks.get('agent/pre-step')
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'cache eviction policy 是怎么定的' }] }]
  const d = await pre({ agent: { id: 'probe-1' }, messages }, async () => ({ kind: 'enter', messages }))
  const text = d.messages.at(-1).content.map((b) => b.text ?? '').join('')
  say(`  注入文本长度 = ${text.length}`)
  say('  ─── 注入原文 ───')
  for (const line of text.split('\n')) say('  ' + line)
  say(`  含目标 id(${x.id}) = ${text.includes(x.id)}；含目标 title = ${text.includes('缓存淘汰策略')}`)
  say(`  含无关 id(${y.id}) = ${text.includes(y.id)}（应为 false）`)
  say(`  含 'undefined' = ${text.includes('undefined')}（应为 false）`)
  process.env.DSH_HOME = ''
  try { rmSync(home, { recursive: true, force: true }) } catch {}
}

// ---------------------------------------------------------------------------
say('\n=========== D. 修复#3 FTS 错误兜底 ===========')
{
  const db = openDb(path.join(dir, 'fts.db'))
  const r = makeRow({ category: 'fact', title: '安全 缓存', text: '安全 zebra 缓存' }, { scope: 'global', now: T0 })
  repo.insertMemory(db, r)
  const bad = ['a" OR *', 'a:b:c', 'a-b', '-a', '"', 'abc"', '"abc', 'NEAR(', '*', 'a OR ']
  for (const q of bad) {
    let s = 'ok', w = 'ok'
    try { searchStrong(db, q, 5) } catch (e) { s = e.message }
    try { searchWeak(db, q, 5) } catch (e) { w = e.message }
    say(`  ${JSON.stringify(q).padEnd(14)} strong=${s} weakness=${w}`)
  }
  db.close()
}

// ---------------------------------------------------------------------------
say('\n=========== E. 修复#4 先迁 v3、后装扩展：openDb 是否补建 memory_vec ===========')
{
  const f = path.join(dir, 'late-vec.db')
  // 1) 无扩展环境建库（裸连接模拟"当时没装 sqlite-vec"）
  const raw = new DatabaseSync(f, { enableForeignKeyConstraints: true, allowExtension: true })
  migrate(raw)
  say(`  无扩展建库后：user_version=${userVersion(raw)} vecEnabled=${vecEnabled(raw)} vec_enabled=${getMeta(raw, 'vec_enabled')} 有 memory_vec 表=${!!raw.prepare("select name from sqlite_master where name='memory_vec'").get()}`)
  raw.close()
  // 2) 有扩展环境重开
  const db = openDb(f)
  const hasVec = !!db.prepare("select name from sqlite_master where name='memory_vec'").get()
  say(`  有扩展重开后：vecEnabled=${vecEnabled(db)} vec_enabled=${getMeta(db, 'vec_enabled')} 有 memory_vec 表=${hasVec}`)
  if (hasVec) {
    const row = makeRow({ category: 'fact', title: '迟到补建', text: '迟到补建 body' }, { scope: 'global', now: T0 })
    repo.insertMemory(db, row)
    const ok = upsertVector(db, row.id, new Float32Array(VEC_DIM).fill(0.1))
    say(`  补建后的表可写向量 = ${ok}，KNN 查询条数 = ${searchVectors(db, new Float32Array(VEC_DIM).fill(0.1), 5).length}`)
    say(`  vec_dim=${getMeta(db, 'vec_dim')}`)
  }
  db.close()
}

say('\nDONE')
try { rmSync(dir, { recursive: true, force: true }) } catch {}