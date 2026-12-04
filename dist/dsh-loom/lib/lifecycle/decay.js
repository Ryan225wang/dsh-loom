// dsh-loom 生命周期：衰减 / 过期 / 历史与审计裁剪 / 容量 GC。
// 依据：design/04-IMPL.md §15、design/03-DATA.md §2.2 §2.3 §2.8 §5、SRS FR-19。
//
// 契约（M3）：
//   sweep(deps, opts)        → { expired, historyPruned, auditPruned, gcDeleted, backupPath, errors, ms }
//   expireByTau(db, now, { coldFactor: opts.coldFactor })     → number
//   pruneHistory(db, keep)   → number   每记忆只留最近 keep 版
//   pruneAudit(db, days)     → number   审计日志保留天数
//   gc(db, opts)             → { deleted, backupPath }
//   backupJsonl(db, dir, now) → 文件绝对路径
//
// 不变量（DATA §2.2）：status='active' ⇔ valid_to IS NULL；任何非 active 状态
// 必须同时写 valid_to，否则会被表级 CHECK 拒绝 —— 因此过期必须一条 UPDATE 同时写两列。
//
// 容错：sweep 的每一步独立 try/catch，失败记进 errors 并继续后面的步骤，永不向外抛。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { CATEGORIES, K } from '../core.js'
import * as defaultRepo from '../store/repo.js'
import { bumpIndexVersion } from '../store/db.js'

const DAY_MS = 86_400_000

/** GC 与裁剪默认值（SRS FR-19：>5000 条 / >20MB；DATA：history 5 版、audit 30 天）。 */
export const DEFAULTS = Object.freeze({
  maxItems: 5000,
  maxBytes: 20 * 1024 * 1024,
  auditDays: 30,
  historyKeep: K.HISTORY_KEEP,
})

/** 单条 SQL 的 IN 列表分片，避开 SQLITE_MAX_VARIABLE_NUMBER。 */
const IN_CHUNK = 400

/** 仅按字节超限触发时，单次 sweep 最多清掉的比例（删除不会立刻缩小库文件）。 */
const BYTES_BATCH_RATIO = 0.2

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function message(err) {
  return err && typeof err === 'object' && 'message' in err ? String(err.message) : String(err)
}

/** now 允许是数字、Date、或返回数字的函数（测试注入假时钟）。 */
function toTime(value, fallback = Date.now()) {
  if (typeof value === 'function') return toTime(value(), fallback)
  if (value instanceof Date) return value.getTime()
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function toCount(value, fallback, field, min = 0) {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < min) throw new Error(`invalid ${field}: ${String(value)}`)
  return Math.trunc(n)
}

function assertDb(db, who) {
  if (!db || typeof db.prepare !== 'function') throw new TypeError(`${who}: 需要 db`)
}

/** 默认备份目录：与 lib/index.js 的库目录同源（~/.dsh/memory/）。 */
function defaultBackupDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'memory', 'backups')
}

/** 库文件实际路径（:memory: 返回 null）。 */
function databaseFile(db) {
  try {
    const rows = db.prepare('PRAGMA database_list').all()
    const main = rows.find((row) => row.name === 'main')
    return typeof main?.file === 'string' && main.file ? main.file : null
  } catch {
    return null
  }
}

/** 库体积：主文件 + WAL（未 checkpoint 的数据也在 WAL 里）。 */
function databaseBytes(db) {
  const file = databaseFile(db)
  if (!file) return 0
  let total = 0
  for (const f of [file, `${file}-wal`]) {
    try {
      const st = fs.statSync(f)
      if (st.isFile()) total += st.size
    } catch {
      // 文件不存在：忽略
    }
  }
  return total
}

function backupFileName(at) {
  // 20261202T061338-123Z.jsonl；UTC，避免跨时区文件名歧义
  const iso = new Date(at).toISOString()
  return `loom-backup-${iso.slice(0, 19).replace(/[-:]/g, '')}-${iso.slice(20, 23)}Z.jsonl`
}

function uniqueBackupPath(dir, at) {
  const base = backupFileName(at)
  let file = path.join(dir, base)
  for (let i = 1; fs.existsSync(file); i++) {
    if (i > 1000) throw new Error('backupJsonl: 无法生成唯一备份文件名')
    file = path.join(dir, base.replace(/\.jsonl$/, `-${i}.jsonl`))
  }
  return file
}

// ---------------------------------------------------------------------------
// 1) 过期：逐 category 执行（τ 各不相同，不能合成一条 SQL）
// ---------------------------------------------------------------------------

/**
 * `status='active'` 且 `created_at + 3τ < now` → `status='expired'` 且 `valid_to=now`。
 * τ 取 K.TAU[category]（天），digest 走 K.TAU.digest。逐 category 分别 UPDATE。
 * @returns {number} 本次转为 expired 的条数
 */
export function expireByTau(db, now = Date.now(), opts = {}) {
  assertDb(db, 'expireByTau')
  const at = toTime(now)
  const coldFactor = Number.isFinite(opts.coldFactor) ? opts.coldFactor : K.COLD_TAU_FACTOR
  const targets = [
    ...CATEGORIES.map((category) => ({ category, where: 'category = ?', params: [category] })),
    { category: 'digest', where: "kind = 'digest'", params: [] },
  ]

  let total = 0
  for (const target of targets) {
    const tauDays = K.TAU[target.category] ?? K.TAU.digest
    // 冷记忆（从未被召回、未钉住）按 1τ 回收；用过或钉住的走 3τ。
    // 之前只有 3τ 一条路径，导致 hits 在过期判定里完全不起作用（M4 实测）。
    // 分数越高活得越久：τ_eff = τ × retentionFactor(score)
    // 用 SQL 表达式算，避免逐行读出来再写回去。
    const scoreExpr = 'COALESCE(score, importance, 0.5)'
    const factor = `(${K.SCORE_RETENTION_MIN} + (${K.SCORE_RETENTION_MAX} - ${K.SCORE_RETENTION_MIN}) * ${scoreExpr})`
    const rounds = [
      { cutoff: tauDays * coldFactor * DAY_MS, extra: 'hits = 0 AND pinned = 0' },
      { cutoff: tauDays * K.THREE_TAU * DAY_MS, extra: 'NOT (hits = 0 AND pinned = 0)' },
    ]
    for (const round of rounds) {
      const res = db
        .prepare(
          `UPDATE memory
              SET status = 'expired', valid_to = ?
            WHERE status = 'active' AND valid_to IS NULL
              AND ${target.where}
              AND ${round.extra}
              AND created_at + ? * ${factor} < ?`,
        )
        .run(at, ...target.params, round.cutoff, at)
      total += Number(res.changes ?? 0)
    }
  }

  // 状态变化必须让检索缓存失效（repo.setStatus 同款契约）
  if (total > 0) bumpIndexVersion(db)
  return total
}

// ---------------------------------------------------------------------------
// 2) 历史裁剪：每记忆只留最近 keep 版
// ---------------------------------------------------------------------------

/**
 * 删除每条记忆第 keep+1 版及更早的 memory_history 行。
 * 排序口径与 repo.trimHistory 一致：replaced_at DESC, id DESC。
 * @returns {number} 删除条数
 */
export function pruneHistory(db, keep = K.HISTORY_KEEP) {
  assertDb(db, 'pruneHistory')
  const n = toCount(keep, K.HISTORY_KEEP, 'keep')
  const res = db
    .prepare(
      `DELETE FROM memory_history
        WHERE id IN (
          SELECT id FROM (
            SELECT id,
                   ROW_NUMBER() OVER (
                     PARTITION BY memory_id
                     ORDER BY replaced_at DESC, id DESC
                   ) AS rn
              FROM memory_history
          )
          WHERE rn > ?
        )`,
    )
    .run(n)
  return Number(res.changes ?? 0)
}

// ---------------------------------------------------------------------------
// 3) 审计裁剪
// ---------------------------------------------------------------------------

/**
 * 删除 `at < now - days*24h` 的审计行。
 * @param {number} [now] 仅供测试注入时钟；缺省 Date.now()
 * @returns {number} 删除条数
 */
export function pruneAudit(db, days = DEFAULTS.auditDays, now = Date.now()) {
  assertDb(db, 'pruneAudit')
  const d = toCount(days, DEFAULTS.auditDays, 'days')
  const at = toTime(now)
  const res = db.prepare('DELETE FROM audit WHERE at < ?').run(at - d * DAY_MS)
  return Number(res.changes ?? 0)
}

// ---------------------------------------------------------------------------
// 4) 备份：JSONL（每行一个 memory 行快照）
// ---------------------------------------------------------------------------

function selectMemories(db, ids) {
  if (!Array.isArray(ids)) {
    return db.prepare('SELECT * FROM memory ORDER BY id').all().map((row) => ({ ...row }))
  }
  const list = [...new Set(ids.filter((id) => typeof id === 'string' && id))]
  const rows = []
  for (let i = 0; i < list.length; i += IN_CHUNK) {
    const chunk = list.slice(i, i + IN_CHUNK)
    const sql = `SELECT * FROM memory WHERE id IN (${chunk.map(() => '?').join(', ')})`
    rows.push(...db.prepare(sql).all(...chunk).map((row) => ({ ...row })))
  }
  return rows.sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

/**
 * 把记忆行写成 JSONL 备份文件（原子落盘：先写 .tmp 再 rename）。
 * @param {object} db
 * @param {string} [dir] 默认 ~/.dsh/memory/backups/
 * @param {number} [now] 文件名时间戳
 * @param {string[]|null} [ids] 指定要备份的记忆；省略 = 全库
 * @returns {string} 备份文件绝对路径
 */
export function backupJsonl(db, dir, now = Date.now(), ids = null) {
  assertDb(db, 'backupJsonl')
  const at = toTime(now)
  const targetDir = typeof dir === 'string' && dir ? dir : defaultBackupDir()
  fs.mkdirSync(targetDir, { recursive: true })

  const rows = selectMemories(db, ids)
  const file = uniqueBackupPath(targetDir, at)
  const tmp = `${file}.tmp-${process.pid}`
  const body = rows.map((row) => JSON.stringify(row)).join('\n')
  fs.writeFileSync(tmp, rows.length ? `${body}\n` : '', 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (err) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw err
  }
  return path.resolve(file)
}

// ---------------------------------------------------------------------------
// 5) GC：超限 → 备份 → expired → superseded（最旧）→ 低分 active
// ---------------------------------------------------------------------------

const VICTIM_SQL = {
  expired:
    "SELECT id FROM memory WHERE status = 'expired' ORDER BY valid_to ASC, created_at ASC, id ASC",
  superseded:
    "SELECT id FROM memory WHERE status = 'superseded' ORDER BY created_at ASC, id ASC",
  // importance 是库里唯一的"分数"列；并列时先删命中少、最久未用、最旧的
  active:
    "SELECT id FROM memory WHERE status = 'active' " +
    'ORDER BY importance ASC, hits ASC, COALESCE(last_hit_at, 0) ASC, created_at ASC, id ASC',
}

function pickVictims(db, need) {
  const out = []
  for (const status of ['expired', 'superseded', 'active']) {
    if (out.length >= need) break
    const rows = db.prepare(`${VICTIM_SQL[status]} LIMIT ?`).all(need - out.length)
    for (const row of rows) if (!out.includes(row.id)) out.push(row.id)
  }
  return out
}

/**
 * 需要删多少条：
 * - 条数超限 → 删到 maxItems；
 * - 仅字节超限 → 按均值估算，但单次封顶 20%：SQLite 删除只把页放进 freelist，
 *   文件不会立刻变小，不封顶会在每次 sweep 里越删越多。
 */
function deletionTarget({ count, bytes, maxItems, maxBytes, overItems, overBytes }) {
  let need = 0
  if (overItems) need = Math.max(0, count - maxItems)
  if (overBytes) {
    const avg = count > 0 ? bytes / count : bytes
    const byBytes = Math.ceil((bytes - maxBytes) / Math.max(1, avg))
    const cap = Math.max(1, Math.ceil(count * BYTES_BATCH_RATIO))
    need = Math.max(need, Math.min(Math.max(1, byBytes), cap))
  }
  return Math.min(count, need)
}

/**
 * 容量 GC：countMemories > maxItems 或库体积 > maxBytes 时触发。
 * 删前必须先备份（备份失败则不删任何一条）；删除走 repo.hardDelete 保证级联干净。
 * @param {object} db
 * @param {{repo?: object, now?: number, backupDir?: string, maxItems?: number, maxBytes?: number}} [opts]
 * @returns {{deleted: number, backupPath: string|null, errors: {id: string, error: string}[]}}
 */
export function gc(db, opts = {}) {
  assertDb(db, 'gc')
  const repo = opts.repo ?? defaultRepo
  const now = toTime(opts.now)
  const maxItems = toCount(opts.maxItems, DEFAULTS.maxItems, 'maxItems')
  const maxBytes = toCount(opts.maxBytes, DEFAULTS.maxBytes, 'maxBytes')

  const count = Number(repo.countMemories(db))
  const bytes = databaseBytes(db)
  const overItems = count > maxItems
  const overBytes = bytes > maxBytes
  if (!overItems && !overBytes) return { deleted: 0, backupPath: null, errors: [] }

  const need = deletionTarget({ count, bytes, maxItems, maxBytes, overItems, overBytes })
  const victims = need > 0 ? pickVictims(db, need) : []
  // 没有删除就不备份（幂等）；备份失败时异常上抛，一个都不删
  if (victims.length === 0) return { deleted: 0, backupPath: null, errors: [] }

  const backupPath = backupJsonl(db, opts.backupDir ?? defaultBackupDir(), now, victims)
  let deleted = 0
  const errors = []
  for (const id of victims) {
    try {
      const res = repo.hardDelete(db, id)
      if (res?.deleted) deleted += 1
    } catch (err) {
      errors.push({ id, error: message(err) })
    }
  }
  return { deleted, backupPath, errors }
}

// ---------------------------------------------------------------------------
// 6) sweep：串起四步，单步失败不外抛
// ---------------------------------------------------------------------------

function mergeOpts(deps, opts) {
  const base = deps && typeof deps === 'object' ? deps : {}
  const over = opts && typeof opts === 'object' ? opts : {}
  const out = { ...base }
  // 显式 undefined 不覆盖 deps 的值（{ now: undefined } 不应清掉 deps.now）
  for (const [key, value] of Object.entries(over)) if (value !== undefined) out[key] = value
  return out
}

/**
 * 一次生命周期清理：过期 → 历史裁剪 → 审计裁剪 → GC。
 * 返回对象里的 errors 是失败步骤明细；任何一步失败都不会中断后续步骤。
 * @param {{db: object, repo?: object, now?: number, backupDir?: string,
 *          maxItems?: number, maxBytes?: number, auditDays?: number, historyKeep?: number}} deps
 * @param {object} [opts] 覆盖 deps 的同名字段
 */
export function sweep(deps = {}, opts = {}) {
  const started = Date.now()
  const merged = mergeOpts(deps, opts)
  const db = merged.db
  const repo = merged.repo ?? defaultRepo
  const out = {
    expired: 0,
    historyPruned: 0,
    auditPruned: 0,
    gcDeleted: 0,
    backupPath: null,
    errors: [],
    ms: 0,
  }

  if (!db || typeof db.prepare !== 'function') {
    out.errors.push({ step: 'sweep', error: 'db required' })
    out.ms = Date.now() - started
    return out
  }

  const now = toTime(merged.now)
  const steps = [
    ['expire', () => {
      out.expired = expireByTau(db, now, { coldFactor: opts.coldFactor })
    }],
    ['history', () => {
      out.historyPruned = pruneHistory(db, merged.historyKeep ?? DEFAULTS.historyKeep)
    }],
    ['audit', () => {
      out.auditPruned = pruneAudit(db, merged.auditDays ?? DEFAULTS.auditDays, now)
    }],
    ['gc', () => {
      const res = gc(db, {
        repo,
        now,
        backupDir: merged.backupDir,
        maxItems: merged.maxItems,
        maxBytes: merged.maxBytes,
      })
      out.gcDeleted = Number(res.deleted ?? 0)
      out.backupPath = res.backupPath ?? null
      for (const err of res.errors ?? []) out.errors.push({ step: 'gc', ...err })
    }],
  ]

  for (const [step, run] of steps) {
    try {
      run()
    } catch (err) {
      out.errors.push({ step, error: message(err) })
    }
  }

  out.ms = Date.now() - started
  return out
}