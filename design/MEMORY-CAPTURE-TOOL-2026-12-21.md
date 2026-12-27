# memory_capture 工具 + 重启游标修复（2026-12-21 21:3x）

## 新增工具 `memory_capture`

- `src/lib/surface/tools.js`；工具总数 10 → 11。
- 作用：等价 `/memory capture`，把当前会话尚未捕获的增量对话抽成 observation；
  **不需要先写一条 `memory_remember`**。
- 参数 `force?: boolean`：默认 false（仍要 ≥4 条）；true 时门槛降到 1 条，把尾巴也抽掉。
- `index.js`：`deps.capture` 透传 opts；`captureDelta(opts={})` 支持 `force`；
  L0 pending 门槛同样随 force 变为 1。

## 修复重启后 capture 停摆（之前已知遗留）

- `stateOf(agent)` 新建 state 时从 `session_cursor` 读 `last_capture_n/last_l0_n`，
  取 max 作为 `turnTotal` 和 `turnDropped` 的 seed。
- 这修复了“插件 reload 后 turnTotal 从 0 重新数 → turnsAbs - from 为负 → 永远 too-small”的问题。
- 新 state 后续消息从 seed+1 继续，绝对坐标一致。

## 这次手动捕获的结果

- 21:28 `/memory capture`（通过 memory_remember 触发 captureDelta）：consumed 5，written 2；+显式 note
  `20261221T2128-64b18e93`（“dsh-loom 已接入上下文 query 改写与 qwen relevance gate”）。
- 之后 reload 时 state 丢失了 21:28 后的 2 条对话（assistant 报告 + 用户“保存所有增量…”）；
  新工具调用 `memory_capture force` 在 reload 后返回 pending0（state 里没有这两条）。
- 从会话日志补回这两条，用同一 observe 模型抽取：written 1 observation
  `20261221T2134-f7a171d8`（“用户提出把所有增量未保存内容写入记忆并做一个工具”，score .41）。
  该行经 reload 后 `embed_state` ok。
- 最终 12-21 memory 行数 **4**：2 observation + 1 note（21:28）+ 1 observation（21:34）。
- 全测试套件通过（plugin-smoke 工具数更新 11）；src→dist→重载多次成功。
