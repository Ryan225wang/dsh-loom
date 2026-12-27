// 极性判断：识别"同一件事被说反了"。
//
// 为什么要它：现在的归并只处理"相似"（≥0.88），完全处理不了"互斥"——
// "部署前必须跑 migrate" 和 "部署前不要跑 migrate" 会作为两条无关记忆共存，
// 而且检索时同等权重。schema 里的 contradicts 边从来没被写过一次。
//
// 判据（宁可漏判不可误判）：
//   1. 同 category
//   2. 相似度落在 [0.55, MERGE_S) —— 太低是无关，太高是同一句话（会被归并）
//   3. 极性不同：一边带否定词、另一边不带
// 数字冲突单独处理：同主题但关键数字不同，也视为矛盾。

/** 否定/禁止类标记。中文按子串，英文按词边界。 */
const NEG_ZH = ['不要', '不能', '不可', '别', '禁止', '避免', '无需', '不用', '不需要', '不再', '不允许', '切勿', '勿']
const NEG_EN = ['not', 'never', 'avoid', "don't", 'dont', 'no longer', 'without', 'cannot', "can't", 'do not', 'must not']

/** 强肯定标记：出现时把"另一侧"视作否定。 */
// 注意：不能收 '要' —— 它是 '不要' 的子串，会把否定句误判成"也含肯定"
const POS_ZH = ['必须', '一定', '务必', '应该', '需要', '记得', '务必']
const POS_EN = ['must', 'always', 'should', 'required', 'need to']

function hasAny(text, list) {
  const s = String(text ?? '').toLowerCase()
  return list.some((w) => (w.length > 2 && /^[a-z']+$/.test(w) ? new RegExp(`\\b${w}\\b`, 'i').test(s) : s.includes(w)))
}

/**
 * 一段文本的极性。
 * @returns {{negated:boolean, asserted:boolean, numbers:string[]}}
 */
export function polarityOf(text) {
  const s = String(text ?? '')
  const negated = hasAny(s, NEG_ZH) || hasAny(s, NEG_EN)
  // 判断"肯定"前先把否定词挖掉：否则 "不要…必须" 这类句子两边都命中，极性判不出来
  let rest = s
  for (const w of [...NEG_ZH, ...NEG_EN]) rest = rest.split(w).join(' ')
  const asserted = hasAny(rest, POS_ZH) || hasAny(rest, POS_EN)
  // 数字（含版本号/端口/尺寸）：用来识别"同一件事的两组不同取值"
  const numbers = (s.match(/\b\d+(?:\.\d+)*\b/g) ?? []).filter((n) => n.length <= 8)
  return { negated, asserted, numbers }
}

/**
 * 判断两条记忆是否互斥。
 * @param {{category:string,title:string,text:string}} a 新写入
 * @param {{category:string,title:string,text:string}} b 已有
 * @param {number} similarity 0~1
 * @returns {{contradicts:boolean, reason:string}}
 */
export function detectContradiction(a, b, similarity) {
  if (!a || !b) return { contradicts: false, reason: '' }
  if (a.category !== b.category) return { contradicts: false, reason: 'category-mismatch' }
  const sim = Number(similarity)
  if (!Number.isFinite(sim) || sim < 0.55 || sim >= 0.88) {
    return { contradicts: false, reason: 'similarity-out-of-range' }
  }

  const pa = polarityOf(`${a.title}\n${a.text}`)
  const pb = polarityOf(`${b.title}\n${b.text}`)

  // ① 先看数字：同一主题但关键数字不重叠 → 版本/端口/阈值被改了。
  //    放在极性之前，因为"数字不同"比"某个句子里恰好有个'别'字"更具体。
  if (pa.numbers.length && pb.numbers.length) {
    const sa = new Set(pa.numbers)
    const sb = new Set(pb.numbers)
    const overlap = [...sa].some((n) => sb.has(n))
    if (!overlap) return { contradicts: true, reason: 'numeric-conflict' }
  }

  // ② 一边否定、另一边是肯定断言 → 互斥
  const aNeg = pa.negated && !pa.asserted
  const bNeg = pb.negated && !pb.asserted
  if (aNeg !== bNeg) return { contradicts: true, reason: 'polarity' }

  return { contradicts: false, reason: '' }
}