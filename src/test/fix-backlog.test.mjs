// dsh-loom 已知缺陷修复回归（qa 在 M2 复核时提出的 6 条）
//
//   node --experimental-sqlite test/fix-backlog.test.mjs
//
// 每条用例的注释都写清"修之前会怎么失败"（旧行为）。实测（修复前的代码树）：
//   [1] admit(5 条单通道候选) → true          [2] sparse 召回 qw=1.0/0.1 → 4/0
//   [3] render(200 conflicts) → 4522 字符      [4] render(L1+L2+200 conflicts) → 29 字指路行
//   [5] normalizeText 末位 0xd83d（孤立代理）  [6] 软删后再 remember → action=noop, status=deleted
//
// 用例逐条收集失败（不中断），这样任何一条退化都能一次看全；有失败时退出码非零。
// 独立运行，不依赖 test/run.mjs（但 run.mjs 会自动把它收进全量执行）。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { K, makeRow, normalizeText } from '../lib/core.js'
import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { rrf } from '../lib/retrieve/fuse.js'
import { admit, pruneWeakSparse, rank } from '../lib/retrieve/rank.js'
import { render } from '../lib/assemble/render.js'
import { searchSparse, upsertSparse } from '../lib/index/sparse.js'
import { writeMemory } from '../lib/lifecycle/write.js'

const T0 = 1_767_225_600_000 // 固定时间戳（2026-01-01T00:00:00Z），不依赖真实时钟
const POOL = { l1: 600, l2: 800, maxItems: 3 }
const POOL_CAP = POOL.l1 + POOL.l2

const dir = mkdtempSync(path.join(tmpdir(), 'loom-fix-backlog-'))
const db = openDb(path.join(dir, 'loom.db'))

/** 代理对安全：返回 true 表示串里有孤立代理（落库/JSON 会变成 U+FFFD）。 */
function hasLoneSurrogate(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1)
      if (!(d >= 0xdc00 && d <= 0xdfff)) return true
      i++
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true
    }
  }
  return false
}

function medianOf(values) {
  const xs = values.slice().sort((a, b) => a - b)
  const mid = xs.length >> 1
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2
}

const cases = []
const test = (name, fn) => cases.push({ name, fn })

// ===========================================================================
// [1] admit() 的 θ 判据：弱信号必须被拒
// 旧行为：admit 只判 `top1.final >= K.THETA(0.012)`。任何通道 rank-1 的 RRF 基数
//   1/61≈0.0164 已经过线，再叠加 importance/recency 微调后 top1.final≈0.05 ——
//   结果"通道返回了就放行"，θ 实质失效（下方 5 条候选旧代码实测 admit=true）。
// 新判据：绝对地板 θ_abs + 相对分离 θ_rel×median(同批相关性基数)。
// ===========================================================================
test('θ：同通道连续名次的弱信号必须被拒，多通道一致的强命中必须放行', () => {
  const rows = [1, 2, 3, 4, 5].map((n) =>
    makeRow({ category: 'fact', title: `弱信号 ${n}`, text: `弱信号正文 ${n}` }, { scope: 'global', now: T0 }),
  )
  for (const r of rows) repo.insertMemory(db, r)

  // 单通道连着交回 1..5 名：RRF 基数 1/(60+rank)，彼此只差 0.3%，没有区分度。
  const ranked = rank({
    db,
    candidates: rows.map((r, i) => ({ id: r.id, rank: i + 1 })),
    scope: 'global',
    now: T0,
  })
  assert.equal(ranked.length, 5)
  // 旧行为：admit() 只判 final >= K.THETA → true（"通道返回了就放行"）。
  // 新行为：top1 与同批中位数没有断层 → 判为擦边，拒绝。
  assert.equal(
    admit(ranked, 0),
    false,
    `弱信号必须被拒（top1.base=${ranked[0].base}, median=${medianOf(ranked.map((c) => c.base).filter(Number.isFinite))}）`,
  )

  // 新判据依赖 rank() 输出的**纯相关性基数** base（旧 rank() 只给 final，没有它）。
  assert.ok(ranked.every((c) => Number.isFinite(c.base)), 'rank() 必须输出相关性基数 base')
  // 前置：每条 final 都高于旧阈值 K.THETA —— 旧 admit 必然返回 true。
  assert.ok(ranked.every((c) => c.final >= K.THETA), '前置：旧判据下这 5 条都会被放行')
  assert.ok(ranked[0].final > 4 * K.THETA, `前置：top1.final=${ranked[0].final.toFixed(4)} 远高于旧阈值`)
  const med = medianOf(ranked.map((c) => c.base))
  assert.ok(
    ranked[0].base / med < K.THETA_REL,
    `前置：本批 top1/median=${(ranked[0].base / med).toFixed(3)} 确实没有断层`,
  )

  // 强命中：多通道都排第一（RRF 基数 ≈ 1.2/61 + 1/61 + 1/61），与同批其他条目有断层 → 放行。
  const fused = [
    ...rrf([
      { name: 'exact', hits: [{ id: rows[0].id, rank: 1 }] },
      { name: 'dense', hits: [{ id: rows[0].id, rank: 1 }] },
      { name: 'sparse', hits: [{ id: rows[0].id, rank: 1 }] },
    ]),
    ...rrf([{ name: 'exact', hits: rows.slice(1).map((r, i) => ({ id: r.id, rank: i + 1 })) }]),
  ]
  const strong = rank({ db, candidates: fused, scope: 'global', now: T0 })
  assert.equal(strong[0].id, rows[0].id, '前置：多通道命中的那条应排第一')
  assert.equal(admit(strong, 0), true, '多通道一致的强命中必须放行')

  // 样本不足 THETA_MIN_N 时只看绝对地板（库里只有一两条时同分是常态）。
  assert.equal(admit([{ final: K.THETA }], 0), true, '单条候选不套相对判据')
  assert.equal(admit([{ final: K.THETA / 2 }], 0), false, '低于绝对地板仍然拒')
  assert.equal(admit([], 1), true, 'exact 强命中短路')
  assert.equal(admit([], 0), false)
})

// ===========================================================================
// [2] SPARSE_MIN_SCORE 不是尺度不变量
// 旧行为：绝对点积下限 0.3。文档权重 [0.1..2.0]、查询 term 权重 1.0 → 放行 4 条；
//   查询权重整体缩到 0.1 → 最高分 0.2 < 0.3 → 0 条。同一批文档召回塌掉。
// 修法：常量改成非零下限（0），相关性判据挪到消费侧按"本次查询最高分"归一化。
// ===========================================================================
test('SPARSE：查询权重整体缩放不得改变召回（相对判据尺度不变）', () => {
  const docs = [0.1, 0.25, 0.3, 0.5, 0.9, 2.0].map((w) => ({
    w,
    row: makeRow({ category: 'fact', title: `s${w}`, text: `s${w} body` }, { scope: 'global', now: T0 }),
  }))
  for (const { w, row } of docs) {
    repo.insertMemory(db, row)
    upsertSparse(db, row.id, [[70, w]])
  }

  // 前置：旧的绝对阈值 0.3 在 qw=0.1 时会把整批全灭（旧代码实测召回 4 → 0）。
  assert.ok(Math.max(...docs.map(({ w }) => w * 0.1)) < 0.3, '前置：qw=0.1 时全部分数低于旧绝对阈值')

  const recallAt = (qw) => searchSparse(db, [[70, qw]], 10).map((h) => h.id).sort()
  const atFull = recallAt(1.0)
  const atTenth = recallAt(0.1)
  assert.equal(atFull.length, docs.length, `qw=1.0 召回 ${atFull.length} 条（SPARSE_MIN_SCORE 已是非零下限）`)
  assert.deepEqual(atTenth, atFull, '查询权重 1.0 → 0.1 召回集合必须完全一致')

  // 相对判据（消费侧）：按本批最高分归一化后卡 30%，两侧结果必须一致。
  const hitsAt = (qw) => docs.map(({ w, row }) => ({ id: row.id, score: w * qw }))
  const keptFull = pruneWeakSparse(hitsAt(1.0)).map((h) => h.id)
  const keptTenth = pruneWeakSparse(hitsAt(0.1)).map((h) => h.id)
  assert.deepEqual(keptTenth, keptFull, '相对判据必须尺度不变')
  assert.equal(keptFull.length, 2, '只保留 ≥30%×最高分的 0.9 / 2.0，0.5 及以下被剪掉')
})

// ===========================================================================
// [3] render 在冲突极多时突破预算
// 旧行为：200 条 conflicts 全量拼进文本，且未计入 l1+l2 额度 → 输出 4522 字符（预算 1400）。
// 新行为：conflicts 行计入预算，超了按"明细 → 汇总行 → 不出现"截断。
// ===========================================================================
test('render：200 条 conflicts 也必须 ≤ l1+l2 预算，且不丢 L1 内容', () => {
  const conflicts = Array.from({ length: 200 }, (_, i) => `c-${i}`)
  const out = render({
    l1: [{ id: 'm1', title: 'L1 条目一' }, { id: 'm2', title: 'L1 条目二' }],
    l2: [],
    budget: POOL,
    conflicts,
  })
  assert.ok(out.length <= POOL_CAP, `输出 ${out.length} 字符必须 ≤ 预算 ${POOL_CAP}`)
  assert.ok(out.startsWith('【记忆】'))
  assert.ok(out.includes('L1 条目一') && out.includes('L1 条目二'), 'L1 内容不得被冲突撑掉')
  assert.ok(out.includes('存在冲突'), '必须保留"存在冲突"这条信息')
  const detailCount = out.split('\n').filter((l) => l.includes('与 [')).length
  assert.ok(detailCount > 0, '预算够时应尽量多留明细行')

  // 预算极小 → 明细全砍、只留汇总行，且仍然 ≤ 预算。
  const tiny = render({
    l1: [{ id: 'm1', title: 'L1 条目一' }],
    l2: [],
    budget: { l1: 80, l2: 0 },
    conflicts,
  })
  assert.ok(tiny.length <= 80, `小预算输出 ${tiny.length} 必须 ≤ 80`)
  assert.ok(tiny.includes('条记忆存在冲突'), '小预算下必须退化到汇总行')
})

// ===========================================================================
// [4] render 有 L2 候选时可能整体退化成指路行
// 旧行为：冲突块把 L2 可用额度算成负数 → 一条都进不去 → 落到
//   `有 1 条相关记忆，可用 memory_search 查看`（29 字），L1/L2 内容整体丢失。
// 新行为：只有"确实一条都放不下"才允许指路行。
// ===========================================================================
test('render：有 L2 候选时必须至少放 1 条，不得退化成指路行', () => {
  const out = render({
    l1: [{ id: 'm1', title: 'L1 条目一' }],
    l2: [{ id: 'x1', title: 'L2 条目' }],
    budget: POOL,
    conflicts: Array.from({ length: 200 }, (_, i) => `c-${i}`),
  })
  assert.ok(out.startsWith('【记忆】'), `不得退化成指路行，实得：${JSON.stringify(out.slice(0, 40))}`)
  assert.ok(out.includes('L1 条目一'), 'L1 内容必须保留')
  assert.ok(out.includes('L2 条目'), 'L2 候选必须至少放 1 条进去')
  assert.ok(out.length <= POOL_CAP)

  // 真正放不下时才允许指路行（1 条 80 字标题 + 40 字符总预算）。
  const tiny = render({
    l1: [],
    l2: [{ id: 'z1', title: 'x'.repeat(80) }],
    budget: { l1: 20, l2: 20 },
    conflicts: [],
  })
  assert.equal(tiny, '有 1 条相关记忆，可用 memory_search 查看', '一条都放不下时才退化')
})

// ===========================================================================
// [5] normalizeText 截断切断代理对
// 旧行为：t.slice(0, 8192) —— 8191 个 a + 😀（占 8191/8192）时末位留下孤立高代理
//   0xd83d，落库 / JSON 序列化后变 U+FFFD（下面断言旧代码实测会红）。
// ===========================================================================
test('normalizeText：按 code point 截断，不产生孤立代理', () => {
  // 边界正好落在 emoji 的代理对中间。
  const cut = normalizeText('a'.repeat(K.MAX_TEXT - 1) + '😀 tail')
  assert.equal(hasLoneSurrogate(cut), false, '截断结果不得含孤立代理')
  assert.equal(cut.length, K.MAX_TEXT - 1, '整个 emoji 一起丢，长度 8191 而不是 8192')
  assert.ok(cut.endsWith('a'), '截断点前的最后一个完整字符必须保留')
  assert.ok(!cut.includes('\ufffd'))

  // 另一侧：emoji 完整落在预算内时不得被误删。
  const kept = normalizeText('a'.repeat(K.MAX_TEXT - 2) + '😀 tail')
  assert.equal(kept.length, K.MAX_TEXT)
  assert.equal(kept.endsWith('😀'), true, '完整放进预算的 emoji 必须保留')
  assert.equal(hasLoneSurrogate(kept), false)

  // 常规归一化行为不变（幂等 + 空白折叠）。
  assert.equal(normalizeText('  a\n\n\n\nb  '), 'a\n\nb')
})

// ===========================================================================
// [6] 软删后同内容 remember 被判 noop，行永远停在 deleted
// 旧行为：writeMemory 先 findByHash，命中就 { action:'noop' } —— 用户显式"记住"
//   被静默忽略，行停在 deleted、valid_to 不清（旧代码实测 action=noop status=deleted）。
// 新行为：复活该行（setStatus active 清 valid_to）+ 补一条 history(reason='update')。
// ===========================================================================
test('write：软删后同内容 remember 必须复活（revived），不是 noop', async () => {
  const deps = { db, repo, probe: async () => [], now: () => T0, scope: 'global', sessionId: 'fix-backlog' }
  const input = { kind: 'note', category: 'fact', title: '软删复活 记忆', text: '软删复活 正文 zzz' }

  const first = await writeMemory(deps, input)
  assert.equal(first.action, 'create')

  repo.setStatus(db, first.id, 'deleted', T0 + 1)
  assert.equal(repo.getMemory(db, first.id).status, 'deleted')

  const second = await writeMemory({ ...deps, now: () => T0 + 2 }, input)
  assert.equal(second.action, 'revived', '同 hash 命中非 active 行必须复活，而不是 noop')
  assert.equal(second.id, first.id, '复活的是同一行，不新增条目')

  const row = repo.getMemory(db, second.id)
  assert.equal(row.status, 'active')
  assert.equal(row.valid_to, null, '复活必须清 valid_to')
  assert.equal(row.superseded_by, null)

  const hist = repo.historyOf(db, second.id)
  assert.equal(hist.length, 1, '复活要留一条历史快照')
  assert.equal(hist[0].reason, 'update', 'insertHistory 只接受 update/supersede，复活用 update')

  // 复活之后再写同样内容 → 已 active，退回 noop（幂等语义保留）。
  const third = await writeMemory({ ...deps, now: () => T0 + 3 }, input)
  assert.equal(third.action, 'noop')
  assert.equal(repo.getMemory(db, first.id).status, 'active')
})

// ---------------------------------------------------------------------------

console.log('\nfix-backlog：qa M2 复核的 6 条缺陷')
let passed = 0
const failures = []
try {
  for (const { name, fn } of cases) {
    try {
      await fn()
      passed += 1
      console.log(`  ✓ ${name}`)
    } catch (err) {
      failures.push({ name, err })
      console.log(`  ✗ ${name}\n      ${err?.message ?? err}`)
    }
  }
} finally {
  // Windows 下必须先关库再删目录
  try {
    db.close()
  } catch {}
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {}
}

console.log(`\n${passed} passed, ${failures.length} failed`)
if (failures.length) {
  console.log('fix-backlog.test FAILED')
  process.exitCode = 1
} else {
  console.log('fix-backlog.test OK')
}