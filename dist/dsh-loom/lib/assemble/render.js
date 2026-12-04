// dsh-loom 注入文本渲染（design/04-IMPL.md §11，PLAN §2 L5）。
//
// ★ 纯函数：同输入必须逐字节相同。
//   - 不读 Date.now() / 不读环境 / 不排序不确定集合（一律按入参顺序）
//   - 不出现"最近 / 上次 / 今天"等相对时间表述（行里只有 title / id / snippet）
//   - 不做任何 IO
//
// 输出形态：
//   【记忆】
//   · {title} [{id}]                        ← L1（≤ K.L1_MAX_ITEMS 条，只给标题）
//   · {title} [{id}] —— {snippet}            ← L2（按详细度附摘要）
//   ⚠ 与 [{id}] 存在冲突，建议先确认          ← conflicts 明细
//   ⚠ 共 N 条记忆存在冲突，建议先确认          ← conflicts 汇总（明细放不下时）
//
// 预算纪律（qa M2 复核的两条缺陷都在这里）：
//   ① conflicts 行**计入** l1+l2 预算：超了按"明细 → 汇总行 → 不出现"截断，
//      不会再出现"200 条冲突把 4522 字塞进 1400 预算"。
//   ② 有 L2 候选时，只要任何一档还能放下 1 条就优先放 1 条；整体退化成指路行
//      只在"一条都放不下"时发生（旧版会因为冲突块把 L2 挤没而退化成 29 字指路行）。
//
// 截断阶梯（全程 ≤ budget.l1 + budget.l2，且 L1 段 ≤ budget.l1）：
//   条数 3→2→1 → 详细度 full→summary→title → L1 b.l1→b.l1/2 → 只留一行指路。

import { K } from '../core.js'
import { budgetFor, fit, itemLine, truncateLadder } from './budget.js'

export const HEADER = '【记忆】'

/** 阶梯最后一档：内容全砍，只留一句指路。 */
export function pointerLine(n) {
  return `有 ${n} 条相关记忆，可用 memory_search 查看`
}

/** 冲突汇总行：明细放不下时的兜底——"存在冲突"不能被预算静默吃掉。 */
export function conflictSummary(n) {
  return `⚠ 共 ${n} 条记忆存在冲突，建议先确认`
}

function nonNeg(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(0, n) : fallback
}

function normBudget(budget) {
  if (typeof budget === 'number') {
    return { l1: 0, l2: nonNeg(budget, 0), maxItems: K.L2_MAX_ITEMS }
  }
  if (!budget || typeof budget !== 'object') return budgetFor('full')
  // 缺省字段按 0 处理：调用方没给预算就是没预算，避免"悄悄按满预算注入"
  return {
    l1: nonNeg(budget.l1, 0),
    l2: nonNeg(budget.l2, 0),
    maxItems: Math.min(nonNeg(budget.maxItems, K.L2_MAX_ITEMS), K.L2_MAX_ITEMS),
  }
}

function usable(list) {
  return (Array.isArray(list) ? list : []).filter(
    (x) => x && x.id != null && String(x.title ?? '').trim() !== '',
  )
}

/**
 * conflicts 条目可以是 id 字符串，或 { id?, with|other|conflictsWith|ref }。
 * 行里显示的是"与之冲突的那条"的 id。
 */
function conflictLines(conflicts) {
  const out = []
  const seen = new Set()
  for (const c of Array.isArray(conflicts) ? conflicts : []) {
    if (!c) continue
    const raw =
      typeof c === 'string'
        ? c
        : c.with ?? c.other ?? c.conflictsWith ?? c.ref ?? c.id
    if (raw == null) continue
    const key = String(raw)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(`⚠ 与 [${key}] 存在冲突，建议先确认`)
  }
  return out
}

/** 若干行在给定宽度里的实际占用（含行间换行），与最终 print 口径一致。 */
function blockWidth(lines) {
  let n = 0
  for (let i = 0; i < lines.length; i++) n += lines[i].length + (i ? 1 : 0)
  return n
}

/**
 * 在 width 个字符内排冲突行：先保"存在冲突"的汇总行，再按入参顺序尽量多留明细。
 * 返回 [] 表示连汇总行都放不下（让位给记忆内容，但绝不越预算）。
 */
function fitConflicts(lines, width) {
  if (!lines || !lines.length) return []
  const w = Math.floor(Number(width))
  if (!Number.isFinite(w) || w <= 0) return []
  if (blockWidth(lines) <= w) return lines.slice() // 放得下：保持旧输出（明细行）
  for (let k = lines.length - 1; k >= 0; k--) {
    const block = [conflictSummary(lines.length - k), ...lines.slice(0, k)]
    if (blockWidth(block) <= w) return block
  }
  return []
}

export function render({ l1 = [], l2 = [], budget, conflicts = [] } = {}) {
  const b = normBudget(budget)
  const cap = b.l1 + b.l2
  // 连表头都放不下 → 不注入（tier='none' 走这里）
  if (cap < HEADER.length) return ''

  const l1Items = usable(l1).slice(0, K.L1_MAX_ITEMS)
  const l1Ids = new Set(l1Items.map((x) => String(x.id)))
  // 同一条既在 L1 又在 L2 时只显示一次（L1 优先），保证输出可预期
  const l2Items = usable(l2).filter((x) => !l1Ids.has(String(x.id)))
  if (!l1Items.length && !l2Items.length) return ''

  const warnLines = conflictLines(conflicts)
  const l1Lines = l1Items.map((x) => itemLine(x, 'title'))
  const wantL2 = l2Items.length > 0 && b.maxItems > 0 && b.l2 > 0

  /**
   * 按给定 L1 上限拼一次。三段都"先量再加"，所以 text.length 天然 ≤ cap：
   *   表头 + L1  ≤ min(l1Cap, cap)
   *   L2 块      ≤ min(b.l2, 剩余)
   *   conflicts  ≤ 剩余（明细放不下 → 汇总行 → 不出现）
   * @returns {{text: string, included: number}} included = 实际纳入的 L2 条数
   */
  const build = (l1Cap) => {
    const regionCap = Math.max(HEADER.length, Math.min(l1Cap, cap))
    let text = fit([HEADER, ...l1Lines].join('\n'), regionCap)

    // ① 给冲突汇总行预留位置（否则 L2 会把冲突提示整体挤掉）；
    //    但预留不能把 L2 的"至少一条"也挤掉 —— 记忆内容优先于告警。
    let reserve = 0
    if (warnLines.length && wantL2) {
      const need = conflictSummary(warnLines.length).length
      let minItem = Infinity
      for (const x of l2Items) minItem = Math.min(minItem, itemLine(x, 'title').length)
      if (need + 1 + minItem <= cap - text.length - 1) reserve = need
    }

    // ② L2：截断阶梯（条数 → 详细度）
    let included = 0
    const bodyRoom = Math.max(0, cap - text.length - 1 - reserve)
    if (wantL2 && bodyRoom > 0) {
      const l2Cap = Math.min(b.l2, bodyRoom)
      const { items } = truncateLadder(l2Items, { l2: l2Cap, maxItems: b.maxItems })
      if (items.length) {
        const block = items.map((x) => itemLine(x, x.detail)).join('\n')
        // 防御：记账口径若与实测有偏差，宁可不加也不越预算
        if (text.length + 1 + block.length <= cap) {
          text += `\n${block}`
          included = items.length
        }
      }
    }

    // ③ conflicts：计入剩余预算，超了按重要性截断
    if (warnLines.length) {
      const sep = text.length ? 1 : 0
      const block = fitConflicts(warnLines, cap - text.length - sep)
      if (block.length) text += `${text.length ? '\n' : ''}${block.join('\n')}`
    }

    if (text.length > cap) text = fit(text, cap) // 最后一道防线（理论上到不了）
    return { text, included }
  }

  // 逐档降级 L1 给 L2 腾地方。有 L2 候选时，任何一档能放下 ≥1 条就直接用；
  // 否则才考虑退化（先保 L1 正文，最后才是指路行）。
  for (const l1Cap of [b.l1, Math.floor(b.l1 / 2)]) {
    const r = build(l1Cap)
    if (r.text.length > cap) continue // 防御
    if (!r.text.includes('\n')) continue // 只剩表头 = 没有可注入的内容
    if (wantL2 && r.included === 0) continue // 一条 L2 都放不下 → 继续降级 L1
    return r.text
  }

  // 到这里：没有 L2 候选，或有 L2 候选但任何一档都放不下一条。
  const l1Only = build(b.l1)
  if (l1Only.text.includes('\n')) return l1Only.text // L1 正文也是真实内容，不拿指路行换掉
  if (l2Items.length) {
    const p = pointerLine(l2Items.length)
    if (p.length <= cap) return p
  }
  return l1Only.text.includes('\n') ? l1Only.text : ''
}