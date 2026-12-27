// dsh-loom 共享契约：常量、工具函数、行工厂。
// 所有模块都必须从这里取值，禁止各自写魔数（见 design/04-IMPL.md §19）。

import { createHash, randomBytes } from 'node:crypto'

export const K = {
  // 融合（M2）
  // RRF 排名衰减。stdlib 与多数 RAG 实现用 60，但那是为"很多路融合"设计的；
  // 我们只有 3 路，k=60 会把第 1 名压成和第 10 名差不多值钱。
  // 实测（conv-26，199 题）：k=60 R@5 0.492 → k=10 0.523 → k=1 0.538。
  // 取 10：R@5/R@10 同时最优（k=1 的 R@10 反而略低）。
  RRF_K: 10,
  W: { dense: 1.0, sparse: 1.0, exact: 1.2 },
  OVERSAMPLE: { dense: 150, sparse: 50, exact: 10, entity: 30 },
  /**
   * 实体通道的硬上限。
   *
   * 实测（1451 轮 / 718 实体 / 74 道多跳题，conv-26+30+41）：
   *   三通道基线          R@5 = 0.378
   *   + 实体通道(30 条)   R@5 = 0.351   ← 拖累 2.7 分
   *   + 实体通道(前 3 条) R@5 = 0.378   ← 中性
   *   + 稀有实体(≤20/≤5)  R@5 = 0.378   ← 中性
   *   + 二跳              R@5 = 0.378   ← 无额外增益
   * 原因：RRF 只认排名，给 30 条等于把噪声摊到每个位上；而在人物对话语料里
   * "Caroline" 这类实体几乎人人沾，没有区分度。所以只留前 3 条，宁缺毋滥。
   */
  /**
   * 实体通道开关。默认关闭。
   * 依据：A/B 实测 −2.7（等上下文下仍 −1.4，证据覆盖完全相同），
   * 也就是说这条通道每次都花 7 条 SQL 却带来负收益。
   * 写入侧（linkEntities）保留：线上已有 3095 个实体 / 6740 条关联，
   * 将来做实体消解或线索归并还能用。
   */
  ENTITY_CHANNEL: false,
  ENTITY_MAX_HITS: 3,
  /**
   * 原文块注入：块负责覆盖（指代/时间/多事实），事实负责精度。
   * 实测（LoCoMo 全量 1986 题）：3 块 + 5 事实比纯事实高 4.7 个非对抗点，
   * 纯块 K=5 与 K=8 相比，多给反而降分——所以块数要小、字符要有硬上限。
   */
  CHUNK_OVERSAMPLE: 20,
  INJECT_BLOCK_MAX: 2,
  INJECT_BLOCK_CHARS: 900,
  /**
   * 会话扩展：命中块 → 回取它所在的整个会话（文件）。
   *
   * 两个基准上都验证过这是最有效的一次改动：
   *   LoCoMo 全量：非对抗 0.4959 → 0.5680（+7.2），用 1/6 的 token 逼近 full-context
   *   LongMemEval S 档：overall 28.0% → 66.1%（+38），与 full-context 78.8% 差 12.7
   * 结论：**单元边界本身有语义**。512 token 是任意边界，会话是自然边界。
   */
  SESSION_EXPAND: true,
  /** 会话扩展时向前/向后多带多少行（围绕命中段，而不是从文件头读）。 */
  SESSION_EXPAND_BEFORE: 20,
  SESSION_EXPAND_AFTER: 20,
  /**
   * 会话扩展的预算。
   *
   * ★ 2026-12-04 晚修正：把会话数硬上限设成 4 是个**回退**。
   *   全量 1986 题实测：
   *     MAXSESS=4，3402 tok/题 → 证据覆盖 0.555，F1 0.4635
   *     顺序消耗 19200 字符预算（约 9 个会话），4080 tok/题 → 覆盖 0.911，F1 0.6143
   *   差 15 分。之前"4 会话是拐点"来自 conv-26 的另一套 harness（每会话预算被均分），
   *   不能外推到全量。
   *
   * 现在的口径：**只卡总预算，不卡会话数**。会话按命中顺序依次塞，直到总字数用完。
   */
  INJECT_TOTAL_CHARS: 8000,
  INJECT_SESSION_MAX: 2,
  INJECT_SESSION_CHARS: 3500,
  /** 实体二跳的衰减。0 = 关闭（实测无增益，默认关）。 */
  HOP2_DECAY: 0,
  HOP2_MAX_SEEDS: 5,
  HOP2_MAX_ENTITIES: 10,
  // 稀疏倒排剪枝（PLAN §2 L3）
  SPARSE_DOC_TERMS: 100,
  SPARSE_QUERY_TERMS: 40,
  SPARSE_MIN_W: 0.05,
  // 通道截断阈值。量纲说明：
  //  - VEC_MAX_DISTANCE 是 **L2**（vec0 默认度量），换算 cos = 1 - d²/2：
  //    d=0.6 ⇔ cos 0.82（近重复）、d=0.9 ⇔ cos 0.60（近义）、d=1.0 ⇔ cos 0.50、d=1.414 ⇔ cos 0（正交）
  //  - SPARSE_MIN_SCORE 曾是**绝对**点积分下限 0.3，不是尺度不变量：点积
  //    `Σ doc_weight × query_weight` 会随查询权重整体缩放（qa 实测查询权重 1.0 → 0.1 时
  //    同一批文档召回从 6 条塌到 0 条）。现在它只表达"非零"（0；SQL 侧本来就只返回 > 0 的项），
  //    绝对分判据弃用；相关性判据改成**相对**口径 SPARSE_MIN_RATIO（在消费侧
  //    retrieve/rank.js 的 pruneWeakSparse 里按本次查询最高分归一化后再卡比例）。
  VEC_MAX_DISTANCE: 0.9,
  SPARSE_MIN_SCORE: 0,
  SPARSE_MIN_RATIO: 0.3,
  /**
   * 稀疏绝对下限（M4 补回）。
   * 纯相对判据的失败模式：一组彼此接近的噪声分会整体通过——M4 三臂实测，
   * 只留相对比例时无关查询的误注入从 1/8 涨到 6/8。所以两层都要：
   * 绝对下限挡"均匀弱命中"，相对比例挡"尺度整体缩放"。
   */
  /**
   * 稀疏通道开关。**默认关闭**。
   * 依据：插件真实路径上的消融（LoCoMo conv-26，150 题，纯检索）——
   *   开 43.3% vs 关 43.3% → Δ = 0.0pp。
   * 而它占库体积 26%（6.5MB，73,890 行倒排）。
   * 需要时 LOOM_SPARSE=1 可临时打开。
   */
  SPARSE_CHANNEL: false,
  SPARSE_ABS_FLOOR: 0.35,
  // 边扩展（PLAN §2 L4）
  HOP_MAX: 5,
  HOP_DECAY: 0.5,

  // 排序
  // 微调项的量级必须跟 RRF_K 一起缩放：k=60 时基数是 1.2/61≈0.02，
  // k=10 时是 1.2/11≈0.11，不缩放的话重要度/新鲜度就再也翻转不了并列项。
  /**
   * 价值分权重。**只是 tiebreaker，不是排序信号。**
   *
   * rank.js 已把绝对分改成"候选集内分位"（0~1 均匀展开），所以这个系数的含义变了：
   * 分位×A_IMP 就是价值项的最大贡献。实测（252 条真实记忆、4 组查询）：
   *   A_IMP=0.10 → 正确的条目从第 1 名掉到第 8 名（价值项压过了相关性）
   *   A_IMP=0.02 → 第 2 名
   *   A_IMP≤0.01 → 第 1 名；与 A_IMP=0 结果完全相同
   * 参照：k=10 时 rank1 与 rank2 的相关性差只有 1.2/11 − 1.2/12 ≈ 0.009，
   * 所以价值项必须 ≤0.01 才永远不会单独改变名次。
   * 结论：它在我们的语料上没有区分度（分位就算展开，内容分也不可靠），保留只为同分时定序。
   */
  A_IMP: 0.01,
  /**
   * dormant（久未使用）记忆的相关性折扣。
   * rank 只排除 archived，所以"降级"本身不减噪；给一个折扣让活跃记忆优先。
   * 量级参照：k=10 时 rank1/rank2 的相关性差约 0.009，所以 0.01 相当于"让一个位次"。
   */
  DORMANT_PENALTY: 0.01,
  B_REC: 0.10,
  // admit() 的放行判据（两条同时成立才放行，exact 强命中仍短路）：
  //   θ_abs = THETA 绝对地板 —— 物理含义：单通道 rank-1 的 RRF 基数 = W/(RRF_K+1)
  //     ≈ 1/61 ≈ 0.0164，所以 0.012 低于任何"通道排第一"的候选，**单独用它永远拦不住
  //     擦边命中**（这正是 qa 报的"θ 实质失效"）。它只负责滤掉比它还低的残渣
  //     （典型来源：边扩展按 HOP_DECAY 衰减出来的项）。
  //   θ_rel = THETA_REL 相对分离 —— 物理含义：top1 的相关性基数必须比**同一批候选**
  //     的中位数高 25% 以上。"多通道都排第一"（基数 ≈ 3/61）或"通道内断层第一"
  //     会自然满足；"某个通道把 1..5 名连着交回来"这种没有区分度的召回会被拒。
  //   候选少于 THETA_MIN_N 条时中位数没有统计意义（库里只有两三条时同分是常态），
  //   此时只看 θ_abs，避免把"库太小"误判成"弱信号"。
  THETA: 0.012,
  THETA_REL: 1.25,
  THETA_MIN_N: 4,
  MMR_LAMBDA: 0.7,
  MMR_DUP: 0.85,

  // 写入
  // 相似到什么程度就归并（不再另起一条）。0.95 只抓近重复，0.88 才叫相似。
  MERGE_S: 0.88,
  /** 超过这个相似度视为"同一件事说得更全"，直接归并而不是取代。 */
  /** 归并时给既有记忆加的权重（同一件事被反复提到，本身就是价值信号）。 */
  MERGE_BOOST: 0.05,
  /** 只建 related 边、不归并时的轻加成。 */
  RELATED_BOOST: 0.02,
  RELATED_S: 0.80,
  SESSION_WRITE_CAP: 20,
  MAX_TEXT: 8192,
  MAX_TITLE: 120,
  HISTORY_KEEP: 5,

  // 注入
  L1_MAX_ITEMS: 8,
  L2_MAX_ITEMS: 3,
  L1_CHARS: 600,
  /** 会话启动时注入的「记忆索引」节选上限（字符）。完整索引在 MEMORY.md，按需 memory_outline / memory_open。 */
  INDEX_INJECT_CHARS: 1400,
  L2_CHARS: 800,

  // 衰减（天）
  TAU: { user: 365, lesson: 180, fact: 90, topic: 14, digest: 30 },
  THREE_TAU: 3,
  /**
   * 冷记忆的过期倍率（M4 补）。
   * 实测：只按 3τ 时，垃圾记忆（hits=0）在 270 天内一条不掉，而且和使用过的记忆
   * 完全同命运（hits 不参与判定）。冷记忆按 1τ 回收，把噪声的半衰期从 270 天压到 90 天；
   * 用过或钉住的仍走 3τ。
   */
  COLD_TAU_FACTOR: 1,

  // ---- 记忆价值分（lifecycle/score.js）----
  /** 低于此分不写入。用户定的 0.35：寒暄、重复确认、纯中间输出基本留不下。 */
  /**
   * 闸门阈值。实测（159 条真实观察）：垃圾短句 0.25，普通叙述 0.35~0.39，带标识符 0.46~0.50。
   * 0.35 恰好压在"普通叙述的最低分"上——零余量，基准分动 0.01 就会把所有普通内容整体拒写。
   * 调到 0.30：仍在垃圾（0.25）之上，但给普通内容留出 0.05 余量。
   * 定位也要说清：它是**垃圾过滤**，不是价值排序（实测通过率 100%，排不出高低）。
   */
  SCORE_THRESHOLD: 0.30,

  /**
   * 读时重判（借自 Mnemon 的 System 1 / System 2 分工）。
   *
   * 为什么要在读时再判一次：写入时的 supersede 只判"那一刻"，
   * 而一条记录是否过时、是否与当前问题相关，取决于**现在问的是什么**。
   * 这里对候选批量做两个判定（要不要用 / 是否已过时），只调一次模型。
   *
   * 成本纪律：默认关闭。开启后单次最多判 12 条、超时 4 秒、失败静默回落。
   */
  REJUDGE: false,
  REJUDGE_MAX: 12,
  REJUDGE_TIMEOUT_MS: 4000,
  REJUDGE_MIN_CANDIDATES: 3,
  /** 概率对总分的影响权重：needed 加分、superseded 扣分。 */
  REJUDGE_W_NEEDED: 0.45,
  REJUDGE_W_SUPERSEDED: 0.35,

  /** 独立偏好层：偏好不再混在事实里，单独一块常驻注入。 */
  /** l2（事实层）的语义相关性门槛。标定：相关 0.586~0.689 / 无关 0.352~0.449。 */
  L2_MIN_COS: 0.50,
  PREF_MAX_ITEMS: 3,
  PREF_CHARS: 420,

  /**
   * 教训强触发：教训不是"问到了才需要"，而是"动手前就该看到"。
   * 默认给 1 条；用户这句话带动作意图（安装/部署/改/删…）时给 3 条。
   */
  // 实测（15 条真实教训、请求不含关键词）：
  //   top-1 60% / top-3 67% / top-5 80%——语义匹配的收益随条数上升，
  //   而每条约 30 tok，所以「动手时多给、平时少给」是这笔账的最优解。
  LESSON_MAX_ITEMS: 2,
  LESSON_MAX_ITEMS_ACTION: 5,
  LESSON_CHARS: 360,
  /** 低于这个价值的教训不进强触发通道（宁可不说，也别刷屏）。 */
  LESSON_MIN_SCORE: 0.35,
  /**
   * 教训的语义匹配阈值。标定数据（5 域内 + 5 域外问题，取最相似教训的余弦）：
   *   域内 0.559 ~ 0.654（最低 0.559）
   *   域外 0.338 ~ 0.504（最高 0.504）
   * 0.53 正好落在两者之间：域内全命中、域外全不命中。
   * （BGE-M3 的余弦基线偏高，无关文本也能到 0.3~0.5，所以不能低于 0.5。）
   */
  LESSON_MIN_COS: 0.53,
  /**
   * 偏好注入的相关性门槛。
   * 实测（问「记忆模型是什么」）：3 条偏好（华为云资料 / doc.hcs 坑 / 三通道验证）
   * 与问题余弦都很低，却每轮固定注入 373 字。
   * 0.45 大致是"能看出是同一主题"的下限（同项目问题通常 0.5+）。
   */
  PREF_MIN_COS: 0.55,

  /** 值历史：facts 的 key · attribute 时间线，回答"以前是多少、什么时候变的"。 */
  VALUE_HISTORY_MAX: 6,
  VALUE_HISTORY_CHARS: 240,
  /** 启发式评分的基准分：什么都不加就低于阈值，只有明确信号才抬起来。 */
  SCORE_BASE: 0.33,
  /** 每次命中加多少分（对数递减，避免刷分）。 */
  SCORE_HIT_GAIN: 0.02,
  /** 分数对保留时长的影响区间：0 分 ×0.6，1 分 ×2.0。 */
  SCORE_RETENTION_MIN: 0.6,
  SCORE_RETENTION_MAX: 2.0,

  /** 增量捕获：距上次捕获至少积累这么多轮对话才值得再调一次模型。 */
  CAPTURE_MIN_TURNS: 4,

  // 运行时
  EMBED_TIMEOUT_MS: 200,
  IDLE_RELEASE_MS: 600_000,
}

import { collectFromInput } from './store/fields.js'

export const CATEGORIES = ['user', 'fact', 'lesson', 'topic']
export const CLAIM_TYPES = ['fact', 'belief', 'opinion', 'procedure']

/**
 * 偏好语句的判定。
 *
 * 为什么不加 category：`memory.category` 有 CHECK 约束，加值必须重建表——
 * 本项目已经为这条吃过两次亏（v13 的 supersedes、v14 的 derived_from）。
 * 偏好是**正交维度**（一条 fact 也可以是偏好），用一个布尔列更稳。
 */
export function looksLikePreference(input = {}) {
  // 教训有自己的强触发通道，**不能**再进偏好块——
  // 否则"必须做 bigram"这种教训会以偏好身份常驻，占掉偏好的预算（实测已发生）。
  if (input.category === 'lesson') return false
  // 显式声明优先，且**先于**"文本为空就返回 false"——
  // 否则 directive:true 在空文本上会被判成 false，与契约不符（QA 的 BUG-5）。
  if (input.directive === true) return true
  // ★ 2026-12-20：digest 是压缩检查点，不是偏好；assistant 转述的"用户偏好"也不是偏好本身。
  if (input.kind === 'digest') return false
  if (String(input.speaker ?? '').toLowerCase() === 'assistant') return false
  if (/^assistant\s*[:：]/i.test(String(input.title ?? ''))) return false
  // 2026-12-26 评审：observation 是对某次任务的描述，默认不能升级为每轮常驻偏好；
  // 必须在"用户要求/希望"强句式之前拦住，否则一次性任务（清理驱动/关自启）会被误标。
  // 显式 directive:true 已在上面提前放行。
  if (input.kind === 'observation') return false
  const text = String(input.text ?? '')
  const title = String(input.title ?? '')
  const hay = `${title}\n${text}`
  if (!hay.trim()) return false
  // ★ 强偏好句式（明确在说"我要什么"）。命中就直接算，不看长短/来源。
  if (/(我(更)?(喜欢|偏好|习惯|希望|要求)|用户(更)?(喜欢|偏好|习惯|希望|要求)|以后都|今后都|从今以后|每次都要)/.test(hay)) return true
  // 长文里的"必须/不要/务必"几乎一定是任务规则（#19 611 字被误标）——偏好是短的。
  if (hay.length > 300) return false
  // 中文偏好/指令句式（短文本，保留原有 QA 契约）
  if (/(我(更)?(喜欢|偏好|习惯|希望|要求)|不要|别用|必须|务必|以后都|一律|默认用|只用|只能用)/.test(hay)) return true
  // 英文偏好/指令句式
  if (/\b(i prefer|i like|i want you to|always use|never use|don't ever|please always|from now on)\b/i.test(hay)) return true
  return false
}

/**
 * 从一条记忆推断"值历史"的键（`thing · attribute`）。
 * 只认显式 valueKey；没有就返回空——**不猜**，猜错的键会污染整条值线。
 */
export function valueKeyOf(input = {}) {
  const raw = input.valueKey ?? input.value_key
  if (typeof raw !== 'string') return ''
  const key = raw.trim().replace(/\s+/g, ' ')
  if (!key || key.length > 60) return ''
  return key
}
export const KINDS = ['note', 'digest', 'observation']
// v17 起 status 多了 'archived'（GC 隔离态）。
// 以前这里没加，导致 export→import 时 archived 行被判无效——
// 恰好是备份里最需要救回来的那类（C5）。
export const STATUSES = ['active', 'superseded', 'expired', 'deleted', 'archived']
// supersedes：非破坏性版本链。旧记忆不删，只标"被谁取代"，
// 这样"以前是 X 吗"这类问题还能把旧版本拿回来。
export const RELATIONS = ['related', 'refines', 'contradicts', 'part_of', 'supersedes', 'derived_from']

/** 默认 importance：由 category 决定，工具可覆盖（PLAN §2 L6）。 */
export function defaultImportance(kind, category) {
  if (kind === 'digest') return 0.5
  return { user: 0.9, lesson: 0.8, fact: 0.6, topic: 0.4 }[category] ?? 0.5
}

/** 记忆 id：时间前缀 + 8 位随机十六进制，可排序且可读。 */
export function newId(at = Date.now()) {
  const d = new Date(at)
  const p = (n, w = 2) => String(n).padStart(w, '0')
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}`
  return `${stamp}-${randomBytes(4).toString('hex')}`
}

export function sha256(s) {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

/** 幂等键：kind|category|title|text（PLAN §2 L6）。 */
export function memoryHash({ kind, category, title, text }) {
  return sha256(`${kind}|${category ?? ''}|${title}|${text}`)
}

/** 归一化：NFC + 去 CRLF + 折叠空白 + 截断（按 code point，不切断代理对）。 */
export function normalizeText(s, max = K.MAX_TEXT) {
  let t = String(s ?? '').normalize('NFC').replace(/\r\n?/g, '\n')
  t = t.replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim()
  const limit = normalizeLimit(max)
  if (t.length > limit) t = sliceCodePoints(t, limit)
  return t
}

/** 截断上限归一化：非数回落 K.MAX_TEXT，Infinity 表示不截断，负数按 0。 */
function normalizeLimit(max) {
  const n = Number(max)
  if (n === Infinity) return Infinity
  if (!Number.isFinite(n)) return K.MAX_TEXT
  return Math.max(0, Math.floor(n))
}

/**
 * 按 code point 边界截断：边界正好落在代理对中间时把整个 emoji 一起丢掉。
 * 关键：孤立高代理落库/进 JSON 会被替换成 U+FFFD（qa 实测 8192 边界上的 emoji 变乱码）。
 */
function sliceCodePoints(s, limit) {
  let end = Math.min(limit, s.length)
  if (end > 0 && end < s.length) {
    const code = s.charCodeAt(end - 1)
    if (code >= 0xd800 && code <= 0xdbff) end -= 1 // 末位是孤立高代理 → 连它一起丢
  }
  return s.slice(0, end)
}

/** 中文 bigram + 英文/数字词：用于 keywords.derived 与查询关键词。 */
/**
 * 查询侧停用词。
 *
 * 为什么必须有：FTS 通道原本会把 "what / is / did / the" 这些词拼进查询串
 * （`"what" OR "did" OR "caroline" OR "research"`）。这些词在几乎每条记忆里都出现，
 * 于是 BM25 每次都返回同一批高频行——exact 通道退化成"固定排序"，把噪声灌进 RRF。
 * 实测：多跳题上 exact 通道的首位 id 对所有问题完全相同，recall@5 只有 0.031。
 */
const QUERY_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could',
  'did', 'do', 'does', 'for', 'from', 'had', 'has', 'have', 'he', 'her', 'his',
  'how', 'i', 'if', 'in', 'into', 'is', 'it', 'its', 'me', 'my', 'no', 'not',
  'of', 'on', 'or', 'our', 'she', 'should', 'so', 'some', 'than', 'that', 'the',
  'their', 'them', 'then', 'there', 'these', 'they', 'this', 'those', 'to', 'was',
  'we', 'were', 'what', 'when', 'where', 'which', 'who', 'whom', 'why', 'will',
  'with', 'would', 'you', 'your',
])

export function extractKeywords(text, limit = 8) {
  const out = []
  const latin = text.match(/[A-Za-z][A-Za-z0-9_.-]{1,}/g) ?? []
  out.push(...latin)
  // 中文：连续汉字切成 bigram
  for (const run of text.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2))
  }
  const seen = new Set()
  const res = []
  for (const w of out) {
    const k = w.toLowerCase()
    if (k.length < 2 || seen.has(k)) continue
    // 纯拉丁的停用词丢掉；含数字/下划线/点/连字符的视为标识符，保留
    if (/^[a-z]+$/.test(k) && QUERY_STOPWORDS.has(k)) continue
    seen.add(k)
    res.push(w)
    if (res.length >= limit) break
  }
  return res
}

/** 标识符抽取：错误码 / 常量 / 文件名 / 路径 / 哈希（PLAN §2 L4 查询构建）。 */
const IDENT_PATTERNS = [
  /\bERR[_-]?\d{3,}\b/gi,
  /\b[A-Z][A-Z0-9_]{2,}\b/g,
  /\b[\w-]+\.(?:ts|js|mjs|py|json|md|sql|yml|yaml)\b/gi,
  /@[\w./-]+/g,
  /\b[0-9a-f]{7,40}\b/gi,
]

export function extractIdentifiers(text) {
  const set = new Set()
  for (const re of IDENT_PATTERNS) {
    for (const m of text.match(re) ?? []) set.add(m)
  }
  return [...set]
}

/** 中文 bigram + 拉丁词：FTS 索引与查询共用的唯一分词口径。
 *  依据 test/exp-tokenizer.mjs：同一语料下 trigram recall 0.50、bigram recall 1.00。 */
const LATIN_RE = /[A-Za-z][A-Za-z0-9_.-]*/g
const CJK_RE = /[\u4e00-\u9fff]+/g

export function zhTokens(text) {
  const out = []
  for (const w of String(text).match(LATIN_RE) ?? []) out.push(w.toLowerCase())
  for (const run of String(text).match(CJK_RE) ?? []) {
    if (run.length === 1) { out.push(run); continue }
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2))
  }
  return out
}

/** 落库前把文本切成空格分隔的 bigram，配合 unicode61 tokenizer。 */
export function bigramText(text) {
  return zhTokens(text).join(' ')
}

/** FTS5 查询串：标识符整体加引号，中文走 bigram，其余按词 OR。 */
export function toFtsQuery({ idents = [], keywords = [], text = '' } = {}) {
  const parts = new Set()
  for (const i of idents) {
    const s = String(i).trim()
    if (s) parts.add(`"${s.replace(/"/g, '""')}"`)
  }
  const src = text ? zhTokens(text) : keywords.flatMap((k) => zhTokens(String(k)))
  for (const t of src) {
    if (t.length < 2) continue
    // 纯拉丁停用词必须丢掉：它们几乎出现在每条记忆里，会让 BM25 每次都返回同一批行
    if (/^[a-z]+$/i.test(t) && QUERY_STOPWORDS.has(t.toLowerCase())) continue
    parts.add(`"${t}"`)
  }
  // 2026-12-27 第三轮评审：尝试过封顶 24 项（长句 FTS 快约 3.8×），但实测 live 长查询
  // top-5 集合 0/10 与旧版相同、仅尾部词命中的目标三通道全漏→为记忆质量回退此优化。
  return [...parts].join(' OR ')
}

export function clamp(n, lo = 0, hi = 1) {
  return Math.min(hi, Math.max(lo, n))
}

export function daysSince(ts, now = Date.now()) {
  return Math.max(0, (now - ts) / 86_400_000)
}

export function recency(ts, category, now = Date.now()) {
  const tau = K.TAU[category] ?? K.TAU.digest
  return Math.exp(-daysSince(ts, now) / tau)
}

/** 标题相似度（3-gram Jaccard），用于 MMR 去重。 */
export function jaccard(a, b) {
  const grams = (s) => {
    const t = s.replace(/\s+/g, '')
    const out = new Set()
    for (let i = 0; i + 2 < t.length; i++) out.add(t.slice(i, i + 3))
    return out
  }
  const A = grams(a), B = grams(b)
  if (!A.size || !B.size) return a === b ? 1 : 0
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return inter / (A.size + B.size - inter)
}

/** 构造一条 memory 行（未落库），补齐默认值与不变量。 */
export function makeRow(input, { scope, now = Date.now(), sourceKind = 'tool', sessionId = null, seq = null }) {
  const kind = input.kind ?? 'note'
  if (!['note', 'digest', 'observation'].includes(kind)) {
    throw new Error(`invalid kind: ${kind}`)
  }
  // observation 走 category='fact'（表级 CHECK：非 digest 必须有 category；
  // 非 note 且非 observation 才要求 category 为 NULL）
  const category = kind === 'digest' ? null : (input.category ?? (kind === 'observation' ? 'fact' : undefined))
  if (kind !== 'digest' && !CATEGORIES.includes(category)) {
    throw new Error(`invalid category: ${category}`)
  }
  const title = normalizeText(input.title, K.MAX_TITLE)
  const text = normalizeText(input.text)
  if (!title) throw new Error('title required')
  if (!text) throw new Error('text required')
  const explicit = Array.isArray(input.keywords) ? input.keywords.filter(Boolean) : []
  const derived = extractKeywords(`${title} ${text}`)
  // ★ 先把**声明里的所有列**从输入收集进来（含 aliases），再用派生值覆盖。
  //   以前这里是一份手写行字面量（第四处白名单），往 MEMORY_FIELDS 加列不会生效：
  //   QA 实测 stale_reason / captured_until / stage 都被静默丢掉。
  const collected = collectFromInput(input)
  const row = {
    ...collected,
    id: input.id ?? newId(now),
    kind,
    category,
    scope,
    title,
    text,
    keywords_explicit: JSON.stringify(explicit),
    keywords_derived: JSON.stringify(derived),
    importance: clamp(input.importance ?? defaultImportance(kind, category)),
    confidence: clamp(input.confidence ?? 0.8),
    claim_type: CLAIM_TYPES.includes(input.claim_type) ? input.claim_type : 'fact',
    status: 'active',
    created_at: now,
    updated_at: now,
    valid_from: now,
    valid_to: null,
    superseded_by: null,
    session_id: sessionId,
    seq_from: input.seq_from ?? null,
    seq_to: input.seq_to ?? null,
    summary_seq: input.summary_seq ?? null,
    compaction_id: input.compaction_id ?? null,
    token_count: input.token_count ?? null,
    source_kind: sourceKind,
    source_session: sessionId,
    // 声明里有这一列，但这里以前用参数 seq 覆盖输入值 → callers 传的 source_seq 被静默丢弃
    // （重灌脚本要靠它做"窗口级幂等键"，落库全是 null，去重直接失效）。
    source_seq: input.source_seq ?? seq,
    hits: 0,
    last_hit_at: null,
    pinned: input.pinned ? 1 : 0,
    embed_state: 'pending',
    hash: memoryHash({ kind, category, title, text }),
    // v15：值历史键与偏好标记（两列都允许为空，老数据不受影响）
    value_key: input.value_key ?? input.valueKey ?? null,
    directive: (input.directive ?? (looksLikePreference(input) ? 1 : 0)) ? 1 : 0,
    // observation 专有：说话人、来源对话轮、**专用于 embedding 的文本**
    // embed_text 的作用是把日期喂进向量（LoCoMo 的 --use-date），
    // 而正文保持干净，避免注入时日期出现两次。
    score: input.score === undefined || input.score === null ? null : Number(input.score),
    score_source: input.score_source ?? null,
    speaker: input.speaker ?? null,
    evidence_dia: input.evidence_dia ?? null,
    embed_text: input.embed_text ?? null,
  }
  return row
}

/**
 * JSON 安全化：递归丢掉 undefined 的键。
 *
 * 为什么必须做：宿主会校验工具返回值的"无损 JSON"往返
 * （JSON.parse(JSON.stringify(v)) 必须等价）。而 `{ history: undefined }`
 * 经 stringify 后键会消失，往返就不等价 → 整个工具调用报
 * "value is not lossless JSON"。凡把可选字段塞进返回值的工具都要过这一道。
 */
export function jsonSafe(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(jsonSafe)
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue
    out[k] = jsonSafe(v)
  }
  return out
}

/** 编码输入：优先用 embed_text（可带日期），否则标题+正文。 */
export function embedInputFor(row) {
  const explicit = String(row?.embed_text ?? '').trim()
  if (explicit) return explicit
  return `${row?.title ?? ''}\n${row?.text ?? ''}`
}

/** 摘要标题：首个句子，压到 MAX_TITLE 以内。 */
export function firstSentence(text, max = 80) {
  // 先剥掉 markdown 标记：压缩摘要常以 "## Primary Request and Intent" 开头，
  // 直接当标题会得到一串井号（真机上出现过）。
  const s = String(text ?? '')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')     // 标题井号
    .replace(/\*\*|__|`/g, '')              // 粗体/行内代码标记
    .replace(/^\s*[-*+]\s+/gm, '')          // 列表符号
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) return ''
  const m = s.match(/^.*?[。！？.!?]/)
  const picked = (m ? m[0] : s).trim()
  return picked.length > max ? picked.slice(0, max) : picked
}

/** 行 → 注入用的紧凑视图。容忍部分调用方只取到精简列。
 *
 * `date` 是**绝对日期**（UTC，YYYY-MM-DD）：时序题（"什么时候"）靠它，
 * 而且必须是纯函数——只能来自行内时间戳，不能读 Date.now()，
 * 也不得输出"最近/上次/今天"这类相对表述（缓存前缀会失效）。
 */
export function toBrief(row) {
  const text = String(row?.text ?? row?.snippet ?? '')
  const at = row?.updated_at ?? row?.created_at
  return {
    id: row.id,
    title: row.title,
    snippet: text.slice(0, 60).replace(/\s+/g, ' '),
    category: row.category,
    kind: row.kind,
    importance: row.importance,
    updated_at: at,
    date: Number.isFinite(Number(at)) && at ? new Date(Number(at)).toISOString().slice(0, 10) : '',
    // 失效/被取代的记忆要带上有效区间：读者需要知道"这条什么时候还有效"，
    // 否则旧版本和当前版本看起来一样新（知识更新类问题的典型失败）。
    validTo: Number.isFinite(Number(row?.valid_to)) && row.valid_to ? Number(row.valid_to) : null,
    supersededBy: row?.superseded_by ?? null,
    status: row?.status ?? 'active',
    // 推理链：前提已变更、结论待重新评估
    staleReason: row?.stale_reason ?? null,
  }
}
