# 全量会话未捕获增量回填（2026-12-21 21:55）

按“所有会话，不止当前会话”要求。

## 做了什么

- 新增 `scripts/backfill-unsaved-sessions-20261221.mjs`：
  - 遍历 `session_cursor` 中 `last_l0_n > last_capture_n` 的**所有**会话（这次 7 个）；
  - 按 session_id 递归找到 `~/.dsh/sessions/**/<session_id>/session.v4.jsonl.zstd`；
  - 解码多 frame zstd、抽真实 dialogue（user 的 source.kind=user + assistant 的文本）；
  - 取最后 `delta = last_l0_n - last_capture_n` 条对话，交本地 qwen 观察模型；
  - accepted（heuristic ≥0.30）→ observationRows → repo.insertMemory；
  - 成功才把 `last_capture_n` 推进到 `last_l0_n`；unparsable 不推进（可重试）。
- 第一次 6 个成功、`session-901434e6` qwen 输出不可解析（两次）；
  把 max_tokens 1800→4000 后重跑，成功（1 条 observation）。
- 回填后 reload 触发 BGE backfill；全部 embed_state=ok。

## 结果

| session | 取 delta 条 | 插入 observation |
|---|---:|---:|
| session-41271f77…（当前） | 4 | 1 |
| session-2d9d7a2b… | 9 | 6 |
| session-71ee2cf0… | 6 | 5 |
| session-bde1b0a3… | 4 | 3 |
| session-f9b553a4… | 5 | 4 |
| session-901434e6… | 4 | 1（重试） |
| de3b6c6e… | 7 | 4 |
| **合计** | | **24** |

- `SELECT ... WHERE last_l0_n > last_capture_n` → **0 行**（cursor delta 全清）
- active memory 2259（+24），12-21 的 memory 28 条（含之前 4）
- `embed_state`：ok 2259 / pending 0

## 边界 / 说明

- 这是按 **session_cursor delta** 回填（每个会话还没被 observation 捕获的那最后几轮）。
  没有把每个会话的全部历史重抽（那会是海量重复/非增量）。
- 本次处理的 7 个 delta 来自最近（12-19/20、12-21）的会话；更老的会话在 cursor 中
  `last_l0_n == last_capture_n`（此前已捕获）。
- `memory_capture` 工具只捕获**当前会话** state 的增量（运行中插件拿不到别的会话 state）；
  跨会话补数用这个回填脚本。
- 新插入 observation 的 `embed_text` 已进；reload 后向量全部 ok。
