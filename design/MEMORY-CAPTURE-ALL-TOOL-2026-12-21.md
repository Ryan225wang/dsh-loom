# `memory_capture_all` DSH 工具（2026-12-21 22:1x）

## 新增

`memory_capture_all`（无参数），tool 列表 11 → 12：

- 遍历 `session_cursor` 中 `last_l0_n > last_capture_n` 的**所有** session；
- 在 `~/.dsh/sessions/.../<sessionId>/session.v4.jsonl.zstd` 找会话日志；
- 手动拆多 frame zstd → 只取真实 dialogue（user source.kind=user / assistant text）；
- 取最后 `delta = last_l0_n - last_capture_n` 条，交给本地 observe 模型抽 observation；
- accepted(≥0.30) → `writeObservations` → 成功才把该 session 的 `last_capture_n` 推到 `last_l0_n`；
- 失败/无日志不推进 cursor；同一时刻防止并发重入（busy 锁）。

只补 cursor 里的未捕获 delta，不重抽全部历史。与上一轮脚本
`scripts/backfill-unsaved-sessions-20261221.mjs` 同一语义，现在做成可直接调用的 DSH 工具。

`memory_capture` 仍然只捕获**当前会话** state 的增量（运行中插件拿不到别 session 的 state）；
**补所有会话用 `memory_capture_all`**。

## 验证

- plugin-smoke 工具数 11 → 12；`node test/run.mjs` → all suites passed
- src→dist 同步 + reload 成功
- 重载后调用 `memory_capture_all`：`{"ok":true,"sessions":0,"inserted":0,"results":[]}`
  （上轮 backfill 已把 cursor delta 清零，所以当前无增量）
