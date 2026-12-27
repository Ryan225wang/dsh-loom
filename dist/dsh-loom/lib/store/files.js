// 文件层：append-only 的原文文件 + 行锚定的小节表。
//
// 三条不变量（任何一条破了，行锚定就失效）：
//   1. **只追加不改写** —— 已写出的行的行号永不移动，chunk 的 start/end 才可信。
//      确需重写时：整篇重写 + 更新 content_hash + 把旧 chunk 删掉重建（reindex）。
//   2. **行号从 1 起、闭区间** —— [start_line, end_line] 两端都含，和编辑器行号一致。
//   3. **每节自带抽取式标题** —— 取正文首句截断，零 LLM 成本；摘要（若以后加）是另一层。
//
// 为什么不用 mtime 判陈旧：复制/恢复/rsync 都会让时间戳乱序。唯一可靠信号是内容哈希。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex')

/** 相对路径规范化：一律用 /，不许出现 .. 或绝对路径。 */
export function safeRelPath(rel) {
  const p = String(rel ?? '').replace(/\\/g, '/').replace(/^\/+/, '')
  if (!p) throw new Error('files: 需要相对路径')
  if (p.split('/').includes('..')) throw new Error(`files: 路径不能包含 ..：${p}`)
  return p
}

export function docAbsPath(memoryDir, rel) {
  return path.join(memoryDir, safeRelPath(rel))
}

/** 取正文首句当标题（抽取式，零成本）。 */
export function sectionTitle(body, max = 60) {
  const s = String(body ?? '').replace(/\s+/g, ' ').trim()
  if (!s) return '(空)'
  const m = s.match(/^.*?[。！？.!?]/)
  const picked = (m ? m[0] : s).trim()
  return picked.length > max ? picked.slice(0, max) : picked
}

/** 粗略 token 估算：中文约 1 token ≈ 3.2 字符。只用于预算提示。 */
export function approxTokens(text) {
  return Math.ceil(String(text ?? '').length / 3.2)
}

/** 读文件行数（不存在则为 0）。 */
function countLines(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    if (!raw) return 0
    return raw.split('\n').length - (raw.endsWith('\n') ? 1 : 0)
  } catch {
    return 0
  }
}

/**
 * 确保 doc 行存在（幂等）。
 * @returns {{id:string, path:string, lineCount:number}}
 */
export function ensureDoc(db, memoryDir, { relPath, kind, title = '', sessionId = null, now = Date.now() }) {
  const rel = safeRelPath(relPath)
  if (!['session', 'web', 'topic'].includes(kind)) throw new Error(`files: invalid kind: ${kind}`)
  const existing = db.prepare('SELECT id, path, line_count FROM doc WHERE path = ?').get(rel)
  if (existing) return { id: existing.id, path: existing.path, lineCount: Number(existing.line_count ?? 0) }

  const abs = docAbsPath(memoryDir, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  if (!fs.existsSync(abs)) fs.writeFileSync(abs, '', 'utf8')

  const id = `doc_${sha256(rel).slice(0, 16)}`
  const lineCount = countLines(abs)
  db.prepare(
    `INSERT INTO doc (id, path, kind, title, session_id, created_at, updated_at, content_hash, line_count)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(id, rel, kind, String(title ?? ''), sessionId, now, now, sha256(''), lineCount)
  return { id, path: rel, lineCount }
}

/**
 * 追加一节到文件，并登记一个行锚定的 chunk。
 *
 * 写出的格式（固定，便于人读也便于解析）：
 * ```
 * (空行)
 * ## <title>
 * (空行)
 * <body>
 * ```
 * chunk 的 start/end 指向 **body 的行号**（不含标题行）。
 *
 * @returns {{chunkId:number, docId:string, startLine:number, endLine:number, ordinal:number, tokens:number}}
 */
export function appendSection(db, memoryDir, docId, { title, body, memoryId = null, now = Date.now() }) {
  const doc = db.prepare('SELECT id, path, line_count FROM doc WHERE id = ?').get(docId)
  if (!doc) throw new Error(`files: 未知 docId ${docId}`)
  const abs = docAbsPath(memoryDir, doc.path)

  const text = String(body ?? '')
  if (!text.trim()) throw new Error('files: 空的节正文')
  const head = `\n## ${String(title || sectionTitle(text)).replace(/\n/g, ' ')}\n\n`

  const before = Number(doc.line_count ?? 0) || countLines(abs)
  // 头部三行：空行、## 标题、空行 → body 从 before+4 开始（1 起）
  const startLine = before + 4
  const bodyLines = text.replace(/\s+$/, '').split('\n')
  const endLine = startLine + bodyLines.length - 1

  const payload = `${head}${bodyLines.join('\n')}\n`
  fs.appendFileSync(abs, payload, 'utf8')

  const afterText = fs.readFileSync(abs, 'utf8')
  const lineCount = afterText.split('\n').length - (afterText.endsWith('\n') ? 1 : 0)
  const ordinal = Number(db.prepare('SELECT COALESCE(MAX(ordinal), -1) + 1 AS n FROM chunk WHERE doc_id = ?').get(docId).n)

  const info = db.prepare(
    `INSERT INTO chunk (doc_id, ordinal, start_line, end_line, title, text_hash, tokens, memory_id)
     VALUES (?,?,?,?,?,?,?,?)`,
  ).run(
    docId, ordinal, startLine, endLine,
    String(title || sectionTitle(text)).replace(/\n/g, ' '),
    sha256(bodyLines.join('\n')),
    approxTokens(text), memoryId,
  )
  db.prepare('UPDATE doc SET updated_at = ?, line_count = ?, content_hash = ? WHERE id = ?')
    .run(now, lineCount, sha256(afterText), docId)

  return {
    chunkId: Number(info.lastInsertRowid),
    docId,
    startLine,
    endLine,
    ordinal,
    tokens: approxTokens(text),
  }
}

/** 文件的小节表（给 agent 决定读哪一节用）。 */
export function outline(db, docId) {
  const doc = db.prepare('SELECT id, path, kind, title, line_count, updated_at FROM doc WHERE id = ?').get(docId)
  if (!doc) return null
  const chunks = db.prepare(
    'SELECT ordinal, start_line, end_line, title, tokens, memory_id FROM chunk WHERE doc_id = ? ORDER BY ordinal',
  ).all(docId)
  return {
    ...doc,
    chunks: chunks.map((c) => ({
      ordinal: Number(c.ordinal),
      startLine: Number(c.start_line),
      endLine: Number(c.end_line),
      title: c.title,
      tokens: Number(c.tokens ?? 0),
      memoryId: c.memory_id,
    })),
  }
}

/**
 * 按行号读一段（闭区间）。这是"精准展开"的唯一入口。
 * @returns {{text:string, startLine:number, endLine:number, actualEndLine:number}}
 */
export function readLines(memoryDir, relPath, from, to) {
  const abs = docAbsPath(memoryDir, relPath)
  const raw = fs.readFileSync(abs, 'utf8')
  const lines = raw.split('\n')
  const start = Math.max(1, Number(from) || 1)
  const end = Math.min(lines.length, Math.max(start, Number(to) || start))
  // 行号 1 起、闭区间
  return {
    text: lines.slice(start - 1, end).join('\n'),
    startLine: start,
    endLine: end,
    actualEndLine: end,
  }
}

/** 陈旧检测：文件内容变了就说明行锚定可能失效，需要重建。 */
export function isStale(db, memoryDir, docId) {
  const doc = db.prepare('SELECT path, content_hash FROM doc WHERE id = ?').get(docId)
  if (!doc) return true
  try {
    const raw = fs.readFileSync(docAbsPath(memoryDir, doc.path), 'utf8')
    return sha256(raw) !== String(doc.content_hash ?? '')
  } catch {
    return true
  }
}

// ---------------------------------------------------------------------------
// 索引页渲染（派生文件，整体重写；绝不碰 append-only 的正文文件）
// ---------------------------------------------------------------------------

/**
 * 为什么索引页不能写进正文文件的开头：
 * 写进去就要整体重写文件，已有行的行号会全部移动，行锚定立刻失效。
 * 所以索引页只放在独立的 MEMORY.md 里：由 DB 现算现写，随时可丢弃重建。
 */
/**
 * 索引页渲染（派生文件，整体重写；绝不碰 append-only 的正文文件）。
 *
 * 2026-12-18 起改成「一行一个文件」的紧凑格式：
 *   旧格式（每文件 3 行头部 + 最多 6 节）93 个文档就 202 行 > 200 行上限、被截断。
 *   紧凑格式每条 1 行：`- [session] 会话 2026-12-18 · `sessions/...` · 1 节/122 行 · 更新 … · L4–122 标题`
 * 仍然满足：给出路径、小节标题、行号区间；以及超限时明确 truncated + 说明。
 */
export function renderIndex(db, memoryDir, { maxLines = 200, maxBytes = 25 * 1024, perDocSections = 1 } = {}) {
  const docs = db.prepare(
    `SELECT d.id, d.path, d.kind, d.title, d.updated_at, d.line_count,
            (SELECT count(*) FROM chunk c WHERE c.doc_id = d.id) AS sections
       FROM doc d ORDER BY d.updated_at DESC`,
  ).all()
  // 2026-12-27 性能评审：原来每个 doc 在循环里 prepare/query 一次（102 docs→102 查询，
  // 约 2.3ms/次，随 doc 数线性增长）；一次窗口函数查询拿到每个 doc 的前 N 节。
  // 同一查询在临时库输出逐字节一致。
  const chunkRows = db.prepare(
    `SELECT doc_id, start_line, end_line, title FROM (
       SELECT doc_id, start_line, end_line, title,
              ROW_NUMBER() OVER (PARTITION BY doc_id ORDER BY ordinal) AS rn
         FROM chunk
     ) WHERE rn <= ? ORDER BY doc_id, rn`,
  ).all(perDocSections)
  const chunksByDoc = new Map()
  for (const c of chunkRows) {
    if (!chunksByDoc.has(c.doc_id)) chunksByDoc.set(c.doc_id, [])
    chunksByDoc.get(c.doc_id).push(c)
  }

  const head = [
    '# 记忆索引',
    '> 自动生成，勿手改。文件是唯一真相，本页可从索引重建。',
    `> 共 ${docs.length} 个文件（按更新时间倒序）。格式：[类型] 标题 · 路径 · 节数/行数 · 更新时间 · 最新小节的行范围与标题。`,
    '',
  ]

  const body = []
  for (const d of docs) {
    const when = new Date(Number(d.updated_at ?? 0)).toISOString().slice(0, 16).replace('T', ' ')
    const chunks = chunksByDoc.get(d.id) ?? []
    let line = `- [${d.kind}] ${d.title || d.path} · \`${d.path}\` · ${Number(d.sections)} 节 / ${Number(d.line_count)} 行 · 更新 ${when}`
    if (chunks.length) {
      line += ' · ' + chunks.map((c) => `L${c.start_line}–${c.end_line} ${c.title}`).join('; ')
    }
    if (Number(d.sections) > perDocSections) line += ` · …还有 ${Number(d.sections) - perDocSections} 节（用 memory_outline 查看）`
    body.push(line)
  }

  const full = [...head, ...body]
  const kept = []
  let bytes = 0
  let truncated = false
  for (const line of full) {
    const add = Buffer.byteLength(line + '\n', 'utf8')
    if (kept.length >= maxLines || bytes + add > maxBytes) { truncated = true; break }
    kept.push(line)
    bytes += add
  }
  if (truncated) {
    kept.push('')
    kept.push(`> 已达上限（${maxLines} 行 / ${Math.round(maxBytes / 1024)}KB），其余 ${Math.max(0, full.length - kept.length)} 行未展示。用 memory_outline 按需查看。`)
  }

  const text = kept.join('\n') + '\n'
  const abs = path.join(memoryDir, 'MEMORY.md')
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text, 'utf8')
  return { path: 'MEMORY.md', lines: kept.length, bytes: Buffer.byteLength(text, 'utf8'), docs: docs.length, truncated }
}

// ---------------------------------------------------------------------------
// 节摘要（索引键：让这一节更容易被检索到，不直接注入）
// ---------------------------------------------------------------------------

/** 还没有摘要的节（按 id 升序，保证可重复）。 */
export function chunksNeedingSummary(db, limit = 20) {
  return db.prepare(
    'SELECT id, doc_id, start_line, end_line, title FROM chunk WHERE summary IS NULL ORDER BY id LIMIT ?',
  ).all(limit)
}

export function setChunkSummary(db, chunkId, summary) {
  db.prepare('UPDATE chunk SET summary = ? WHERE id = ?').run(String(summary ?? '').slice(0, 200), chunkId)
}

/** 组装一节正文（供摘要用）。 */
export function chunkText(memoryDir, db, chunkId) {
  const c = db.prepare('SELECT doc_id, start_line, end_line, title FROM chunk WHERE id = ?').get(chunkId)
  if (!c) return null
  const doc = db.prepare('SELECT path FROM doc WHERE id = ?').get(c.doc_id)
  if (!doc) return null
  const body = readLines(memoryDir, doc.path, c.start_line, c.end_line).text
  return { title: c.title, body }
}
