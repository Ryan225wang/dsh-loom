# 直接注入摘录 vs hint-only 实验（2026-12-27）

问题：当前 on_demand 只给 hint（标题+id，让模型自己查），实验检验直接注入 top1 摘录是否更有用。

## 设计

- 15 个真实历史 userText（优先 isHint && 人工 score=2 的 15 个；过滤太短/上下文残句/敏感 3 类后剩 8，
  补选 7 个其他 score=2 note，共 15）。
- 三臂：
  - A 无记忆；
  - B hint-only（标题+id，没有可调用 memory 工具）；
  - C 直接注入 `标题 + 最多300字摘录`。
- 同一本地 `qwen4-35b-a3b-ud-iq4_xs`、temperature 0、通用 system prompt。
- 45 条答案、45 条绝对盲评、60 条换序成对盲评；同家族 judge 的偏差已注明。
- 原始报告/明细：`%TEMP%\exp-injection-utility\REPORT.md`、`summary.json`、`case-results.csv`。

## 主结果

| 组 | 帮助性均值/中位 | 正确性均值/中位 | memory_fact_use | 被带偏>0 | fact 关键词覆盖 | prompt token 均 |
|---|---:|---:|---:|---:|---:|---:|
| A 无记忆 | 2.53 / 2 | 3.73 / 4 | 0.33 | 0 | 20.6% | 161.5 |
| B hint-only | 3.13 / 3 | 3.80 / 4 | 1.27 | 0 | 50.0% | 243.1 |
| C 直注 | **4.07 / 4** | **4.20 / 4** | **2.87** | **1** | **89.4%** | 324.0 |

- **C vs B**：帮助性均差 **+0.93**（bootstrap 95% CI +0.40~+1.53），配对 W/T/L **11/2/2**；
  换序一致判 C 胜 **14/15（93.3%）**；B 一致胜 0；fact 覆盖 +39.4pp。
- **C vs A**：帮助性 +1.53（CI +1.00~+2.07），W/T/L 14/0/1；换序一致 C 胜 14/15；覆盖 +68.9pp。
- 正确性增益小一些：C−B +0.40（W/T/L 5/9/1），C−A +0.47（5/10/0）。
- 子样本方向一致：原始 8 个 hint 2 分题 A/B/C 帮助性 2.88/3.13/**4.00**；补充 7 题 2.14/3.14/4.14。
- 成本：C prompt token 比 B +80.9（+33.3%），总 token +33.7（+3.4%）；时延均 22.5/22.2/23.2s 无实质差。
- 失败案例：h03 直注把不相关的“改交换机管理 IP 表单路径”当事实复述，help 2 vs A/B 3（misled=1）；
  h05 绝对评分 C<B 但成对换序两轮判 C 胜；s05 300 字截断可能丢掉后文重要限制；有些标题信息已足够时
  A/B/C 差异小。

## 结论 / 落地

- 在当前条件下，**直注明显优于 hint-only**，尤其帮助性与 fact 使用；但 judge 同家族、样本仅 15、
  B 臂没有可调用的 memory 工具。**不能据此完全删除 hint/tool**；保留 memory_search/memory_inject 回退。
- 已增加 **opt-in `directInject`** 配置：on_demand gate 后只把 **top1 note 的标题+300 字摘录**
  直接放进当前上下文（同一 `【记忆】` 提示块）；**其余候选/原始块本轮不会自动提示，只能主动
  memory_search / memory_inject**。默认 false，
  当前 live `~/.dsh/memory/config.json` 已设 `directInject: true` 进行实测。
- 建议下一步：在真实 DSH 会话里看首个 direct hint 是否被使用；与当前 hint-only 继续 A/B；
  对“宽泛请求 + 噪声候选”h03 这类失败保留 gate 严格化/空返回。
