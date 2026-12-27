// dsh-loom 写入流水线 + 写入去重（design/04-IMPL.md §12 §13，PLAN §2 L6）。
//
// 七步：归一化校验 → 幂等 → probe top-3 → classify → 单事务落库 → （embed/audit 留给 M2/M4）→ 返回。
// 事务边界：insert/update + 边 + setStatus 必须同进同退。

import { CATEGORIES, K, KINDS, looksLikePreference, makeRow, memoryHash, normalizeText, valueKeyOf } from '../core.js'
import { upsertValue } from './values.js'
import { MEMORY_COLUMNS, INPUT_ONLY, isKnownInput } from '../store/fields.js'
import { tx as dbTx } from '../store/db.js'
import { detectContradiction } from './polarity.js'
import { recordEvent } from './events.js'
import { linkDerivation, propagateStale } from './derivation.js'

/** IMPL §12：probe 取 top-3 相似。 */
export const PROBE_LIMIT = 3

// 透传白名单：normalizeInput 只保留这些字段，其余交给 makeRow/normalizeMemoryRow 校验。
//
// ★ 这份清单以前是**手写的第三处白名单**（与前两处：repo 的列清单、normalizeMemoryRow）。
//   它漏过一次 score / score_source，导致价值分在管道里被静默丢掉。
//   现在从 store/fields.js 的**单一声明**派生：所有列名 + 显式登记的输入别名。
const TRANSIENT = [
  ...MEMORY_COLUMNS,
  ...INPUT_ONLY.filter((k) => !MEMORY_COLUMNS.includes(k)),
]

function sameIdentity(a, b) {
  // PLAN L6 / IMPL §13 的 sameHashTitle：同 hash(category + title) 才算同一条记忆
  return (
    a?.category === b?.category &&
    normalizeText(a?.title, K.MAX_TITLE) === normalizeText(b?.title, K.MAX_TITLE)
  )
}

/**
 * 字符 bigram 的 Jaccard（0..1）。
 *
 * 为什么归并还需要它：长文本的**余弦会饱和**——19 段不同的日常对话在 BGE-M3 下
 * 两两余弦都能到 0.985，只看余弦就会把它们归并成 1 条（实测发生过，内容直接丢）。
 * "同一条记忆的重述"必然**文字也像**，所以再加一道词面重叠。
 */
export function textJaccard(a, b) {
  const grams = (t) => {
    const s = String(t ?? '').replace(/\s+/g, '').toLowerCase()
    const out = new Set()
    for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2))
    return out
  }
  const A = grams(a)
  const B = grams(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const g of A) if (B.has(g)) hit++
  return hit / (A.size + B.size - hit)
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
  // ★ 归并必须要求"同一条"，不能只看余弦。
  //   实测（30 段不同会话、开启 BGE-M3）：两两余弦都 ≥0.95，
  //   于是 30 段被归并成 2 条——**内容丢了**（main 保留"更长的那份"，另一份没了）。
  //   长文本的余弦天然饱和（同两个人、同一话题域），余弦不是"同一条"的证据。
  //   新判据：
  //     ① 同 category + 同标题（同一条的重述）→ 允许归并
  //     ② 或余弦 ≥ 0.985（几乎逐字相同）→ 允许归并（真重复）
  //     ③ 其余高相似 → 建 related 边，两条都留（不丢信息）
  // ★ 归并判据（2026-12-05 标定后收紧，见 scripts/sweep-merge-rules.mjs）：
  //   实测 20 对"同一事实改写"与 180 对"不同内容"：
  //     TRUE  余弦 min 0.853 / p50 0.975 / max 0.978，Jaccard p50 0.313
  //     FALSE 余弦 max 0.882，Jaccard（长文本）p50 0.512
  //   → **余弦分不开这两类**（TRUE 下限 0.853 低于 FALSE 上限 0.882）；
  //     Jaccard 也分不开（中文二元组在任何两段中文里都重叠很多）。
  //   任何"相似度阈值"都在赌：放宽 → 吞掉不同内容（实测丢过 17 段），收紧 → 真重复不合并。
  //   取**宁可重复、不可丢失**：只有以下两种才归并
  //     ① 同 category + 同标题（就是同一条的重述）
  //     ② 字面几乎一致（Jaccard ≥ 0.85，真重复）
  //   其余高相似一律 create + related 边，两条都留。
  const identity = sameIdentity(top, input)
  const lexical = textJaccard(`${input.title} ${input.text}`, `${top?.title ?? ''} ${top?.text ?? ''}`)
  // ★ 只有"字面几乎一致"才归并（Jaccard ≥ 0.90）。
  //   为什么不给"同标题"开口子：一次标定发现，把「正文 A」改成「正文 B」这种**改版**
  //   的 Jaccard 也很高（0.7+），用标题+中等阈值会把"改版"当"重述"合并掉——
  //   而改版必须走 supersede（旧行留 valid_to，历史可查）。
  //   0.90 这一档：不同标题的 FALSE 对最高 0.577，真重复对（逐字相同）接近 1.0 → 不误伤。
  const nearDup = lexical >= 0.90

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

  // ★ 未知字段当场报错，而不是被 TRANSIENT 静默过滤掉。
  //   这是 BUG-3：事故真正发生的地方是"LLM/工具填错字段名"（如 valuekey 全小写），
  //   而过滤发生在校验之前 —— 于是响亮失败只覆盖到 repo 层，覆盖不到这里。
  const stray = Object.keys(src).filter((k) => !isKnownInput(k))
  if (stray.length) {
    throw Object.assign(
      new Error(
        `writeMemory: 未知字段 ${stray.join(', ')} —— 它们不会落库。` +
        `合法字段见 lib/store/fields.js（列名或 INPUT_ONLY）。`,
      ),
      { code: 'UNKNOWN_FIELD', fields: stray },
    )
  }

  const out = { kind, category, title, text }
  for (const k of TRANSIENT) if (src[k] !== undefined) out[k] = src[k]
  // v15：偏好与值历史键在归一化阶段定下来（下游只读这两个字段）
  out.directive = looksLikePreference({ ...src, title, text }) ? 1 : 0
  out.value_key = valueKeyOf(src) || null
  return out
}

function mergePatch(input, hash) {
  const patch = { title: input.title, text: input.text, hash }
  if (input.importance !== undefined) patch.importance = input.importance
  if (input.confidence !== undefined) patch.confidence = input.confidence
  if (input.claim_type !== undefined) patch.claim_type = input.claim_type
  if (input.keywords !== undefined) {
    patch.keywords_explicit = JSON.stringify(
      (Array.isArray(input.keywords) ? input.keywords : []).filter(Boolean),
    )
  }
  // ★ 归一化算出来的这几个字段以前**只有 create 路径用到**，merge 路径全丢：
  //   · directive：用户显式声明的偏好，归并一次就退回 0，偏好池永远空（D4）
  //   · value_key：值历史键丢失，value_history 写了却永远读不到（D5）
  //   · score/score_source：MERGE_BOOST 抬权是死写入（D6）
  //   这里原样带上；updateMemory 的字段白名单也已补上它们。
  if (input.directive !== undefined) patch.directive = input.directive ? 1 : 0
  if (input.value_key !== undefined) patch.value_key = input.value_key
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
    if (dup.status === 'active' || dup.status == null) {
      // 幂等命中也要补推理链：以前重复 remember 带 derivedFrom 会被直接 return 丢掉。
      try {
        if (Array.isArray(input.derivedFrom) && input.derivedFrom.length) linkDerivation(db, dup.id, input.derivedFrom, nowMs)
      } catch { /* 建边失败不影响主写入 */ }
      return { id: dup.id, action: 'noop' }
    }
    inTransaction(db, () => {
      repo.setStatus(db, dup.id, 'active', nowMs)
      // ★ 只改 status 不够：sweepDormant 会把行标成 stage='archived'，
      //   而检索层按 stage 过滤。结果是"复活成功"但检索永远看不到，
      //   同时 /memory 列表能看到、/memory archived 看不到、restore 说"不在隔离区"（D7）。
      try {
        repo.updateMemory(db, dup.id, { stage: 'active' }, nowMs)
      } catch { /* 老库没有 stage 列时忽略 */ }
      // expired 被 decay 清掉过 FTS/vec；同 hash remember 复活时必须重新入索引，
      // 否则 active 行在下次 dream 前搜不到（r6-code 发现）。
      try {
        if (typeof repo.upsertFts === 'function') {
          const revived = repo.getMemory(db, dup.id)
          if (revived) repo.upsertFts(db, revived)
        }
        db.prepare("UPDATE memory SET embed_state = 'pending' WHERE id = ?").run(dup.id)
      } catch { /* 索引恢复失败由 dream/backfill 兜底 */ }
      // insertHistory 只接受 update / supersede；复活是"内容没变、状态变了"，
      // 语义上最接近 update（supersede 要求有新版本行）。
      if (typeof repo.insertHistory === 'function' && dup.title && dup.text) {
        repo.insertHistory(db, dup.id, { title: dup.title, text: dup.text }, nowMs, 'update')
      }
      // 复活也算再次写入，补 encode（以前由 handler 层统一补，2026-12-26 删重复时漏了这里）。
      try { if (typeof recordEvent === 'function') recordEvent(db, dup.id, 'encode', nowMs) } catch {}
    })
    try {
      if (Array.isArray(input.derivedFrom) && input.derivedFrom.length) linkDerivation(db, dup.id, input.derivedFrom, nowMs)
    } catch { /* 建边失败不影响主写入 */ }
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
    // ★ 词法相似度（不用 probe 的 similarity）：embedding 关掉时 probe 的 similarity 是
    //   "0.5×(1-i/n)" 的占位值（最大 0.5），永远够不到 detectContradiction 的 [0.55, 0.88)
    //   → 2026-12-18 之前矛盾检测其实从没触发过。这里直接用 textJaccard。
    const lex = textJaccard(
      `${input.title ?? ''} ${input.text ?? ''}`,
      `${hit.title ?? ''} ${hit.text ?? ''}`,
    )
    // 同标题 = 同一件事的新说法 → 用 0.7 作为"同主题"信号（detectContradiction 只认
    // [0.55, 0.88) 之间的相似度）。否则并集 lex 相似度往往太低（短句各写一半）。
    const sameTitle = String(input.title ?? '').trim() === String(hit.title ?? '').trim()
    const simForConflict = Math.max(Number(hit.similarity ?? 0), lex, sameTitle ? 0.7 : 0)
    const r = detectContradiction(input, hit, simForConflict)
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
  // 配额来自 deps.cap（插件配置），缺省才用 K 的常量。
  // 此前只认常量：config.sessionWriteCap 暴露在设置页上，但改了没有任何效果。
  const writeCap = Number.isFinite(Number(d.cap)) && Number(d.cap) > 0 ? Number(d.cap) : K.SESSION_WRITE_CAP
  if (counted && sessionWriteCount(d.sessionWrites) >= writeCap) {
    throw new Error(`writeMemory: session write cap reached (${writeCap})`)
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
      // merge 路径也要保留显式推理链（之前只有 create 建 derived_from）。
      try {
        if (Array.isArray(input.derivedFrom) && input.derivedFrom.length) linkDerivation(db, id, input.derivedFrom, nowMs)
      } catch { /* 建边失败不影响主写入 */ }
      // 归并 = 再次想起：恢复 handler 删重复 encode 时漏掉的强化事件（旧行为 merge 有 encode，
      // write.js 还原本想记 retrieve_ok，但之前放在 else 分支永远走不到）。
      try { if (typeof recordEvent === 'function') recordEvent(db, id, 'encode', nowMs) } catch {}
      try { if (typeof recordEvent === 'function') recordEvent(db, id, 'retrieve_ok', nowMs) } catch {}
      // v15：归并带来的往往是"最新的值"，同样要进值历史（同值则不重复记）
      if (input.value_key) {
        try {
          upsertValue(db, {
            key: input.value_key,
            value: input.text,
            date: new Date(nowMs).toISOString().slice(0, 10),
            memoryId: id,
            changed: input.changed === true,
            now: nowMs,
          })
        } catch { /* 值历史失败不影响记忆写入 */ }
      }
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
      // v15：值历史。同一 key 的多个值排成一条线，冲突显式标注。
      if (input.value_key) {
        try {
          upsertValue(db, {
            key: input.value_key,
            value: input.text,
            date: new Date(nowMs).toISOString().slice(0, 10),
            memoryId: id,
            changed: input.changed === true,
            now: nowMs,
          })
        } catch { /* 值历史失败不影响记忆写入 */ }
      }
      // 双强度引擎的输入：每次创建都记一条 encode。
      // 之前漏了这一步 —— 746 条记忆只有 2 条 encode 事件，
      // 导致 sweepDormant 因 hasEvents=false 跳过 91% 的记忆，遗忘机制等于没开。
      try {
        if (typeof recordEvent === 'function') recordEvent(db, id, 'encode', nowMs)
      } catch { /* 事件写失败不阻断记忆写入 */ }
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
