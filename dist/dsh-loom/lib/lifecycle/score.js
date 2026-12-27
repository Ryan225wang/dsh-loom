// 记忆价值分：写入时定分，命中时加成，过期时按分缩放寿命。
//
// 为什么需要它：之前的"重要性"只是用户/模型随手给的 0.5，
// 既不能过滤噪声，也不影响保留时长和注入权重。分数把三件事统一起来：
//   分低 → 不记（阈值）→ 记了也活得短（τ 缩放）→ 注入时排序靠后（rank 权重）
//
// 分从哪来：优先 agent 显式传入（它读得懂语义），缺省走启发式（读不懂语义，只做兜底）。
import { K } from '../core.js'

/** 显式分值域校验。 */
export function clampScore(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(1, Math.max(0, n))
}

/** 取一条记忆的有效分：score 优先，老数据回落到 importance。 */
export function effectiveScore(row) {
  const s = row?.score
  // 注意 Number(null) === 0 是有限数：必须先判空，否则老数据会被当成"0 分"而不是回落
  if (s !== null && s !== undefined && Number.isFinite(Number(s))) {
    return Math.min(1, Math.max(0, Number(s)))
  }
  const legacy = Number(row?.importance)
  return Number.isFinite(legacy) ? Math.min(1, Math.max(0, legacy)) : 0.5
}

/**
 * 启发式兜底评分。
 *
 * 只在 agent 没传分时用。它能识别"像可复用知识"的信号，但读不懂语义，
 * 所以刻意保守：基准分压得低，只有明确的过程性信号才往上抬。
 *
 * @param {{title?:string,text?:string,category?:string,kind?:string}} input
 * @param {{existingSimilarity?:number}} [ctx] 与既有记忆的相似度（越高越不新颖）
 */
export function heuristicScore(input, ctx = {}) {
  const text = String(input?.text ?? '')
  const title = String(input?.title ?? '')
  const all = `${title}\n${text}`
  let score = K.SCORE_BASE            // 0.30：低于阈值，什么都不加就会被丢

  // --- 过程性知识：命令、路径、代码、错误码 —— agent 后续最可能要复用的 ---
  if (/```|\b(npm|pnpm|node|git|docker|curl|python|pip)\b/.test(all)) score += 0.12
  if (/[A-Za-z]:\\|\/(usr|home|tmp|var)\//.test(all)) score += 0.06
  if (/\b[A-Z_]{3,}\b|\b[a-z]+[A-Z][a-zA-Z]+\b/.test(text)) score += 0.05  // 常量/驼峰标识符
  if (/[A-Z]{2,}[-_]\d+|\b\d{3,}\b/.test(text)) score += 0.04              // 错误码、端口、尺寸

  // --- 结论性内容：因为/所以、决定、结论、教训 ---
  if (/结论|决定|选择|因为|所以|教训|注意|必须|不要|优于|不如|推荐/.test(all)) score += 0.10

  // --- 类别先验 ---
  if (input?.category === 'user') score += 0.12      // 用户偏好与身份，长期有效
  if (input?.category === 'lesson') score += 0.10    // 教训，通常可复用
  if (input?.category === 'fact') score += 0.02
  if (input?.category === 'topic') score -= 0.04     // 话题结论容易过期

  // --- 长度：按 code point 计。中文密度高，8 个字就能承载一个事实，
  //     所以阈值比英文低得多；真正该罚的是"量短到没有信息"的那种。 ---
  const len = [...text].length
  if (len < 8) score -= 0.10
  else if (len <= 40) score += 0.05
  else if (len <= 200) score += 0.02
  else if (len > 1200) score -= 0.06

  // --- 新颖度：和已有记忆很像的，价值打折 ---
  const sim = Number(ctx.existingSimilarity)
  if (Number.isFinite(sim) && sim > 0) score -= Math.min(0.25, sim * 0.25)

  return Math.min(1, Math.max(0, Number(score.toFixed(3))))
}

/** 命中加成：越用越值钱，但增速递减、有上限。 */
export function boostedScore(score, hits) {
  const s = Math.min(1, Math.max(0, Number(score) || 0))
  const n = Math.max(0, Number(hits) || 0)
  if (n <= 0) return s
  return Math.min(1, Number((s + K.SCORE_HIT_GAIN * Math.log2(1 + n)).toFixed(4)))
}

/**
 * 分数 → 保留倍率。
 *
 * 基准是"冷/热分层"那一套 τ：分数只在其上做缩放，
 * 不改变"用过的活得久、没用过的活得短"的主结构。
 */
export function retentionFactor(score) {
  const s = Math.min(1, Math.max(0, Number(score) || 0))
  return K.SCORE_RETENTION_MIN + (K.SCORE_RETENTION_MAX - K.SCORE_RETENTION_MIN) * s
}