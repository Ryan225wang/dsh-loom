# 我的记忆框架：dsh-loom · 2026-12-18 快照

> 实际运行态（读代码 + 读线上库 `~/.dsh/memory/loom.db`）；数字取 18:21 的快照，**正在涨**（本地 qwen 的 observation 抽取在跑）。
> **22:25 更新**：AutoDream 整理后 active 2219 / superseded 41（13 组同题「线索」去重），
> chunk 摘要 678/678 已补，索引 97 行/21688 字节不再截断，`injectMode=on_demand`（只在提示里给候选、由模型决定是否 memory_search）。
> 细节见 `AUTODREAM-CONFLICT-INJECTION-2026-12-18.md`。
> 设计文档里 `MEMORY-MODEL.md` 停在 v0.2.0/schema v5，已经旧了；以这份 + 代码为准。

## 一句话

`dsh-loom`（v1.1.0，DSH 0.3.0-rc.4 已启用）是 DSH 的跨会话记忆插件：
把「一段对话」变成一条**可评分、可召回、会随时间与使用改变寿命的条目**，存进本地 SQLite，
底下是 append-only 的 Markdown 原文。它要存的是「一个以后能想起来的条目」，不是聊天记录。

```
MEMORY.md        派生索引页（93 篇原文的大纲；≤200 行 / 25KB，会截断；会话启动注入前 1400 字节选）
memory 行        2263 条（active 2232 / superseded 28 / deleted 3）  ← 注入单元
chunk 块         677 个（行锚定 (doc_id, start_line, end_line)）      ← 召回单元
sessions/*.md    93 篇（append-only，行号永不移动）                  ← 唯一真相 L0
侧结构：edge 830（part_of 344 · related 486）· FTS5 · sparse_term · memory_vec（当前不用）
```

## 一条记忆长什么样

`memory` 一行，schema v19，主要字段：

- **身份**：`id`；`hash = sha256(kind|category|title|text)` 唯一索引 → 幂等写入
- **内容**：`title`≤120、`text`≤8192；`keywords_explicit` / `keywords_derived` 分开
- **分类**：`kind`（note / observation / digest）× `category`（user / fact / lesson / topic）
  + `directive`（是否偏好）+ `value_key`（同一属性线）
- **价值**：`score` 0~1 + `score_source`（显式 / 启发式 / 老 importance 回落）
- **时间**：`created_at` / `updated_at` / `valid_from` / `valid_to` / `last_hit_at`
- **状态**：`status`（active / superseded / expired / deleted / archived）+
  `stage`（active / dormant）+ `hits` / `pinned` / `embed_state`
- **溯源**：`source_kind/session/seq`、`speaker`、`evidence_dia`、`stale_reason`
- **其它**：`confidence`、`captured_until`、`summary_seq`、`compaction_id`…

当前分布（18:21）：**kind** note 1236 / observation 1022 / digest 5；
**category** fact 1709 / lesson 294 / topic 191 / user 64 / digest 5(null)；
avg score 0.672 · hits 累计 487 · pinned 0 · directive 4 · memory_history 1 条。

## 分类 ≠ 分处理（真正分化的是处理方式）

| 类 | 写入 | 检索 | 注入 |
|---|---|---|---|
| 事实 fact | 显式工具 / 增量 observation 抽取 | 词法召回 | 命中才给（L2） |
| 偏好 directive | 显式参数或句式识别 | 不检索 | 常驻（偏好）块 ≤3 条 / 420 字 |
| 教训 lesson | 用户纠正时 | 强触发 | （教训·动手前先看）动手时 2→5 条 / 360 字 |
| 线索 / 项目 | 离线抽取（"线索：" / "项目：" 的 topic 行，part_of 边） | 按需 | memory_threads / memory_projects |
| 技能 | 不进库（留在 DSH skills） | — | — |

## 写：三条路径 + 双游标

```
transcript
  → 双游标: last_l0_n（写原文，零模型） / last_capture_n（抽事实，要模型）
  → L0 落 sessions/*.md（append-only，零 LLM）
  → 攒够 CAPTURE_MIN_TURNS=4 轮 → 模型抽 observation（现在 = 本地 qwen）
  → 脱敏拒写 → NFC + hash 幂等 → 评分闸门 <0.30 丢 → 相似判定 → 落库 → 异步编码
```

- 相似：≥0.95 归并 +0.05；同标题不同正文走 **supersede**（新行 + 旧行 valid_to，正文不改）；
  ≥0.88 建 related 边。
- 显式写入：`memory_remember` / `memory_update` / `memory_forget` 工具。
- **observation 抽取现在由本地 qwen 跑**：`strata-local / qwen4-35b-a3b-ud-iq4_xs`，
  `observeReasoningEffort: "low"`。同一 `observeProvider` 还负责 chunk 摘要与 rejudge（rejudge 默认关）。
- 当前 **677 个 chunk 的 summary 还全是 NULL**（本地模型接手后还没去补）。

## 读：现在是「纯词法」

`embedBackend: "off"` → dense / sparse 通道不参与，**exact FTS 单通道**（memory_fts：title 强命中 + 正文弱命中）：

```
查询构造（标识符 + 中文 bigram 预切）
  → exact FTS 强+弱
  → RRF 融合 → 1-hop 边扩展 → 硬门槛（θ_abs + top1 相对中位）
  → MMR 去重 → 会话扩展（命中 chunk → 原文行）
```

注入预算：总 **8000 字**；L1 600 字 / 8 条、L2 800 字 / 3 条（降级阶梯 full→summary→title→只剩指针行）；
偏好 420、教训 360、值历史 6 条；`INDEX_INJECT_CHARS=1400`。
注入文本以 `【记忆】` 开头，顺序：偏好 → 教训 → 事实行 → 值历史 → 相关原文 → 记忆索引。

**会话启动的「记忆索引」**（12-18 新加）：`st.l1Done=false` 时读 `MEMORY.md` 前 1400 字
作为 `【记忆索引】` 注入一次；同轮第二步不重复。`compaction/end` 重置 l1Done → 压缩后重读。
索引超 200 行/25KB 会 warn + `/memory doctor` 显示（**线上现在 202 行 → 已截断**）。

## 生命周期

- τ 衰减：τ_eff = τ[category] × (0.6 + 1.4×score)；τ = user 365 / lesson 180 / fact 90 / topic 14 / digest 30 天
- 冷记忆（hits=0）1τ 回收；用过/钉住走 3τ；命中反哺 `score += 0.02×log`
- 双强度（Bjork）：S 只增不减；hits 只有注入成功才计
- 状态机：active → superseded / expired / archived → deleted；GC 先隔离、可恢复

## 对模型暴露的东西

- **9 个工具**：`memory_remember / memory_update / memory_search / memory_threads / memory_projects / memory_read / memory_outline / memory_open / memory_forget`
- **斜杠命令**：`/memory …`（help / search / doctor / config / stats / capture / trust / archived…）
- **自动注入**：`agent/pre-step` waterfall，每轮最多一次（同轮缓存），成功注入才计 hits

## 现在的配置与外围

- 配置 `~/.dsh/memory/config.json`：`embedBackend:"off"`、`observeOnCompaction:true`、
  observe/rejudge → `strata-local / qwen4-35b-a3b-ud-iq4_xs`、`observeReasoningEffort:"low"`
- 库：`~/.dsh/memory/loom.db`（36.3 MB，schema v19）；原文 `~/.dsh/memory/sessions/`
- DSH 侧：DSH 0.3.0-rc.4；`@deepseek-ai/dsh-experimental-session-search` 也开着（搜会话原文，和 loom 互补）
- 12-18 改过的点：顶层 `engines.dsh`（复活）；observeReasoningEffort；索引注入；索引超限 warn + doctor；
  observation prompt 加「能代码推出来的不记」；memory_remember 描述同步。

## 短板（还没有的）

- **没有按 git 仓库 / workspace 分片**：全局一个库，跨项目会混（`scope` 字段没真正分）
- **没有向量**：纯词法，靠字面 + FTS（embedding 管线代码在但关着）
- **没有 TTL / GC 之外的高级整理**：无自动冲突检测、无 AutoDream 式夜间整理
- **subagent 独立记忆**：没有
- 677 chunk summary 未补；索引页 202 行已超限未整理
