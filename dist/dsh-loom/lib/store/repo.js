// dsh-loom 存储层：仓储 API（契约见 src/README.md，DDL 见 design/03-DATA.md §2）。
//
// 约定：
// - 全部同步函数；写操作自带事务（tx 支持嵌套 SAVEPOINT）。
// - memory_fts 是 contentless 表（content='', contentless_delete=1）：写入后
//   索引列不可回读（`SELECT id FROM memory_fts` 恒为 NULL），因此行定位一律走
//   rowid；检索侧必须 JOIN 主表 rowid 才能拿回 id，且 MATCH 左操作数必须是表名
//   （别名会报 "no such column"）：
//     SELECT m.id FROM memory_fts JOIN memory AS m ON m.rowid = memory_fts.rowid
//      WHERE memory_fts MATCH ?
//   或按列命中：WHERE f.title MATCH ?（f 为别名时可用 f.title / f.memory_fts）。
// - 内容/状态/边变化会自增 meta.index_version；touchHits 不增（否则每次召回都会
//   让缓存失效）。

import {
  CATEGORIES,
  CLAIM_TYPES,
  K,
  KINDS,
  RELATIONS,
  STATUSES,
  bigramText,
  clamp,
  defaultImportance,
  extractKeywords,
  memoryHash,
  newId,
  normalizeText,
} from '../core.js'
import { bumpIndexVersion, tx, vecEnabled } from './db.js'
import { redactSensitive } from '../governance/redact.js'

// 列清单来自 fields.js 的**单一声明**（本文件不再手写白名单）。
// 历史上这份清单漏掉过 score / speaker / value_key 等字段，导致"写进 row 但落不了库"。
import { MEMORY_COLUMNS, INPUT_ONLY, assertKnownRowFields, MEMORY_FIELDS, collectFromInput, fillFallbacks } from './fields.js'

export { MEMORY_COLUMNS, INPUT_ONLY }

// DDL 默认值（DATA §2 / §3）；K 中没有对应项。
const DEFAULT_CONFIDENCE = 0.8
const DEFAULT_EDGE_WEIGHT = 1.0

const HISTORY_REASONS = ['update', 'supersede']
const SOURCE_KINDS = ['tool', 'compaction', 'manual', 'import']
const EMBED_STATES = ['ok', 'pending', 'failed', 'skipped']
const EDGE_ORIGINS = ['auto', 'manual']

const plain = (row) => ({ ...row })

function notFound(id) {
  return Object.assign(new Error(`MEMORY_NOT_FOUND: ${id}`), { code: 'MEMORY_NOT_FOUND' })
}

/** node:sqlite 只接受 null/number/bigint/string/Uint8Array，其余在这里归一。 */
function bindValue(value) {
  if (value === undefined) return null
  if (typeof value === 'boolean') return value ? 1 : 0
  return value
}

function toNumber(value, field, fallback) {
  if (value === undefined || value === null) return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`invalid ${field}: ${String(value)}`)
  return n
}

function optionalNumber(value, field) {
  if (value === undefined || value === null) return null
  const n = Number(value)
  if (!Number.isFinite(n)) throw new Error(`invalid ${field}: ${String(value)}`)
  return n
}

function optionalInt(value, field) {
  const n = optionalNumber(value, field)
  return n === null ? null : Math.trunc(n)
}

function toJsonArray(value, field) {
  if (value === undefined || value === null) return '[]'
  if (Array.isArray(value)) return JSON.stringify(value.map(String).filter((s) => s.length > 0))
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) return JSON.stringify(parsed)
    } catch {
      // 落到下面报错
    }
  }
  throw new Error(`invalid ${field}: 需要数组或 JSON 数组字符串`)
}

function historyCount(db, memoryId) {
  return Number(
    db.prepare('SELECT COUNT(*) AS n FROM memory_history WHERE memory_id = ?').get(memoryId).n,
  )
}

function memoryRowid(db, id) {
  const row = db.prepare('SELECT rowid AS rid FROM memory WHERE id = ?').get(id)
  return row ? Number(row.rid) : null
}

// ---------------------------------------------------------------------------
// 行校验 / 默认值（insert 专用）
// ---------------------------------------------------------------------------

function normalizeMemoryRow(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('insertMemory: 需要 row 对象')
  }
  const now = Date.now()

  const kind = input.kind ?? 'note'
  if (!KINDS.includes(kind)) throw new Error(`invalid kind: ${kind}`)
  // digest 无 category，note 必须有 category（DDL 两条 CHECK）
  const category = kind === 'digest' ? null : (input.category ?? (kind === 'observation' ? 'fact' : null))
  if (kind !== 'digest' && !CATEGORIES.includes(category)) {
    throw new Error(`invalid category: ${category}`)
  }

  const scope = typeof input.scope === 'string' ? input.scope.trim() : ''
  if (!scope) throw new Error('invalid scope: 必填')

  const title = normalizeText(input.title, K.MAX_TITLE)
  const text = normalizeText(input.text, K.MAX_TEXT)
  if (!title) throw new Error('invalid title: 必填')
  if (!text) throw new Error('invalid text: 必填')

  const status = input.status ?? 'active'
  if (!STATUSES.includes(status)) throw new Error(`invalid status: ${status}`)

  const sourceKind = input.source_kind ?? 'tool'
  if (!SOURCE_KINDS.includes(sourceKind)) throw new Error(`invalid source_kind: ${sourceKind}`)

  const embedState = input.embed_state ?? 'pending'
  if (!EMBED_STATES.includes(embedState)) throw new Error(`invalid embed_state: ${embedState}`)

  // 不变量：status='active' ⇔ valid_to IS NULL（DATA §2.2 v1.2）
  const validTo = input.valid_to === undefined || input.valid_to === null
    ? null
    : toNumber(input.valid_to, 'valid_to', null)
  if (status === 'active' && validTo !== null) {
    throw new Error('invalid valid_to: status=active 时必须为 NULL')
  }
  if (status !== 'active' && validTo === null) {
    throw new Error(`invalid valid_to: status=${status} 时必须为非空时间戳`)
  }

  const id = typeof input.id === 'string' && input.id ? input.id : newId(now)
  const keywordsDerived = input.keywords_derived !== undefined
    ? toJsonArray(input.keywords_derived, 'keywords_derived')
    : JSON.stringify(extractKeywords(`${title} ${text}`))

  // ★ 同 core.makeRow：先按声明收集（含 aliases / stage / stale_reason / captured_until），
  //   再用手动归一化的值覆盖。这样"声明了但没归一化"的洞就补上了。
  const row = {
    ...collectFromInput(input),
    id,
    kind,
    category,
    scope,
    title,
    text,
    keywords_explicit: toJsonArray(
      input.keywords_explicit ?? input.keywords,
      'keywords_explicit',
    ),
    keywords_derived: keywordsDerived,
    importance: clamp(toNumber(input.importance, 'importance', defaultImportance(kind, category))),
    confidence: clamp(toNumber(input.confidence, 'confidence', DEFAULT_CONFIDENCE)),
    status,
    created_at: toNumber(input.created_at, 'created_at', now),
    updated_at: toNumber(input.updated_at, 'updated_at', now),
    valid_from: toNumber(input.valid_from, 'valid_from', now),
    valid_to: validTo,
    superseded_by: input.superseded_by ?? null,
    session_id: input.session_id ?? null,
    seq_from: optionalInt(input.seq_from, 'seq_from'),
    seq_to: optionalInt(input.seq_to, 'seq_to'),
    summary_seq: optionalInt(input.summary_seq, 'summary_seq'),
    compaction_id: input.compaction_id ?? null,
    token_count: optionalInt(input.token_count, 'token_count'),
    source_kind: sourceKind,
    source_session: input.source_session ?? null,
    source_seq: optionalInt(input.source_seq, 'source_seq'),
    hits: optionalInt(input.hits, 'hits') ?? 0,
    last_hit_at: optionalInt(input.last_hit_at, 'last_hit_at'),
    pinned: input.pinned ? 1 : 0,
    score: input.score === undefined || input.score === null ? null : Number(input.score),
    score_source: input.score_source ?? null,
    captured_until: input.captured_until ?? null,
    speaker: input.speaker ?? null,
    evidence_dia: input.evidence_dia ?? null,
    embed_text: input.embed_text ?? null,
    embed_state: embedState,
    value_key: input.value_key ?? input.valueKey ?? null,
    directive: input.directive ? 1 : 0,
    hash: typeof input.hash === 'string' && input.hash
      ? input.hash
      : memoryHash({ kind, category, title, text }),
  }
  // 按声明补齐 fallback（只补 undefined，不覆盖显式值——否则显式 stage:'dormant'
  // 会被默认值 'active' 顶掉，QA 抓到的 BUG-1 就是这个）。
  fillFallbacks(row)
  // ★ 未知字段当场报错，而不是悄悄丢掉（这是本项目丢过四次字段的根因）。
  // 注意只检查"看起来像行字段"的键：控制参数（changed/derivedFrom/keywords/valueKey 等）
  // 已在 INPUT_ONLY 里显式登记。
  const stray = Object.keys(input).filter((k) => !MEMORY_COLUMNS.includes(k) && !INPUT_ONLY.includes(k))
  if (stray.length) {
    throw Object.assign(
      new Error(
        `normalizeMemoryRow: 未知输入字段 ${stray.join(', ')} —— 它不会落库；` +
        `请先在 lib/store/fields.js 的 MEMORY_FIELDS（或 INPUT_ONLY）里声明。`,
      ),
      { code: 'UNKNOWN_FIELD', fields: stray },
    )
  }
  return row
}

// ---------------------------------------------------------------------------
// 隔离区（archived）：列出 / 恢复
// ---------------------------------------------------------------------------

/** 列出隔离区的行（最近归档的在前）。 */
export function listArchived(db, limit = 20) {
  return db
    .prepare(
      `SELECT id, title, category, score, importance, valid_to, created_at
         FROM memory
        WHERE status = 'archived'
        ORDER BY COALESCE(valid_to, updated_at) DESC, created_at DESC
        LIMIT ?`,
    )
    .all(Math.max(1, Math.min(Number(limit) || 20, 500)))
}

/**
 * 把隔离区的一行恢复到 active。
 *
 * 为什么需要：GC 现在是"先隔离再删"，误伤的代价从"消失"变成"暂时不可见"——
 * 但如果没有恢复入口，那等于只是把丢失推迟了一步。
 * 恢复时清 valid_to（active 的 CHECK 要求它为空）并把 stage 拉回 active。
 */
export function restoreArchived(db, id) {
  return tx(db, () => {
    const cur = db.prepare("SELECT id, status FROM memory WHERE id = ?").get(String(id))
    if (!cur) return { ok: false, reason: 'not-found' }
    if (cur.status !== 'archived') return { ok: false, reason: `not-archived:${cur.status}` }
    db.prepare("UPDATE memory SET status = 'active', stage = 'active', valid_to = NULL, embed_state = 'pending', updated_at = ? WHERE id = ?")
      .run(Date.now(), String(id))
    // prune-inactive-indexes 会把 archived 从 FTS 删掉；恢复时至少把 FTS 补回来，
    // 向量/sparse 由 deps.restore 的 indexRow 或后台 backfill 从 pending 补齐。
    try {
      const row = db.prepare('SELECT * FROM memory WHERE id = ?').get(String(id))
      if (row) upsertFts(db, row)
    } catch { /* FTS 失败不阻止 restore；dream/reindex 可修 */ }
    bumpIndexVersion(db)
    return { ok: true, id: String(id) }
  })
}

/** 恢复全部隔离行（返回条数）。 */
export function restoreAllArchived(db) {
  return tx(db, () => {
    const rows = db.prepare("SELECT id FROM memory WHERE status = 'archived'").all()
    if (!rows.length) return { ok: true, restored: 0 }
    const upd = db.prepare("UPDATE memory SET status = 'active', stage = 'active', valid_to = NULL, embed_state = 'pending', updated_at = ? WHERE id = ?")
    const at = Date.now()
    for (const r of rows) upd.run(at, r.id)
    try {
      for (const r of rows) {
        const row = db.prepare('SELECT * FROM memory WHERE id = ?').get(r.id)
        if (row) upsertFts(db, row)
      }
    } catch { /* 差一条 FTS 由 dream 自检修复 */ }
    bumpIndexVersion(db)
    return { ok: true, restored: rows.length }
  })
}

// ---------------------------------------------------------------------------
// 主表 CRUD
// ---------------------------------------------------------------------------

/**
 * 插入一条 memory（幂等键 = hash）。
 * @returns {{inserted: boolean, id: string}} 重复时 inserted=false 且 id 为已存在行
 */
export function insertMemory(db, input) {
  const row = assertKnownRowFields(normalizeMemoryRow(input), 'insertMemory')
  return tx(db, () => {
    const sql = `INSERT OR IGNORE INTO memory (${MEMORY_COLUMNS.join(', ')}) VALUES (${MEMORY_COLUMNS
      .map(() => '?')
      .join(', ')})`
    const res = db.prepare(sql).run(...MEMORY_COLUMNS.map((c) => bindValue(row[c])))
    if (Number(res.changes) === 0) {
      const dup = findByHash(db, row.hash)
      if (dup) return { inserted: false, id: dup.id }
      if (getMemory(db, row.id)) {
        throw Object.assign(
          new Error(`ID_CONFLICT: 已存在 id=${row.id} 的另一条记忆`),
          { code: 'ID_CONFLICT' },
        )
      }
      // OR IGNORE 也会吞掉 CHECK / NOT NULL：到这说明行本身不合法，必须显式失败
      throw new Error(`insertMemory: 行被 schema 约束拒绝（id=${row.id}）`)
    }
    upsertFts(db, row)
    bumpIndexVersion(db)
    return { inserted: true, id: row.id }
  })
}

export function getMemory(db, id) {
  const row = db.prepare('SELECT * FROM memory WHERE id = ?').get(id)
  return row ? plain(row) : null
}

export function findByHash(db, hash) {
  const row = db.prepare('SELECT * FROM memory WHERE hash = ?').get(hash)
  return row ? plain(row) : null
}

/**
 * 按压缩键查 digest（M3 幂等）。
 *
 * 注意：`compaction/summary` 事件里**没有** CompactionResult.compactionId，
 * 只有 summarySeq。所以压缩键用 `${sessionId}:${summarySeq}` 复合而成，
 * 落在既有的 compaction_id 列上（列名保留，语义在 03-DATA 里注明）。
 */
export function findByCompactionId(db, key) {
  if (typeof key !== 'string' || !key) return null
  const row = db.prepare('SELECT * FROM memory WHERE compaction_id = ? LIMIT 1').get(key)
  return row ? plain(row) : null
}

/** 该记忆的编辑历史，最新在前（M1 供 memory_read(withHistory) 用）。 */
export function historyOf(db, memoryId) {
  return db
    .prepare(
      'SELECT * FROM memory_history WHERE memory_id = ? ORDER BY replaced_at DESC, id DESC',
    )
    .all(memoryId)
    .map(plain)
}

/**
 * 原地更新 title / text / keywords / importance：
 * - updated_at 刷新，created_at/valid_from 不动，id 不变；
 * - 先写一条 memory_history（reason='update'，快照是修改前的值），再裁剪到 K.HISTORY_KEEP；
 * - hash 与 FTS 同步重建，embed_state 回到 'pending'（M2 重新编码）。
 * @returns {{version: number, id: string}} version = 当前保留的历史条数
 */
export function updateMemory(db, id, patch = {}, at = Date.now()) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('updateMemory: patch 需要对象')
  }
  const when = toNumber(at, 'at', Date.now())

  return tx(db, () => {
    const cur = getMemory(db, id)
    if (!cur) throw notFound(id)

    // ★ 只允许改「活着的」记忆。
    //   修复前：对已删除 / 已归档的行调用 update，会**照改不误并返回成功**
    //   （实测：status 仍是 deleted、valid_to 没变、检索 0 命中，但调用方拿到 {version:1}）。
    //   这会让用户以为改好了，实际上那条记忆永远不会被注入——属于"撒谎式成功"。
    //   要改已删除/已归档的内容，先 restore 或重新写入。
    //   deleted / archived 直接拒绝；superseded 允许改（历史版本），
    //   但下面的 status/valid_to/superseded_by 保持不变——已有测试守着这条不变量。
    if (cur.status === 'deleted' || cur.status === 'archived') {
      throw Object.assign(
        new Error(`MEMORY_NOT_ACTIVE: ${id} 当前 status=${cur.status}，不能直接更新（先 restore 或重新写入）`),
        { code: 'MEMORY_NOT_ACTIVE', status: cur.status },
      )
    }

    const next = { ...cur }
    let changed = false

    if (patch.title !== undefined) {
      const title = normalizeText(patch.title, K.MAX_TITLE)
      if (!title) throw new Error('updateMemory: title 不能为空')
      if (title !== cur.title) {
        next.title = title
        changed = true
      }
    }
    if (patch.text !== undefined) {
      const text = normalizeText(patch.text, K.MAX_TEXT)
      if (!text) throw new Error('updateMemory: text 不能为空')
      if (text !== cur.text) {
        next.text = text
        changed = true
      }
    }
    const keywordsInput = patch.keywords ?? patch.keywords_explicit
    if (keywordsInput !== undefined) {
      const keywords = toJsonArray(keywordsInput, 'keywords')
      if (keywords !== cur.keywords_explicit) {
        next.keywords_explicit = keywords
        changed = true
      }
    }
    if (patch.importance !== undefined) {
      const importance = clamp(toNumber(patch.importance, 'importance', cur.importance))
      if (importance !== cur.importance) {
        next.importance = importance
        changed = true
      }
    }
    // confidence 不在 README 的四字段里，但 lifecycle 的 merge 会带它（write.js mergePatch）；
    // 忽略会造成静默丢字段，故一并支持。
    if (patch.confidence !== undefined) {
      const confidence = clamp(toNumber(patch.confidence, 'confidence', cur.confidence))
      if (confidence !== cur.confidence) {
        next.confidence = confidence
        changed = true
      }
    }
    if (patch.claim_type !== undefined) {
      const claimType = String(patch.claim_type)
      if (!CLAIM_TYPES.includes(claimType)) throw new Error(`updateMemory: invalid claim_type: ${claimType}`)
      if (claimType !== cur.claim_type) {
        next.claim_type = claimType
        changed = true
      }
    }
    // pinned 是元数据（/memory pin 走 deps.update）：改列但不写 history、不刷新 updated_at。
    let pinnedChanged = false
    // v15/v16 的字段：以前 updateMemory 完全不认，导致归并路径带上来的
    // directive / value_key / score / score_source 被静默丢弃（D4/D5/D6）。
    if (patch.stage !== undefined) {
      const stage = String(patch.stage)
      if (stage !== cur.stage) { next.stage = stage; changed = true }
    }
    if (patch.directive !== undefined) {
      const directive = patch.directive ? 1 : 0
      if (directive !== cur.directive) { next.directive = directive; changed = true }
    }
    if (patch.value_key !== undefined) {
      const valueKey = patch.value_key === null ? null : String(patch.value_key)
      if (valueKey !== cur.value_key) { next.value_key = valueKey; changed = true }
    }
    if (patch.score !== undefined) {
      const score = clamp(toNumber(patch.score, 'score', cur.score ?? 0.5))
      if (score !== cur.score) { next.score = score; changed = true }
    }
    if (patch.score_source !== undefined) {
      const src = String(patch.score_source)
      if (src !== cur.score_source) { next.score_source = src; changed = true }
    }
    if (patch.pinned !== undefined) {
      const pinned = patch.pinned ? 1 : 0
      if (pinned !== cur.pinned) {
        next.pinned = pinned
        pinnedChanged = true
      }
    }

    // 没有实际变化：不写 history、不动 updated_at、无需重建索引
    if (!changed) {
      if (pinnedChanged) {
        db.prepare('UPDATE memory SET pinned = ? WHERE id = ?').run(next.pinned, id)
        bumpIndexVersion(db)
      }
      return { version: historyCount(db, id), id }
    }

    if (next.title !== cur.title || next.text !== cur.text) {
      next.keywords_derived = JSON.stringify(extractKeywords(`${next.title} ${next.text}`))
    }
    next.hash = memoryHash({
      kind: cur.kind,
      category: cur.category,
      title: next.title,
      text: next.text,
    })
    next.updated_at = when
    next.embed_state = 'pending'

    insertHistory(db, id, cur, when, 'update')

    try {
      db.prepare(
        `UPDATE memory
            SET title = ?, text = ?, keywords_explicit = ?, keywords_derived = ?,
                importance = ?, confidence = ?, pinned = ?, hash = ?, updated_at = ?, embed_state = ?,
                claim_type = ?, stage = ?, directive = ?, value_key = ?, score = ?, score_source = ?
          WHERE id = ?`,
      ).run(
        next.title,
        next.text,
        next.keywords_explicit,
        next.keywords_derived,
        next.importance,
        next.confidence,
        next.pinned,
        next.hash,
        next.updated_at,
        next.embed_state,
        next.claim_type,
        next.stage,
        next.directive,
        next.value_key,
        next.score,
        next.score_source,
        id,
      )
    } catch (err) {
      if (/UNIQUE constraint failed: memory\.hash/i.test(String(err.message))) {
        throw Object.assign(
          new Error(`HASH_CONFLICT: 更新后的内容与已有记忆重复（id=${id}）`),
          { code: 'HASH_CONFLICT', cause: err },
        )
      }
      throw err
    }

    upsertFts(db, next)
    bumpIndexVersion(db)
    return { version: historyCount(db, id), id }
  })
}

/**
 * 改状态。非 active 必须同时写 valid_to（表级 CHECK 要求），active 则清空。
 * extra: { supersededBy?: string|null, validTo?: number }
 * 也接受列名写法（superseded_by / valid_to）——lifecycle 的 supersede 走的是后者。
 * 注意：不动 updated_at（recency 反映内容新旧，不反映生命周期状态）。
 */
export function setStatus(db, id, status, at = Date.now(), extra = {}) {
  if (!STATUSES.includes(status)) throw new Error(`invalid status: ${status}`)
  const when = toNumber(at, 'at', Date.now())
  if (!extra || typeof extra !== 'object') throw new TypeError('setStatus: extra 需要对象')

  return tx(db, () => {
    const cur = getMemory(db, id)
    if (!cur) throw notFound(id)

    const hasValidTo = 'validTo' in extra || 'valid_to' in extra
    const rawValidTo = 'validTo' in extra ? extra.validTo : extra.valid_to
    const hasSupersededBy = 'supersededBy' in extra || 'superseded_by' in extra
    const rawSupersededBy = 'supersededBy' in extra ? extra.supersededBy : extra.superseded_by

    let validTo
    if (status === 'active') {
      if (hasValidTo && rawValidTo !== undefined && rawValidTo !== null) {
        throw new Error('setStatus: status=active 时不能指定 valid_to')
      }
      validTo = null
    } else if (hasValidTo) {
      if (rawValidTo === null || rawValidTo === undefined) {
        throw new Error(`setStatus: status=${status} 时 valid_to 必须为非空时间戳`)
      }
      validTo = toNumber(rawValidTo, 'validTo', when)
    } else {
      validTo = when
    }

    const supersededBy = hasSupersededBy
      ? rawSupersededBy ?? null
      : status === 'active'
        ? null
        : cur.superseded_by

    const unchanged =
      cur.status === status &&
      cur.valid_to === validTo &&
      (cur.superseded_by ?? null) === (supersededBy ?? null)
    if (unchanged) return

    db.prepare('UPDATE memory SET status = ?, valid_to = ?, superseded_by = ? WHERE id = ?').run(
      status,
      validTo,
      supersededBy,
      id,
    )
    bumpIndexVersion(db)
  })
}

/**
 * 物理删除：同事务内删边（双向）/ history / FTS / 主表。
 * @returns {{cascadedEdges: number, cascaded: number, deleted: boolean}}
 *   cascaded 是 cascadedEdges 的别名（surface 层 /memory forget 读的是 result.cascaded）
 */
/**
 * M2 索引的级联清理。两处都吞掉错误：索引缺失/损坏不能阻止删除记忆本身。
 * 之所以在 store 里用裸 SQL 而不是 import index/dense|sparse，是为了避免 store → index 的反向依赖。
 */
function deleteVectorSafe(db, id) {
  try {
    if (!vecEnabled(db)) return
    db.prepare('DELETE FROM memory_vec WHERE memory_id = ?').run(id)
  } catch {
    // vec 表不存在或扩展卸载：忽略
  }
}

function deleteSparseSafe(db, id) {
  try {
    db.prepare('DELETE FROM sparse_term WHERE memory_id = ?').run(id)
  } catch {
    // 表不存在（v1 库）：忽略
  }
}

export function hardDelete(db, id) {
  return tx(db, () => {
    if (memoryRowid(db, id) === null) return { cascadedEdges: 0, cascaded: 0, deleted: false }

    const edges = db.prepare('DELETE FROM edge WHERE src = ? OR dst = ?').run(id, id)
    db.prepare('DELETE FROM memory_history WHERE memory_id = ?').run(id)
    deleteFts(db, id) // 必须在主表行还在时做（靠 rowid 定位）
    // M2 的两个索引：缺失/未启用时静默跳过，不允许因为索引坏了删不掉记忆
    deleteVectorSafe(db, id)
    deleteSparseSafe(db, id)
    db.prepare('DELETE FROM memory WHERE id = ?').run(id)
    bumpIndexVersion(db)
    const cascadedEdges = Number(edges.changes)
    return { cascadedEdges, cascaded: cascadedEdges, deleted: true }
  })
}

/** 命中统计：hits+1 / last_hit_at。同一批里的重复 id 只算一次。 */
export function touchHits(db, ids, at = Date.now()) {
  const when = toNumber(at, 'at', Date.now())
  const list = typeof ids === 'string' ? [ids] : Array.isArray(ids) ? ids : []
  const unique = [...new Set(list.filter((x) => typeof x === 'string' && x))]
  if (unique.length === 0) return

  tx(db, () => {
    // 命中同时抬分（越用越值钱），老数据以 importance 为起点
    const stmt = db.prepare(`
      UPDATE memory
         SET hits = hits + 1,
             last_hit_at = ?,
             score = MIN(1.0, MAX(COALESCE(score, importance, 0.5),
                              COALESCE(score, importance, 0.5)
                              + ? * (LOG2(2.0 + hits + 1) - LOG2(2.0 + hits))))
       WHERE id = ?`)
    for (const id of unique) stmt.run(when, K.SCORE_HIT_GAIN, id)
  })
}

// ---------------------------------------------------------------------------
// 边
// ---------------------------------------------------------------------------

/** @returns {{inserted: boolean}} 主键 (src,dst,relation) 已存在时为 false */
export function insertEdge(db, edge) {
  if (!edge || typeof edge !== 'object') throw new TypeError('insertEdge: 需要 edge 对象')
  const { src, dst } = edge
  if (typeof src !== 'string' || !src) throw new Error('insertEdge: src 必填')
  if (typeof dst !== 'string' || !dst) throw new Error('insertEdge: dst 必填')
  if (!RELATIONS.includes(edge.relation)) throw new Error(`invalid relation: ${edge.relation}`)

  const origin = edge.origin ?? 'auto'
  if (!EDGE_ORIGINS.includes(origin)) throw new Error(`invalid origin: ${origin}`)
  const weight = toNumber(edge.weight, 'weight', DEFAULT_EDGE_WEIGHT)
  const createdAt = toNumber(edge.created_at, 'created_at', Date.now())

  return tx(db, () => {
    let res
    try {
      res = db
        .prepare(
          'INSERT OR IGNORE INTO edge (src, dst, relation, origin, weight, created_at) VALUES (?,?,?,?,?,?)',
        )
        .run(src, dst, edge.relation, origin, weight, createdAt)
    } catch (err) {
      if (/FOREIGN KEY constraint failed/i.test(String(err.message))) {
        throw Object.assign(
            new Error(`MEMORY_NOT_FOUND: insertEdge 引用了不存在的记忆（${src} -> ${dst}）`),
            { code: 'MEMORY_NOT_FOUND', cause: err },
          )
      }
      throw err
    }
    const inserted = Number(res.changes) > 0
    if (inserted) bumpIndexVersion(db)
    return { inserted }
  })
}

/** 双向查边；relations 省略 = 全部关系，[] = 返回空（显式无关系），字符串 = 单个关系。 */
export function edgesOf(db, id, relations) {
  let rels = null
  if (typeof relations === 'string') {
    rels = [relations]
    if (!RELATIONS.includes(relations)) throw new Error(`invalid relation: ${relations}`)
  } else if (relations !== undefined && relations !== null) {
    rels = [...new Set(relations.filter(Boolean))]
    if (rels.length === 0) return []
    for (const rel of rels) {
      if (!RELATIONS.includes(rel)) throw new Error(`invalid relation: ${rel}`)
    }
  }

  const sql =
    'SELECT src, dst, relation, origin, weight, created_at FROM edge WHERE (src = ? OR dst = ?)' +
    (rels ? ` AND relation IN (${rels.map(() => '?').join(', ')})` : '') +
    ' ORDER BY created_at DESC, src ASC, dst ASC, relation ASC'

  const params = rels ? [id, id, ...rels] : [id, id]
  return db.prepare(sql).all(...params).map(plain)
}

// ---------------------------------------------------------------------------
// 查询辅助
// ---------------------------------------------------------------------------

/** 最近记忆（默认只看 active，按 updated_at 倒序）。 */
export function listRecent(db, scope, limit = K.L1_MAX_ITEMS) {
  // 读路径对坏输入要宽容：limit 是配置/调用方传进来的，NaN 不该让整条命令失败。
  const raw = Number(limit)
  const n = Number.isFinite(raw) ? Math.max(0, Math.trunc(raw)) : K.L1_MAX_ITEMS
  if (n === 0) return []

  const scoped = scope !== undefined && scope !== null
  const sql =
    "SELECT * FROM memory WHERE status = 'active'" +
    (scoped ? ' AND scope = ?' : '') +
    ' ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT ?'
  const rows = scoped ? db.prepare(sql).all(scope, n) : db.prepare(sql).all(n)
  return rows.map(plain)
}

/** 计数（含非 active 行；scope 省略/null 计全库）。 */
export function countMemories(db, scope) {
  const scoped = scope !== undefined && scope !== null
  const row = scoped
    ? db.prepare('SELECT COUNT(*) AS n FROM memory WHERE scope = ?').get(scope)
    : db.prepare('SELECT COUNT(*) AS n FROM memory').get()
  return Number(row.n)
}

// ---------------------------------------------------------------------------
// FTS（contentless：只能通过 rowid 定位）
// ---------------------------------------------------------------------------

function keywordsForFts(row, fields = ['keywords_explicit', 'keywords_derived']) {
  const parts = []
  for (const field of fields) {
    const value = row[field]
    if (Array.isArray(value)) {
      parts.push(...value)
    } else if (typeof value === 'string' && value.trim()) {
      try {
        const parsed = JSON.parse(value)
        if (Array.isArray(parsed)) parts.push(...parsed)
        else parts.push(value)
      } catch {
        parts.push(value)
      }
    }
  }
  return parts.filter(Boolean).join(' ')
}

/** 重建某条记忆的 FTS 行（内部；调用方负责 bumpIndexVersion）。 */
export function upsertFts(db, row) {
  if (!row || typeof row.id !== 'string' || !row.id) {
    throw new TypeError('upsertFts: 需要带 id 的 memory 行')
  }
  const rid = memoryRowid(db, row.id)
  if (rid === null) throw new Error(`upsertFts: 记忆不存在 ${row.id}`)
  db.prepare(
    'INSERT OR REPLACE INTO memory_fts(rowid, id, title, keywords, text) VALUES (?,?,?,?,?)',
  ).run(
    rid,
    row.id,
    bigramText(row.title),
    // 强命中列只放显式关键词：derived 是从全文抽的，放进来会让任何正文词都变成 strong，
    // admit() 的短路随之恒真（REVIEW-2 N-1 同类问题）。derived 只进 text 列。
    bigramText(keywordsForFts(row, ['keywords_explicit'])),
    bigramText(`${row.text} ${keywordsForFts(row, ['keywords_derived'])}`),
  )
}

/** 删除某条记忆的 FTS 行（内部；必须在主表行删除之前调用）。 */
export function deleteFts(db, id) {
  const rid = memoryRowid(db, id)
  if (rid === null) return 0
  const res = db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(rid)
  return Number(res.changes)
}

/**
 * 全库重建 FTS（rebuild-index 用）。
 * @returns {number} 重建的条数
 */
export function reindexAll(db) {
  return tx(db, () => {
    db.exec('DELETE FROM memory_fts')
    // 只索引 active + superseded：archived/expired/deleted 不进候选；
    // superseded 必须保留，includeSuperseded / “上次改过什么”的历史检索仍要用它。
    // （2026-12-27 第五轮评审批次修订：上一版误把 superseded 清掉。）
    const rows = db.prepare("SELECT rowid AS rid, * FROM memory WHERE status IN ('active','superseded')").all()
    const ins = db.prepare(
      'INSERT OR REPLACE INTO memory_fts(rowid, id, title, keywords, text) VALUES (?,?,?,?,?)',
    )
    for (const row of rows) {
      ins.run(
        Number(row.rid),
        row.id,
        bigramText(row.title),
        bigramText(keywordsForFts(row, ['keywords_explicit'])),
        bigramText(`${row.text} ${keywordsForFts(row, ['keywords_derived'])}`),
      )
    }
    bumpIndexVersion(db)
    return rows.length
  })
}

// ---------------------------------------------------------------------------
// 编辑历史
// ---------------------------------------------------------------------------

/**
 * 写一条历史快照（修改前的值），并把该记忆的历史裁剪到最近 K.HISTORY_KEEP 条。
 * reason: 'update' | 'supersede'
 */
export function insertHistory(db, memoryId, snapshot, at = Date.now(), reason = 'update') {
  if (!HISTORY_REASONS.includes(reason)) throw new Error(`invalid history reason: ${reason}`)
  if (!snapshot || typeof snapshot !== 'object') {
    throw new TypeError('insertHistory: snapshot 需要对象')
  }
  const when = toNumber(at, 'at', Date.now())
  // 历史版本也会落库：同样过一遍敏感替换（否则把旧版本的明文凭据留在 history 里）。
  const title = redactSensitive(snapshot.title)
  const text = redactSensitive(snapshot.text)
  if (typeof title !== 'string' || !title) throw new Error('insertHistory: title 必填')
  if (typeof text !== 'string' || !text) throw new Error('insertHistory: text 必填')

  return tx(db, () => {
    try {
      db.prepare(
        `INSERT INTO memory_history
           (memory_id, title, text, keywords_explicit, importance, confidence, replaced_at, reason)
         VALUES (?,?,?,?,?,?,?,?)`,
      ).run(
        memoryId,
        title,
        text,
        toJsonArray(snapshot.keywords_explicit ?? snapshot.keywords, 'keywords_explicit'),
        optionalNumber(snapshot.importance, 'importance'),
        optionalNumber(snapshot.confidence, 'confidence'),
        when,
        reason,
      )
    } catch (err) {
      if (/FOREIGN KEY constraint failed/i.test(String(err.message))) {
        throw Object.assign(
            new Error(`MEMORY_NOT_FOUND: insertHistory 记忆不存在 ${memoryId}`),
            { code: 'MEMORY_NOT_FOUND', cause: err },
          )
      }
      throw err
    }
    trimHistory(db, memoryId)
  })
}

function trimHistory(db, memoryId) {
  db.prepare(
    `DELETE FROM memory_history
      WHERE memory_id = ?
        AND id NOT IN (
          SELECT id FROM memory_history
           WHERE memory_id = ?
           ORDER BY replaced_at DESC, id DESC
           LIMIT ?
        )`,
  ).run(memoryId, memoryId, K.HISTORY_KEEP)
}

/**
 * 标记一条记忆"从什么时刻起不再有效"。
 *
 * 这个字段从 v1 就在 schema 里，但代码里**从未写过**——
 * 导致"以前用 X，后来改成 Y"这类更新只能靠 status=superseded 表达，
 * 而 superseded 只在"同标题"时触发，大部分真实更新走不到那里。
 */
export function setValidTo(db, id, at) {
  if (!db || !id) return 0
  try {
    const r = db.prepare('UPDATE memory SET valid_to = ?, updated_at = ? WHERE id = ? AND valid_to IS NULL')
      .run(Number(at), Number(at), id)
    return Number(r.changes ?? 0)
  } catch {
    return 0
  }
}


/**
 * 取代（非破坏性）：旧行标失效时间与后继者，**正文与 id 都不动**。
 *
 * 与 setValidTo 的区别：这里还写 superseded_by，形成可追溯的版本链。
 * 检索默认只返回当前有效版本；"以前是 X 吗"这类问题走 history 模式拿回旧版。
 */
export function markSuperseded(db, oldId, newId, at) {
  if (!db || !oldId || !newId) return 0
  try {
    const r = db.prepare(
      `UPDATE memory SET status = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ?
        WHERE id = ? AND status = 'active'`,
    ).run(Number(at), String(newId), Number(at), oldId)
    return Number(r.changes ?? 0)
  } catch {
    return 0
  }
}

/** 版本链：沿 superseded_by 往回/往前取。 */
export function versionChain(db, id, max = 10) {
  const rows = []
  let cur = id
  for (let i = 0; i < max && cur; i++) {
    const r = db.prepare('SELECT id, title, valid_from, valid_to, superseded_by, status FROM memory WHERE id = ?').get(cur)
    if (!r) break
    rows.push(r)
    cur = r.superseded_by
  }
  return rows
}
