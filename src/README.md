# dsh-loom 源码

M1 已完成（词法通路）；M2 接入 dense + sparse 双通道与 RRF 融合。

## 运行

```bash
cd memory/src
npm i                              # @deepseek-ai/schemastery + sqlite-vec
node test/run.mjs                  # 全部套件
node --experimental-sqlite test/exp-tokenizer.mjs   # 分词对照实验
```

无构建步骤、无 TypeScript。数据库用 Node 内置 `node:sqlite`。

## 模块所有权

| 模块 | 文件 | 负责 |
|---|---|---|
| 契约 | `lib/core.js` | 常量 `K`、行工厂、分词与 FTS 查询串 |
| 入口 | `lib/index.js` | 插件 apply、事件接线、deps 组装 |
| 存储 | `lib/store/db.js` `repo.js` | 建库/迁移/CRUD/级联/FTS 维护 |
| 嵌入 | `lib/embed/*` | provider 接口、ONNX 后端、降级 |
| 通道 | `lib/index/dense.js` `sparse.js` `exact.js` | 三种召回的写入与查询 |
| 检索 | `lib/retrieve/fuse.js` `expand.js` `rank.js` `query.js` | RRF、边扩展、过滤排序 |
| 组装 | `lib/assemble/*` | 预算、渲染（纯函数） |
| 生命周期 | `lib/lifecycle/write.js` | 写入流水线 |
| 接口 | `lib/surface/*` | 工具与命令 |

## store 对外 API

```js
openDb(path)                     -> db            // PRAGMA + 加载扩展 + 迁移 + seedMeta
migrate(db)                      -> void
vecEnabled(db)                   -> boolean       // sqlite-vec 是否可用
insertMemory(db, row)            -> {inserted, id}
getMemory(db, id)                -> row | null
findByHash(db, hash)             -> row | null
updateMemory(db, id, patch, at)  -> {version, id} // version = 历史条数
setStatus(db, id, status, at, e) -> void          // 非 active 必写 valid_to
hardDelete(db, id)               -> {cascaded}
touchHits(db, ids, at)           -> void
insertEdge(db, edge)             -> void
edgesOf(db, id, relations)       -> row[]         // 双向
listRecent(db, scope, limit)     -> row[]
countMemories(db, scope)         -> number
insertHistory(db, id, snap, at, reason) -> void
getMeta(db, key) / setMeta(db, key, value)
```

## M2 新增契约（通道层）

```js
// lib/index/dense.js —— 依赖 vecEnabled(db)
upsertVector(db, id, Float32Array)      -> boolean   // vec0 不支持 UPSERT，内部先删后插
deleteVector(db, id)                    -> number
searchVectors(db, queryVec, k)          -> [{id, rank}]   // rank 从 1 开始，按距离升序

// lib/index/sparse.js —— 纯 SQL，无扩展依赖
upsertSparse(db, id, pairs)             -> number    // pairs: [[termId, weight], ...]
deleteSparse(db, id)                    -> number
searchSparse(db, queryPairs, k)         -> [{id, rank}]   // 逐项权重聚合，rank 从 1 开始
```

约束：
- 三通道都必须**容忍缺失**：`vecEnabled=false` 或 `sparse_term` 为空时返回 `[]`，绝不抛。
- 通道层不读 `memory` 表做业务过滤；过滤由 `retrieve/rank.js` 负责。
- 所有写入必须先有 `memory` 行（rowid / memory_id 已存在）。

## 测试分工

| 文件 | 归属 |
|---|---|
| `test/*.test.mjs` | 各模块负责人 |
| `test/qa-*.test.mjs` | **专职测试智能体**，其他人不得改 |
| `test/run.mjs` | 入口，由 lead 维护 |