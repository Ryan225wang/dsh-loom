// dsh-loom 注入预算 + 截断阶梯（design/04-IMPL.md §10，PLAN §2 L5）。
//
// 本文件同时是"条目行文本"的唯一来源：预算测量（truncateLadder）和最终排版
// （render）必须用同一个 itemLine，否则字符预算会随两处格式漂移而失真。
//
// 纯函数、无 IO、不读时钟。

import { K } from '../core.js'

export const TIERS = ['full', 'half', 'l1only', 'none']
export const DETAILS = ['full', 'summary', 'title']

/** 各详细度附带的 snippet 字符数；title 不附（PLAN L5：L2 允许附 —— snippet）。 */
export const SNIPPET_CHARS = { full: 60, summary: 32, title: 0 }

function collapse(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

function toInt(v) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0
}

/** 压力 → 档位。<60% full / 60–80% half / 80–90% l1only / ≥90% none。 */
export function tier(pressure) {
  const p = Number(pressure)
  // NaN / 非数：三档比较全为 false，落到 none（宁可少注入，不可超预算）
  if (p < 0.60) return 'full'
  if (p < 0.80) return 'half'
  if (p < 0.90) return 'l1only'
  return 'none'
}

/** 档位 → 字符/条数配额。所有数值来自 K，禁止就地写死。 */
export function budgetFor(t) {
  switch (t) {
    case 'full':
      return { l1: K.L1_CHARS, l2: K.L2_CHARS, maxItems: K.L2_MAX_ITEMS }
    case 'half':
      return { l1: K.L1_CHARS, l2: K.L2_CHARS / 2, maxItems: Math.max(1, K.L2_MAX_ITEMS - 1) }
    case 'l1only':
      return { l1: K.L1_CHARS / 2, l2: 0, maxItems: 0 }
    default:
      return { l1: 0, l2: 0, maxItems: 0 }
  }
}

/**
 * 截断到 max 字符，尽量落在条目边界（整行）。
 * 一行都放不下时才对首行硬切（不切断代理对）。
 */
export function fit(text, max) {
  const s = String(text ?? '')
  const m = toInt(max)
  if (!s || m <= 0) return ''
  if (s.length <= m) return s

  const kept = []
  let used = 0
  for (const line of s.split('\n')) {
    const cost = used + (kept.length ? 1 : 0) + line.length
    if (cost > m) break
    kept.push(line)
    used = cost
  }
  if (kept.length) return kept.join('\n')

  let end = m
  const code = s.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1 // 别切半个代理对
  return s.slice(0, end)
}

/** 取条目摘要片段（不跨行）。 */
export function snippetOf(item, chars = SNIPPET_CHARS.full) {
  if (!chars) return ''
  return collapse(item?.snippet ?? item?.text ?? '').slice(0, chars)
}

/**
 * 条目行：`· {title} [{id}]`，detail 为 full/summary 时附 ` —— {snippet}`。
 * render 与 truncateLadder 必须都用它，保证"量出来的宽度"就是"印出来的宽度"。
 */
export function itemLine(item, detail = 'full') {
  const title = collapse(item?.title)
  const date = collapse(item?.date)
  const snip = snippetOf(item, SNIPPET_CHARS[detail] ?? 0)
  // 绝对日期紧跟 id：时序题（"什么时候"）必须能看到时间，且必须是纯函数
  // （日期来自行内时间戳，不读 now，也不输出相对表述）。
  // 失效标记：只在历史模式（行带 validTo）出现。
  // 不带这个标记时，"旧版本"和"当前版本"看起来一样新——这正是知识更新类问题的失败点。
  let expired = ''
  if (Number(item?.validTo) > 0) {
    const d = new Date(Number(item.validTo)).toISOString().slice(0, 10)
    expired = `（已于 ${d} 失效）`
  }
  // 推理链标记：结论本身还"有效"，但它依赖的前提变了 —— 必须让读者知道要重新评估。
  const stale = String(item?.staleReason ?? '').trim()
    ? `【需复核：${String(item.staleReason).slice(0, 80)}】`
    : ''
  return `· ${title} [${item?.id}]${date ? ` (${date})` : ''}${expired}${stale}${snip ? ` —— ${snip}` : ''}`
}

function pack(list, n, detail) {
  return {
    items: list.slice(0, n).map((c) => ({ ...c, detail })),
    mode: detail,
  }
}

/**
 * 阶梯降级：条数 → 详细度。
 *   budget 可以是数字（视为 l2 字符数），或 { l2, maxItems }。
 *   返回 { items, mode }，items[i].detail ∈ DETAILS；mode 为最终采用的详细度，
 *   一条都放不下时 mode='none'（由 render 决定是留指路行还是只留 L1）。
 *
 * 字符口径 = 这些行 join('\n') 的长度，和 render 拼装方式一致。
 */
export function truncateLadder(candidates, budget) {
  const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.id != null)
  const b = typeof budget === 'number' ? { l2: budget, maxItems: list.length } : budget ?? {}
  const chars = toInt(b.l2)
  const maxItems = Math.min(toInt(b.maxItems ?? list.length), list.length)
  if (!list.length || !chars || !maxItems) return { items: [], mode: 'none' }

  const limits = [...new Set([maxItems, 2, 1])]
    .filter((n) => n >= 1 && n <= maxItems)
    .sort((a, b2) => b2 - a)

  const cost = (n, detail) => list.slice(0, n).reduce((s, c, i) => s + itemLine(c, detail).length + (i ? 1 : 0), 0)

  // ① 条数 3→2→1（仍用完整详细度）
  for (const n of limits) {
    if (cost(n, 'full') <= chars) return pack(list, n, 'full')
  }
  // ② 详细度 full→summary→title（只剩 1 条时才有意义）
  for (const detail of ['summary', 'title']) {
    if (cost(1, detail) <= chars) return pack(list, 1, detail)
  }
  // ③ 连标题都放不下
  return { items: [], mode: 'none' }
}