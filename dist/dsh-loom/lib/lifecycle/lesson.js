// 教训（lesson）的强触发通道。
//
// 为什么教训不能靠检索：
//   事实是"问到了才需要"，教训是"**做之前就该看到**"。
//   而"重复犯错"的场景通常**不会用教训里的词去提问**——
//   例如教训是「中文全文用 bigram，别用单字 FTS」，而用户问的是「给中文做个搜索吧」。
//   两者词法几乎不重叠，靠检索必然漏。
//
// 这也是"偏好"当初遇到的问题（问"推荐个酒店"时"用户喜欢高层"匹配不上）。
// 解决办法一样：不参与排序，单独一块常驻/强触发。
//
// 触发策略（两级）：
//   ① 动作意图命中（要执行/安装/部署/改/删/上线…）→ 多给几条
//   ② 否则只给最高价值的 1~2 条
// 依据：教训的价值在"动手前"，所以触发词应该是**动作**，不是话题。

/** 动作意图：出现这些词就认为用户"要动手"，教训的价值最高。 */
const ACTION_INTENT = /(安装|部署|配置|搭建|上线|发布|迁移|升级|回滚|删除|清理|重构|重装|重启|接入|对接|跑一遍|执行|运行|编译|打包|导入|导出|改一下|换成|替换|迁移到|install|deploy|setup|configure|migrate|upgrade|publish|rollback|delete|remove|refactor|rebuild|run the|execute|compile|build|replace)/i

/** 用户这句话是否在"准备动手"。 */
export function looksLikeActionIntent(text) {
  const s = String(text ?? '')
  if (!s.trim()) return false
  return ACTION_INTENT.test(s)
}

/**
 * 取教训行：active + category='lesson'，按价值（score，缺省 importance）降序。
 *
 * 只看 SQL，不调模型——注入路径的延迟预算是毫秒级。
 * 同一标题只留一条（多次踩同一个坑时，最新版最完整）。
 *
 * @returns {Array<{id,title,text,score,hits,createdAt}>}
 */
export function selectLessons(db, { max = 2, scope = 'global', minScore = 0 } = {}) {
  if (!db) return []
  let rows = []
  try {
    rows = db
      .prepare(
        `SELECT id, title, text,
                COALESCE(score, importance) AS value,
                hits, created_at AS createdAt
           FROM memory
          WHERE status = 'active' AND category = 'lesson' AND stage = 'active'
            AND (scope = ? OR scope = 'global')
          ORDER BY value DESC, created_at DESC
          LIMIT ?`,
      )
      .all(scope, Math.max(1, max * 4))
  } catch {
    // stage 列可能不存在（老库尚未迁移）：退回只按价值排序
    try {
      rows = db
        .prepare(
          `SELECT id, title, text,
                  COALESCE(score, importance) AS value,
                  hits, created_at AS createdAt
             FROM memory
            WHERE status = 'active' AND category = 'lesson'
            ORDER BY value DESC, created_at DESC
            LIMIT ?`,
        )
        .all(Math.max(1, max * 4))
    } catch {
      return []
    }
  }
  const seen = new Set()
  const out = []
  for (const r of rows) {
    if (Number(r.value ?? 0) < minScore) continue
    const key = String(r.title ?? '').trim().toLowerCase()
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(r)
    if (out.length >= max) break
  }
  return out
}

// ---------------------------------------------------------------------------
// 弱相关：把"检索"降级成"只要沾边就算"
// ---------------------------------------------------------------------------

/** 归一化词元：中文按 bigram、英文按词，去掉标点与停用词。 */
export function lessonTokens(text) {
  const s = String(text ?? '').toLowerCase()
  const out = new Set()
  // 英文/数字词
  for (const w of s.match(/[a-z0-9_]+/g) ?? []) {
    if (w.length >= 2 && !/^(the|and|for|with|that|this|you|are|use|not)$/.test(w)) out.add(w)
  }
  // 中文 bigram（单字不足以区分，二元组才有效——这正是我们踩过的 FTS 坑）
  for (const run of s.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
  }
  return out
}

/** 两条文本的 bigram 重叠比例（0..1）。 */
export function overlap(a, b) {
  const A = lessonTokens(a)
  const B = lessonTokens(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const t of A) if (B.has(t)) hit++
  return hit / Math.min(A.size, B.size)
}

/**
 * 按"弱相关 + 价值"给教训排序（纯函数，输入是行数组）。
 *
 * 为什么不是纯价值排序：纯价值只会反复念最贵的那一两条坑，
 * 与当前要做的事无关；纯检索又会因为词法不重叠而漏掉。
 * 折中：只要**沾边**（overlap>0）就进候选，再按价值加权。
 *
 * @param {Array} rows 教训行
 * @param {string} query 用户这句话
 * @param {{max?:number, valueWeight?:number, minOverlap?:number}} opts
 */
export function rankLessons(rows, query, opts = {}) {
  const max = Math.max(1, opts.max ?? 3)
  const w = Number(opts.valueWeight ?? 0.4)
  const minOverlap = Number(opts.minOverlap ?? 0)
  const q = String(query ?? '')
  const scored = (Array.isArray(rows) ? rows : []).map((r) => {
    const ov = q ? overlap(`${r.title ?? ''} ${r.text ?? ''}`, q) : 0
    const value = Number(r.value ?? r.score ?? r.importance ?? 0.5)
    return { row: r, ov, value, score: (1 - w) * ov + w * value }
  })
  const keep = scored.filter((x) => x.ov > minOverlap || x.value >= 0.9)
  const pool = keep.length ? keep : scored
  return pool
    .sort((a, b) => b.score - a.score || b.value - a.value)
    .slice(0, max)
    .map((x) => ({ ...x.row, _overlap: Number(x.ov.toFixed(3)), _rankScore: Number(x.score.toFixed(3)) }))
}

/**
 * 语义匹配教训：用查询向量与教训向量做余弦。
 *
 * 为什么必须有这条：词法（bigram）在"用户不说坑的名字"时天然失效——
 * 实测 15 条真实教训、请求刻意不含关键词，弱相关命中 33%，还不如纯检索 47%。
 * 而教训恰恰最需要在这种场景下被送到。
 *
 * 成本：查询向量本来就要算（检索第一条通道），这里只多算一遍教训侧，
 * 而教训条数很少（几十条），按 id 缓存后是常数级。
 */
export function rankLessonsByVector(rows, queryVec, vectors, opts = {}) {
  const max = Math.max(1, opts.max ?? 3)
  const minCos = Number(opts.minCos ?? 0.30)
  if (!queryVec || !queryVec.length) return []
  const scored = []
  for (const r of rows) {
    const v = vectors?.get?.(r.id)
    if (!v || v.length !== queryVec.length) continue
    let dot = 0, na = 0, nb = 0
    for (let i = 0; i < v.length; i++) {
      dot += queryVec[i] * v[i]
      na += queryVec[i] * queryVec[i]
      nb += v[i] * v[i]
    }
    const cos = dot / (Math.sqrt(na) * Math.sqrt(nb) || 1)
    if (cos < minCos) continue
    const value = Number(r.value ?? r.score ?? 0.5)
    scored.push({ row: r, cos, score: 0.75 * cos + 0.25 * value })
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((x) => ({ ...x.row, _cos: Number(x.cos.toFixed(3)) }))
}

/**
 * 渲染教训块（纯函数）。
 *
 * 措辞刻意用"动手前先看"，而不是"参考"——
 * 这条通道的目的不是提供资料，是**拦住上一次的那个错**。
 */
export function renderLessons(rows, maxChars = 360) {
  if (!Array.isArray(rows) || !rows.length) return ''
  let text = ''
  for (const r of rows) {
    const body = String(r.text ?? '').replace(/\s+/g, ' ').trim()
    if (!body) continue
    const one = body.length > 110 ? `${body.slice(0, 109)}…` : body
    const line = `\n- ${one}`
    if (text.length + line.length > maxChars) break
    text += line
  }
  return text
}