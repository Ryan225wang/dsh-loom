// RRF 融合（design/04-IMPL.md §7，PLAN §2 L4）。
//
// 职责边界：**只做排序**。不读 memory 表、不做 scope/status/seen 过滤——
// 那是 retrieve/rank.js 的事。也**不 import lib/index/***：三种通道的并行实现
// 只需交出 `{ id, rank }`（rank 从 1 开始），本模块对它们一无所知。
//
// 容错约定（通道可能还没上线 / 降级成空数组）：
//   - channels 不是数组、元素不是对象、name 为空、hits 不是数组 → 跳过该通道；
//   - hit 缺 id / id 为空 → 跳过该条；rank 非法 → 退化为数组下标 + 1；
//   - 通道名不在 weights 里（含 toString 这类原型链名字）→ 兜底权重 1.0，绝不产出 NaN；
//   - 同名通道出现多次（如 exactStrong + exactWeak 都叫 exact）→ 合并成一个通道，
//     每个 id 每通道只计一次，名次取最好的（最小）那个。

import { K } from '../core.js'

/** 未知通道名的兜底权重：与 dense/sparse 同权，避免 undefined 参与除法。 */
const NEUTRAL_WEIGHT = 1

/**
 * 倒数排名融合：`rrf(id) = Σ_c w[c] / (k + rank_c(id))`。
 *
 * @param {{name: string, hits?: {id: string, rank?: number}[]}[]} channels
 * @param {{k?: number, weights?: Record<string, number>}} [opts]
 *   k 缺省 K.RRF_K；weights 缺省 K.W
 * @returns {{id: string, rrf: number, ranks: Record<string, number>}[]}
 *   每个 id 只出现一次；按 rrf 降序，同分按 id 码位升序（与输入顺序无关，保证确定性）。
 */
export function rrf(channels, opts = {}) {
  const o = opts ?? {}
  const k = normalizeK(o.k)
  const weights = o.weights ?? K.W
  const acc = new Map() // id -> { id, rrf, ranks: Map<channelName, rank> }

  for (const [name, ranks] of channelHits(channels)) {
    const w = weightOf(weights, name)
    for (const [id, rank] of ranks) {
      let entry = acc.get(id)
      if (!entry) {
        entry = { id, rrf: 0, ranks: new Map() }
        acc.set(id, entry)
      }
      entry.rrf += w / (k + rank)
      const prev = entry.ranks.get(name)
      if (prev === undefined || rank < prev) entry.ranks.set(name, rank)
    }
  }

  const out = []
  for (const entry of acc.values()) {
    // 用 fromEntries 而不是对象赋值：通道名是外部输入，'__proto__' 之类不能改原型
    out.push({ id: entry.id, rrf: entry.rrf, ranks: Object.fromEntries(entry.ranks) })
  }
  return out.sort(compareFused)
}

/** 确定性排序：rrf 降序，同分按 id 码位升序（不用 localeCompare，避免受运行环境影响）。 */
export function compareFused(a, b) {
  if (b.rrf !== a.rrf) return b.rrf - a.rrf
  const x = String(a.id)
  const y = String(b.id)
  return x < y ? -1 : x > y ? 1 : 0
}

// ---------------------------------------------------------------------------

/**
 * 把 channels 规整成 `[name, Map<id, bestRank>]`，同名通道在这里合并。
 * 用生成器是为了让 rrf 主循环保持「先按通道、后按命中」的累加顺序。
 */
function* channelHits(channels) {
  if (!Array.isArray(channels)) return
  const grouped = new Map()

  for (const channel of channels) {
    if (!channel || typeof channel !== 'object') continue
    const name = typeof channel.name === 'string' ? channel.name.trim() : ''
    if (!name) continue
    if (!Array.isArray(channel.hits)) continue

    let ranks = grouped.get(name)
    if (!ranks) {
      ranks = new Map()
      grouped.set(name, ranks)
    }
    channel.hits.forEach((hit, index) => {
      if (!hit || typeof hit !== 'object') return
      const id = typeof hit.id === 'string' ? hit.id : ''
      if (!id) return
      const rank = normalizeRank(hit.rank, index)
      const prev = ranks.get(id)
      if (prev === undefined || rank < prev) ranks.set(id, rank)
    })
  }

  yield* grouped
}

function normalizeRank(rank, index) {
  const n = Number(rank)
  if (Number.isFinite(n) && n >= 1) return n
  return index + 1 // 调用方没给 / 给了非法 rank：按数组顺序（1 起）
}

function normalizeK(k) {
  const n = Number(k)
  if (!Number.isFinite(n) || n < 0) return K.RRF_K
  return n
}

function weightOf(weights, name) {
  if (!weights || typeof weights !== 'object') return NEUTRAL_WEIGHT
  if (!Object.prototype.hasOwnProperty.call(weights, name)) return NEUTRAL_WEIGHT
  const w = Number(weights[name])
  return Number.isFinite(w) ? w : NEUTRAL_WEIGHT
}