// 排序与放行：把候选（{id, rank} 或 RRF 融合项 {id, rrf}）落到主表行上，
// 做过滤 → 微调 → 阈值。base 是纯相关性基数，final = base + importance/recency 微调。
// 放行判据见 admit()：绝对地板 θ_abs + 相对分离 θ_rel（旧版只看绝对 θ，实质失效）。

import { K, jaccard, recency } from '../core.js'
import { effectiveScore } from '../lifecycle/score.js'

/** IN 列表分片，避开 SQLITE_MAX_VARIABLE_NUMBER。 */
const CHUNK = 400


/** includeSuperseded=true 时仍然只放出版本链，不放 expired/deleted（DATA §6）。 */
const WITH_SUPERSEDED = new Set(['active', 'superseded'])

/**
 * @param {object} ctx
 * @param {import('node:sqlite').DatabaseSync} ctx.db
 * @param {{id: string, rank?: number, rrf?: number}[]} ctx.candidates 通道命中（rank 从 1 开始）
 * @param {string} [ctx.scope] 当前库的 scope；行 scope 等于它或 'global' 才留
 * @param {boolean} [ctx.includeSuperseded]
 * @param {Set<string>|string[]|Map<string, any>} [ctx.seen]
 * @param {number} [ctx.now]
 * @returns {{id: string, rank: number, base: number, final: number, row: object}[]} 按 final 降序
 */
export function rank({ db, candidates, scope, includeSuperseded = false, seen, now = Date.now() } = {}) {
  const list = normalizeCandidates(candidates)
  if (!db || !list.length) return []

  const rows = loadRows(db, list.map((c) => c.id))
  const isSeen = seenMatcher(seen)
  const out = []
  const scored = []

  for (const c of list) {
    const row = rows.get(c.id)
    if (!row) continue // 索引里有、主表没有：脏索引，丢掉
    if (scope && row.scope !== scope && row.scope !== 'global') continue
    if (includeSuperseded ? !WITH_SUPERSEDED.has(row.status) : row.status !== 'active') continue
    // 双强度：archived 的记忆默认不参与检索；dormant 仍可（它只是"久未用"，
    // 不是"不该被找到"）。history/deep 模式放宽，让旧版本能被拿回来。
    if (!includeSuperseded && row.stage === 'archived') continue
    // dormant = 久未使用。它不该被排除（证据还要能查到），但要给活跃记忆让位，
    // 否则"降级"只是改了个字段，噪声一点没少。折扣在下面 final 里扣。
    if (isSeen(row.id)) continue

    const importance = clamp01(row.importance)
    // 价值分优先：score 是写入时定的（agent 显式给或启发式兜底），命中还会往上加；
    // 老数据没有 score，effectiveScore 自动回落到 importance。
    // ★ 保留绝对值，但真正参与打分的是**候选集内分位**（见下方 relValue）：
    //   绝对分只落在 0.35~0.50 这一窄带时，A_IMP×score 的跨度只有 0.004，等于常数。
    const value = effectiveScore(row)
    const ts = row.updated_at ?? row.created_at ?? now
    // M2：上游可能是 RRF 融合结果（带 rrf），也可能只是单通道（带 rank）。
    // 统一成"相关性基数"，量级都在 1/60 左右，加法微调才不会被压平。
    // 注意：base 只含相关性，不含 importance/recency —— admit 的比例判据必须作用在它上面。
    const base = relevanceOf(c)
    scored.push({
      id: row.id, rank: c.rank, base, row, ts,
      value: Number.isFinite(value) ? value : importance,
    })
  }

  // ---- 价值分的**相对归一化** ----
  // 为什么：启发式分数只在 0.35~0.50 之间，绝对加权后跨度 0.004，和常数没区别。
  // 改成"本批候选内的分位"（0~1 均匀），A_IMP 才真的能拉开位次。
  // 只有 1 条候选时无分位可言，退化为 0.5（中性）。
  const n = scored.length
  const rankedByValue = [...scored].sort((a, b) => b.value - a.value || String(a.id).localeCompare(String(b.id)))
  rankedByValue.forEach((x, i) => {
    x.relValue = n > 1 ? 1 - i / (n - 1) : 0.5
  })

  for (const x of scored) {
    out.push({
      id: x.id,
      rank: x.rank,
      base: x.base,
      final: Math.max(0, x.base - (x.row.stage === 'dormant' ? K.DORMANT_PENALTY : 0))
        + K.A_IMP * x.relValue + K.B_REC * recency(x.ts, x.row.category ?? 'digest', now),
      relValue: Number(x.relValue.toFixed(4)),
      row: x.row,
    })
  }

  return out.sort((a, b) => b.final - a.final)
}

/**
 * 候选的**相关性基数**：优先 rank() 算好的 base，其次上游 RRF 融合值，
 * 最后才回落 final（老调用方/老测试只给 final）。
 * 为什么不直接用 final 做比例判据：final = base + A_IMP·imp + B_REC·rec，
 * 两个微调项合计最多 +0.04，和 RRF 基数（≈0.0164）同阶 —— 用 final 卡比例会被
 * importance / recency 淹没，判据又退化成"重要度高就放行"。
 */
export function relevanceOf(c) {
  const base = Number(c?.base)
  if (Number.isFinite(base)) return base
  const rrf = Number(c?.rrf)
  if (Number.isFinite(rrf)) return rrf
  const fin = Number(c?.final)
  if (Number.isFinite(fin)) return fin
  const rank = Number(c?.rank)
  return K.W.exact / (K.RRF_K + (Number.isFinite(rank) && rank > 0 ? rank : 1))
}

/**
 * 是否放行注入。判据 = 绝对地板 + 相对分离（两条都成立）：
 *
 *   ① top1 >= θ_abs（默认 K.THETA）
 *      —— 只滤掉低于"单通道 rank-1 基数(≈1/61)"的残渣（主要来自边扩展衰减项）。
 *         单靠它拦不住擦边命中：任何通道把谁排第一，基数就已经 1/61 > 0.012。
 *   ② 样本 >= K.THETA_MIN_N 时，top1 >= θ_rel × median(本批基数)
 *      —— 相对判据。问的是"top1 相对同批典型水平有没有断层"：
 *         多通道一致 / 通道内断层第一 → 满足；某通道连着交回 1..5 名 → 中位数被顶高，
 *         比例接近 1，判为擦边并拒绝。
 *      —— 候选不足 K.THETA_MIN_N 条时跳过（库里只有两三条时同分是常态，
 *         中位数没有统计意义，避免把"库太小"误判成"弱信号"）。
 *
 * @param {{final?: number, base?: number, rrf?: number, rank?: number}[]} candidates
 *   rank() 的输出（带 base）或裸 {final}
 * @param {number} exactStrongCount exact 强命中条数（>0 直接放行）
 * @param {number} [theta] 绝对地板，缺省 K.THETA
 */
export function admit(candidates, exactStrongCount = 0, theta = K.THETA) {
  if (exactStrongCount > 0) return true
  const list = (Array.isArray(candidates) ? candidates : []).filter(
    (c) => c && typeof c === 'object',
  )
  if (!list.length) return false

  const floor = Number.isFinite(Number(theta)) ? Number(theta) : K.THETA
  const scores = list.map(relevanceOf).filter(Number.isFinite)
  if (!scores.length) return false

  let top1 = -Infinity
  for (const s of scores) if (s > top1) top1 = s
  if (!(top1 >= floor)) return false // 绝对地板（|0 也给 false）

  if (scores.length >= Math.max(2, K.THETA_MIN_N)) {
    const med = median(scores)
    if (med > 0 && top1 < K.THETA_REL * med) return false // 相对分离不足 = 擦边
  }
  return true
}

/**
 * 稀疏通道的相对判据（消费侧）：按**本次查询**的最高分归一化后再卡比例。
 * 尺度不变：整批得分同乘任意正数 c，保留集合不变（旧的绝对分阈值做不到）。
 * 入参必须带 score（`{id, score}`）；通道层 searchSparse 现在只交 `{id, rank}`，
 * 所以接线还需要 index.js 在拿到命中后过一道（不在本次可改范围）。
 *
 * @param {{id: string, score: number, rank?: number}[]} hits
 * @param {number} [ratio] 缺省 K.SPARSE_MIN_RATIO
 * @returns {object[]} 保留的命中（有 rank 的按保留顺序重排名次）
 */
export function pruneWeakSparse(hits, ratio = K.SPARSE_MIN_RATIO) {
  const r = Number(ratio)
  const keep = Number.isFinite(r) && r > 0 && r <= 1 ? r : K.SPARSE_MIN_RATIO
  const list = (Array.isArray(hits) ? hits : [])
    .filter((h) => h && h.id != null && Number.isFinite(Number(h.score)))
    .map((h) => ({ ...h, score: Number(h.score) }))
  if (!list.length) return []

  let top = -Infinity
  for (const h of list) if (h.score > top) top = h.score
  if (!(top > 0)) return []

  return list
    .filter((h) => h.score >= keep * top)
    .map((h, i) => (Number.isFinite(Number(h.rank)) ? { ...h, rank: i + 1 } : h))
}

/** 中位数：偶数个取中间两个的平均（确定性，不依赖排序稳定性）。 */
function median(values) {
  const xs = values.slice().sort((a, b) => a - b)
  if (!xs.length) return 0
  const mid = xs.length >> 1
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2
}

/**
 * MMR 去重：标题 Jaccard > MMR_DUP 视为重复直接丢，其余按 λ 打分做多样性。
 * @param {{final: number, row?: {title?: string}}[]} cands
 * @param {number} n
 * @param {number} [lambda]
 */
export function mmr(cands, n, lambda = K.MMR_LAMBDA) {
  const pool = (Array.isArray(cands) ? cands : []).filter(Boolean)
  const limit = Math.max(0, Math.floor(Number(n) || 0))
  const picked = []

  while (picked.length < limit) {
    let best = null
    let bestScore = -Infinity
    for (const c of pool) {
      if (picked.includes(c)) continue
      let dup = false
      let sim = 0
      for (const p of picked) {
        const j = jaccard(titleOf(c), titleOf(p))
        if (j > K.MMR_DUP) {
          dup = true
          break
        }
        if (j > sim) sim = j
      }
      if (dup) continue
      const s = lambda * (c.final ?? 0) - (1 - lambda) * sim
      if (s > bestScore) {
        bestScore = s
        best = c
      }
    }
    if (!best) break
    picked.push(best)
  }
  return picked
}

// --------------------------------------------------------------------------

function loadRows(db, ids) {
  const map = new Map()
  for (let i = 0; i < ids.length; i += CHUNK) {
    const chunk = ids.slice(i, i + CHUNK)
    // 用 SELECT * 而不是列白名单：白名单已经三次静默丢字段
    // （score 丢过两次、stage/superseded_by/stale_reason 一次），
    // 每次的症状都是「某个功能悄悄不生效」，排查成本极高。
    const sql = `SELECT * FROM memory WHERE id IN (${chunk.map(() => '?').join(', ')})`
    for (const row of db.prepare(sql).all(...chunk)) map.set(row.id, row)
  }
  return map
}

/** 同一 id 多次出现时取最好的 rank / 最大的 rrf（rrf 必须带下去，别在规整阶段丢掉）。 */
function normalizeCandidates(candidates) {
  const best = new Map()
  const arr = Array.isArray(candidates) ? candidates : []
  arr.forEach((c, i) => {
    const id = typeof c === 'string' ? c : c?.id
    if (id == null || id === '') return
    const rank = Number(c?.rank)
    const r = Number.isFinite(rank) && rank > 0 ? rank : i + 1
    const rawRrf = Number(c?.rrf)
    const rrf = Number.isFinite(rawRrf) ? rawRrf : undefined
    const key = String(id)
    const prev = best.get(key)
    if (!prev) {
      best.set(key, { id: key, rank: r, rrf })
      return
    }
    // 旧代码在这里只留 {id, rank}，把上游 RRF 融合值丢了 —— 于是 rank() 里
    // "带 rrf 就走融合基数"的分支在生产路径上永远是死代码，多通道一致的强命中
    // 和单通道擦边命中拿到同样的基数。这里必须把 rrf 带下去。
    best.set(key, {
      id: key,
      rank: Math.min(prev.rank, r),
      rrf: maxDefined(prev.rrf, rrf),
    })
  })
  return [...best.values()]
}

function maxDefined(a, b) {
  if (a === undefined) return b
  if (b === undefined) return a
  return a >= b ? a : b
}

function seenMatcher(seen) {
  if (!seen) return () => false
  if (seen instanceof Set) return (id) => seen.has(id)
  if (Array.isArray(seen)) {
    const set = new Set(seen.map(String))
    return (id) => set.has(id)
  }
  if (typeof seen.has === 'function') return (id) => seen.has(id)
  return () => false
}

function titleOf(c) {
  const t = c?.row?.title ?? c?.title
  return typeof t === 'string' ? t : ''
}

function clamp01(n) {
  const x = Number(n)
  if (!Number.isFinite(x)) return 0
  return Math.min(1, Math.max(0, x))
}