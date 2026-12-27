# dsh-loom 技术文档

> 版本 **v1.2.1** · schema **v20** · 2026-12-27
> DSH 依赖：`^0.3.0-rc.1 || ^0.4.0-rc.1`（已实测 0.4.0-rc.1）
> 面向维护者与部署者；项目定位与安装见 [README.md](../README.md)。

## 1. 目标与非目标

dsh-loom 是 **DeepSeek Harness（DSH）** 的本地跨会话记忆插件。它把历史会话里的稳定事实、用户偏好、教训、过程线索与项目状态保存到本地，并在合适的时机以受控预算放回模型上下文。

它解决：

- 跨会话记住用户说过的长期偏好、事实、决策和踩坑；
- 新事实与旧事实冲突时**不覆盖**，保留版本链、来源和有效期；
- 从会话中按需抽取 observation、摘要和过程线索；
- 在上下文里注入“当前请求真正相关”的少量记忆，而不是把所有历史塞进去。

不解决：

- 通用知识库/文档问答（这里不是知识库检索系统）；
- 强制约束执行（规则要靠 CLAUDE.md/AGENTS.md/skills 等确定性机制；memory 只是 recall 层）；
- 多租户云同步或跨设备一致；
- 取消 SQLite 单机边界。

## 2. 术语

| 术语 | 含义 |
|---|---|
| **note** | 显式或抽取写入的记忆条目，有 category、claim_type、score 等 |
| **digest** | 压缩/摘要产生的摘要记忆 |
| **observation** | 从会话增量抽取的小观察；用于过程线索与项目状态 |
| **thread（线索）** | 标题以“线索：”开头的 note；把一段过程的 goal/start/end/nodes/结论/待办组织起来 |
| **scope** | `both` / `global` / `project`；global 与 project 物理分库 |
| **status** | `active` / `superseded` / `expired` / `deleted` / `archived` |
| **gate** | on_demand 注入前的本地 LLM 相关性审核（judge） |
| **directInject** | 实验性 opt-in：gate 后直接注入 top1 标题+300 字摘录，替代只给 hint |
| **dream** | 后台整理：重复归并、冲突扫描、补摘要、索引自检、重建 MEMORY.md |

### 2.1 记忆分类

- `CATEGORIES`: `user` / `fact` / `lesson` / `topic`
- `KINDS`: `note` / `digest` / `observation`
- `CLAIM_TYPES`: `fact` / `belief` / `opinion` / `procedure`
- `RELATIONS`: `related` / `refines` / `contradicts` / `part_of` / `supersedes` / `derived_from`

`memory` 行同时有 `status` 与 `stage`；`stage` 用于检索可见性（active/stage active），`status` 表达生命周期。GC 隔离会把 `stage` 与 `status` 置 archived，正文不删。

## 3. 运行时结构

```
DSH
 ├─ agent/created        → 初始化 agent state（seen、配额、l1Done）
 ├─ agent/pre-step       → 检索 → gate → 组上下文 → 注入【记忆】
 ├─ session/event        → 写入/压缩/摘要/观察
 └─ tools / commands     → memory_* 工具、/memory 命令
        │
        ▼
 ┌────────────────────────────────────────────────────┐
 │  surface/  tools.js commands.js                    │
 ├────────────────────────────────────────────────────┤
 │  assemble/ 预算 · render（纯渲染 · 绝对日期 · 去重） │
 ├────────────────────────────────────────────────────┤
 │  retrieve/ query → fuse(RRF) → expand → rank → MMR  │
 │            rejudge（读时重判，实验）                  │
 ├────────────────────────────────────────────────────┤
 │  index/    exact(FTS5) · dense(vec0) · sparse      │
 │            entity（默认关闭）· chunk               │
 ├────────────────────────────────────────────────────┤
 │  lifecycle/ write · dedupe · digest · decay ·      │
 │             threads · projects · derivation · port  │
 ├────────────────────────────────────────────────────┤
 │  store/    SQLite schema v20 · repo · files · fields│
 ├────────────────────────────────────────────────────┤
 │  embed/    provider off/cpu/dml · onnx-bge · fallback│
 └────────────────────────────────────────────────────┘
```

入口在 `src/lib/index.js`（`apply(ctx, config)`）。可安装产物在 `dist/dsh-loom/`，`dist/dsh-loom/lib` 必须与 `src/lib` 同步（发布前逐文件 hash 检查）。

## 4. 数据模型（SQLite，schema v20）

数据库默认 `~/.dsh/memory/loom.db`；会话原文在 `~/.dsh/memory/sessions/*.md`（append-only）。核心表：

| 表 | 作用 |
|---|---|
| `memory` | 当前记忆行（note/digest/observation），含 status/stage/category/claim_type/score/source_session 等 |
| `memory_history` | 更新/取代/复活的历史快照 |
| `edge` | 关系边（related/part_of/supersedes/derived_from/contradicts/refines），支撑线程、项目、推理失效提示 |
| `memory_fts` | FTS5 虚拟表，`rowid = memory.rowid`；title/keywords/text 三列 |
| `memory_vec` | sqlite-vec `vec0` 向量表，BGE-M3 1024 维（启用时） |
| `sparse_term` | 稀疏倒排：term_id → memory_id + weight（通道默认关闭） |
| `memory_event` | encode/retrieve_ok/decay 等事件；hits/last_hit_at 反馈 |
| `audit` | 操作审计（更新/删除/恢复/整理等） |
| `session_cursor` | 每会话增量捕获游标：last_capture_n / last_l0_n |
| `doc` / `chunk` | 会话原文文件与分段；`chunk_fts` / `chunk_vec` 的文件层检索索引 |
| `entity` / `memory_entity` | 实体层（默认关闭，实测负收益，保留数据/能力） |
| `meta` | schema 版本、last_dream_at、index_version、冲突扫描游标等 |
| `cue` / `value_history` | 线索与值历史（事实随时间变化） |

### 4.1 状态与索引契约

- **索引只含 active + superseded**（`memory_fts` / `memory_vec` / `sparse_term`）。
- archived / expired / deleted 保留在主表中，不进入三索引；
- `reindexAll`、dream FTS 自检、`backfillPending`、`prune-inactive-indexes.mjs` 均遵循同一契约。
- 恢复：`repo.restoreArchived/restoreAllArchived` 置 active、清 valid_to、补 FTS、`embed_state='pending'`；单条 `deps.restore` await `indexRow`，批量后台 `drainBackfill`。
- 状态变化要清索引：`expireByTau`、GC quarantine、`memory_forget(false)`、`revive(expired→active)` 都已在写路径处理。
- `index_version` 用 `bumpIndexVersion` 让 agent 侧检索缓存失效。

### 4.2 文件层

- 每个会话一个 append-only md 文件（`sessions/YYYY-MM-DD-<sid>.md`，实际布局由 `store/files.js` 管理），每次写节有行号范围；
- `chunk` 保存节/块，`chunk_fts`/`chunk_vec` 供 `memory_outline` / `memory_open` 和自动注入的原文块检索；
- 旧格式共享 session 文件（`*-session-*.md`）的 block 不再被自动注入（避免把 goal_round 等自身内容带回来）；
- `sessions/` 与 `MEMORY-BOARD.html` 不入库（含真实内容）。

## 5. 写入与生命周期

### 5.1 写入

- `memory_remember` → `writeMemory`（写库、哈希去重、supersede 判定、建边、历史、事件）；
- 同 hash 且 active → noop（仍补 derivedFrom）；
- 同 hash 但 expired/superseded → **revive**：清 valid_to、置 stage active、补 FTS、置 `embed_state='pending'`；
- 新内容与旧内容冲突 → 写新行 + 旧行 `superseded`（保留版本链），而非静默覆盖；
- `memory_update` 修改已有行并记录 history；
- 写入时可能经过 `redactSensitive` 与 `detectSensitive`（会拒/脱敏明显凭据）。

### 5.2 decay / GC

- 冷记忆按 τ、热记忆按 3τ；category 有自己的 τ；
- `expireByTau`：active → expired，清三索引，bump index_version；
- `gc` 超限先 `archived`（隔离，不硬删）并给备份；`/memory archived` / `memory restore` 可恢复；
- GC 隔离也清三索引；
- 恢复全部会置 pending 并返回本次 pending 数；后台 `drainBackfill` 有单飞 + rerun 标记（在飞期间的新请求会再跑一轮）。
- 注意：旧 DB 备份可能仍有历史原义；发布/分享前请清理 `~/.dsh/memory/backups/`。

### 5.3 observation / 线索 / 项目

- `observeOnCompaction` 开启后从会话抽取 observation；
- `memory_capture` 手动增量抽取；`memory_capture_all` 遍历；
- 线索是同一条 note（`title LIKE '线索：%'`），并不是独立表；
- `memory_threads` 只查线索；`memory_projects` 通过 `part_of` 边聚合；
- 自动抽取需要显式 `observeProvider` / `observeModel`，插件不猜路由。

### 5.4 dream

`/memory dream`（或定时/自动触发）大致做：

1. FTS 集合级自检：报告 `memory/fts/missing/extra`，若数量不一致或缺失/多余 active+superseded 条目则 `reindexAll`；
2. 向量自检：active+superseded 缺 `memory_vec` → 标 pending → `drainBackfill`；sparse 数量仅报告（避免后端不产 sparse 时循环重嵌）；
3. `consolidateDuplicates` 重复归并；
4. 冲突扫描（可配 `conflicts`）；
5. 摘要补齐；
6. 重建 `MEMORY.md` 索引与展板数据。

## 6. 检索

### 6.1 查询构造（`retrieve/query.js`）

- `buildQuery(messages)` 取最近 2 条消息，抽 identifiers / keywords，并把中文关键词补齐 trigram 以满足 FTS5；
- `wantsHistory = /曾经|以前|改过|之前|历史|旧版|上次/` → 自动 `includeSuperseded`；
- **自动注入上下文改写**（仅 on_demand，配置 observeProvider/observeModel 且 `LOOM_CONTEXT_REWRITE !== '0'`）：
  - 若当前用户消息像 follow-up（≤40 字或含“它/这个/继续/刚才…”等）且有前文；
  - 取前最多 4 条对话上下文（每条最多 400 字，整体保留最近 1600 字）；
  - 调 observe 模型改写为独立 query；失败则回退原始 query；
  - 新增（2026-12-27）：改写失败时用上一轮检索过的 `lastQueryText` + 当前消息兜底；
- 自动注入的 retrieve 结果受 per-session `seen` 去重；`memory_search` / `memory_inject` 工具仍只看传入 query（不自动读当前对话）。

### 6.2 三通道

| 通道 | 索引 | 说明 |
|---|---|---|
| exact | `memory_fts` FTS5 | 标题/关键词为 strong，正文为 weak；中文走 bigram 补齐；默认 active only |
| dense | `memory_vec` vec0 | BGE-M3 1024 维；L2 距离阈值 `K.VEC_MAX_DISTANCE`（0.9）；active-only 时 2×k 过采样后过滤 |
| sparse | `sparse_term` | 词项倒排点积；**默认关闭**（`K.SPARSE_CHANNEL=false`，`LOOM_SPARSE=1` 打开） |

- 三通道都接受 `includeSuperseded`：false 时 exact SQL 加 `m.status='active'`，dense/sparse 在候选阶段过滤 active；
- 权重 `{dense:1.0, sparse:1.0, exact:1.2}`，融合用 RRF；
- 过采样 `{dense:150, sparse:50, exact:10, entity:30}`；
- `vec0` 返回 L2 而非 cosine（`L2²=2-2cos`）。

### 6.3 rank / gate / 注入

1. `rank` 过滤非 active（除非 includeSuperseded）、状态/阈值/相对强度、MMR 去重，处理 `contradicts` 边；
2. on_demand 下调用 `judgeRelevantCandidates(q.text, 候选)`：
   - 本地 observe 模型作相关性审核（返回 keep 索引）；
   - prompt 含“泛化请求（继续整改/再看/认真一些）除非候选有具体下一步或事实，否则空数组”；
   - 审核失败/超时则不禁用（沿用候选）。
3. on_demand 的两种呈现：
   - **默认 hint**：`· 有 N 条可能相关（未展开）：标题 [id]...`，由模型自行调 `memory_search`/`memory_inject`；
   - **directInject=true**：gate 后只直注 top1 note：标题+`[id]`+最多 300 字摘录（按 code point 截断，截断加 `…（摘录已截断）`），`hits`+`retrieve_ok` 记录；`l2/blocks` 清空；其他候选本轮不自动提示。
4. 其他常驻层（不靠召回）：偏好层、教训层（动作意图强触发）、记忆索引（`MEMORY.md`，预算 `INDEX_INJECT_CHARS=1400`）、值历史、原文块（最多 2 块/900 字符）。
5. 注入被 `budgetFor`、`injectMaxItems`、`K.L2_MAX_ITEMS=3`、900 字原文块等硬上限约束；历史实测 K=5→8 会降分，**调注入量前先复测**。

## 7. 工具与命令（12 个工具）

`memory_remember`、`memory_capture`、`memory_capture_all`、`memory_update`、`memory_search`、`memory_inject`、`memory_threads`、`memory_projects`、`memory_read`、`memory_outline`、`memory_open`、`memory_forget`（具体以 `surface/tools.js` 注册为准）。

命令：`/memory`、`stats`、`search`、`capture`、`config`、`export|import`、`pin|forget`、`trust`、`doctor`、`conflicts`、`dream`、`summarize`、`archived`、`restore`、`help`。

## 8. 配置

`DEFAULTS`（`src/lib/config.js`）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `injectMaxItems` | `3` | 注入条数上限 |
| `autoInject` | `true` | 是否自动注入 |
| `injectMode` | `auto` | `auto`=直接展开；`on_demand`=gate 后 hint/directInject |
| `directInject` | `false` | on_demand 直注 top1（需重载；当前 live 配置为 true） |
| `embedBackend` | `cpu` | `off` / `cpu` / `dml` |
| `embedModelPath` | `''` | 模型目录 |
| `sessionWriteCap` | `K.SESSION_WRITE_CAP` | 单会话写入上限 |
| `observeOnCompaction` | `false` | 压缩时自动 observation |
| `observeProvider` / `observeModel` | `''` | 抽取/改写/gate 使用的模型；不猜 |
| `observeReasoningEffort` | `''` | `off/low/medium/high/xhigh` |
| `rejudge` / `rejudgeProvider` / `rejudgeModel` / `rejudgeMax` | `false` / `''` / `''` / `12` | 读时重判实验特性 |

覆盖层 `~/.dsh/memory/config.json` 可覆盖键（`OVERLAY_KEYS`）；`enabled`/`rejudge` 热更字段以宿主 GUI 为准。

Embedding 模型：BGE-M3 ONNX 1024 维，不是内置权重；默认 cpu，缺包/模型会自动降级词法。

## 9. 数据与隐私

- 一切在本地 `~/.dsh/memory/`；不联网（除非更新 embedding 模型）。
- DB、`sessions/`、`MEMORY-BOARD.html`、`backups/` 可能包含私人记忆、路径、凭据线索；`.gitignore` 已排除 `sessions/`、`*.zstd`、`MEMORY-BOARD.html`、`scripts/*-result.json`、`.credentials*` 等。
- `redactSensitive` 只能处理模式化凭据；实测 `detectSensitive` 仍可能漏中文口令线索。**不要把真实 DB/备份/展板/会话推送到 GitHub**。
- 发布前应审计 tracked 文件与 git 历史；本项目对外快照应使用不带私有历史的干净 orphan 提交（本仓库的发布流程如此）。

## 10. 测试与验证

```bash
cd src
node --experimental-sqlite test/run.mjs
```

当前 **54 个测试套件**（`src/test/*.test.mjs`；`test/run.mjs` 逐文件 spawn）。新增的关键回归：

- `direct-inject.test.mjs`：gate、直注 top1、300 字截断标记、hits 反馈；
- `reindex-restore.test.mjs`：reindexAll active+superseded、restoreAll pending、默认查询不含 superseded；
- `context-query.test.mjs`：上下文改写成功与“改写失败 lastQuery 兜底”；
- `injection-relevance.test.mjs`、`autodream.test.mjs` 等覆盖既有 gate / digest / 索引 / 生命周期。

`src/lib` 与 `dist/dsh-loom/lib` 必须一致；发布前跑完整测试并逐文件 hash 校验。

### 10.1 实验结论（摘要）

- **直注 vs hint**：15 个真实问题，三臂 no-memory/hint/direct，同 qwen、temp 0、盲评：
  帮助性 2.53 / 3.13 / 4.07；C vs B 配对 11/2/2，换序一致 14/15；事实覆盖 20.6% / 50% / 89.4%；
  prompt token 多 33%、时延无实质差。局限：静态 HTTP 无工具、n=15、同家族 judge、历史 2 分标签有噪声。
- 真实会话已观测到 directInject 样本：13:24:08、根会话、177 字，hits/retrieve_ok 已记录。
- 历史自动注入 883 条 / 51 hint、626 空；人工评分覆盖 262/1069 active note，仍有约 511 条未评；
  过滤后离线 p@2 30.4%，说明 gate/排序仍有提升空间。
- 质量/评审记录：[MEMORY-QUALITY-EVALUATION-2026-12-27.md](../design/MEMORY-QUALITY-EVALUATION-2026-12-27.md)、
  [REVIEW-ROUND6-2026-12-27.md](../design/REVIEW-ROUND6-2026-12-27.md)、
  [EXPERIMENT-DIRECT-INJECTION-2026-12-27.md](../design/EXPERIMENT-DIRECT-INJECTION-2026-12-27.md)。

## 11. 已知限制与风险

- `activeSessionId` 仍是全局变量：`memory_remember` 的 `source_session` 在并发 agent 下可能串（pre-step 已用局部 sid 修了 L0/self-echo 部分）；
- 511 条有效 note 未全量人工评分；历史分数有选择偏差；
- gate 对宽泛请求仍偏松，尚未做真实 A/B；
- `restoreAll` 后台回填耗时（60s 可补约 150/1045 条向量），没有完成等待；embedBackend=off 时保持 pending；
- sparse 部分缺失不自动补（防循环）；drainBackfill 失败行只多试一轮；
- 旧 `~/.dsh/memory/backups/` 可能包含历史凭据原文（发布材料不得包含；本地备份需自行清理/轮换）；
- 语义去重是一次性批量操作，没有持续自动去重；
- 文件层/chunk 检索、entity、rejudge 等能力默认关闭或实验性。

## 12. 升级与迁移

- `CODE_SCHEMA_VERSION = 20`；打开旧库自动迁移；库版本高于代码会拒绝启动；
- 迁移时旧 FTS 行可能与主表不同步；dream 的集合级自检可修；
- 升级后如看到 `index_version` 不一致或检索缺失，先 `/memory doctor`、`/memory dream`。
