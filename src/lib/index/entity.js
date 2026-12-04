// 实体层：从文本里抽实体、建 记忆↔实体 关联，供"实体锚定检索"与 2-hop 扩展用。
//
// 为什么需要它（实测依据）：
//   多跳是我们最弱的一类（0.073~0.201，论文 observation 是 0.306）。
//   现有边只连 memory↔memory、且几乎为空——因为相似边本身和"多跳需要的第二段证据"无关。
//   实体层提供另一条路径：问题里的实体 → 挂在该实体下的所有记忆 → 其中可能含答案。
//
// 为什么不用 LLM：
//   写入路径每次都调模型太贵。这里用启发式：拉丁标识符、引号内术语、全大写缩写、驼峰词。
//   **宁可少抽，不可抽错**——抽错的实体会把无关记忆拉进来（假阳性比漏抽更伤）。
import crypto from 'node:crypto'

/** 不当作实体的高频词（英文）。 */
const STOP = new Set([
  'the', 'and', 'but', 'for', 'with', 'that', 'this', 'from', 'have', 'has', 'had',
  'not', 'you', 'your', 'are', 'was', 'were', 'will', 'would', 'can', 'could',
  'should', 'must', 'may', 'might', 'about', 'into', 'than', 'then', 'them',
  'there', 'these', 'those', 'when', 'what', 'which', 'while', 'where', 'who',
  'why', 'how', 'all', 'any', 'both', 'each', 'few', 'more', 'most', 'other',
  'some', 'such', 'only', 'own', 'same', 'too', 'very', 'just', 'now',
  'well', 'yes', 'yeah', 'no', 'ok', 'okay', 'oh', 'hi', 'hello', 'sure', 'really',
  'i', 'im', 'its', 'also', 'still', 'even', 'much', 'many', 'one', 'two',
])

/** 中文虚词/高频词（整词匹配，避免把"的"之类当实体）。 */
const ZH_STOP = new Set([
  '我们', '你们', '他们', '这个', '那个', '什么', '怎么', '为什么', '可以', '需要',
  '应该', '因为', '所以', '但是', '如果', '然后', '现在', '已经', '还是', '就是',
])

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ').trim()

/** 归一化实体名（用于去重与精确匹配）。 */
export function entityId(name) {
  return `ent_${crypto.createHash('sha256').update(norm(name)).digest('hex').slice(0, 16)}`
}

/**
 * 从文本里抽实体（启发式，零 LLM）。
 *
 * 规则（按可信度从高到低）：
 *   1. 引号内的术语：「…」 “…” "…" `…` —— 用户自己标出来的，最可信
 *   2. 全大写缩写（≥2）：FTS5 / SQL / API / ONNX
 *   3. 驼峰或下划线标识符：memoryVec / sqlite_vec / ipcMain
 *   4. 含数字的标识（版本、端口、错误码）：v1.2 / 8080 / ERR_MODULE_NOT_FOUND
 *   5. 句中出现的大写开头词（≥3 字母，非句首）：Zep / Graphiti
 *
 * @returns {string[]} 去重后的实体名（保留原始大小写用于展示）
 */
export function extractEntities(text, limit = 12) {
  const s = String(text ?? '')
  const out = []
  const seen = new Set()
  const push = (raw) => {
    const name = String(raw ?? '').trim()
    if (!name || name.length < 2 || name.length > 60) return
    if (STOP.has(name.toLowerCase()) || ZH_STOP.has(name)) return
    const id = norm(name)
    if (seen.has(id)) return
    seen.add(id)
    out.push(name)
  }

  // 0) 说话人前缀："Caroline: ..." / "Melanie said, ..." —— 对话语料里人名永远在句首，
  //    而下面第 5 条规则会跳过每句第一个词，于是人名一个都抽不到（真机上 3 条记忆只抽出 1 个实体）。
  for (const m of s.matchAll(/(?:^|\n)\s*([A-Z][a-zA-Z]{1,20})\s*[:：]/g)) push(m[1])

  // 1) 引号内
  for (const m of s.matchAll(/[「“"'`]([^「」“”"'`\n]{2,40})[」”"'`]/g)) push(m[1])

  // 2) 全大写缩写（2 个字母以上，允许数字）
  for (const m of s.matchAll(/\b([A-Z][A-Z0-9]{1,15})\b/g)) push(m[1])

  // 3) 驼峰 / 下划线标识符
  for (const m of s.matchAll(/\b([a-z]+[A-Z][A-Za-z0-9]{2,})\b/g)) push(m[1])
  for (const m of s.matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g)) push(m[1])

  // 3b) 连字符标识（sqlite-vec / ms-marco-MiniLM）：技术名里极常见
  for (const m of s.matchAll(/\b([a-z][a-z0-9]+(?:-[a-z0-9]+){1,4})\b/g)) {
    // 排除纯英文复合词（one-sentence / well-known 这类）
    if (!/^(one|two|well|so|self|long|short|up|down|in|out|non|pre|post)-/.test(m[1])) push(m[1])
  }

  // 4) 全大写下划线标识（错误码/常量），含或不含数字都要
  for (const m of s.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\b/g)) push(m[1])
  for (const m of s.matchAll(/\b(v?\d+\.\d+(?:\.\d+)?)\b/g)) push(m[1])

  // 5) 句中首字母大写的专名（跳过句首，避免把每句话第一个词都当实体）
  const parts = s.split(/(?<=[.!?。！？\n])\s*/)
  for (const seg of parts) {
    const words = seg.split(/\s+/)
    // 从 0 开始：句首的专名（"Caroline"）也该抽；是否误抽由 STOP 表把关
    // （STOP 已包含 what/who/how/the/i/yes/well/so 等最高频句首词）
    for (let i = 0; i < words.length; i++) {
      const w = words[i].replace(/^[^\w\u4e00-\u9fa5]+|[^\w\u4e00-\u9fa5]+$/g, '')
      if (/^[A-Z][a-zA-Z]{2,}$/.test(w) && !STOP.has(w.toLowerCase())) push(w)
    }
  }

  return out.slice(0, limit)
}

/** 建表后写入实体与关联（幂等）。返回关联条数。 */
export function linkEntities(db, memoryId, text, now = Date.now()) {
  const names = extractEntities(text)
  if (!names.length) return 0
  let linked = 0
  const insEntity = db.prepare(
    `INSERT INTO entity (id, name, name_norm, type, memory_count, created_at)
     VALUES (?,?,?,?,0,?)
     ON CONFLICT(id) DO NOTHING`,
  )
  const link = db.prepare(
    'INSERT OR IGNORE INTO memory_entity (memory_id, entity_id) VALUES (?,?)',
  )
  const bump = db.prepare(
    `UPDATE entity SET memory_count = (SELECT count(*) FROM memory_entity WHERE entity_id = entity.id) WHERE id = ?`,
  )
  for (const name of names) {
    const id = entityId(name)
    insEntity.run(id, name, norm(name), 'term', now)
    const res = link.run(memoryId, id)
    if (Number(res.changes) > 0) linked++
    bump.run(id)
  }
  return linked
}

/** 查询里的实体 → 命中的实体 id（精确 + 前缀）。 */
export function queryEntities(db, text, limit = 8) {
  const names = extractEntities(text, limit * 2)
  const ids = []
  for (const name of names) {
    const row = db.prepare('SELECT id FROM entity WHERE name_norm = ?').get(norm(name))
    if (row) { ids.push(row.id); continue }
    // 前缀兜底：`sqlite` 命中 `sqlite-vec`
    const like = `${norm(name)}%`
    for (const r of db.prepare('SELECT id FROM entity WHERE name_norm LIKE ? LIMIT 2').all(like)) ids.push(r.id)
  }
  return [...new Set(ids)].slice(0, limit)
}

/**
 * 实体锚定检索：取挂在这些实体上的记忆，按"实体稀有度"加权。
 *
 * 权重 = 1 / (1 + 0.001 × (n-1)²)：挂太多记忆的实体（如 "npm"）几乎不加权，
 * 稀有的实体（如某个具体报错码）权重接近 1。这个抑制项抄自 mem0。
 */
export function searchByEntity(db, entityIds, limit = 30) {
  if (!Array.isArray(entityIds) || !entityIds.length) return []
  const score = new Map()
  const stmt = db.prepare(
    `SELECT me.memory_id AS id, e.memory_count AS n
       FROM memory_entity me JOIN entity e ON e.id = me.entity_id
      WHERE me.entity_id = ?`,
  )
  for (const eid of entityIds) {
    for (const row of stmt.all(eid)) {
      const n = Number(row.n ?? 1)
      const w = 1 / (1 + 0.001 * Math.max(0, n - 1) ** 2)
      score.set(row.id, Math.max(score.get(row.id) ?? 0, w))
    }
  }
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .slice(0, limit)
    .map(([id, w], i) => ({ id, rank: i + 1, weight: Number(w.toFixed(4)) }))
}

/**
 * 实体二跳：E → M1 → E2 → M2，第二跳衰减。
 *
 * 为什么不直接用 memory↔memory 相似边做多跳：相似边找回来的是"本来就相似"的记忆，
 * 正是单查询也能捞到的那些。实体二跳找的是"同一个东西的另一面"——
 * 例如从"某个记忆提到了 sqlite-vec"跳到"另一条也提到 sqlite-vec 但讲的是别的方面"。
 */
export function searchByEntity2Hop(db, entityIds, limit = 30, opts = {}) {
  const decay = Number.isFinite(opts.decay) ? opts.decay : 0.5
  const maxSeeds = Number.isFinite(opts.maxSeeds) ? opts.maxSeeds : 5
  const maxEntities = Number.isFinite(opts.maxEntities) ? opts.maxEntities : 10
  if (!Array.isArray(entityIds) || !entityIds.length) return []

  const first = searchByEntity(db, entityIds, limit)
  if (!first.length) return []

  const known = new Set(entityIds)
  const extraEntities = new Set()
  const stmt = db.prepare('SELECT entity_id FROM memory_entity WHERE memory_id = ?')
  for (const h of first.slice(0, maxSeeds)) {
    for (const r of stmt.all(h.id)) if (!known.has(r.entity_id)) extraEntities.add(r.entity_id)
  }
  if (!extraEntities.size) return first

  const second = searchByEntity(db, [...extraEntities].slice(0, maxEntities), limit)
  const seen = new Set(first.map((h) => h.id))
  const extra = second
    .filter((h) => !seen.has(h.id))
    .map((h) => ({ ...h, weight: Number((h.weight * decay).toFixed(4)) }))
  return [...first, ...extra].slice(0, limit)
}
