# 按 Claude Code 的记忆系统启发改进 dsh-loom（2026-12-18）

> 来源：上一份调研 `research/claude-code-memory-2026-12-18.md`。
> 原则：只做**现在就能落、可回归**的三项；其余列为后续。

## 已做

### 1. 会话启动时注入「记忆索引」节选（索引 → 按需正文）

Claude Code 的做法：启动时把 `MEMORY.md` 的前 200 行 / 25 KB 装进上下文；细节文件不读、
模型自己用文件工具按需 Read。
dsh-loom 的问题：`MEMORY.md` 每写一次 L0 都会重新生成（`renderIndex`），但**从来没有进过上下文**。
`sessions` 的文档/小节索引对模型不可见，只能靠猜或 memory_outline。

改动（`lib/index.js`）：

- `st.l1Done === false` 时（**会话第一步**，以及 compaction/end 重置之后）读 `MEMORY.md`，
  取前 `K.INDEX_INJECT_CHARS = 1400` 字（`clipIndex` 按行截，不切半行），追加为
  `【记忆索引】` 段（附「完整清单见 MEMORY.md，用 memory_outline / memory_open 展开」）。
- 只注入一次（同轮缓存照旧）。
- compaction/end 会把 `st.l1Done` 置 false（原有逻辑）→ 压缩后从磁盘重读索引，
  和 Claude Code 的「压缩后 memory reload」同构。
- 没有索引文件时静默跳过；只有索引、没有别的注入内容时，文本仍以 `【记忆】` 开头。

### 2. 索引超限：不再静默截断，可告警、可查询

Claude Code：`MEMORY.md` 超 200 行 / 25 KB 时，写入会成功但**返回错误**让 Claude 重写索引。
dsh-loom：`renderIndex` 的 `truncated` 返回值一直没人看 → 静默截断（而且线上索引**已经 202 行 / 11.3 KB，已截断**，此前没人知道）。

改动：

- `writeSessionLayer` 的 `renderIndex(...)` 改为收返回值；`idx.truncated` 时
  `ctx.logger?.warn?.('[loom] MEMORY.md 索引超限：已截断 …')`。
- `doctor()` 返回 `index: { lines, bytes, truncated }`；`/memory doctor` 追加一行：
  `索引页 MEMORY.md：202 行 / 11.3 KB · **已截断**（超 200 行 / 25KB 上限，需整理）`
  （未超限时只报行数/大小）。
- 注：还没有做「写入时向调用方报错」那一步（`memory_remember` 不会因此失败）；
  现在有 warn 日志 + doctor 可见，属于轻量版。

### 3. 「能代码推出来的不记」——写指引

- `lib/lifecycle/observe.js` 的 `OBSERVATION_PROMPT` 增加两句：
  - “Skip anything derivable from the codebase, repository, file paths, or git history,
    and do not restate transient tool output.”
  - “Prefer durable preferences, corrections, decisions with reasons, external references,
    and dated facts about people.”
- `memory_remember` 的 tool description 加一句：
  “只记从代码/仓库里推不出来的、未来对话还能复用的；写之前先 memory_search 看是否已有。”

> ⚠️ 这两段 prompt 文字改动**没有重跑 LoCoMo/LongMemEval**；之前的分数是在旧 prompt 上测的。

## 已具备、无需改（调研里列的点）

- **`modified` 时间戳**：注入行里的 `(YYYY-MM-DD)` 来自 `toBrief().date = updated_at ?? created_at`——本来就是「最近修改日」。
- **压缩后从磁盘 reload**：`session/event` 的 `compaction/end` 已把 `st.l1Done=false`，l1 重新加载；现在索引也一起重读。
- **可审计**：`/memory doctor`（加索引状态）、`/memory config`、`/memory stats`、`memory_outline/read` 已有。
- **分级披露**：`MEMORY.md`（索引，200 行/25KB，截断有提示）+ `memory_outline`（章节表）+ `memory_open`（按行读）已存在。

## 未做（后续再谈）

- **按 git 仓库 scoping**：dsh-loom 仍是全局一个库（`scope` 没有真正按 workspace 分）。需要从 DSH
  会话 header 拿 cwd 再分桶——牵涉检索过滤、写入、迁移，范围大，这轮没动。
- **subagent 独立记忆**：DSH 的 subagent 没有 per-agent memory 目录的约定；需要 DSH 侧接口。
- **AutoDream / 后台整理**：官方无此文档，不做。
- **索引超限时写入报错**（严格照 Claude Code 的 write-success-but-error 语义）：只做了 warn + doctor。
- Claude Code 的 `paths:` 式按文件类型载入规则（我们已有 path-scoped? 没有）——未做。

## 验证

- `node test/run.mjs` → all suites passed（47 套件，含新增 `cc-inspired.test.mjs`）。
- `cc-inspired.test.mjs` 覆盖：新会话首步带【记忆索引】、含 MEMORY.md 条目、同轮第二步不重复注入、
  另一新会话也有、doctor 报「索引页 MEMORY.md：N 行」。
- 额外在线上库副本上跑过一次：首步注入 1870 字（含索引），同轮续步 0 条新注入，两个会话文本一致。
- 已经 `set_bundle` 热重载，`listConfigs` 里 `include:loom-memory` 仍在。
