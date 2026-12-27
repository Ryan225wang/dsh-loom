# 上下文 query 改写实验（本地 qwen + BGE-M3，2026-12-21）

问题：能否用“最近对话上下文 + 本地 qwen 改写 query”，来提升 follow-up 的记忆检索？

## 方法

- 6 个**人工构造的 follow-up 问题**（短、带“它/那个/最后”指代）；每个有
  - 一段最近对话（用户+助手）
  - 一个期望命中的 memory id（答案所在条目）
- **base2（补充，更接近生产 pre-step）**：`上一轮 assistant 原文 + 当前用户消息`，
  即 `buildQuery` 在真实 pre-step 里的“最近两条 dialogue”口径
- 三组：
  - **base**：只用当前 user 消息 `那它现在用的哪个模型？` 等，走现有 `memory_search`（BGE CPU + FTS）
  - **ctx**：本地 qwen（qwen4-35b-a3b-ud-iq4_xs, low, temp 0）看上下文后输出 standalone query，
    用它检索（同一条 `memory_search` 管线）
  - **fuse**：base 和 ctx 两路结果用 RRF 合并取前 5
- 记 target 在 top5 里的名次（不在 = 99）；以及 rewrite 延迟。

脚本与原始结果（`scripts/exp-context-query-20261221.mjs` /
`design/context-query-experiment-20261221.json`）含真实会话内容，已从公开仓库移除，仅保留本摘要。
实验只读 live DB；没有改默认检索。

## 结果

| case | 当前消息 → qwen 改写 | base rank | base2 rank | ctx rank |
|---|---|---:|---:|---:|
| HA model name | 那它现在用的具体模型名是什么？ → Home Assistant 语音助手…Strata 本地服务…具体模型名称是什么？ | 99 | 1 | **1** |
| UPS interval | 检测间隔是多久？ → 宿主机 UPS 断电自动关机的 cron 脚本中…检测间隔多久？ | 99 | 99 | 5* |
| dsh-loom engines | engines 现在放哪一层？ → DSH 0.3.0-rc.4 中 dsh-loom 的 package.json engines 字段现在放在哪一层？ | 1 | 1 | **1** |
| LoCoMo k/inject | k 和注入条数分别定成多少？ → LoCoMo 调参最终确定的 RRF k 值和注入条数分别是多少？ | 3 | 1 | **1** |
| injection cap | 上限具体是多少？ → 注入原文块的数量和字符数硬上限具体是多少？ | 1 | 1 | **1** |
| embedding model choice | 最后选的是哪个？ → 之前进行的 embedding 模型选型最终选定的是哪个模型？ | 99 | 1 | **1** |

`*` UPS 的 target digest 排第 5，但 **ctx top1 是“待办：宿主机接 UPS…（cron 每 5 分钟检测）”**，
同样直接回答了问题；按“答案是否在 top1”算，ctx 是 6/6。基线 top5 命中的 3 个里也包括它
对“硬上限/LoCoMo”等已有明显关键词的情况——这些本来就是 baseline 的强项。

汇总（按 target 名次）：

| run | top1 | top5 | MRR |
|---|---:|---:|---:|
| base（只当前消息） | 2/6 | 3/6 | 0.389 |
| **base2（上一轮 assistant + 当前消息，生产 pre-step 口径）** | **5/6** | 5/6 | 0.833 |
| **ctx（qwen 改写）** | **5/6** | **6/6** | **0.867** |
| fuse（base + 改写 RRF） | 3/6 | 5/6 | 0.639 |

- **重要修正**：真实 pre-step 的 buildQuery 本来就看最近 2 条 dialogue（上一轮 assistant + 当前），
  所以“base 2/6 → ctx 5/6”的巨幅提升是相对 `memory_search` 单消息基线，不是相对生产现状。
  与 base2 比：target top1 都是 5/6、MRR .833→.867（+0.034）、top5 5→6/6。
  再按“答案是否在 top1”看，base2 的 UPS top1 是另一条同样回答“cron 每 5 分钟”的待办 → base2 语义 top1 也是 6/6。
- qwen 6/6 次输出合法 JSON，平均 rewrite **1681ms**（本轮复跑值；首轮 1928ms）
- 检索本身：base 66ms、ctx 95ms（BGE CPU）

## 结论

1. **相对生产现状，增益有限**：与 base2 比 top1/MRR 差异很小，仅 top5 target 多 1 条；
   “上下文改写很神”的结论只成立于拿它和“只当前消息”的 memory_search 单消息基线对比时。
   但生产上原本的 last2 可能包含很长/很杂的上一轮回答，qwen 改写后更聚焦——仍需真实日志复测。
2. **不要无脑 fused RRF**：把原 query 结果并进来会把噪声带回来（top1 5→3、top5 6→5/6→5）。
   改写已经保留原句实体时，**改写后的 query 作为主查询**更好；原 query 留作 rewrite
   失败/空结果时的 fallback，而不是并列融合。
3. 成本是 **约 +2s/轮**（本地 qwen）；应只在 follow-up 语境触发
   （短消息/含 它 这个 继续 上次/上轮有助教说明），不必每轮都跑。检索本身才 +29ms。
4. 这是 6 个已知 target 的小实验、不是全量 benchmark；**生产收益待真机复测**（已接入）。

## 接下来

- 已接入 pre-step：用最近 4 条真实 dialogue 作 context（排除 pseudo），
  只在 follow-up 判定时调 qwen；结果覆盖 query（原 query fallback，不融合）；之后仍走 gate。
- 还要再配 8–10 条来自真实会话日志的 follow-up 复测：看相对 `last2` 原 query 是否真的有收益。
