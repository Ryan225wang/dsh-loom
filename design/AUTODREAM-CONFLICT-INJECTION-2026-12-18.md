# 自动冲突检测 + AutoDream 式整理 + 注入选择权（2026-12-18）

承接上一轮的「短板」清单，四件事一次做完：

1. 自动冲突检测 —— 修 bug + 全库扫描 + 本地 qwen 复核
2. AutoDream 式整理 —— 重复归并 / 冲突 / summaries / 索引 的定时整理
3. 索引页超限整理 —— 紧凑一行一文件（97 行 / 21.6KB，不再截断）
4. 注入选择权交给模型 —— `injectMode: on_demand`（默认值仍 auto，线上已切 on_demand）

以及数据侧：**677 个 chunk 摘要**用本地 qwen 补齐（后台脚本 `scripts/backfill-chunk-summaries.mjs`）。

---

## 1. 自动冲突检测

### 1.1 原来的 bug

`writeMemory` 的矛盾检测用 `probe` 返回的 `hit.similarity` 调 `detectContradiction`，
而 `detectContradiction` 只认 similarity ∈ [0.55, 0.88)。**embedding 关掉（embedBackend=off）之后，
probe 给的 similarity 是 `0.5*(1-i/n)` 的占位值，最大 0.5** → 永远进不了区间，
`contradicts` 边从来没被写过（线上 0 条）。

### 1.2 修法

- `lifecycle/write.js`：
  - `textJaccard` 改成 export；
  - 冲突相似度 = `max(hit.similarity, textJaccard(a,b), 同标题 ? 0.7 : 0)`。
    同标题是"同一件事的另一种说法"的强信号（短句词面 Jaccard 往往只有 0.2）；
    `detectContradiction` 的 numeric-conflict / polarity 判据本身不变。
- 新增全库扫描 `scanConflicts({since, limit, judge})`（index.js）：
  1. 对每个 active 行用 FTS（searchStrong + searchWeak 各 top8）找邻居；
  2. 只留 `detectContradiction` 判为候选的（多数是"数字值不同"或"极性相反"）；
  3. **本地 qwen 逐对复核**（`judgeConflictPair`，effort low）：
     问 "两者是否不能同时为真？不同日期/不同运行时快照/历史变化不算冲突"；
  4. 确认的写 `contradicts` 边（origin auto）+ audit `conflict`；否决/未判定只计数。
  - 每 20 行 `setImmediate` 让出事件循环；扫 2232 条 ~50s（另加 qwen 复核 5 对 ~25s）。
  - `meta.conflict_scan_at` 记上次扫描时间；下一次传 `since` 只扫新更新的行。
- 注入侧：`render({conflicts})` 以前传 `[]`。现在如果 l1/l2 里同时出现有 contradicts 边的两条，
  就会带 `⚠ 与 [id] 存在冲突，建议先确认`。
- 命令：
  - `/memory conflicts` → 列活跃冲突（两边都 active 的 contradicts 边）
  - `/memory conflicts scan` → 全库扫 + qwen 复核

### 1.3 线上首扫

`扫 2232 条 active · 候选 5 对 · qwen 复核确认 0 / 否决 5 / 未判定 0`（~74s）。
5 对全是「不同日期的 DSH 运行时快照」（Web GUI 端口不同）——
qwen 全部判为 *不同 snapshot，不算矛盾*。所以线上当前没有真冲突 → contradicts 仍 0 条。
（"确认→写边" 的路径由测试 `autodream.test.mjs` 用假 qwen 验证。）

---

## 2. AutoDream 式整理

`runDream(opts)`（index.js）+ 命令 `/memory dream [plan]`：

1. **重复归并**（`consolidateDuplicates`）：同一 `category+title` 的 active 行 → 留 newest 一条，
   其余 `markSuperseded`（旧行保留，valid_to + superseded_by 指 new），加 `supersedes` 边 + audit。
   线上有 13 组这样的同题「线索：」重复（两组 draft 批次留下的）。
2. **冲突扫描**：`scanConflicts({since: meta.conflict_scan_at ?? 0})`。
3. **补摘要**：`summarizePendingSections(20)`（默认每轮 20 条，跟随 observeProvider/Effort）。
4. **重建索引**：`renderIndex`（紧凑格式，见 §3）；若还截断 warn。
5. **状态/报告**：`meta.last_dream_at`；`audit.event='dream'`；
   `~/.dsh/memory/dreams/<ISO>.json` 写一份完整 report。
6. **自动触发**：在 `agent/created`（新会话）时 `maybeAutoDream()`：
   距上次 dream ≥24h 就 `setTimeout 5s` 后在后台跑一轮（不阻塞会话）。
   失败只 logger.warn。

`/memory dream plan` 是 dry-run（只列重复组，不改库）。

---

## 3. 索引页超限 → 紧凑格式

旧格式每文件 3 行头 + 最多 6 节 → 93 个文档就 202 行 > 200 行被截断（上次 doctor 显示的"已截断"）。

- 改 `renderIndex` 为**一行一个文件**：
  `- [session] 会话 2026-12-18 · \`sessions/2026-12-18-session-.md\` · 1 节 / 122 行 · 更新 2026-12-18 10:09 · L4–122 研究下claude code的记忆系统 · …还有 4 节（用 memory_outline 查看）`
- 默认 `perDocSections` 6 → **1**（一节就够了，更多看 `memory_outline`）
- 线上实测：**97 行 / 21638 字节 / truncated=false**（99 line budget & 25KB）
- 仍保留：路径、节标题、Lx–y 行号区间；超限时同样的 `已达上限` 说明。
- 测试 `files.test` 的 `truncated` / 格式断言全部通过。

---

## 4. 注入选择权交给模型：`injectMode: on_demand`

新增配置键 `injectMode`（默认 `auto`）= 用户可以改；**线上 JSON 已设为 `on_demand`**。

- `auto`（旧行为）：每轮把检索到的 l2 行、原文块、值历史、冲突提示都展开注入。
- `on_demand`（新，当前生效）：
  - 仍然自动注入：**偏好**（directive 常驻，小预算）、**教训**（动手强触发）、
    **会话启动索引**（`MEMORY.md` 前 1400 字，l1Done 时一次）。
  - L2 命中 / 原文块 / 值历史 **不展开**，只留一行 hint：
    `· 有 N 条可能相关（未展开）：标题 [id]；… —— 需要时用 memory_search 查询`
  - 因为没"成功注入"，`touchHits` 与 `retrieve_ok`（双强度）**不计**；
  - 要细节 → 模型自己调 `memory_search` → 再 `memory_read` 看全文 / `memory_open` 读原文。
- 含义："什么时候把哪条记忆拉进上下文"由模型决定；插件只做候选提示 + 常驻的安全网。

---

## 5. 测试

- 新增 `src/test/autodream.test.mjs`：
  - 两条不同标题、数字冲突的 active 行 → `conflicts scan` 候选 1、假 qwen 确认 1 → `conflicts` 列出、边存在
  - 同 category+title 两行 → `dream plan` 显示重复组 1 → `dream` supersede 1 条（一 active 一 superseded）
  - `injectMode=on_demand` 时 pre-step 只给 hint，不注入正文；hint 带候选标题
- `versioning.test.mjs` 的冲突用例的 probe 改成 `similarity: 0.5`（=embedding off 的占位值），
  仍应 supersede → 覆盖"词法模式下冲突检测真的会触发"。
- 全套 **48 个测试套件** all suites passed。

## 6. 数据侧（线上）

- `scripts/backfill-chunk-summaries.mjs`：遍历 `chunk.summary IS NULL`，用本地 qwen
  （strata-local / qwen4-35b-a3b-ud-iq4_xs / reasoning low）写一句摘要 + 同步 `chunk_fts`
  （`upsertChunkFts`，让摘要进检索键）。
- 改动 `summarizePendingSections`：写完 summary 后也 `upsertChunkFts`（之前只写 chunk.summary，FTS 不更新）。
- 附：等待期间线上 active/文档数在实时变化（本地 qwen 还在做 observation 抽取）。

## 7. 线上执行结果（2026-12-18 ~22:25 CST）

- **chunk 摘要**：开始时 677 个全 NULL；补的过程中新增 1 个 chunk → 最终 **678 / 678 已填，summary NULL = 0，failed 0**。
  （后台任务 `pwsh-2ba52ef23f1b4746`，678 次调用 / 0 失败；每条约 3.0s。）
- **冲突扫描**：2232 active → FTS 候选 5 对 → qwen 复核确认 0 / 否决 5 → contradicts 仍 0 条。
  `meta.conflict_scan_at = 1797603895402`。
- **AutoDream**（2026-12-18T14:24:55Z）：重复归并 **13 组 / supersede 13 条**
  （active 2232 → **2219**；superseded 28 → 41；deleted 3）；
  冲突扫描 since 上次 = 0 条；补摘要 0（已补完）；索引 97 行 / **21688** 字节（不截断）；
  写 `~/.dsh/memory/dreams/2026-12-18T14-24-55-347Z.json`；`supersedes` 边 13；`meta.last_dream_at` 已设。
- 线上 `~/.dsh/memory/config.json` 的 `injectMode = "on_demand"`（插件已 reload 生效）。
- 备份：`~/.dsh/memory/backups/loom-20261218-pre-dream.db`（34MB，整理前）、
  `loom-20261218-post-summaries.db`（补完摘要后、dream 前）。

## 8. 同一轮内多次注入：`memory_inject`（2026-12-19 追加）

问：一轮对话里，模型需要更多记忆时还能再注入吗？

- **自动 `agent/pre-step` 的【记忆】块**：仍然**一轮一次** —— `st.injectedTurnKey === turnKey`
  会短接同一用户消息的后续 step（避免十几步每步都灌同一个块）。
- **模型主动展开**：新增工具 **`memory_inject({query, limit?})`**。
  它复用与自动注入同一套 retrieve（词法 FTS → 排序 → MMR → 原文块），返回一份
  `{ok, count, chars, text}` 的【记忆】块；**不走 turnKey 缓存** → 同一轮可以多次、换关键词再调。
  目标：看到 `· 有 N 条可能相关（未展开）…` 时就调它，而不是只靠 `memory_search` 的摘要行。
- `deps.inject` 用 `seen: new Set()`（不被本轮看过的 id 挡住）；`limit` 上限仍 `L2_MAX_ITEMS=3`；
  不 `touchHits` / 不计 `retrieve_ok`（只有自动注入的那一次算"成功注入"）。
- 工具面 **9 → 10 个**（plugin-smoke 测试改成 10）；`autodream.test` 在同一轮连续调两次
  `memory_inject`，两次都 count ≥ 1 → 证明支持多次。
- 热重载后 `listTools` 中已看到 `memory_inject`，并线上手动调用了一次（返回了【相关原文】块）。
