// chunk 索引：让 L0 文件层真正可检索。
//
// 背景：v6 建了 doc/chunk，但 chunk 既不在 memory_fts 也不在 memory_vec 里——
// 文件层是"只写不读"的，检索永远返回不到它，memory_open 只有事先知道 doc id 才能用。
// 这个模块补上那一段：chunk 有自己的 FTS 与向量索引。
//
// 与 memory 索引的关系：**互不替代**。
//   memory 行 = 已经过评分/归并/寿命管理的"结论"
//   chunk     = 原始记录的一节（未加工，可追溯到行号）
// 检索时两者同场竞争：谁的文本更像答案，谁就排在前面。
import { K } from '../core.js'

/** 中文预切 bigram（FTS5 的 unicode61 会把整串中文当一个 token）。 */
function bigrams(text) {
  const out = []
  for (const run of String(text ?? '').match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2))
  }
  return out
}

/** 索引文本：标题 + 摘要 + 正文（中文额外追加 bigram，只进 FTS 不进向量）。 */
export function chunkFtsText(chunk) {
  const base = [chunk.title, chunk.summary, chunk.body].filter(Boolean).join('\n')
  const grams = bigrams(base).join(' ')
  return { title: chunk.title ?? '', summary: chunk.summary ?? '', body: base, grams }
}

/**
 * 写入 chunk 的 FTS 行。rowid 必须等于 chunk.id（contentless 表的唯一身份）。
 * @returns {boolean} 是否写入
 */
export function upsertChunkFts(db, chunk) {
  if (!db || !chunk?.id) return false
  try {
    db.prepare('DELETE FROM chunk_fts WHERE rowid = ?').run(Number(chunk.id))
  } catch { /* 旧行不存在 */ }
  const t = chunkFtsText(chunk)
  try {
    db.prepare(
      `INSERT INTO chunk_fts (rowid, title, summary, body) VALUES (?, ?, ?, ?)`,
    ).run(Number(chunk.id), t.title, t.summary, `${t.body}\n${t.grams}`)
    return true
  } catch {
    return false
  }
}

export function removeChunkFts(db, chunkId) {
  try { db.prepare('DELETE FROM chunk_fts WHERE rowid = ?').run(Number(chunkId)); return true } catch { return false }
}

/** chunk 的向量（失败静默：向量通道本来就可选）。 */
export function upsertChunkVector(db, chunkId, dense) {
  if (!db || !dense?.length) return false
  try {
    db.prepare('DELETE FROM chunk_vec WHERE chunk_id = ?').run(String(chunkId))
  } catch { /* 不存在 */ }
  try {
    db.prepare('INSERT INTO chunk_vec (chunk_id, embedding) VALUES (?, ?)')
      .run(String(chunkId), new Uint8Array(new Float32Array(dense).buffer))
    return true
  } catch {
    return false
  }
}

/** FTS 查询（返回 chunk id + 名词法分）。 */
export function searchChunksFts(db, ftsQuery, limit = 20) {
  if (!db || !ftsQuery) return []
  try {
    return db.prepare(
      `SELECT rowid AS id, bm25(chunk_fts) AS score FROM chunk_fts
        WHERE chunk_fts MATCH ? ORDER BY score LIMIT ?`,
    ).all(ftsQuery, limit).map((r) => ({ id: Number(r.id), score: Number(r.score ?? 0) }))
  } catch {
    return []
  }
}

/** 向量查询（L2 距离门槛与 memory 通道保持一致）。 */
export function searchChunksVector(db, dense, limit = 50) {
  if (!db || !dense?.length) return []
  try {
    const bytes = new Uint8Array(new Float32Array(dense).buffer)
    return db.prepare(
      `SELECT chunk_id AS id, distance FROM chunk_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance`,
    ).all(bytes, limit)
      .filter((r) => Number(r.distance) <= K.VEC_MAX_DISTANCE)
      .map((r) => ({ id: Number(r.id), distance: Number(r.distance) }))
  } catch {
    return []
  }
}

/**
 * 补齐索引：给"还没有 FTS 行"的 chunk 建索引。
 * 用 LEFT JOIN 判断存在性（contentless 表不能靠 SELECT 正文判断）。
 */
export function pendingChunks(db, limit = 20) {
  try {
    return db.prepare(
      `SELECT c.id, c.title, c.start_line, c.end_line, c.summary, d.path
         FROM chunk c JOIN doc d ON d.id = c.doc_id
        WHERE NOT EXISTS (SELECT 1 FROM chunk_fts f WHERE f.rowid = c.id)
        ORDER BY c.id LIMIT ?`,
    ).all(limit)
  } catch {
    return []
  }
}