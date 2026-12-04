# 03 数据字典与 Schema

> 版本 v1.1 · 上游 [ARCH](02-ARCH.md) · 本文件的 DDL 为实现基准

---

## 1. 库级设置

```sql
PRAGMA journal_mode = WAL;      -- 若库在同步盘/网络盘 → 降级为 DELETE
PRAGMA synchronous  = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

---

## 2. 表结构

### 2.1 `meta`

```sql
CREATE TABLE meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

必备键：

| key | 说明 |
|---|---|
| `schema_version` | 迁移版本，等于 `PRAGMA user_version` |
| `embed_provider` | 如 `bge-m3`；换模型必须全库重算 |
| `embed_dim` | 1024 |
| `embed_normalized` | `1` 表示 dense 已 L2 归一化 |
| `index_version` | 每次写入自增，召回缓存失效依据 |
| `built_at` | 库创建时间 |
| `trusted_workspaces` | JSON 数组，已信任的外部库 hash |

### 2.2 `memory`（主表）

```sql
CREATE TABLE memory (
  id                TEXT PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (kind IN ('note','digest')),
  category          TEXT CHECK (category IN ('user','fact','lesson','topic')),
  scope             TEXT NOT NULL,                    -- 'global' | 'project:<hash>'
  title             TEXT NOT NULL,
  text              TEXT NOT NULL,
  keywords_explicit TEXT NOT NULL DEFAULT '[]',       -- JSON array，模型给
  keywords_derived  TEXT NOT NULL DEFAULT '[]',       -- JSON array，规则抽（B-1）
  importance        REAL NOT NULL DEFAULT 0.5,
  confidence        REAL NOT NULL DEFAULT 0.8,
  status            TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','superseded','expired','deleted')),
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  valid_from        INTEGER NOT NULL,
  valid_to          INTEGER,
  superseded_by     TEXT,
  -- digest 专有
  session_id        TEXT,
  seq_from          INTEGER,
  seq_to            INTEGER,
  summary_seq       INTEGER,
  compaction_id     TEXT,   -- v1.6：存幂等键 `${sessionId}:${summarySeq}`（事件里没有 compactionId）
  token_count       INTEGER,
  -- 溯源
  source_kind       TEXT NOT NULL
                    CHECK (source_kind IN ('tool','compaction','manual','import')),
  source_session    TEXT,
  source_seq        INTEGER,
  -- 使用统计
  hits              INTEGER NOT NULL DEFAULT 0,
  last_hit_at       INTEGER,
  pinned            INTEGER NOT NULL DEFAULT 0,
  -- 引擎状态
  embed_state       TEXT NOT NULL DEFAULT 'ok'
                    CHECK (embed_state IN ('ok','pending','failed','skipped')),
  hash              TEXT NOT NULL,
  CHECK (kind = 'digest' OR category IS NOT NULL),
  CHECK (kind = 'note'   OR category IS NULL),
  -- v1.2：非 active 必须有 valid_to
  CHECK ((status = 'active' AND valid_to IS NULL)
      OR (status <> 'active' AND valid_to IS NOT NULL))
);

CREATE UNIQUE INDEX uq_memory_hash      ON memory(hash);
CREATE INDEX idx_memory_scope_status    ON memory(scope, status);
CREATE INDEX idx_memory_session         ON memory(session_id);
CREATE INDEX idx_memory_compaction      ON memory(compaction_id)
       WHERE compaction_id IS NOT NULL;
CREATE INDEX idx_memory_last_hit        ON memory(last_hit_at);
```

**不变量（v1.2 补全）**：

```
status = 'active'                      ⇔ valid_to IS NULL
status ∈ {superseded,expired,deleted}  ⇒ valid_to IS NOT NULL
```

因此 `softDelete()` 必须同时写 `valid_to`，否则会被表级 CHECK 拒绝。

### 2.3 `memory_history`（编辑历史）

```sql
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
```

**保留策略**：每条记忆最多保留最近 **5** 版（R8），超出即删最旧。

### 2.4 `edge`

```sql
CREATE TABLE edge (
  src        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  dst        TEXT NOT NULL REFERENCES memory(id) ON DELETE CASCADE,
  relation   TEXT NOT NULL
             CHECK (relation IN ('related','refines','contradicts','part_of')),
  origin     TEXT NOT NULL CHECK (origin IN ('auto','manual')),
  weight     REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src, dst, relation)
);
CREATE INDEX idx_edge_dst ON edge(dst, relation);
```

语义（**P0-1 的落点**）：

| relation | 方向 | 生成时机 |
|---|---|---|
| `related` | 双向各一条 | 写入时相似度 0.8–0.95 |
| `refines` | **新 → 旧** | **supersede 时** |
| `contradicts` | 双向 | v0.2（模型判定）；v0.1 预留 |
| `part_of` | 子 → 父 | 手动 / 项目归属 |

### 2.5 `memory_vec`（dense）

```sql
-- 语法以 M0 实测为准（sqlite-vec 为 pre-v1）
CREATE VIRTUAL TABLE memory_vec USING vec0(
  memory_id TEXT PRIMARY KEY,
  embedding float[1024]
);
```

### 2.6 `sparse_term`（倒排）

```sql
CREATE TABLE sparse_term (
  memory_id TEXT NOT NULL,
  term_id   INTEGER NOT NULL,
  weight    REAL NOT NULL,
  PRIMARY KEY (memory_id, term_id)
) WITHOUT ROWID;

CREATE INDEX idx_sparse_term ON sparse_term(term_id, weight DESC);
```

### 2.7 `memory_fts`（exact）

```sql
-- v1.4：中文必须预切 bigram（入库前切成空格分隔的 bigram 再写入）。
-- trigram 对两字词零命中（中文 recall 实测 0.50 vs bigram 1.00）；unicode61 直接吃原文时整段汉字是一个词元。
-- 另：contentless 表列值不可回读 ⇒ 行身份靠 rowid，约定 memory_fts.rowid == memory.rowid。
CREATE VIRTUAL TABLE memory_fts USING fts5(
  id UNINDEXED,
  title, keywords, text,
  content='',
  contentless_delete=1,
  tokenize='unicode61'
);
```

**v1.1 变更**：索引包含 `text`（P0-2），不再是仅标题。

### 2.8 `audit`

```sql
CREATE TABLE audit (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  event     TEXT NOT NULL,     -- write|update|delete|inject|trust|redact|gc
  memory_id TEXT,
  session_id TEXT,
  detail    TEXT               -- JSON
);
CREATE INDEX idx_audit_at ON audit(at);
```

保留 30 天，由 GC 清理。

---

## 3. 字段来源与默认值

| 字段 | 谁填 | 默认 |
|---|---|---|
| `id` | 系统 | `YYYYMMDDThhmm-<8hex>` |
| `kind` | 调用方 | `note` |
| `category` | 调用方 | 必填（note） |
| `scope` | 系统 | 按库类型：global 库 / project 库 |
| `title/text` | 调用方 | 必填 |
| `keywords_explicit` | 调用方 | `[]` |
| `keywords_derived` | **系统**（规则抽词，B-1） | 自动 |
| `importance` | 系统给默认，调用方可覆盖 | user .9 / lesson .8 / fact .6 / digest .5 / topic .4 |
| `confidence` | 系统 | 0.8（digest 取压缩触发原因分档） |
| `hash` | 系统 | `sha256(kind+category+title+text)` |
| `embed_state` | 系统 | `pending` → `ok` |

---

## 4. 容量估算（10k 条 note，平均正文 300 字）

| 部件 | 单条 | 10k |
|---|---|---|
| `memory` 行 | ~1.2 KB | ~12 MB |
| `memory_vec` (1024×f32) | 4 KB | ~40 MB |
| `sparse_term` (~100 项) | ~0.8 KB | ~8 MB |
| `memory_fts` (title+kw+text, trigram) | ~1.2 KB | ~12 MB |
| `memory_history` (10% 有 2 版) | — | ~2 MB |
| **合计** | | **~74 MB** |

---

## 5. 迁移策略

```
PRAGMA user_version = 1;     -- 由 001_init 设置
```

| 规则 | 说明 |
|---|---|
| 只增不删 | 新列必须有默认值；删列走"建新表+copy" |
| 顺序执行 | `migrations/001_init.sql`、`002_xxx.sql`…，按编号 |
| 幂等 | 每个迁移在事务内执行，失败整体回滚 |
| 版本校验 | 启动时比对 `user_version` 与代码期望值；高于期望则拒启并提示升级插件 |
| 重建 | 提供 `rebuild-index` 命令：清空三索引 + 从 `memory` 表重算 |

---

## 6. 关键查询样例

```sql
-- 稀疏点积（查询侧 term 已在应用层剪枝为 40 项）
SELECT memory_id, SUM(weight * ?) AS s
FROM sparse_term
WHERE term_id IN (?, ?, ...)
GROUP BY memory_id
ORDER BY s DESC
LIMIT 50;

-- 边扩展（双向，只取两种关系）
SELECT CASE WHEN src = ? THEN dst ELSE src END AS neighbor, relation
FROM edge
WHERE (src = ? OR dst = ?) AND relation IN ('refines','contradicts')
LIMIT 5;

-- 过期待转
UPDATE memory SET status='expired', valid_to=?
WHERE status='active' AND valid_to IS NULL
  AND (created_at + ?) < ?;      -- τ×3 由应用层换算

-- 过期/取代的默认过滤
AND status = 'active'            -- includeSuperseded=false 时
-- includeSuperseded=true 时：AND status IN ('active','superseded')
```
---

## 附：schema v4（2026-12-02，observation 记忆单元）

**动机**：LoCoMo 实测，同一 reader、同一 top-5，只把检索单元从"对话轮"换成"断言（observation）"，
多跳 +17.7、开放域 +15.0、总分 +6.0。因此 observation 需要成为一等记忆单元。

**变更**：

```
kind CHECK: ('note','digest') → ('note','digest','observation')
新增列:
  speaker       TEXT     说话人（observation 的归属）
  evidence_dia  TEXT     来源对话轮 id（溯源 / 官方 recall 判分）
  embed_text    TEXT     专用于 embedding 的文本（可带日期）
```

**为什么重建表**：SQLite 不能 ALTER 已有 CHECK。v4 迁移是
`CREATE memory_v4 → INSERT ... SELECT rowid,... → DROP → RENAME → 重建索引`。

**重建时必须显式带 rowid**：`memory_fts` 是 contentless 表，其身份就是 `rowid`；
不保留 rowid 会让所有历史记忆的全文索引错位（症状：迁移后老数据检索不到，但不报错）。

**CHECK 规则调整**（两条必须一起改，否则 observation 无法插入）：

```
CHECK (kind = 'digest' OR category IS NOT NULL)          -- 非 digest 必须有 category
CHECK (kind IN ('note','observation') OR category IS NULL) -- 只有 note/observation 允许有 category
```

因此 **observation 走 `category='fact'`**，digest 仍为 NULL。

**日期口径**（LoCoMo 的 `--use-date`）：

- `text` 只存事实正文，**不含日期**（否则注入时日期出现两次）
- `embed_text` = `<会话日期>. <事实>`，只喂 embedding
- 注入时日期由 `toBrief().date` 提供（来自 `created_at`/`updated_at`，UTC）

**测试**：`test/v4-observation.test.mjs` 锁定三件事——rowid/FTS 在重建后仍对得上、
observation 字段往返、缺失 category 被约束拒绝。
