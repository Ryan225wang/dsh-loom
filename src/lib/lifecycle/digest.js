// dsh-loom 压缩接入（M3）：把 DSH 的 `compaction/summary` 事件变成一条 kind='digest' 记忆。
//
// 事件契约（见 dsh 源码 commitCompactionBody → session.append('compaction/summary', …)）：
//   {
//     compactionId?, sourceCommandId?,
//     summary: ContentBlock[], rawOutput?, llmStreamCall?,
//     shadowedRange: { start, end },  shadowedSeqs: SessionSeq[],
//     shadowedTokenCount, provider, model, maxTokens?, usage?
//   }
//
// 两个坑（实现必须绕开）：
//  1) `shadowedRange` 是 **surface 位置跨度**，不是数值区间：`start` 可能大于 `end`，
//     也可能与 seq 完全无关（替换后 span 收缩/重排）。权威集合是 `shadowedSeqs`，
//     且它已经是 surface 顺序。所以 seq_from/seq_to 一律取 shadowedSeqs 的首尾，
//     绝不读 shadowedRange、也绝不对数组排序/取 min-max（那等于把坑重新引回来）。
//  2) 幂等键必须自己合成：`${sessionId}:${summarySeq}`。事件不保证带 `summarySeq`
//     （它是 CompactionResult 的字段，= summary 事件自身的 seq），因此调用方需把
//     event.seq 以 `summarySeq` 放进 payload（或直接传整个事件对象）；都拿不到时
//     退回 `payload.compactionId` 作为键后缀（此时 summary_seq/source_seq 记 null）。

import { firstSentence, makeRow, normalizeText } from '../core.js'
import { redactSensitive } from '../governance/redact.js'

// 压缩信封（provider/model）在 → 高置信；缺信封说明来源不完整，降一档（稳定值，不随内容浮动）。
const CONFIDENCE_WITH_ENVELOPE = 0.9
const CONFIDENCE_WITHOUT_ENVELOPE = 0.7

/**
 * 压缩幂等键：用 `${sessionId}:${summarySeq}` 合成。
 * 不依赖 compactionId —— 它不是每条投递路径都带（文件头有说明）；拿不到 seq 时才兜底用它。
 */
export function compactionKey(sessionId, summarySeq) {
  return `${sessionId}:${summarySeq}`
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0
}

/** SessionSeq：非负安全整数（兼容数字字符串）。 */
function asSeq(v) {
  if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) return v
  if (typeof v === 'string' && /^\d+$/.test(v)) {
    const n = Number(v)
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

function toIntOrNull(v) {
  if (v === undefined || v === null) return null
  const n = Number(v)
  return Number.isFinite(n) ? Math.trunc(n) : null
}

function resolveNow(now) {
  if (typeof now === 'function') {
    const v = now()
    return Number.isFinite(v) ? Math.trunc(v) : Date.now()
  }
  if (Number.isFinite(now)) return Math.trunc(now)
  return Date.now()
}

/** summary: ContentBlock[] → 纯文本；只取 type==='text' 的 block，其余（图片/工具块）忽略。 */
function blocksToText(summary) {
  if (typeof summary === 'string') return normalizeText(summary)
  if (!Array.isArray(summary)) return ''
  const parts = []
  for (const block of summary) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue
    if (block.type !== 'text') continue
    if (typeof block.text !== 'string') continue
    parts.push(block.text)
  }
  return normalizeText(parts.join('\n'))
}

/** 兼容两种调用形态：直接给事件 data，或给带 .seq / .data 的完整 SessionEvent。 */
function unwrapEvent(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { data: null, eventSeq: null }
  }
  const inner = payload.data
  if (inner && typeof inner === 'object' && !Array.isArray(inner) && inner.summary !== undefined) {
    return { data: inner, eventSeq: payload.seq ?? null }
  }
  return { data: payload, eventSeq: null }
}

/**
 * 解析幂等键的后半段。
 * 顺序：显式 opts.summarySeq → payload.summarySeq/summary_seq → 事件自身 seq → payload.compactionId 兜底。
 */
function resolveKeyPart(data, eventSeq, opts) {
  const direct = [
    opts?.summarySeq,
    data.summarySeq,
    data.summary_seq,
    data.summaryEventSeq,
    eventSeq,
    data.seq,
  ]
  for (const candidate of direct) {
    const seq = asSeq(candidate)
    if (seq !== null) return { summarySeq: seq, key: String(seq), source: 'summarySeq' }
  }
  const cid = data.compactionId ?? data.compaction_id
  if (isNonEmptyString(cid)) return { summarySeq: null, key: cid.trim(), source: 'compactionId' }
  if (typeof cid === 'number' && Number.isSafeInteger(cid) && cid >= 0) {
    return { summarySeq: null, key: String(cid), source: 'compactionId' }
  }
  return null
}

/** shadowedSeqs：保持 surface 顺序，只做类型过滤（不排序、不去重、不和 range 比对）。 */
function normalizeSeqs(value) {
  if (!Array.isArray(value)) return null
  const out = []
  for (const item of value) {
    const seq = asSeq(item)
    if (seq !== null) out.push(seq)
  }
  if (value.length > 0 && out.length === 0) return null
  return out
}

/**
 * 构造未落库的 digest 行；失败返回 { row: null, reason }。
 * 纯构造（无 IO / 无事件发射），便于单测。
 */
/**
 * digest 的价值分。
 *
 * 为什么必须给分：压缩摘要是一份 8KB 级的 checkpoint 原文，它本身不是"可复用的结论"。
 * 不给分时 score 为 null，只会回落到 importance，既排不到前面也不会按分数老化——
 * 结果是一堆 checkpoint 长期占着检索位（真机上已发生：一条 8192 字的 digest，score=null）。
 * 给一个中等偏低的分：留着可追溯，但排位低、到期照常回收（TAU.digest = 30 天）。
 */
const DIGEST_SCORE = 0.45

/** digest 入库的文本上限（2026-12-20）：旧 digest 是 6.2KB 的 checkpoint，不是记忆。 */
export const DIGEST_TEXT_MAX = 1200

/** 去掉「当前待回答」这类临时状态小节；它们是压缩时的对话状态，不是长期记忆。 */
function stripTransientSections(text) {
  const out = []
  let skipLevel = 0
  for (const ln of String(text ?? '').split('\n')) {
    const m = /^(#{1,6})\s+(.*)$/.exec(ln)
    if (m) {
      const level = m[1].length
      if (skipLevel && level <= skipLevel) skipLevel = 0
      if (!skipLevel && /待回答|当前问题|当前任务/.test(m[2])) { skipLevel = level; continue }
    }
    if (!skipLevel) out.push(ln)
  }
  return out.join('\n').trim()
}

function capDigestText(text, max = DIGEST_TEXT_MAX) {
  const s = String(text ?? '')
  if (s.length <= max) return s
  // 已截断过就不要再截（否则每次清洗都会把截断标记越改越短，重复运行不幂等）。
  if (s.includes('…[digest 截断：')) return s
  return `${s.slice(0, max).replace(/\s+$/, '')}\n…[digest 截断：原文 ${s.length} 字]`
}

function buildDigest(payload, sessionId, opts) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!sid) return { row: null, reason: 'sessionId 为空' }

  const { data, eventSeq } = unwrapEvent(payload)
  if (!data) return { row: null, reason: 'payload 不是对象' }

  const keyPart = resolveKeyPart(data, eventSeq, opts)
  if (!keyPart) return { row: null, reason: '缺少 summarySeq / compactionId，无法合成幂等键' }

  const rawText = blocksToText(data.summary)
  if (!rawText) return { row: null, reason: 'summary 为空或没有 text 块' }
  // 2026-12-20：压缩摘要是 checkpoint，不该整段当记忆：
  //   脱敏（明文凭据）→ 去掉临时状态小节 → 限 1200 字。
  const text = capDigestText(stripTransientSections(redactSensitive(rawText)))
  if (!text) return { row: null, reason: 'summary 清洗后为空' }

  const seqs = normalizeSeqs(data.shadowedSeqs)
  if (!seqs) return { row: null, reason: 'shadowedSeqs 缺失或不是 SessionSeq[]' }

  const title = firstSentence(text)
  if (!title) return { row: null, reason: 'title 为空' }

  const hasEnvelope = isNonEmptyString(data.provider) && isNonEmptyString(data.model)
  const scope = isNonEmptyString(opts?.scope) ? opts.scope.trim() : 'global'

  try {
    const row = makeRow(
      {
        kind: 'digest',
        category: null, // digest 没有 category（DDL CHECK 要求）
        title,
        text,
        confidence: hasEnvelope ? CONFIDENCE_WITH_ENVELOPE : CONFIDENCE_WITHOUT_ENVELOPE,
        score: DIGEST_SCORE,
        score_source: 'heuristic',
        // 权威区间：shadowedSeqs 的首尾（surface 顺序），不碰 shadowedRange
        seq_from: seqs.length > 0 ? seqs[0] : null,
        seq_to: seqs.length > 0 ? seqs[seqs.length - 1] : null,
        summary_seq: keyPart.summarySeq,
        compaction_id: compactionKey(sid, keyPart.key),
        token_count: toIntOrNull(data.shadowedTokenCount),
      },
      {
        scope,
        now: resolveNow(opts?.now),
        sourceKind: 'compaction',
        sessionId: sid,
        seq: keyPart.summarySeq,
      },
    )
    return { row, reason: null, keySource: keyPart.source }
  } catch (err) {
    return { row: null, reason: `行构造失败：${err?.message ?? err}` }
  }
}

/**
 * compaction/summary 事件 → row 形态对象（未落库）。
 * 摘要文本为空 / payload 不合法 → null（绝不抛）。
 *
 * @param {object} payload compaction/summary 事件载荷（或其 data）
 * @param {string} sessionId
 * @param {{now?: number|Function, scope?: string, summarySeq?: number}} [opts]
 */
export function digestFromEvent(payload, sessionId, opts = {}) {
  try {
    return buildDigest(payload, sessionId, opts).row
  } catch {
    return null // 兜底：任何畸形输入都只返回 null，绝不抛
  }
}

/**
 * 幂等入库：先按压缩键查重，再 insertMemory，最后把向量索引交给调用方（deps.onIndexed）。
 * 任何异常都不外抛 —— 压缩不能因为记忆插件失败而失败。
 *
 * @param {{db: object, repo: object, now?: number|Function, scope?: string, onIndexed?: Function}} deps
 * @param {object} payload compaction/summary 事件载荷
 * @param {string} sessionId
 * @returns {Promise<{action: 'created'|'noop'|'failed', id?: string, error?: Error, reason?: string, indexError?: Error}>}
 */
export async function ingestDigest(deps, payload, sessionId) {
  try {
    const db = deps?.db
    const repo = deps?.repo
    if (!db || !repo || typeof repo.findByCompactionId !== 'function') {
      return {
        action: 'failed',
        error: Object.assign(new Error('dsh-loom digest: deps.db / deps.repo 必填'), {
          code: 'DIGEST_DEPS',
        }),
      }
    }

    const built = buildDigest(payload, sessionId, {
      now: resolveNow(deps.now),
      scope: deps.scope,
    })
    if (!built.row) {
      return {
        action: 'failed',
        error: Object.assign(new Error(`dsh-loom digest: ${built.reason}`), {
          code: 'DIGEST_INVALID',
        }),
      }
    }

    const row = built.row
    const existing = repo.findByCompactionId(db, row.compaction_id)
    if (existing) return { action: 'noop', id: existing.id }

    const res = repo.insertMemory(db, row)
    if (!res.inserted) {
      // 同 hash（kind|category|title|text）已存在：等价 digest 已在库里，不重复落库。
      return { action: 'noop', id: res.id, reason: 'duplicate-hash' }
    }

    if (typeof deps.onIndexed === 'function') {
      try {
        await deps.onIndexed(row)
      } catch (err) {
        // 行已落库；索引失败不回溯，交给调用方重试/修复
        return { action: 'created', id: res.id, indexError: err }
      }
    }

    return { action: 'created', id: res.id }
  } catch (err) {
    return { action: 'failed', error: err }
  }
}
