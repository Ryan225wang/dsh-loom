# 近期记忆质量评估 + 当前保存触发（2026-12-20）

> **2026-12-20 晚：本页列的问题已修**（偏好误判/评分闸门/digest 脱敏限长/prompt）；
> 代码与线上数据改动见 `MEMORY-QUALITY-FIX-2026-12-20.md`。
> 当时列出的线上数字是修复前的快照。

> 数据：线上 `~/.dsh/memory/loom.db`，`created_at >= 2026-12-16` 的 memory 行（实际最早 12-18 14:42）。
> 这是人工抽查，不是自动评测。数量会随使用变化；这里是 12-20 15:0x 的快照。

## 0. 一句话

- **显式 `memory_remember` 写的 4 条 note 质量很好**（具体版本/路径/ID、教训可执行）。
- **自动 observation 与 digest 有明显质量问题**：偏好层被 2 个 digest + 1 个 note 污染（3 条都不是偏好），
  5 条 compaction 路径的 observation `score=NULL` 绕过了评分闸门，digest 巨大且带过期状态/明文凭据，
  19 条只覆盖约 6 个事件、重复多。
- **真正的自动写入比想象的少**：普通对话并不会每 4 轮自动抽 memory 行——只自动落 L0 原文；
  observation 只在 `memory_remember` / `/memory capture` / compaction 时抽。

## 1. 当前什么时候会触发记忆保存

### 1.1 会新增 `memory` 行的路径

| 触发 | 条件/行为 |
|---|---|
| 模型调 **`memory_remember`** | 先 `captureDelta()`（可能补抽 observation），再 `writeMemory` 走评分、查重、merge/supersede/create。当前 `sessionWriteCap=20`。`memory_remember` 是"用户长期偏好/稳定事实/身份；纠正；确认决策"时调用 |
| **`/memory capture`** | `captureDelta()`：pending ≥4 先写 L0；再看 `turns - last_capture_n ≥4` → 抽 observation（需配 observeProvider/Model）；每条启发式评分 <0.30 丢；`writeObservations` → `repo.insertMemory`（不经过 writeMemory 的查重/取代/矛盾分类） |
| **compaction/summary 事件** | ① `ingestDigest` 写一行 `kind='digest'`（`source_kind='compaction'`）；② `observeOnCompaction=true`（现在就是）时 `maybeObserve` 异步从 transcript/压缩摘要抽 observation（**没有评分闸门**，见 §2） |
| `/memory import <jsonl>` | 人工显式导入（幂等 hash） |
| 运维脚本（离线） | `scripts/*` 的 reingest / threads 等，不属于运行期自动流程 |

### 1.2 只写原文（不算 memory 行）

- **`agent/pre-step`**：每次把对话记进 `st.pending`；`pending.length >= CAPTURE_MIN_TURNS(4)` 时
  `writeSessionLayer(..., { summarize:false })` → 写 `sessions/*.md` 的 doc/chunk/FTS。
  **它不调用 `captureDelta()`、不抽 observation、不写 memory 行**（原设计：L0 零模型）。
- `summarizePendingSections`（本地 qwen 写 chunk.summary）也不写 memory 行。

### 1.3 不会保存/写新行

- `memory_search` / `memory_read` / `memory_outline` / `memory_open` / `memory_inject` 都只读。
- `injectMode=on_demand` 的提示只是检索结果，不写库。
- AutoDream（24h 时间到后新会话触发）只做：重复归并（supersede 旧行）、冲突扫描、补 chunk 摘要、重建索引。
  它不新增 memory 行（除了 edges / audit）。
- `memory_update` 是改已有条目，不是新增。

> ⚠️ 因此：**如果你不调 `memory_remember` 也不 compaction，纯聊天只会把原文写进 L0，不会产生新的 memory 行。**
> 想要自动 observation，需要 `memory_remember` 被调用（它的前置 `captureDelta` 会顺便抽）或手动 `/memory capture`。

## 2. 近期记忆质量（19 条，12-18 14:42 → 12-19 15:38）

**计数**：19 条全部 active。kind：note 4 / observation 13 / digest 2。
按日：12-18 8 条（1 note + 6 obs + 1 digest）；12-19 11 条（3 note + 7 obs + 1 digest）。
source_kind：tool 17、compaction 2。有 `evidence_dia` 的 13/19。
长度：平均 813 字、最长 6188 字；两个 digest 合计 10608 字，占 19 条总字数（约 15447）的 **69%**。

### 2.1 好的

- **4 条显式 note 质量高**（`20261218T1442-a1b6bcac`、`20261219T1334-b14962f9`、`20261219T1334-5a8138c2`、
  `20261219T1538-8aab6808`）：版本号/路径/模型名/ID 很具体，有可执行建议；
  12-19 的 lesson「手改 HA core.config_entries 时 modified_at 必须是 ISO 字符串」尤其好。
- observation 有的不错（例如 `20261219T1334-a7fa0548` 记了改坏 HA 启动又修好的事实，带 evidence c1,c2），
  多数有 evidence 行号引用，可追溯。

### 2.2 问题（按严重度）

1. **偏好层被非偏好污染（最明显）**
   - 现在 **active `directive=1` 共 6 条**：除了 3 条老的（12-06），新来的 3 条是
     `20261218T1822-ca9daba6`（digest，6188 字）、`20261219T1533-9fc9c863`（digest，4420 字）、
     `20261219T1538-8aab6808`（note，611 字）。
   - 原因：`looksLikePreference()`（core.js）按整段文字里的「不要/必须/务必/…」正则命中；makeRow 对所有
     kind/category 都跑它 → digest 也被置 `directive=1`。
   - 后果：`selectPreferences` 按 created_at 取最新 → **当前轮注入的（偏好）块正好就是这 3 条**
     （2 个长 digest 截 120 字 + 1 个 note），把原来的 3 条偏好全挤掉；每轮白占 ~360 字，且内容会过期。
2. **compaction 路径的 observation 绕过了评分闸门**
   - 12-18 18:22 的 5 条 observation（`...ec1f7cbc`/`...219a8fb2`/`...046ce2ae`/`...32463fd1`/`...bf31f781`）
     **score = NULL**，其余的 0.35–0.72。
   - 原因：`maybeObserve` 直接 `writeObservations(res.items)`，没有 `captureDelta` 里的
     `heuristicScore()` + `<0.30 丢` 的处理。这 5 条大多是「assistant 汇报了…/验证了…」的过程复述，
     例如「47 个套件通过、提交 997c82c」——一两天就被 48 套件/新提交推翻，价值低。
3. **digest 不像「记忆」，并且夹带明文凭据**
   - 两个 digest 是接近原始的 checkpoint 文本（6188 / 4420 字），包含「当前待回答的问题（最重要）」、
     「当前 DSH Desktop 0.3.0-rc.3」这类**已过期**状态（现在是 rc.4；那个问题已回答）。
   - `20261219T1533-9fc9c863` 含 **明文 SSH root 密码**；脱敏只在 `memory_remember`（index.js:534）调
     `rejectReason`，observation/digest 写入路径没有脱敏。
4. **重复：19 条 ≈ 6 个事件**
   - `20261219T1334-b14962f9`(note) ↔ `...7eead058`(obs)：HA 切本地模型，同一件事；
   - `...a7fa0548`(obs) ↔ `...5a8138c2`(note)：modified_at 的坑；
   - `...1891d675` / `...b0967b0e`(obs) ↔ `...8aab6808`(note)：Strata 自启与 host 0.0.0.0；
   - 12-18 18:22 的 6 条 obs 基本是同一轮汇报的复述。
   - 但这些重复**不会被自动合并**：中英混杂/改写后 19 条两两 `textJaccard` 最高 <0.45（我算过全为 0），
     远低于 `classify` 的近重阈值 0.90；且 observation 走 `writeObservations` 根本不走 classify。
5. **小问题**：有些 observation 正文里带 `[c1, c2]` 引用尾巴、标题被截成 `assistant: ...`
   （标题前缀式），中英混杂；`hits` 基本为 0（不过 on_demand 后未展开本来就不计 hits，不能据此说没用过）。

### 2.3 建议修法（还没动）

- `looksLikePreference`：对 `kind='digest'` / `category !== 'user'` 直接 false；或只认显式 directive；
  现有 3 条误标改回 `directive=0`。
- `maybeObserve`：抽完先做同样的 `heuristicScore` + `<0.30 丢`（和 `captureDelta` 共用函数），
  最好再更新 `last_capture_n` 以免与 captureDelta 重复抽。
- digest：入库前 `rejectReason` 脱敏、长度上限（比如 800 字）、丢掉「当前待回答」这类临时状态；
  或让本地 qwen 压一句再存。
- 减少"assistant 汇报了…"式 observation：观察 prompt 里要求 **只记耐久事实/决定/纠正**；
  这类过程话术可过滤或降分。
- 重复：把"同一 evidence / 同一天同一 session"的 observation 与 note 做疑似归并提示（不自动删）。
