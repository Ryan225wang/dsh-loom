// dsh-loom 生命周期：导入 / 导出（M3，PLAN §M3；脱敏清单参考 IMPL §18）。
//
// 格式约定：
// - JSONL：一行一条 memory 行的 JSON，无表头、无 meta 行；导出末行不带换行。
// - 导出按 created_at 升序（同时间戳再按 id 升序），同一库两次导出逐字节一致。
// - 导入以 hash 为幂等键：同批内重复、库里已存在都只算 skipped，不报错。
// - 单行失败（坏 JSON / 缺字段 / 撞 schema）只进 failed，绝不中断整批。
//
// 幂等键与 id 的优先级：
//   1) findByHash 命中 → skipped（不覆盖已有内容）；
//   2) id 已存在但 hash 不同 → failed（ID_CONFLICT），同样不覆盖。
// 因此重复导入同一份文件是安全的，且不会把别人的记忆改写成新版本。

import {
  CATEGORIES,
  K,
  KINDS,
  STATUSES,
  extractKeywords,
  memoryHash,
  newId,
  normalizeText,
} from '../core.js'

/** 与 store/repo.js 的 SOURCE_KINDS 对齐（repo 未导出该常量，改这里要同步）。 */
const SOURCE_KINDS = ['tool', 'compaction', 'manual', 'import']

const REDACTED = '[REDACTED]'

/** 脱敏只改内容列，不动结构（id/hash/时间戳/关键词数组形状都保留）。 */
const TEXT_FIELDS = ['title', 'text']
const KEYWORD_FIELDS = ['keywords', 'keywords_explicit', 'keywords_derived']

// ---------------------------------------------------------------------------
// 脱敏
// ---------------------------------------------------------------------------

/**
 * 敏感模式表。覆盖 IMPL §18 的清单并补上常见的 password= 形式：
 *   - PEM 私钥块（整块 + 截断到只剩头部的两种）
 *   - sk- / pk- / rk- 前缀密钥（OpenAI / Anthropic 等）
 *   - GitHub token（ghp_ 等 + github_pat_）
 *   - AWS access key id（AKIA…）
 *   - Bearer 凭证
 *   - password= / passwd= / pwd= / secret= / token= / api_key= 的取值部分
 * 这是"宁可多脱"的规则：漏脱的代价远高于误伤。
 */
const REDACT_RULES = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED],
  [/\bPRIVATE KEY\b/gi, REDACTED],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\bgh[pousr]_[A-Za-z0-9]{8,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{8,}/g, REDACTED],
  [/\bAKIA[0-9A-Z]{12,}\b/g, REDACTED],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`],
  [
    /\b(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token)\s*([=:])\s*("?)([^\s"'&,;]+)\3/gi,
    (_all, key, sep) => `${key}${sep}${REDACTED}`,
  ],
]

function redactText(value) {
  if (typeof value !== 'string' || value === '') return value
  let out = value
  for (const [re, rep] of REDACT_RULES) out = out.replace(re, rep)
  return out
}

/**
 * 关键词列表可能以数组或 JSON 字符串（DB 里的形态）出现。
 * 两种形态都原样保留类型：数组回数组，JSON 字符串回 JSON 字符串。
 */
function redactKeywords(value) {
  if (Array.isArray(value)) {
    return value.map((v) => (typeof v === 'string' ? redactText(v) : v))
  }
  if (typeof value !== 'string') return value
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch {
    return redactText(value)
  }
  if (!Array.isArray(parsed)) return redactText(value)
  return JSON.stringify(parsed.map((v) => (typeof v === 'string' ? redactText(v) : v)))
}

/**
 * 导出一行的脱敏视图：只改 title / text / keywords*，其余字段原样返回。
 * 纯函数，不修改入参（调用方可能还持有 DB 行）。
 */
export function redactRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row
  const out = { ...row }

  let touched = false
  for (const field of TEXT_FIELDS) {
    if (typeof out[field] !== 'string') continue
    const next = redactText(out[field])
    if (next !== out[field]) touched = true
    out[field] = next
  }
  for (const field of KEYWORD_FIELDS) {
    if (out[field] !== undefined) out[field] = redactKeywords(out[field])
  }

  // keywords_derived 是从原文抽出来的：正文被脱敏后必须按脱敏后的 title/text 重算，
  // 否则正文里的凭证会以裸词形式残留在派生关键词里
  // （实测：`password=hunter2` → 正文变 `password=[REDACTED]`，但 keywords_derived 仍含 "hunter2"）。
  // 只在真的发生替换时重算，未命中的行保持逐字节不变；类型（数组 / JSON 字符串）跟入参一致。
  if (touched && out.keywords_derived !== undefined) {
    const derived = extractKeywords(`${out.title ?? ''} ${out.text ?? ''}`)
    out.keywords_derived = Array.isArray(out.keywords_derived)
      ? derived
      : JSON.stringify(derived)
  }
  return out
}

// ---------------------------------------------------------------------------
// 导出
// ---------------------------------------------------------------------------

/**
 * 全库（或某 scope）导出为 JSONL。
 *
 * @param {object} db                openDb 的连接
 * @param {{scope?: string, redact?: boolean}} [opts]
 *        redact 默认 true（`redact: false` 才输出原文，交给调用方自行承担风险）
 * @returns {string} 每行一条 memory 行；空库返回 ''；末行无换行
 */
export function exportJsonl(db, opts = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('exportJsonl: 需要 db 连接')
  const scope = typeof opts.scope === 'string' && opts.scope.trim() ? opts.scope.trim() : null
  const redact = opts.redact !== false

  const sql =
    'SELECT * FROM memory' +
    (scope ? ' WHERE scope = ?' : '') +
    ' ORDER BY created_at ASC, id ASC'
  const rows = scope ? db.prepare(sql).all(scope) : db.prepare(sql).all()

  const lines = rows.map((row) => JSON.stringify(redact ? redactRow(row) : { ...row }))
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 导入
// ---------------------------------------------------------------------------

/** 时间戳：接受毫秒数/数字字符串/ISO 字符串；缺失用 fallback，非法即失败。 */
function toTimestamp(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`invalid ${field}: ${String(value)}`)
    return Math.trunc(value)
  }
  const raw = String(value).trim()
  const n = Number(raw)
  if (Number.isFinite(n)) return Math.trunc(n)
  const parsed = Date.parse(raw)
  if (Number.isFinite(parsed)) return parsed
  throw new Error(`invalid ${field}: ${raw}`)
}

/**
 * 把一行外来 JSON 补齐成 repo.insertMemory 可接受的行：
 * - 缺失的必要字段：id 用 newId 生成，scope 用 opts.scope ?? 'global'；
 * - hash 缺失时用 memoryHash(kind|category|title|text) 重算；
 * - embed_state 一律 'pending'（导入的内容都要重编码，不信任来源状态）；
 * - 不满足 DDL 不变量的字段直接抛错（→ failed），由调用方记行号。
 * 未知字段保留在对象里，repo 的 normalizeMemoryRow 会按白名单丢弃。
 */
function prepareImportRow(input, ctx) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('不是 JSON 对象')
  }
  // redact 是导入侧的显式选项（默认关）：导入不默认改内容，避免破坏可复现性。
  const obj = ctx.redact ? redactRow(input) : input

  const kind = obj.kind ?? 'note'
  if (!KINDS.includes(kind)) throw new Error(`invalid kind: ${kind}`)

  const category = kind === 'digest' ? null : obj.category
  if (kind === 'note' && !CATEGORIES.includes(category)) {
    throw new Error(`invalid category: ${category ?? '(缺失)'}`)
  }

  const title = normalizeText(obj.title, K.MAX_TITLE)
  if (!title) throw new Error('title 缺失或为空')
  const body = normalizeText(obj.text, K.MAX_TEXT)
  if (!body) throw new Error('text 缺失或为空')

  const status = obj.status ?? 'active'
  if (!STATUSES.includes(status)) throw new Error(`invalid status: ${status}`)

  const createdAt = toTimestamp(obj.created_at, 'created_at', ctx.now)
  const updatedAt = toTimestamp(obj.updated_at, 'updated_at', createdAt)
  const validFrom = toTimestamp(obj.valid_from, 'valid_from', createdAt)
  // DDL 不变量：status='active' ⇔ valid_to IS NULL。缺失侧补齐，显式矛盾则不改写。
  const validTo = status === 'active' ? null : toTimestamp(obj.valid_to, 'valid_to', updatedAt)

  const scope = typeof obj.scope === 'string' && obj.scope.trim()
    ? obj.scope.trim()
    : (ctx.scope ?? 'global')

  const sourceKind = obj.source_kind ?? 'import'
  if (!SOURCE_KINDS.includes(sourceKind)) throw new Error(`invalid source_kind: ${sourceKind}`)

  const hash = typeof obj.hash === 'string' && obj.hash.trim()
    ? obj.hash.trim()
    : memoryHash({ kind, category, title, text: body })

  const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim() : newId(createdAt)

  return {
    ...obj,
    id,
    kind,
    category,
    scope,
    title,
    text: body,
    status,
    created_at: createdAt,
    updated_at: updatedAt,
    valid_from: validFrom,
    valid_to: validTo,
    source_kind: sourceKind,
    embed_state: 'pending',
    hash,
  }
}

/**
 * 把 JSONL 导入库中。
 *
 * @param {object} db    openDb 的连接
 * @param {object} repo  store/repo.js（要求 findByHash / insertMemory，getMemory 可选）
 * @param {string} text  JSONL 正文（容忍尾随换行与空行）
 * @param {{now?: number, scope?: string, redact?: boolean}} [opts]
 *        now    —— 缺失时间戳/新 id 的基准时间（默认 Date.now()）
 *        scope  —— 行内缺 scope 时的落库 scope（默认 'global'）
 *        redact —— 为 true 时先脱敏再入库（默认 false，导入不改原文）
 * @returns {{inserted: number, skipped: number, failed: Array<{line: number, reason: string}>}}
 */
export function importJsonl(db, repo, text, opts = {}) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError('importJsonl: 需要 db 连接')
  if (!repo || typeof repo.findByHash !== 'function' || typeof repo.insertMemory !== 'function') {
    throw new TypeError('importJsonl: 需要 repo（findByHash / insertMemory）')
  }

  const source = (typeof text === 'string' ? text : String(text ?? '')).replace(/^\uFEFF/, '')
  const rawNow = Number(opts.now)
  const now = Number.isFinite(rawNow) ? Math.trunc(rawNow) : Date.now()
  const scope = typeof opts.scope === 'string' && opts.scope.trim() ? opts.scope.trim() : null
  const doRedact = opts.redact === true

  const result = { inserted: 0, skipped: 0, failed: [] }
  // 本批已确认（落库成功或库里已有）的 hash：同批重复只进一条。
  // 失败行不加入，保证同一份坏行各自计一次 failed。
  const accepted = new Set()

  const lines = source.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    if (!raw.trim()) continue // 空行/尾随换行是格式，不算失败
    const line = i + 1

    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      result.failed.push({ line, reason: `JSON 解析失败: ${err.message}` })
      continue
    }

    let row
    try {
      row = prepareImportRow(parsed, { now, scope, redact: doRedact })
    } catch (err) {
      result.failed.push({ line, reason: err.message })
      continue
    }

    if (accepted.has(row.hash)) {
      result.skipped += 1
      continue
    }

    let dup
    try {
      dup = repo.findByHash(db, row.hash)
    } catch (err) {
      result.failed.push({ line, reason: `查重失败: ${err.message}` })
      continue
    }
    if (dup) {
      accepted.add(row.hash)
      result.skipped += 1
      continue
    }

    // 导入不改 id：同 id 不同 hash 属于两类数据打架，记 failed 交给人工，绝不覆盖。
    if (typeof repo.getMemory === 'function') {
      const existing = repo.getMemory(db, row.id)
      if (existing) {
        result.failed.push({
          line,
          reason:
            `ID_CONFLICT: id=${row.id} 已存在且 hash 不同` +
            `（existing=${existing.hash ?? '?'} vs import=${row.hash}），不覆盖`,
        })
        continue
      }
    }

    try {
      const res = repo.insertMemory(db, row)
      accepted.add(row.hash)
      if (res && res.inserted === false) result.skipped += 1
      else result.inserted += 1
    } catch (err) {
      const reason = err?.code === 'ID_CONFLICT'
        ? `ID_CONFLICT: ${err.message}`
        : `写入失败: ${err?.message ?? String(err)}`
      result.failed.push({ line, reason })
    }
  }

  return result
}