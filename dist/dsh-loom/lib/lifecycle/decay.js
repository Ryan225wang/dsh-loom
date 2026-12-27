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
import { deleteVector } from '../index/dense.js'
import { deleteSparse } from '../index/sparse.js'

const DAY_MS = 86_400_000

/** 状态变为 expired/archived/deleted 后，从 FTS/向量/稀疏索引中清掉（active+superseded 仍保留）。 */
function dropInactiveIndexes(db) {
  let rows = []
  try { rows = db.prepare("SELECT id FROM memory WHERE status NOT IN ('active','superseded')").all() } catch { return }
  for (const r of rows) {
    try { defaultRepo.deleteFts(db, r.id) } catch {}
    try { deleteVector(db, r.id) } catch {}
    try { deleteSparse(db, r.id) } catch {}
  }
}

/** GC 与裁剪默认值（SRS FR-19：>5000 条 / >20MB；DATA：history 5 版、audit 30 天）。 */
export const DEFAULTS = Object.freeze({
  // ★ 2026-12-05 调整：原值 5000 / 20MB 太小。
  //   线上 1187 条记忆 + 1187 条 1024 维向量 = 24.8MB，**一加载就触线**，
  //   GC 直接把 164 条记忆硬删除（有备份，但对用户是静默的数据消失）。
  //   向量让每条约 4KB，5000 条光向量就 20MB，所以两个上限都要放大：
  //   条数 5000 → 20000，字节 20MB → 256MB。
  maxItems: 20000,
  maxBytes: 256 * 1024 * 1024,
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
  if (total > 0) {
    // 2026-12-27 第五轮：expired 行不能继续留在检索索引里（rank 会过滤，但 top-k 被占）。
    dropInactiveIndexes(db)
    bumpIndexVersion(db)
  }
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
  // archived 排在最前：已经在隔离区的行最该被真正回收
  archived:
    "SELECT id FROM memory WHERE status = 'archived' ORDER BY valid_to ASC, created_at ASC, id ASC",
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
  // archived 不参与"隔离候选"——它们已经是隔离态，再选一次会被调用方过滤掉，
  // 结果就是"条数超限却什么都没发生"（D10：2 active + 1 archived，maxItems=1 空转）。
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
/** GC 的每次实际动作都留审计（2026-12-05 的事故里，删除是完全静默的）。 */
function recordGcAudit(db, now, detail) {
  try {
    db.prepare(
      "INSERT INTO audit (at, event, memory_id, session_id, detail) VALUES (?, 'gc', NULL, NULL, ?)",
    ).run(now, JSON.stringify(detail))
  } catch { /* 审计失败不影响回收本身 */ }
}

export function gc(db, opts = {}) {
  assertDb(db, 'gc')
  const repo = opts.repo ?? defaultRepo
  const now = toTime(opts.now)
  const maxItems = toCount(opts.maxItems, DEFAULTS.maxItems, 'maxItems')
  const maxBytes = toCount(opts.maxBytes, DEFAULTS.maxBytes, 'maxBytes')

  // ★ 上限只对 **active** 生效。
  //   以前用的是全表计数，于是"隔离出来的 archived 行"仍然占额度，
  //   下一次 sweep 又会继续隔离 active —— 连环把库清空（测试里 5 条被隔离 4 条）。
  const activeCount = Number(
    db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active'").get()?.n ?? 0,
  )
  const archivedCount = Number(
    db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'archived'").get()?.n ?? 0,
  )
  const bytes = databaseBytes(db)
  const overItems = activeCount > maxItems
  const overBytes = bytes > maxBytes
  // quarantineCap=0 表示"强制回收隔离区"（运维/测试用），此时即使没超限也要处理
  const forceRecycle = Number(opts.quarantineCap) === 0 && archivedCount > 0
  // 隔离区达到上限也要回收：这条判断必须在 early-return **之前**算，
  // 否则 archivedCount >= quarantineCap 只在"已经超限的那次调用"里才可能为真，
  // 默认 cap 形同虚设，隔离区只增不减（D11）。
  const capReached = Number.isFinite(Number(opts.quarantineCap))
    ? archivedCount >= Math.max(1, Number(opts.quarantineCap))
    : archivedCount >= Math.max(50, Math.floor(maxItems * 0.1))
  if (!overItems && !overBytes && !forceRecycle && !capReached) {
    return { deleted: 0, quarantined: 0, backupPath: null, errors: [] }
  }

  const need = deletionTarget({ count: activeCount, bytes, maxItems, maxBytes, overItems, overBytes })
  const quarantine = opts.quarantine !== false
  const quarantineCap = Number.isFinite(Number(opts.quarantineCap))
    ? Math.max(0, Number(opts.quarantineCap))
    : Math.max(50, Math.floor(maxItems * 0.1))

  // ---- 第一优先：回收隔离区（真的能腾出空间）----
  // 触发条件：隔离区超阈值，或者只是"字节超限"（这时绝不能动 active）
  const shouldRecycle = archivedCount > 0 && (capReached || (overBytes && !overItems) || forceRecycle)
  let deleted = 0
  let quarantined = 0
  const errors = []
  let backupPath = null

  if (shouldRecycle || forceRecycle) {
    const recyclable = db
      .prepare("SELECT id FROM memory WHERE status = 'archived' ORDER BY valid_to ASC, created_at ASC LIMIT ?")
      // forceRecycle（cap=0）时把隔离区清空；否则只回收到满足额度
      // 达到隔离区上限（capReached）时整批回收：阈值是"攒够一批就清一次"的语义，
      // 只回收 need 条会让隔离区长期贴着上限不动。
      .all(forceRecycle || capReached ? archivedCount : Math.max(1, need))
      .map((r) => r.id)
    if (recyclable.length) {
      backupPath = backupJsonl(db, opts.backupDir ?? defaultBackupDir(), now, recyclable)
      for (const id of recyclable) {
        try {
          const res = repo.hardDelete(db, id)
          if (res?.deleted) deleted += 1
        } catch (err) {
          errors.push({ id, error: message(err) })
        }
      }
      if (deleted > 0) recordGcAudit(db, now, { deleted, quarantined: 0, backupPath, overItems, overBytes, phase: 'recycle' })
      // 回收后如果仍然超限（条数），继续走隔离
      const left = Number(db.prepare("SELECT COUNT(*) AS n FROM memory WHERE status = 'active'").get()?.n ?? 0)
      if (!(left > maxItems)) {
        return { deleted, quarantined: 0, backupPath, errors, overItems, overBytes, phase: 'recycle' }
      }
    }
  }

  // ---- 第二优先：隔离 active（**只在条数超限时**）----
  // 字节超限但条数没超 → 不动 active。理由：隔离不释放页面，只会让数据暂时不可见，
  // 那正是 2026-12-05 丢 164 条记忆的形态。宁可超一点体积，也不偷偷藏用户数据。
  if (quarantine && overItems) {
    const victims = pickVictims(db, Math.max(0, activeCount - maxItems)).filter((id) => {
      const row = db.prepare('SELECT status FROM memory WHERE id = ?').get(id)
      return row && row.status !== 'archived'
    })
    if (victims.length) {
      backupPath = backupPath ?? backupJsonl(db, opts.backupDir ?? defaultBackupDir(), now, victims)
      for (const id of victims) {
        try {
          // archived 的 CHECK 要求 valid_to 非空；正文与 id 一个字都不改
          db.prepare(
            "UPDATE memory SET status = 'archived', stage = 'archived', valid_to = COALESCE(valid_to, ?) WHERE id = ? AND status <> 'archived'",
          ).run(now, id)
          quarantined += 1
        } catch (err) {
          errors.push({ id, error: message(err) })
        }
      }
      if (quarantined > 0) {
        dropInactiveIndexes(db)
        recordGcAudit(db, now, { deleted: 0, quarantined, backupPath, overItems, overBytes, phase: 'quarantine' })
      }
    }
    return { deleted, quarantined, backupPath, errors, overItems, overBytes, phase: quarantined ? 'quarantine' : deleted ? 'recycle' : null }
  }

  // quarantine 关闭时保留旧行为（显式硬删），供运维强制回收时使用
  if (!quarantine) {
    const victims = pickVictims(db, need)
    if (!victims.length) return { deleted, quarantined: 0, backupPath, errors, overItems, overBytes, phase: null }
    backupPath = backupPath ?? backupJsonl(db, opts.backupDir ?? defaultBackupDir(), now, victims)
    for (const id of victims) {
      try {
        const res = repo.hardDelete(db, id)
        if (res?.deleted) deleted += 1
      } catch (err) {
        errors.push({ id, error: message(err) })
      }
    }
    if (deleted > 0) recordGcAudit(db, now, { deleted, quarantined: 0, backupPath, overItems, overBytes, phase: 'hard-delete' })
  }

  return { deleted, quarantined, backupPath, errors, overItems, overBytes, phase: null }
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
    gcQuarantined: 0,
    gcPhase: null,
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
        quarantine: opts.quarantine,
        // 测试与运维可以用更小的隔离阈值把"回收"这条路跑到
        quarantineCap: opts.quarantineCap ?? merged.quarantineCap,
      })
      out.gcDeleted = Number(res.deleted ?? 0)
      out.gcQuarantined = Number(res.quarantined ?? 0)
      out.gcPhase = res.phase ?? null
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
