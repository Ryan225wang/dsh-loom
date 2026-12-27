// 查询构建：从最近两条消息里抽标识符 + 关键词，产出 FTS 串与"是否要历史版本"。
//
// 与设计稿的**唯一**差异在 ftsQuery（见下）；keywords 字段保持契约原样。

import { extractIdentifiers, extractKeywords, toFtsQuery } from '../core.js'

/** P1-1：时间/变更类措辞自动打开 includeSuperseded。 */
const HISTORY_RE = /曾经|以前|改过|之前|历史|旧版|上次/


/** trigram 索引只认 ≥3 个字符的词元，中文补切多少个 3-gram 为止。 */

/** 只看最近 N 条消息。 */
const RECENT = 2

/**
 * @param {{role?: string, content?: any}[] | string} messages
 * @returns {{text: string, idents: string[], keywords: string[], ftsQuery: string, wantsHistory: boolean}}
 */
export function buildQuery(messages) {
  const text = recentText(messages)
  const idents = extractIdentifiers(text)
  const keywords = extractKeywords(text)

  // 设计稿是 toFtsQuery({ idents, keywords })。但 extractKeywords 给中文的是 **bigram**
  // （"缓存"、"淘汰"），而 memory_fts 用 trigram tokenizer：<3 字符的查询词元一律零命中。
  // 照抄的话中文查询（哪怕原文是"缓存淘汰策略"）永远搜不到东西，exact 通道等于死掉。
  // 所以 keywords 字段原样返回（其他模块/展示依赖它），只在拼 FTS 串时追加 3-gram 切片。
  const ftsQuery = toFtsQuery({ idents, keywords, text })

  return { text, idents, keywords, ftsQuery, wantsHistory: HISTORY_RE.test(text) }
}

// --------------------------------------------------------------------------

function recentText(messages) {
  if (typeof messages === 'string') return messages.trim()
  if (!Array.isArray(messages)) return ''
  const parts = []
  for (const m of messages.slice(-RECENT)) {
    const t = messageText(m).trim()
    if (t) parts.push(t)
  }
  return parts.join('\n').trim()
}

/** 兼容字符串消息、{role,content:string}、以及 content 为 parts 数组的形式。 */
function messageText(m) {
  if (typeof m === 'string') return m
  if (!m || typeof m !== 'object') return ''
  const content = m.content ?? m.text
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

