// memory 表的**唯一字段声明**。
//
// 为什么要有这个文件：这个项目已经**四次**因为"字段白名单没同步"而静默丢数据：
//   ① score / score_source 被 ROW_COLUMNS 丢掉（库里全是 null）
//   ② speaker / evidence_dia / embed_text 同理
//   ③ supersede 的边因 CHECK 未放宽而永远插不进去
//   ④ value_key / directive 在 repo 白名单里缺失 → 偏好与值历史读侧全死（QA 抓到）
//
// 每次都是同一个模式：**同一个字段要在三处各写一遍**
//   repo.MEMORY_COLUMNS / repo.normalizeMemoryRow / write.TRANSIENT
// 忘一处 → 写进 row 但落不了库，且没有任何报错。
//
// 现在改成：**在这里声明一次**，三处全部从这里派生；
// 并且 insertMemory/updateMemory 会对未知字段**直接抛错**（把静默丢变成响亮失败）。

/** 列类型：决定写入前的归一化方式。 */
export const COERCE = Object.freeze({
  text: 'text',            // 原样字符串（null 允许）
  textReq: 'textReq',      // 必填字符串
  int: 'int',              // 整数或 null
  real: 'real',            // 浮点或 null
  bool01: 'bool01',        // 0/1
  json: 'json',            // JSON 字符串数组
})

/**
 * 一行完整的字段声明。
 *
 * - `name`：数据库列名
 * - `coerce`：类型标注（当前只有 bool01/int 在写入前真的被强制，其余依赖 SQLite 亲和性）
 * - `fallback`：缺省值（只补 undefined，不覆盖显式值）
 * - `aliases`：输入别名（如 valueKey → value_key），由 collectFromInput 消费
 *
 * 注意：`coerce` 目前是**标注为主**。写这一行是为了让类型信息集中，
 * 而不是假装它已经在起作用——这里踩过一次"声明了但没人消费"的坑（QA 指出 aliases 曾是装饰）。
 */
export const MEMORY_FIELDS = Object.freeze([
  { name: 'id', coerce: COERCE.text },
  { name: 'kind', coerce: COERCE.textReq },
  { name: 'category', coerce: COERCE.text },
  { name: 'scope', coerce: COERCE.textReq },
  { name: 'title', coerce: COERCE.textReq },
  { name: 'text', coerce: COERCE.textReq },
  { name: 'keywords_explicit', coerce: COERCE.json },
  { name: 'keywords_derived', coerce: COERCE.json },
  { name: 'importance', coerce: COERCE.real },
  { name: 'confidence', coerce: COERCE.real },
  { name: 'claim_type', coerce: COERCE.text, aliases: ['claimType'], fallback: 'fact' },
  { name: 'status', coerce: COERCE.textReq },
  { name: 'created_at', coerce: COERCE.int },
  { name: 'updated_at', coerce: COERCE.int },
  { name: 'valid_from', coerce: COERCE.int },
  { name: 'valid_to', coerce: COERCE.int },
  { name: 'superseded_by', coerce: COERCE.text },
  { name: 'session_id', coerce: COERCE.text },
  { name: 'seq_from', coerce: COERCE.int },
  { name: 'seq_to', coerce: COERCE.int },
  { name: 'summary_seq', coerce: COERCE.int },
  { name: 'compaction_id', coerce: COERCE.text },
  { name: 'token_count', coerce: COERCE.int },
  { name: 'source_kind', coerce: COERCE.textReq },
  { name: 'source_session', coerce: COERCE.text },
  { name: 'source_seq', coerce: COERCE.int },
  { name: 'hits', coerce: COERCE.int },
  { name: 'last_hit_at', coerce: COERCE.int },
  { name: 'pinned', coerce: COERCE.bool01 },
  { name: 'embed_state', coerce: COERCE.textReq },
  { name: 'hash', coerce: COERCE.textReq },
  { name: 'score', coerce: COERCE.real },
  { name: 'score_source', coerce: COERCE.text },
  { name: 'captured_until', coerce: COERCE.int },
  { name: 'speaker', coerce: COERCE.text },
  { name: 'evidence_dia', coerce: COERCE.text },
  { name: 'embed_text', coerce: COERCE.text },
  { name: 'stale_reason', coerce: COERCE.text },
  // v11 的 stage（active/dormant/archived）。它一直是表的列，却从来没进过白名单——
  // 幸运的是 DDL 有 DEFAULT 'active' 才没炸；但任何想显式写 stage 的调用都被静默丢弃。
  // 这里补上默认值，避免 NULL 违反 NOT NULL。
  { name: 'stage', coerce: COERCE.text, fallback: 'active' },
  // v15：值历史键 + 偏好标记（输入别名 valueKey）
  { name: 'value_key', coerce: COERCE.text, aliases: ['valueKey'] },
  { name: 'directive', coerce: COERCE.bool01 },
])

/** 全部列名（INSERT/UPDATE 都用它）。 */
export const MEMORY_COLUMNS = Object.freeze(MEMORY_FIELDS.map((f) => f.name))

const KNOWN = new Set(MEMORY_COLUMNS)

/** 允许出现在输入里、但不落库的字段（写入管道的控制参数）。 */
export const INPUT_ONLY = Object.freeze([
  'keywords',          // → keywords_explicit
  'valueKey',          // → value_key
  'changed',           // 仅供值历史判断"是否显式声明变化"
  'directive',         // 已在列里；保留别名兼容
  'derivedFrom',       // 建 derived_from 边，不是列
  'kind',
  'category',
  'title',
  'text',
])

/** 一个输入字段是否"要么是列、要么是被显式允许的控制参数"。 */
export function isKnownInput(key) {
  return KNOWN.has(key) || INPUT_ONLY.includes(key)
}

/**
 * 从输入里按**声明**收集所有列值（含 aliases）。
 *
 * ★ 这是闭合「声明 ≠ 归一化」的关键：以前 normalizeMemoryRow / makeRow 各自手写行字面量，
 *   往 MEMORY_FIELDS 加一列并不会自动生效（QA 实测：stale_reason / captured_until /
 *   stage 都声明了却写不进库）。现在统一从这里取，声明即生效。
 */
export function collectFromInput(input) {
  const src = input && typeof input === 'object' ? input : {}
  const out = {}
  for (const f of MEMORY_FIELDS) {
    let v = src[f.name]
    if (v === undefined && Array.isArray(f.aliases)) {
      for (const a of f.aliases) {
        if (src[a] !== undefined) { v = src[a]; break }
      }
    }
    if (v !== undefined) out[f.name] = v
  }
  return out
}

/** 按声明补 fallback（只补 undefined，不覆盖显式值）。 */
export function fillFallbacks(row) {
  for (const f of MEMORY_FIELDS) {
    if (row[f.name] === undefined && f.fallback !== undefined) row[f.name] = f.fallback
  }
  return row
}

/**
 * 检查一行里有没有未知字段。
 *
 * ★ 这是本文件存在的核心理由：把"悄悄丢掉"换成"当场报错"。
 *   报错信息里带上合法字段名，改的人一眼知道该往 MEMORY_FIELDS 里加。
 */
export function assertKnownRowFields(row, where = 'memory') {
  if (Array.isArray(row)) {
    throw Object.assign(new Error(`${where}: 期望一行对象，收到数组`), { code: 'INVALID_ROW' })
  }
  const unknown = Object.keys(row ?? {}).filter((k) => !KNOWN.has(k))
  if (unknown.length) {
    throw Object.assign(
      new Error(
        `${where}: 未知字段 ${unknown.join(', ')} —— 它不会落库。` +
        `往 lib/store/fields.js 的 MEMORY_FIELDS 里声明后才会生效（合法字段共 ${MEMORY_COLUMNS.length} 个）。`,
      ),
      { code: 'UNKNOWN_FIELD', fields: unknown },
    )
  }
  return row
}
