# dsh-loom 多子代理评审与优化（2026-12-26/27）

4 个子代理并行，只读评审；主代理核验并落地修复。工作树起始 `f9f109d`。

## 已落地修复

### P0：记忆展板曾把明文凭据写入 git 跟踪文件

- `MEMORY-BOARD.html` 现已 **git untrack + .gitignore**（文件保留本地/路由仍可读）。
- 生成器 `scripts/build-memory-board.mjs` 在嵌入 title/text 之前先过
  `redactSensitive()`；同时写 `~/.dsh/memory/MEMORY-BOARD.html` 也已是脱敏数据。
- live DB 扫描出 **14 条**含凭据的记忆（旧笔记 + 12-22/12-23 新记录，样例含路由器/PPPoE 口令、
  `admin/口令` 等）。已 `VACUUM INTO` 备份后逐条 `redactSensitive`，重建 hash/FTS、标记
  `embed_state='pending'`；reload 后回填为 `ok`。复扫 **sensitive 0**。
- `governance/redact.js` 增补 **中文标签**（密码/口令）与 **`admin/<口令>` / `admin/admin`** 模式；
  旧 `password=` 仍保留。补了正反例测试。此前仅 1 条 ASCII 命中，现 14 条全部覆盖。
- **尚未做**：旧 commit（`f9a8b02`、`95bf61a`）里仍有原始 board；本轮检出的 `origin/main`
  落后且不含这些提交，未观察已 push。建议单独 scrub 本地历史并轮换这些口令。
  raw `sessions/*.md`（103 个跟踪文件）用新 detector 扫到 **26 个含类似凭据**，未自动改原文（影响 L0 真相/分块）。

### 正确性

- `memory_update` 的 `claimType` 以前悄悄无效（`repo.updateMemory` 没有 claim_type 分支）：
  已补校验 + UPDATE 列 + history；非法枚举抛错。`merge` 路径也生效。
- `derivedFrom` 在 `noop` / merge / revive 路径丢失：已在 `write.js` 都补 `linkDerivation`；
  前提被 supersede 后的 stale 传播终于可用。
- `looksLikePreference`：把 observation 守卫移到强句式前 → 一次性任务 observation 不再被
  `用户要求/希望` 标成常驻偏好；显式 `directive:true` 仍放行。live 原本 2 条误标已清成
  directive=0（复扫 0）。
- `qwen relevance gate`：
  - 候选摘录从 `""` 改成 memory `text` 320 字（之前只有标题，gate 看不到正文）；
  - 候选带 `sourceSession`，gate 前过滤本会话自己写的 observation（self-session 回声）；
  - `st.seen.add` 从 gate 前挪到 gate+截断后，被拒绝/截断的候选下一轮仍可见；
  - 语义门槛前检查 `embedder.ready()`，避免 reload 后首 turn 在 `embed1` 上白等模型加载/推理。
- `memory_capture_all`：**不再用 `turns.slice(-delta)`**。`last_l0_n/last_capture_n` 是插件
  state 累计轮次，含 runtime-context 等 host 假消息，与 DSH 日志 raw dialogue 数量不等。
  改为取 `last_capture_at` 之后的真实 dialogue（`at > last_capture_at`）；只有 host 假消息时
  推进游标并 `skipped:no-dialogue`。这修正了评审子代理“应取日志 36..181 绝对区间”的错误建议
  （live delta=145 但 last_capture 后真实 dialogue=135）。
- `memory_capture_all` 的日志目录改为 `DSH_HOME/sessions`（不再硬编码 ~/.dsh）；
  展板生成器 DB/served 路径也统一用 DSH_HOME。

### 性能

- `applyPragmas`：加 `cache_size=-65536`、`temp_store=MEMORY`、`mmap_size=268MB`（try/catch）；
  评审实测 vec0 KNN 12.9ms→4.2ms，searchWeak 5.2→3.0ms。
- 教训层首次 turn 的 18–20s **重算 60 条教训向量** → 改为优先读取已落库
  `memory_vec.embedding`（维度校验；无向量/维度不符才现算回退）。实测 60 条读 2.45ms。
- 删除 `memory_remember` 里第二次 `recordEvent('encode')`（`write.js` 写事务内已记一次）；
  子代理实测 live 约 130 个 memory 有 2 条 encode，这是重复来源。
- 展板/生成器的渲染改动：redact 后重新生成。

## 未落地（按优先级）

1. **probe + indexRow 两次 BGE 编码复用**（省 320–420ms/条，子代理实测 warm remember
   0.63–0.75s 中 95% 是两次嵌入）；需改 `deps.remember`/`probe`/`indexRow` 传预计算向量。
2. `captureDelta` 的 LLM 抽取移出 `memory_remember` 关键路径 + 单飞锁；capture_all / captureDelta
   游标并发 CAS（当前只有 captureAllBusy）。
3. `renderIndex` N+1 改单查询（4.74→2.64ms）、`appendSection` 少读整文件；FTS query 项数封顶 16/24
   （长问句 9.5–12.9→1.2–2.2ms）；query embedding 截断 128 字；gate/rewrite 用 `reasoningEffort:'off'`
   （需 eval 回归 gate/改写质量）。
4. 记忆质量：旧 observation 988 条固定 score 0.6 噪声大、语义重复 ≥0.85 有 94 簇 206 行、
   digest 旧检查点/一次性内容仍 active、value_key/value_history/contradicts 全 0；
   需要 dry-run/人工确认后再清理，未做自动删除。
5. `claim_type` 目前只有 schema/tool 支持，未参与取回权重；2303 行仍全 fact。
6. 未处理 26 个 raw session md 的凭据，也未 scrub git 历史。
7. `memory_capture_all` 仍有 199 条 cursor delta 待处理（d450 145 + d2dd 25 + 71ee 24 + 5a5c 4
   + current 1，评审快照）；本轮只修正口径，未批量调用 LLM 抽取。

## 验证

- `node test/run.mjs` → all suites passed（含新 `review-fixes-20261226.test.mjs`：claim_type UPDATE、
  observation 偏好守卫、中文凭据检测/打码/无误报）。
- live：schema v20；`redact-sensitive-memory.mjs` 复扫 sensitive 0；`directive=1` 0；
  reload 后 embedPending 0；展板再生成（2141 active，354 活跃边）。
- `src→dist` 同步 + set_bundle 热重载。
- 子代理原始报告/复现脚本：`%TEMP%\loom-review-correctness\`、`%TEMP%\review-quality\`、
  `%TEMP%\loom-perf\`（性能）。
