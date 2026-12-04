// dsh-loom 写入流水线 + 写入去重（design/04-IMPL.md §12 §13，PLAN §2 L6）。
//
// 七步：归一化校验 → 幂等 → probe top-3 → classify → 单事务落库 → （embed/audit 留给 M2/M4）→ 返回。
// 事务边界：insert/update + 边 + setStatus 必须同进同退。

import { CATEGORIES, K, KINDS, makeRow, memoryHash, normalizeText } from '../core.js'
import { tx as dbTx } from '../store/db.js'
import { detectContradiction } from './polarity.js'
import { recordEvent } from './events.js'
import { linkDerivation, propagateStale } from './derivation.js'

/** IMPL §12：probe 取 top-3 相似。 */
export const PROBE_LIMIT = 3

// 白名单：normalizeInput 只保留这些「透传」字段。
// 曾经漏了 score / score_source —— 价值分在写入管道里被静默丢掉，
// 库里全是 null、排序与过期全按 importance 回落。加字段时务必同步这里。
const TRANSIENT = [
  'importance', 'confidence', 'keywords', 'pinned',
  'score', 'score_source',
  'seq_from', 'seq_to', 'source_kind', 'source_session', 'source_seq', 'id',
]

function sameIdentity(a, b) {
  // PLAN L6 / IMPL §13 的 sameHashTitle：同 hash(category + title) 才算同一条记忆
  return (
    a?.category === b?.category &&
    normalizeText(a?.title, K.MAX_TITLE) === normalizeText(b?.title, K.MAX_TITLE)
  )
}

function sim(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/**
 * 写入分类（IMPL §13）。
 *   input: 已归一化的 { kind, category, title, text }
 *   probe: [{ id, similarity, category, kind, title, text }]
 * 返回 { action, targetId, edges }；edges 的 src 留空（新行 id 落库时才知道）。
 */
export function classify(input, probe, opts = {}) {
  const top = (Array.isArray(probe) ? probe : probe ? [probe] : []).filter(Boolean)[0] ?? null
  const s = sim(top?.similarity)
  // v1.2：digest 不参与合并/取代
  const bothNotes = input?.kind === 'note' && top?.kind === 'note'

  // 规则重叠时要分清楚：同标题、但正文不同，到底算"同一件事说得更全"还是"新版本"？
  //   近重复（≥ NEAR_DUP_S）→ 归并（原地更新 + 抬权重）
  //   明显不同（MERGE_S ≤ s < NEAR_DUP_S）→ 取代（新行 + refines 边，保留演变痕迹）
  const nearDup = s >= K.NEAR_DUP_S

  // ⓪ 矛盾/冲突：**绝不归并**。
  //   Mem0 2026 把 UPDATE/DELETE 改成 ADD-only，原因就是"覆盖抹掉了关键信息"。
  //   我们此前的 0.88 归并 + 0.95 原地更新属于同一类风险：
  //   "端口 8080" 被 "端口 3000" 覆盖后，历史版本再也查不到。
  //   新策略：写新行 + 旧行标 valid_to/superseded_by，正文一个字都不改。
  const conflict = opts?.conflict === true
  if (conflict && bothNotes && top && top.category === input.category) {
    return {
      action: 'supersede',
      targetId: top.id,
      edges: [{ src: null, dst: top.id, relation: 'supersedes', origin: 'auto' }],
    }
  }

  // ① 近重复 → 归并（update，不新增条目）
  if (bothNotes && nearDup && top.category === input.category) {
    return { action: 'merge', targetId: top.id, edges: [] }
  }
  // ② 同 category+title、正文不同 → 取代
  if (bothNotes && sameIdentity(top, input) && normalizeText(top.text) !== input.text) {
    return {
      action: 'supersede',
      targetId: top.id,
      edges: [{ src: null, dst: top.id, relation: 'refines', origin: 'auto' }],
    }
  }
  // ②' 相似但不同身份：**不再归并**。
  //   0.88 的语义归并会把"同一话题的不同事实"合成一条，正文取更长的那份——
  //   这等于用一个版本的措辞覆盖另一个版本的细节。改为建 related 边，两条都留。
  if (bothNotes && s >= K.MERGE_S && top.category === input.category) {
    return {
      action: 'create',
      targetId: top.id,
      edges: [{ src: null, dst: top.id, relation: 'related', origin: 'auto' }],
    }
  }
  // ③ 相似但仍不是同一条 → 建 related 边
  if (top && s >= K.RELATED_S) {
    return {
      action: 'create',
      targetId: top.id,
      edges: [{ src: null, dst: top.id, relation: 'related', origin: 'auto' }],
    }
  }
  // ④ 全新
  return { action: 'create', targetId: null, edges: [] }
}

// ---- 会话写入配额（PLAN L6：cap=20，update / digest 不计，resume 后清零）----

export function sessionWriteCount(counter) {
  if (typeof counter === 'number') return Number.isFinite(counter) ? counter : 0
  if (!counter || typeof counter !== 'object') return 0
  const n = Number(counter.value ?? counter.count ?? counter.n ?? 0)
  return Number.isFinite(n) ? n : 0
}

export function bumpSessionWrite(counter, delta = 1) {
  if (!counter || typeof counter !== 'object') return
  if (typeof counter.value === 'number') counter.value += delta
  else if (typeof counter.count === 'number') counter.count += delta
  else if (typeof counter.n === 'number') counter.n += delta
  else counter.count = delta // 空对象：建 count 字段
}

// ---- 事务 ----

/**
 * 同步事务包装：兼容 better-sqlite3 的 db.transaction()、node:sqlite 的 db.exec()、
 * 以及测试里的假 db（无事务能力时直接执行）。
 */
export function inTransaction(db, fn) {
  // 统一走 db.js 的嵌套感知 tx（内层 SAVEPOINT）。
  // 不这样做会和 repo 内部的事务打架：外层 BEGIN 之后 repo 再 BEGIN 会直接报错。
  if (db && typeof db.exec === 'function') return dbTx(db, fn)
  if (db && typeof db.transaction === 'function') return db.transaction(fn)()
  return fn()
}

// ---- 归一化 ----

function normalizeInput(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const kind = src.kind ?? 'note'
  if (!KINDS.includes(kind)) throw new Error(`writeMemory: invalid kind: ${kind}`)

  const title = normalizeText(src.title, K.MAX_TITLE)
  const text = normalizeText(src.text)
  if (!title) throw new Error('writeMemory: title required')
  if (!text) throw new Error('writeMemory: text required')

  const category = kind === 'digest' ? null : src.category
  if (kind === 'note' && !CATEGORIES.includes(category)) {
    throw new Error(`writeMemory: invalid category: ${category}`)
  }

  const out = { kind, category, title, text }
  for (const k of TRANSIENT) if (src[k] !== undefined) out[k] = src[k]
  return out
}

function mergePatch(input, hash) {
  const patch = { title: input.title, text: input.text, hash }
  if (input.importance !== undefined) patch.importance = input.importance
  if (input.confidence !== undefined) patch.confidence = input.confidence
  if (input.keywords !== undefined) {
    patch.keywords_explicit = JSON.stringify(
      (Array.isArray(input.keywords) ? input.keywords : []).filter(Boolean),
    )
  }
  return patch
}

function edgeRow(e, src, at) {
  return {
    src,
    dst: e.dst,
    relation: e.relation,
    origin: e.origin ?? 'auto',
    weight: e.weight ?? 1,
    created_at: e.created_at ?? at,
  }
}

/**
 * 写入一条记忆。
 *   deps = { db, repo, probe, now, scope, sessionId, sessionWrites }
 *   probe(input, limit) -> [{ id, similarity, category, kind, title, text }]
 * 返回 { id, action: 'create'|'merge'|'supersede'|'noop'|'revived' }
 *   revived：同 hash 命中一行非 active 的记忆（软删/过期/被取代），把它复活成 active。
 */
export async function writeMemory(deps, rawInput) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const { db, repo } = d
  if (!db || !repo) throw new Error('writeMemory: deps.db / deps.repo required')

  const at = typeof d.now === 'function' ? Number(d.now()) : Number(d.now ?? Date.now())
  const nowMs = Number.isFinite(at) ? at : Date.now()

  // ① 归一化 + 校验
  const input = normalizeInput(rawInput)
  const hash = memoryHash(input)

  // ② 幂等：同 kind|category|title|text 直接命中
  const dup = repo.findByHash(db, hash)
  if (dup) {
    repo.touchHits(db, [dup.id], nowMs)
    // 命中行不是 active（deleted / expired / superseded）：用户显式"记住"不能被静默忽略。
    // 旧行为：一律 noop，软删过的行永远停在 deleted，同内容再也写不回来。
    // 新行为：复活同 hash 行（清 valid_to / superseded_by），补一条历史快照。
    if (dup.status === 'active' || dup.status == null) return { id: dup.id, action: 'noop' }
    inTransaction(db, () => {
      repo.setStatus(db, dup.id, 'active', nowMs)
      // insertHistory 只接受 update / supersede；复活是"内容没变、状态变了"，
      // 语义上最接近 update（supersede 要求有新版本行）。
      if (typeof repo.insertHistory === 'function' && dup.title && dup.text) {
        repo.insertHistory(db, dup.id, { title: dup.title, text: dup.text }, nowMs, 'update')
      }
    })
    return { id: dup.id, action: 'revived' }
  }

  // ③ probe top-3（检索只是建议：失败不阻断写入）
  let hits = []
  if (typeof d.probe === 'function') {
    try {
      hits = (await d.probe(input, PROBE_LIMIT)) ?? []
    } catch {
      hits = []
    }
  }
  const nearby = (Array.isArray(hits) ? hits : []).filter(Boolean).slice(0, PROBE_LIMIT)

  // ④ 分类：merge / supersede / create + 边
  // ④' 矛盾检测：归并只处理"相似"，处理不了"互斥"。
  // 每对互斥记忆写一条 contradicts 边（这条边此前从未被写过）。
  const contradictions = []
  for (const hit of nearby) {
    const r = detectContradiction(input, hit, Number(hit.similarity ?? 0))
    if (r.contradicts) contradictions.push({ targetId: hit.id, reason: r.reason })
  }

  const decision = classify(input, nearby, { conflict: contradictions.length > 0 })
  // 缺目标 id 的 merge/supersede 只能退化成 create，否则会写坏边
  const action =
    (decision.action === 'merge' || decision.action === 'supersede') && !decision.targetId
      ? 'create'
      : decision.action

  // ⑤ 配额：只有真正新增/取代才算一次写；merge 是 update、digest 不计
  const counted = action !== 'merge' && input.kind !== 'digest'
  if (counted && sessionWriteCount(d.sessionWrites) >= K.SESSION_WRITE_CAP) {
    throw new Error(`writeMemory: session write cap reached (${K.SESSION_WRITE_CAP})`)
  }

  let id = null
  let inserted = true

  if (action === 'merge') {
    id = decision.targetId
    inTransaction(db, () => {
      // 归并 = 权重提升：同一件事被反复提到，本身就是价值信号。
      // 正文取更长的那份（信息更全），但保留原有 id，不新增条目。
      const prev = repo.getMemory(db, id)
      const patch = mergePatch(input, hash)
      if (prev) {
        const nextText = String(input.text ?? '')
        const prevText = String(prev.text ?? '')
        // 等长时取新的：归并往往带来更新的信息，宁可覆盖也不留旧值
        if (nextText.length >= prevText.length) {
          patch.text = input.text
        } else {
          patch.title = prev.title
          patch.text = prev.text
        }
        const base = Number(prev.score ?? prev.importance ?? 0.5)
        patch.score = Math.min(1, Number((base + K.MERGE_BOOST).toFixed(4)))
        patch.score_source = 'merge'
      }
      repo.updateMemory(db, id, patch, nowMs)
    })
  } else {
    const row = makeRow(input, {
      scope: d.scope ?? 'global',
      now: nowMs,
      sourceKind: input.source_kind ?? 'tool',
      sessionId: d.sessionId ?? null,
    })
    id = row.id
    inTransaction(db, () => {
      const res = repo.insertMemory(db, row)
      if (res && res.inserted === false) {
        inserted = false
        return // 并发下被别人抢先写入：不补边、不改状态
      }
      for (const e of decision.edges) repo.insertEdge(db, edgeRow(e, id, nowMs))
      // 推理链：调用方显式给了 derivedFrom 才建边（不猜）
      const premises = Array.isArray(input.derivedFrom) ? input.derivedFrom : []
      if (premises.length) {
        try { linkDerivation(db, id, premises, nowMs) } catch { /* 建边失败不影响主写入 */ }
      }
      // 双强度引擎的输入：每次创建都记一条 encode。
      // 之前漏了这一步 —— 746 条记忆只有 2 条 encode 事件，
      // 导致 sweepDormant 因 hasEvents=false 跳过 91% 的记忆，遗忘机制等于没开。
      try {
        if (typeof recordEvent === 'function') recordEvent(db, id, 'encode', nowMs)
      } catch { /* 事件写失败不阻断记忆写入 */ }
      if (action === 'merge') {
        // 归并 = 这条记忆又被人想起一次，记 retrieve_ok 抬高 R
        try {
          if (typeof recordEvent === 'function') recordEvent(db, decision.targetId ?? id, 'retrieve_ok', nowMs)
        } catch {}
      }
      if (action === 'supersede' && decision.targetId) {
        // 失效传播：被取代的那条如果曾是别人的前提，由它推出的结论要标 stale。
        // 这是"当初推对了、现在前提变了"的唯一自动兜底。
        try {
          const old = repo.getMemory(db, decision.targetId)
          propagateStale(
            db,
            decision.targetId,
            `前提「${String(old?.title ?? '').slice(0, 40)}」已在 ${new Date(nowMs).toISOString().slice(0, 10)} 被取代`,
            nowMs,
          )
        } catch {}
      }
      if (action === 'supersede') {
        // 非破坏性：旧行标 status/valid_to/superseded_by，正文和 id 一个字都不改。
        // 此前只改 status，导致"以前是 X 吗"这类问题拿不回旧版本。
        // 兼容两种 repo 实现：完整实现有 markSuperseded，精简实现只有 setStatus。
        if (typeof repo.markSuperseded === 'function') {
          repo.markSuperseded(db, decision.targetId, id, nowMs)
        } else {
          repo.setStatus(db, decision.targetId, 'superseded', nowMs, { superseded_by: id })
        }
      }
    })
    if (!inserted) {
      const again = repo.findByHash(db, hash)
      return { id: again?.id ?? id, action: 'noop' }
    }
  }

  // ⑥ embedAsync / ⑦ audit：M1 不接（M2 dense、M4 治理），调用方按 action 自行记日志
  if (counted) bumpSessionWrite(d.sessionWrites)

  // 时间有效性：被取代/被归并的旧记忆写下失效时刻。
  // 字段从 v1 就在，但此前从未写入——"以前是 X，后来改成 Y"因此无法区分新旧。
  // supersede 的 valid_to 已在事务内由 markSuperseded 写入；merge 只是更新正文，不失效。


  if (id && contradictions.length) {
    try {
      inTransaction(db, () => {
        for (const c of contradictions) {
          if (!c.targetId || c.targetId === id) continue
          repo.insertEdge(db, { src: id, dst: c.targetId, relation: 'contradicts', origin: 'auto', weight: 1, created_at: nowMs })
        }
      })
    } catch { /* 边写失败不影响记忆本身 */ }
  }

  return { id, action, contradictions: contradictions.map((c) => c.reason) }
}