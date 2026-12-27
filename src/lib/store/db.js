// dsh-loom 存储层：连接 / PRAGMA / 迁移。
//
// M1 只用 Node 内置 node:sqlite（运行时需 `node --experimental-sqlite`）。
// 迁移脚本内置于本文件（见 design/03-DATA.md §5），v1 = 建全部表 + 索引。
// memory_vec / sparse_term 属 M2 扩展，M1 不建。
//
// 事务约定：不要在 repo 之外手工 BEGIN；统一用本文件的 tx()（支持嵌套 SAVEPOINT）。

import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'

const require_ = createRequire(import.meta.url)

/** sqlite-vec 是否可用；用符号挂在连接上，避免全局状态。 */
const VEC_FLAG = Symbol('loom.vecEnabled')

/**
 * 尝试加载 sqlite-vec。失败不抛：M2 的降级路径要求"没有向量也能跑词法"。
 * @returns {boolean} 是否可用
 */
export function loadVecExtension(db) {
  if (VEC_FLAG in db) return db[VEC_FLAG]
  let ok = false
  try {
    const sqliteVec = require_('sqlite-vec')
    db.loadExtension(sqliteVec.getLoadablePath())
    ok = true
  } catch {
    ok = false
  }
  Object.defineProperty(db, VEC_FLAG, { value: ok, configurable: true })
  return ok
}

/**
 * 修复路径：库在装 sqlite-vec 之前就已迁到 v3 时，v3 迁移不会重跑，memory_vec 会永远缺失。
 * 扩展可用但表不存在时补建（幂等）。channels 侧实测过这个场景：vecEnabled=true 但表缺失 → dense 静默恒空。
 * @returns {boolean} 表是否可用
 */
export function ensureVecTable(db) {
  if (!vecEnabled(db)) return false
  try {
    const row = db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_vec'").get()
    if (!row) {
      db.exec(V3_VEC_SQL)
      setMeta(db, 'vec_enabled', '1')
      setMeta(db, 'vec_dim', String(VEC_DIM))
    }
    // chunk_vec 已在 v19 删除：原文块召回只走 chunk_fts，向量从来没被读过。
    // 这里**不能**再补建，否则 DROP 立刻被撤销（实测就是这么反复重建的）。
    return true
  } catch {
    return false
  }
}

export function vecEnabled(db) {
  return db[VEC_FLAG] === true
}

/** 代码期望的 schema 版本；库版本高于此值拒绝启动（DATA §5 版本校验）。 */
export const CODE_SCHEMA_VERSION = 20

/** 等锁超时，来自 DATA §1。K 中没有对应项，故留在本层。 */
const BUSY_TIMEOUT_MS = 5000

// ---------------------------------------------------------------------------
// v1 DDL（DATA §2 逐字落地，仅去掉 M2 的 memory_vec / sparse_term）
// ---------------------------------------------------------------------------

const V1_SQL = `
-- 001_init：M1 全量表 + 索引

CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE memory (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('note','digest')),
  category          TEXT CHECK (category IN ('user','fact','lesson','topic')),
  scope             TEXT NOT NULL,
  title             TEXT NOT NULL,
  text              TEXT NOT NULL,
  keywords_explicit TEXT NOT NULL DEFAULT '[]',
  keywords_derived  TEXT NOT NULL DEFAULT '[]',
  importance        REAL NOT NULL DEFAULT 0.5,
  confidence        REAL NOT NULL DEFAULT 0.8,
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','superseded','expired','deleted')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  valid_from        INTEGER NOT NULL,
  valid_to          INTEGER,
  superseded_by     TEXT,
  session_id        TEXT,
  seq_from          INTEGER,
  seq_to            INTEGER,
  summary_seq       INTEGER,
  compaction_id     TEXT,
  token_count       INTEGER,
  source_kind       TEXT NOT NULL
                    CHECK (source_kind IN ('tool','compaction','manual','import')),
  source_session    TEXT,
  source_seq        INTEGER,
  hits              INTEGER NOT NULL DEFAULT 0,
  last_hit_at       INTEGER,
  pinned            INTEGER NOT NULL DEFAULT 0,
  embed_state       TEXT NOT NULL DEFAULT 'ok'
                    CHECK (embed_state IN ('ok','pending','failed','skipped')),
  hash              TEXT NOT NULL,
  CHECK (kind = 'digest' OR category IS NOT NULL),
  CHECK (kind = 'note'   OR category IS NULL),
  CHECK ((status = 'active' AND valid_to IS NULL)
      OR (status <> 'active' AND valid_to IS NOT NULL))
);

CREATE UNIQUE INDEX uq_memory_hash   ON memory(hash);
CREATE INDEX idx_memory_scope_status ON memory(scope, status);
CREATE INDEX idx_memory_session      ON memory(session_id);
CREATE INDEX idx_memory_compaction   ON memory(compaction_id) WHERE compaction_id IS NOT NULL;
CREATE INDEX idx_memory_last_hit     ON memory(last_hit_at);

CREATE TABLE memory_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id     TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  text          TEXT NOT NULL,
  keywords_explicit TEXT NOT NULL DEFAULT '[]',
  importance    REAL,
  confidence    REAL,
  replaced_at   INTEGER NOT NULL,
  reason        TEXT NOT NULL CHECK (reason IN ('update','supersede'))
);
CREATE INDEX idx_hist_memory ON memory_history(memory_id, replaced_at DESC);

CREATE TABLE edge (
  src        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  dst        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  relation   TEXT NOT NULL CHECK (relation IN ('related','refines','contradicts','part_of')),
  origin     TEXT NOT NULL CHECK (origin IN ('auto','manual')),
  weight     REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src, dst, relation)
);
CREATE INDEX idx_edge_dst ON edge(dst, relation);

-- contentless_delete=1 才能普通 DELETE（M0 实测，03-DATA §2.7）
CREATE VIRTUAL TABLE memory_fts USING fts5(
  id UNINDEXED,
  title,
  keywords,
  text,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

CREATE TABLE audit (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  at         INTEGER NOT NULL,
  event      TEXT NOT NULL,
  memory_id  TEXT,
  session_id TEXT,
  detail     TEXT
);
CREATE INDEX idx_audit_at ON audit(at);
`

// --- v2：稀疏倒排（无扩展依赖）--------------------------------------------
const V2_SPARSE_SQL = `
CREATE TABLE sparse_term (
  memory_id TEXT    NOT NULL,
  term_id   INTEGER NOT NULL,
  weight    REAL    NOT NULL,
  PRIMARY KEY (memory_id, term_id)
) WITHOUT ROWID;
CREATE INDEX idx_sparse_term ON sparse_term(term_id, weight DESC);
`

// --- v3：稠密向量（需要 sqlite-vec）---------------------------------------
export const VEC_DIM = 1024
const V3_VEC_SQL = `
CREATE VIRTUAL TABLE memory_vec USING vec0(
  memory_id TEXT PRIMARY KEY,
  embedding float[${VEC_DIM}]
);
`

/**
 * v4：observation 记忆单元。
 *
 * 为什么重建表：SQLite 不能 ALTER 已有的 CHECK 约束，而 `kind` 的 CHECK 必须放宽
 * 到包含 'observation'。重建时**显式带上 rowid**，保证 memory_fts / edge / history
 * 的引用在迁移后仍然对得上（FTS 是 contentless 表，身份就是 rowid）。
 *
 * 新增三列：
 *   speaker      说话人（observation 的归属）
 *   evidence_dia 来源对话轮 id（溯源 + 官方 recall 判分用）
 *   embed_text   专用于 embedding 的文本（可带日期），正文保持干净
 */
const V4_OBSERVATION_SQL = `
CREATE TABLE memory_v4 (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('note','digest','observation')),
  category          TEXT CHECK (category IN ('user','fact','lesson','topic')),
  scope             TEXT NOT NULL,
  title             TEXT NOT NULL,
  text              TEXT NOT NULL,
  keywords_explicit TEXT NOT NULL DEFAULT '[]',
  keywords_derived  TEXT NOT NULL DEFAULT '[]',
  importance        REAL NOT NULL DEFAULT 0.5,
  confidence        REAL NOT NULL DEFAULT 0.8,
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','superseded','expired','deleted')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  valid_from        INTEGER NOT NULL,
  valid_to          INTEGER,
  superseded_by     TEXT,
  session_id        TEXT,
  seq_from          INTEGER,
  seq_to            INTEGER,
  summary_seq       INTEGER,
  compaction_id     TEXT,
  token_count       INTEGER,
  source_kind       TEXT NOT NULL
                    CHECK (source_kind IN ('tool','compaction','manual','import')),
  source_session    TEXT,
  source_seq        INTEGER,
  hits              INTEGER NOT NULL DEFAULT 0,
  last_hit_at       INTEGER,
  pinned            INTEGER NOT NULL DEFAULT 0,
  embed_state       TEXT NOT NULL DEFAULT 'ok'
                    CHECK (embed_state IN ('ok','pending','failed','skipped')),
  hash              TEXT NOT NULL,
  speaker           TEXT,
  evidence_dia      TEXT,
  embed_text        TEXT,
  CHECK (kind = 'digest' OR category IS NOT NULL),
  CHECK (kind IN ('note','observation') OR category IS NULL),
  CHECK ((status = 'active' AND valid_to IS NULL)
      OR (status <> 'active' AND valid_to IS NOT NULL))
);

INSERT INTO memory_v4 (rowid, id, kind, category, scope, title, text, keywords_explicit,
                       keywords_derived, importance, confidence, status, created_at, updated_at,
                       valid_from, valid_to, superseded_by, session_id, seq_from, seq_to,
                       summary_seq, compaction_id, token_count, source_kind, source_session,
                       source_seq, hits, last_hit_at, pinned, embed_state, hash)
SELECT rowid, id, kind, category, scope, title, text, keywords_explicit,
       keywords_derived, importance, confidence, status, created_at, updated_at,
       valid_from, valid_to, superseded_by, session_id, seq_from, seq_to,
       summary_seq, compaction_id, token_count, source_kind, source_session,
       source_seq, hits, last_hit_at, pinned, embed_state, hash
  FROM memory;

DROP TABLE memory;
ALTER TABLE memory_v4 RENAME TO memory;

CREATE UNIQUE INDEX uq_memory_hash   ON memory(hash);
CREATE INDEX idx_memory_scope_status ON memory(scope, status);
CREATE INDEX idx_memory_session      ON memory(session_id);
CREATE INDEX idx_memory_compaction   ON memory(compaction_id) WHERE compaction_id IS NOT NULL;
CREATE INDEX idx_memory_last_hit     ON memory(last_hit_at);
CREATE INDEX idx_memory_kind         ON memory(kind);
`


/**
 * v5：记忆价值分 + 增量捕获游标。
 *
 * 只加列不重建表：SQLite 允许 ADD COLUMN，且这里不改任何 CHECK 约束。
 * 老数据 score 为 NULL，读取时回落到 importance（见 lifecycle/score.effectiveScore）。
 */
const V5_SCORE_SQL = `
ALTER TABLE memory ADD COLUMN score REAL;
ALTER TABLE memory ADD COLUMN score_source TEXT;
ALTER TABLE memory ADD COLUMN captured_until INTEGER;
CREATE INDEX idx_memory_score ON memory(score);

-- 增量捕获游标：每个 session 记下已经消费到哪，
-- 下次写入时只取游标之后的对话，避免重复、也不漏。
CREATE TABLE session_cursor (
  session_id      TEXT PRIMARY KEY,
  last_capture_at INTEGER NOT NULL,
  last_capture_n  INTEGER NOT NULL DEFAULT 0,
  updated_at      INTEGER NOT NULL
);
`


/**
 * v6：文件层 —— doc（唯一真相的载体）+ chunk（行锚定的块）。
 *
 * 为什么要行锚定：展开文件时不能从开头读（实测整篇展开把证据命中从 0.739 拖到 0.492），
 * 必须按行号只取相关小节。行号天然精确，且生成成本为零（不调模型）。
 *
 * 为什么文件是 append-only：只要只追加不改写，**已有行的行号永不移动**，
 * 行锚定才成立。需要重写时更新 content_hash，并把 chunk 标 stale 后重建。
 */
const V6_FILES_SQL = `
CREATE TABLE doc (
  id           TEXT PRIMARY KEY,
  path         TEXT NOT NULL UNIQUE,      -- 相对 ~/.dsh/memory 的路径
  kind         TEXT NOT NULL CHECK (kind IN ('session','web','topic')),
  title        TEXT NOT NULL DEFAULT '',
  session_id   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  content_hash TEXT,                      -- 文件字节的 sha256，用于陈旧检测
  line_count   INTEGER NOT NULL DEFAULT 0,
  summary      TEXT
);
CREATE INDEX idx_doc_kind ON doc(kind, updated_at DESC);
CREATE INDEX idx_doc_session ON doc(session_id);

CREATE TABLE chunk (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id     TEXT NOT NULL REFERENCES doc(id) ON DELETE CASCADE,
  ordinal    INTEGER NOT NULL,            -- 文件内第几节（0 起）
  start_line INTEGER NOT NULL,            -- 1 起，含
  end_line   INTEGER NOT NULL,            -- 1 起，含
  title      TEXT NOT NULL DEFAULT '',    -- 抽取式标题（取正文首句），零 LLM
  text_hash  TEXT NOT NULL,               -- 节正文的 sha256，重建索引的去重键
  tokens     INTEGER,
  memory_id  TEXT,                        -- 关联的记忆行（可空）
  UNIQUE (doc_id, ordinal)
);
CREATE INDEX idx_chunk_doc ON chunk(doc_id, ordinal);
CREATE INDEX idx_chunk_memory ON chunk(memory_id);
`


/** v7：chunk 的 LLM 摘要（索引键，不是注入内容）。 */
const V7_CHUNK_SUMMARY_SQL = `
ALTER TABLE chunk ADD COLUMN summary TEXT;
CREATE INDEX idx_chunk_summary_pending ON chunk(id) WHERE summary IS NULL;
`


/**
 * v8：实体层。为"实体锚定检索"与 2-hop 提供结构。
 *
 * 为什么不用 memory↔memory 的相似边做多跳：相似边找回来的是"本来就相似"的记忆，
 * 正是单查询也能捞到的那些。实体边不同——它把"同一个东西的不同方面"连起来，
 * 这才是多跳需要的第二段证据。
 */
const V8_ENTITY_SQL = `
CREATE TABLE entity (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  name_norm    TEXT NOT NULL,
  type         TEXT NOT NULL DEFAULT 'term',
  memory_count INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL
);
CREATE INDEX idx_entity_norm ON entity(name_norm);
CREATE INDEX idx_entity_count ON entity(memory_count DESC);

CREATE TABLE memory_entity (
  memory_id TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  entity_id TEXT NOT NULL REFERENCES entity(id) ON DELETE CASCADE,
  PRIMARY KEY (memory_id, entity_id)
);
CREATE INDEX idx_me_entity ON memory_entity(entity_id);
`


/**
 * v9：chunk 进索引。
 *
 * 为什么必须补：v6 建了 doc/chunk 但**没有索引**，于是文件层是"只写不读"的——
 * 检索永远不会返回 chunk，memory_open 只有事先知道 doc id 才能用。
 * 实测确认：chunk 既不在 memory_fts 也不在 memory_vec 里。
 *
 * 设计：chunk 用**独立**索引（不复用 memory_fts / memory_vec），因为两者的身份不同——
 * memory 用 text id，chunk 用整型 rowid；混在一起会让 rowid 语义错乱。
 * 注意 tokenize：与 memory_fts 保持一致（unicode61），中文靠写入前预切 bigram。
 */
const V9_CHUNK_INDEX_SQL = `
CREATE VIRTUAL TABLE chunk_fts USING fts5(
  title,
  summary,
  body,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);

`

/** v9 的向量部分单独拆出来：没有 vec0 扩展时不能建，否则整个迁移会炸。 */
const V9_CHUNK_VEC_SQL = `
CREATE VIRTUAL TABLE IF NOT EXISTS chunk_vec USING vec0(
  chunk_id TEXT PRIMARY KEY,
  embedding float[${VEC_DIM}]
);
`


/**
 * v10：双强度记忆的事件日志。
 *
 * 不让 S/R 变成 memory 上的可变字段，而是**从事件日志投影**：
 *   · 无漂移（字段被并发写坏时不会永久错）
 *   · 可回放、可审计（"为什么这条被判为休眠"有据可查）
 *   · 便于以后调公式而不迁移数据
 *
 * 事件类型：encode / retrieve_ok / corrected / revive / superseded
 */
const V10_STRENGTH_SQL = `
CREATE TABLE memory_event (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  type      TEXT NOT NULL CHECK (type IN ('encode','retrieve_ok','corrected','revive','superseded')),
  at        INTEGER NOT NULL,
  weight    REAL
);
CREATE INDEX idx_event_memory ON memory_event(memory_id, at);
CREATE INDEX idx_event_at ON memory_event(at);
`


/**
 * v11：记忆的"就绪阶段"，与 status 分开。
 *
 * 为什么不复用 status：status 的 CHECK 只允许 active/superseded/expired/deleted，
 * 加 'dormant' 要重建表（SQLite 改不了 CHECK）。而两者语义本来就不同——
 * status 讲"这条还作不作数"，stage 讲"这条现在提不提取得出来"。
 * 认知上对应：存储强度（status 层面的事实合法性）vs 提取强度（stage 层面的可取用性）。
 */
const V11_STAGE_SQL = `
ALTER TABLE memory ADD COLUMN stage TEXT NOT NULL DEFAULT 'active';
CREATE INDEX idx_memory_stage ON memory(stage);
`


/**
 * v12：预期查询（编码特异性的存储侧）。
 *
 * 为什么要有它：检索的成败取决于"线索在编码时有没有被编码进痕迹"。
 * 我们此前所有读时技巧（改写/扩展）都受这个上限约束——它们恢复不了从未被编码的线索。
 * 写入时让模型写出"未来可能怎么问"，把这些问题的向量也建索引，检索时同时匹配内容与线索。
 */
const V12_CUE_SQL = `
CREATE TABLE cue (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL,
  text      TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_cue_memory ON cue(memory_id);
`


// v13：edge 的 CHECK 约束漏了 supersedes。
// JS 层的 RELATIONS 早就加了 'supersedes'，但表级 CHECK 还是四值枚举，
// 所以 supersede 的边**永远插不进去**（insertEdge 吞掉异常返回 inserted:false）。
// SQLite 改不了 CHECK，只能重建表。
const V13_EDGE_SUPERSEDES_SQL = `
CREATE TABLE edge_new (
  src        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  dst        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  relation   TEXT NOT NULL CHECK (relation IN ('related','refines','contradicts','part_of','supersedes')),
  origin     TEXT NOT NULL DEFAULT 'auto' CHECK (origin IN ('auto','manual')),
  weight     REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src, dst, relation)
);
INSERT INTO edge_new (src, dst, relation, origin, weight, created_at)
  SELECT src, dst, relation, origin, weight, created_at FROM edge;
DROP TABLE edge;
ALTER TABLE edge_new RENAME TO edge;
CREATE INDEX IF NOT EXISTS idx_edge_dst ON edge(dst, relation);
`


// v14：推理链要用 derived_from（结论 → 前提）；同时给 memory 加 stale_reason。
// 为什么又要重建 edge：SQLite 改不了 CHECK，而关系枚举是 CHECK 的一部分。
// 顺带把 v13 漏掉的 staged 迁移合并进来（v13 只加了 supersedes）。
const V14_DERIVED_FROM_SQL = `
CREATE TABLE edge_v14 (
  src        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  dst        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  relation   TEXT NOT NULL CHECK (relation IN ('related','refines','contradicts','part_of','supersedes','derived_from')),
  origin     TEXT NOT NULL DEFAULT 'auto' CHECK (origin IN ('auto','manual')),
  weight     REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src, dst, relation)
);
INSERT INTO edge_v14 (src, dst, relation, origin, weight, created_at)
  SELECT src, dst, relation, origin, weight, created_at FROM edge;
DROP TABLE edge;
ALTER TABLE edge_v14 RENAME TO edge;
CREATE INDEX IF NOT EXISTS idx_edge_dst ON edge(dst, relation);
CREATE INDEX IF NOT EXISTS idx_edge_relation ON edge(relation);
ALTER TABLE memory ADD COLUMN stale_reason TEXT;
`

/**
 * v15：三件事一次做完（都只加列/加表，不重建任何表）。
 *
 * ① 值历史 value_history：facts 的 `key · attribute` 时间线。
 *    为什么不能只靠 supersede：supersede 抛旧条、留 valid_to，
 *    回答"以前是多少"要回滚整条记忆；值历史把**同一条属性的一条线**留在一起。
 *
 * ② memory.value_key：这条记忆属于哪个属性线（空 = 不参与）。
 *    只认显式给出的键，不猜——键猜错会污染整条线。
 *
 * ③ memory.directive：偏好/长期指令标记（1 = 是）。
 *    为什么不加 category：category 有 CHECK，加值要重建表，本项目为此吃过两次亏。
 */
const V15_VALUE_HISTORY_SQL = `
ALTER TABLE memory ADD COLUMN value_key TEXT;
ALTER TABLE memory ADD COLUMN directive INTEGER NOT NULL DEFAULT 0;
CREATE INDEX idx_memory_directive ON memory(directive, created_at DESC);

CREATE TABLE value_history (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  key        TEXT NOT NULL,
  value      TEXT NOT NULL,
  date       TEXT,
  conflict   INTEGER NOT NULL DEFAULT 0,
  memory_id  TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_value_key ON value_history(key, created_at DESC);
CREATE INDEX idx_value_memory ON value_history(memory_id);
`

/**
 * v16：删掉 cue 表。
 *
 * 为什么：v12 建它是想做"预期查询"通道，但**从来没有实现写入路径**——
 * 线上库 0 行，全库只有建表语句。留着只是让 schema 多一张永远空的表。
 * 迁移里保留 v12（老库要能按顺序升级），v16 负责把它清掉。
 */
const V16_DROP_CUE_SQL = `
DROP INDEX IF EXISTS idx_cue_memory;
DROP TABLE IF EXISTS cue;
`

/**
 * v17：给 status 的 CHECK 加上 'archived'。
 *
 * 为什么要这一档：GC 改成"先隔离再删"后，被回收的候选先标成 archived ——
 * 但 v1 的 CHECK 只允许 active/superseded/expired/deleted，直接 UPDATE 会被拒。
 * SQLite 改不了 CHECK，只能重建表。
 *
 * ★ 这次**不手抄列名**：从 sqlite_master 里取出当前 DDL，只替换 status 的枚举，
 *   再按 PRAGMA 的列顺序整表搬运。手抄 40 列正是本项目反复出事的地方
 *   （v4/v13/v14 三次重建都是手写的，每次都要重列约束与索引）。
 */
/**
 * 重建 memory 表时保住子表数据。
 *
 * 为什么需要：重建要 `DROP TABLE memory`，而 `PRAGMA foreign_keys` **在事务内改不动**
 * （调用方可能已经开了事务，比如 QA 的逐版本测试、或未来的批量迁移）。
 * 外键一开，DROP 就会触发 ON DELETE CASCADE，把 edge / memory_history / memory_entity
 * 连带清空——真机上就是这样丢了 913 条边与 111 条历史。
 *
 * 做法：重建前把三张子表整表读出来，重建后原样写回（INSERT OR IGNORE 容忍重复）。
 * 这样无论外键开还是关、在不在事务里，结果都一样。
 */
function withChildTablesPreserved(db, rebuild) {
  const CHILDREN = [
    { name: 'edge', cols: 'src, dst, relation, origin, weight, created_at' },
    { name: 'memory_history', cols: null },
    { name: 'memory_entity', cols: null },
  ]
  const saved = []
  for (const c of CHILDREN) {
    const exists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(c.name)
    if (!exists) continue
    const rows = db.prepare(`SELECT * FROM ${c.name}`).all()
    saved.push({ name: c.name, rows: rows.map((r) => ({ ...r })) })
  }
  rebuild()
  for (const t of saved) {
    if (!t.rows.length) continue
    const cols = Object.keys(t.rows[0])
    const sql = `INSERT OR IGNORE INTO ${t.name} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
    const stmt = db.prepare(sql)
    for (const row of t.rows) {
      try {
        stmt.run(...cols.map((k) => (row[k] === undefined ? null : row[k])))
      } catch { /* 单行写不回不影响其余 */ }
    }
  }
  return saved.reduce((n, t) => n + t.rows.length, 0)
}

function migrateV17ArchivedStatus(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory'").get()
  if (!row?.sql) throw new Error('v17: 找不到 memory 表的 DDL')
  const oldDdl = String(row.sql)

  // 只改 status 的枚举（其余约束、默认值、注释原样保留）
  const patched = oldDdl.replace(
    /CHECK \(status IN \('active','superseded','expired','deleted'\)\)/,
    "CHECK (status IN ('active','superseded','expired','deleted','archived'))",
  )
  if (patched === oldDdl) {
    // 已经是新枚举（或写法不同）：确认一下，避免静默跳过
    if (!/archived/.test(oldDdl)) throw new Error('v17: 未能定位 status 的 CHECK 枚举')
    return
  }

  // 收集索引定义（DROP TABLE 会连带删掉它们）
  const indexes = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'memory' AND sql IS NOT NULL")
    .all()
    .map((r) => String(r.sql))

  const cols = db.prepare('PRAGMA table_info(memory)').all().map((c) => c.name)
  const colList = cols.map((c) => `"${c}"`).join(', ')

  const newDdl = patched.replace(/^CREATE TABLE\s+(IF NOT EXISTS\s+)?"?memory"?/i, 'CREATE TABLE memory_v17')
  if (!/memory_v17/.test(newDdl)) throw new Error('v17: 无法改写建表语句的表名')

  // 注：这里是迁移函数内部，可能身处事务——`PRAGMA foreign_keys` 在事务内无效。
  // 真正的外键开关由 migrate() 在事务外统一处理。
  withChildTablesPreserved(db, () => {
    db.exec(newDdl)
    db.exec(`INSERT INTO memory_v17 (${colList}) SELECT ${colList} FROM memory`)
    db.exec('DROP TABLE memory')
    db.exec('ALTER TABLE memory_v17 RENAME TO memory')
    for (const idx of indexes) {
      try { db.exec(idx) } catch { /* 索引已存在或依赖已删除对象时忽略 */ }
    }
  })
}

/**
 * v18：文件层与 observation 层用**两个独立游标**。
 *
 * 为什么必须分开：L0（会话原文文件 + chunk 索引）**不需要模型**，
 * 而 observation 抽取需要。原先两者共用一个游标，于是"没配模型"时
 * 整个 captureDelta 直接 return，文件层永远不写——
 * 线上 doc=1 / chunk=5 就是这么来的（而 +7.2 的会话扩展就建立在 chunk 上）。
 *
 * 现在：last_l0_n 记录"原文写到第几条"，last_capture_n 记录"抽到第几条"。
 * 没配模型时只推进前者。老库升级时把两个游标对齐到同一个位置，避免重复写。
 */
const V18_L0_CURSOR_SQL = `
ALTER TABLE session_cursor ADD COLUMN last_l0_n INTEGER NOT NULL DEFAULT 0;
UPDATE session_cursor SET last_l0_n = last_capture_n WHERE last_l0_n = 0 AND last_capture_n > 0;
`

/**
 * v19：删掉 chunk_vec。
 *
 * 为什么：chunk 向量**从来没有被读过**（searchChunksVector 零调用，原文块召回走 chunk_fts），
 * 但写入时每节要算一次 1200 字的向量（约 600ms CPU），而且 vec0 按 1024 行预分配，
 * 即便只有 9 个块也占 4MB。纯写不读 + 抢占交互路径，属于该删的。
 */
const V19_DROP_CHUNK_VEC_SQL = `
DROP TABLE IF EXISTS chunk_vec;
`

export const MIGRATIONS = Object.freeze([
  { version: 1, name: '001_init', sql: V1_SQL },
  { version: 2, name: '002_sparse', sql: V2_SPARSE_SQL },
  {
    version: 3,
    name: '003_vec',
    // vec0 需要扩展；扩展缺失时只记标志，不建表（M2 降级路径）
    run(db) {
      if (!db[VEC_FLAG]) {
        setMeta(db, 'vec_enabled', '0')
        return
      }
      db.exec(V3_VEC_SQL)
      setMeta(db, 'vec_enabled', '1')
      setMeta(db, 'vec_dim', String(VEC_DIM))
    },
  },
  // v4 也重建 memory 表（DROP + RENAME），同样会级联清空子表 → 包进保全助手。
  { version: 4, name: '004_observation', run: (db) => withChildTablesPreserved(db, () => db.exec(V4_OBSERVATION_SQL)) },
  { version: 5, name: '005_score', sql: V5_SCORE_SQL },
  { version: 6, name: '006_files', sql: V6_FILES_SQL },
  { version: 7, name: '007_chunk_summary', sql: V7_CHUNK_SUMMARY_SQL },
  { version: 8, name: '008_entity', sql: V8_ENTITY_SQL },
  { version: 9, name: '009_chunk_index', sql: V9_CHUNK_INDEX_SQL },
  { version: 10, name: '010_strength', sql: V10_STRENGTH_SQL },
  { version: 11, name: '011_stage', sql: V11_STAGE_SQL },
  { version: 12, name: '012_cue', sql: V12_CUE_SQL },
  { version: 13, name: '013_edge_supersedes', sql: V13_EDGE_SUPERSEDES_SQL },
  { version: 14, name: '014_derived_from', sql: V14_DERIVED_FROM_SQL },
  { version: 15, name: '015_value_history', sql: V15_VALUE_HISTORY_SQL },
  { version: 16, name: '016_drop_cue', sql: V16_DROP_CUE_SQL },
  { version: 17, name: '017_archived_status', run: migrateV17ArchivedStatus },
  { version: 18, name: '018_l0_cursor', sql: V18_L0_CURSOR_SQL },
  { version: 19, name: '019_drop_chunk_vec', sql: V19_DROP_CHUNK_VEC_SQL },
  // v20：claim_type —— 区分事实 / 信念 / 观点 / 可复用流程（Hindsight 的 fact-belief 分离 + procedure）
  { version: 20, name: '020_claim_type', sql: "ALTER TABLE memory ADD COLUMN claim_type TEXT NOT NULL DEFAULT 'fact'" },
])

// PRAGMA user_version 只能拼字面量，先保证版本号是可安全插值的整数。
MIGRATIONS.forEach((m, i) => {
  if (!Number.isInteger(m.version) || m.version < 1) {
    throw new Error(`MIGRATIONS[${i}].version 必须是从 1 开始的整数`)
  }
  if (i > 0 && MIGRATIONS[i - 1].version >= m.version) {
    throw new Error('MIGRATIONS 必须按 version 严格递增')
  }
})

// ---------------------------------------------------------------------------
// 事务
// ---------------------------------------------------------------------------

const TX_DEPTH = Symbol('loom.txDepth')

/**
 * 同步事务包装，支持嵌套（内层用 SAVEPOINT）。
 * 只接受同步 fn：store 层不返回 Promise。
 */
export function tx(db, fn) {
  const depth = db[TX_DEPTH] ?? 0
  const savepoint = `loom_sp_${depth}`
  if (depth === 0) db.exec('BEGIN IMMEDIATE')
  else db.exec(`SAVEPOINT ${savepoint}`)
  db[TX_DEPTH] = depth + 1
  try {
    const out = fn()
    if (depth === 0) db.exec('COMMIT')
    else db.exec(`RELEASE ${savepoint}`)
    return out
  } catch (err) {
    try {
      if (depth === 0) db.exec('ROLLBACK')
      else db.exec(`ROLLBACK TO ${savepoint}; RELEASE ${savepoint}`)
    } catch {
      // 回滚失败时保留原始错误
    }
    throw err
  } finally {
    db[TX_DEPTH] = depth
  }
}

// ---------------------------------------------------------------------------
// meta / 版本
// ---------------------------------------------------------------------------

export function userVersion(db) {
  const row = db.prepare('PRAGMA user_version').get()
  return Number(row?.user_version ?? 0)
}

export function getMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
  return row ? row.value : null
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(String(key), String(value))
}

/** 每次内容/状态写入自增，供召回缓存失效（DATA §2.1）。 */
export function bumpIndexVersion(db) {
  const next = Number(getMeta(db, 'index_version') ?? 0) + 1
  setMeta(db, 'index_version', next)
  return next
}

// meta 必备键的 M1 取值：没有向量就如实写 none / 0，M2 接入后再覆盖。
const META_SEEDS = Object.freeze({
  index_version: '0',
  trusted_workspaces: '[]',
  embed_provider: 'none',
  embed_dim: '1024',
  embed_normalized: '0',
})

function seedMeta(db) {
  const at = Date.now()
  tx(db, () => {
    const ins = db.prepare('INSERT OR IGNORE INTO meta(key, value) VALUES(?, ?)')
    ins.run('schema_version', String(CODE_SCHEMA_VERSION))
    ins.run('built_at', String(at))
    for (const [key, value] of Object.entries(META_SEEDS)) ins.run(key, value)
  })
}

// ---------------------------------------------------------------------------
// 迁移
// ---------------------------------------------------------------------------

/**
 * 按 PRAGMA user_version 顺序执行内置迁移，幂等。
 * 库版本高于代码期望 → 拒启（DATA §5）。
 */
export function migrate(db) {
  const have = userVersion(db)
  if (have > CODE_SCHEMA_VERSION) {
    throw Object.assign(
      new Error(
        `SCHEMA_TOO_NEW: 库 user_version=${have} 高于插件支持的 ${CODE_SCHEMA_VERSION}，请升级 dsh-loom`,
      ),
      { code: 'SCHEMA_TOO_NEW' },
    )
  }
  // ★ 迁移期间必须**在事务之外**关掉外键。
  //   SQLite 的 `PRAGMA foreign_keys` 在事务内是 no-op，而多个迁移要 DROP TABLE memory 重建；
  //   外键开着时 DROP 会触发 ON DELETE CASCADE，把 edge / memory_history / memory_entity
  //   连带清空（真机事故就是这么丢了 913 条边与 111 条历史）。
  const fkWasOn = Number(db.prepare('PRAGMA foreign_keys').get()?.foreign_keys ?? 0) === 1
  if (fkWasOn) db.exec('PRAGMA foreign_keys = OFF')
  try {
    for (const m of MIGRATIONS) {
      if (m.version <= have) continue
      tx(db, () => {
        if (m.run) m.run(db)
        else db.exec(m.sql)
        db.exec(`PRAGMA user_version = ${m.version}`)
        setMeta(db, 'schema_version', String(m.version))
      })
    }
  } finally {
    if (fkWasOn) db.exec('PRAGMA foreign_keys = ON')
  }
  seedMeta(db)
}

// ---------------------------------------------------------------------------
// 连接
// ---------------------------------------------------------------------------

// 同步盘 / 网络盘上 WAL 不可靠，降级为 DELETE（DATA §1）。
const SYNCED_MARKERS = [
  'onedrive',
  'dropbox',
  'google drive',
  'googledrive',
  'icloud',
  'box sync',
  'nutstore',
  '坚果云',
  'syncthing',
  'pcloud',
  'yandexdisk',
  'maestral',
]

/** 粗略判断库路径是否落在同步盘/网络盘（仅用于选 journal_mode）。 */
export function isOnSyncedVolume(file) {
  const forced = (process.env.DSH_LOOM_JOURNAL_MODE || '').toLowerCase()
  if (forced === 'wal' || forced === 'delete') return forced === 'delete'

  const p = String(file).toLowerCase().replace(/\\/g, '/')
  if (p === ':memory:' || p.startsWith('file::memory:')) return false
  if (p.startsWith('//')) return true // UNC 网络共享
  return SYNCED_MARKERS.some((marker) => p.includes(marker))
}

function applyPragmas(db, file, options) {
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`)
  db.exec('PRAGMA synchronous = NORMAL')
  // 2026-12-26 评审实测：64MB page cache + 内存 temp store 对 vec0 KNN / FTS 排序有明显收益
  // （vec KNN k=24 12.9ms → 4.2ms；searchWeak 5.2 → 3.0ms）。mmap 可选，失败不致命。
  try { db.exec('PRAGMA cache_size = -65536') } catch {}
  try { db.exec('PRAGMA temp_store = MEMORY') } catch {}
  try { db.exec('PRAGMA mmap_size = 268435456') } catch {}
  const wantDelete =
    options.journalMode === 'DELETE' ||
    (options.journalMode == null && isOnSyncedVolume(file))
  try {
    db.exec(`PRAGMA journal_mode = ${wantDelete ? 'DELETE' : 'WAL'}`)
  } catch {
    db.exec('PRAGMA journal_mode = DELETE')
  }
}

/**
 * 打开（或创建）库：设 PRAGMA + 跑迁移。
 * options.journalMode: 'WAL' | 'DELETE'（缺省按路径自动判断）
 */
export function openDb(file, options = {}) {
  if (typeof file !== 'string' || file.trim() === '') {
    throw new TypeError('openDb: 需要数据库文件路径（或 :memory:）')
  }
  const db = new DatabaseSync(file, { enableForeignKeyConstraints: true, allowExtension: true })
  try {
    applyPragmas(db, file, options)
    loadVecExtension(db)   // 必须在迁移前：v3 的 vec0 建表依赖扩展
    migrate(db)
    ensureVecTable(db)     // 补建：库先迁到 v3、后装扩展的场景
  } catch (err) {
    try {
      db.close()
    } catch {
      // 打开失败时 close 的二次错误不重要
    }
    throw err
  }
  return db
}
