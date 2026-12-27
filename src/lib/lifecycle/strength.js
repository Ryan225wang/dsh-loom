// 双强度记忆：把"存储强度 S"和"提取强度 R"分开。
//
// 认知依据（New Theory of Disuse, Bjork & Bjork 1992）：
//   存储强度只增不减，提取强度随时间和干扰波动；
//   **遗忘是提取失败，不是删除**。节省效应证明残留还在。
//   ACT-R 的基础激活 B_i = ln(Σ t_k^(-d)), d≈0.5 是 R 的可计算形式（Anderson & Schooler 1991）。
//
// 我们的旧模型是"τ 到期 → 清"，这等于把两者混成一个变量，结果是：
//   · 一条老的、被反复用过的记忆，和一条同期的垃圾记忆，同一天被回收
//   · 被回收之后什么都没了，"重新想起来"只能重新学
//
// 新模型：
//   S（存储强度）—— 单调不减，由事件累加：encode / retrieve_ok / corrected / revive
//   R（提取强度）—— 幂律衰减的访问痕迹和，越近越强
//   生命周期：active（R 高）→ dormant（R 低但 S 高，默认不注入但可深度检索）→ archived
//   硬删除只由：隐私 / 用户要求 / 明确矛盾 触发

/** 各事件对存储强度的贡献。被纠正给最大的一次（hypercorrection 效应）。 */
export const S_WEIGHTS = Object.freeze({
  encode: 0.35,
  retrieve_ok: 0.06,
  corrected: 0.25,
  revive: 0.20,
  superseded: 0.10,
})

/** 幂律衰减指数 d。0.5 是心理物理学与 ACT-R 的常用值。 */
export const DECAY_D = 0.5

/** 把"距今 N 天"转成衰减贡献；1 小时以内按 1/24 天算，避免 0^(-d) 爆炸。 */
/**
 * 幂律衰减项。用 (1+d)^-D 而不是 d^-D：
 *   · d=0 时值为 1（编码那一刻 R 应该是满的），不会发散
 *   · R 天然落在 (0,1]，不需要再除以一个"编码时的值"来归一化
 * 旧实现用 d^-D 且除以 decayTerm(0)=24，导致 R ≥ rFloor(0.12)
 * 只在编码后约 **3 小时**内成立——+7 天时 99.6% 的记忆退出默认注入。
 */
function decayTerm(days) {
  const d = Math.max(0, Number(days) || 0)
  return Math.pow(1 + d, -DECAY_D)
}

/** 归一化常数：让"刚写入且从未访问"的 R 落在 1 附近。 */


/**
 * 从事件序列算 S 与 R。**纯函数**：同样的输入必须得到同样的输出。
 *
 * @param {{type:string, at:number, weight?:number}[]} events
 * @param {number} now
 * @returns {{S:number, R:number, lastAccess:number, encodes:number, accesses:number}}
 */
export function strengthFrom(events, now) {
  const list = Array.isArray(events) ? events : []
  let survive = 1            // Π(1 - w_i)：S = 1 - survive
  let rsum = 0
  let lastAccess = 0
  let encodes = 0
  let accesses = 0

  for (const e of list) {
    const type = String(e?.type ?? '')
    const at = Number(e?.at)
    if (!Number.isFinite(at) || at <= 0) continue
    // 注意：DB 里 weight 为 NULL 时 Number(null) === 0，会被误当成"零贡献权重"。
    // 必须先判 null/undefined 再回退到类型默认权重（同一个坑在 score 上踩过一次）。
    const raw = e.weight
    const w = raw == null || raw === '' ? (S_WEIGHTS[type] ?? 0)
      : (Number.isFinite(Number(raw)) ? Number(raw) : (S_WEIGHTS[type] ?? 0))
    if (w > 0 && w < 1) survive *= (1 - w)
    if (type === 'encode' || type === 'revive' || type === 'corrected') encodes++
    // R 只由"访问痕迹"累积：编码与成功提取都算一次痕迹
    if (type === 'encode' || type === 'retrieve_ok' || type === 'revive' || type === 'corrected') {
      const days = Math.max(0, (Number(now) - at) / 86_400_000)
      rsum += decayTerm(days)
      accesses++
      lastAccess = Math.max(lastAccess, at)
    }
  }

  const S = Math.max(0, Math.min(1, 1 - survive))
  // R = 各次痕迹的衰减项均值（在 (0,1] 内）。
  // 单次 encode：R = (1+Δ天)^-0.5 → 约 68 天降到 0.12（dormant 门槛）。
  // 被召回多次会抬高均值（每次访问都贡献一项），所以"常用"确实能续命。
  const R = rsum <= 0 ? 0 : Math.max(0, Math.min(1, rsum / Math.max(1, accesses)))
  return { S, R, lastAccess, encodes, accesses }
}

/**
 * 生命周期判定。
 *
 * 与旧 τ 模型的区别：**没有"到期即删除"这一档**。
 * R 低但 S 高的记忆进入 dormant —— 默认不注入，但深检索（history/deep 模式）能找到，
 * 且再被命中一次就能低成本复活（节省效应的工程对应）。
 *
 * @returns {'active'|'dormant'|'archived'}
 */
export function lifeStage({ S, R }, { rFloor = 0.12, sFloor = 0.35 } = {}) {
  if (Number(R) >= rFloor) return 'active'
  if (Number(S) >= sFloor) return 'dormant'
  return 'archived'
}