# 换基准：为什么选 LongMemEval

> 2026-12-03 · 调研结论 · 目标：找能测出我们真正空白的基准

---

## 0. 为什么必须换

我们只跑 LoCoMo，而它测不到三件对我们最重要的事：

| 能力 | LoCoMo | 我们的实现 |
|---|---|---|
| **知识更新**（"以前是 X，现在改成 Y"） | **没有这类题** | 机制 C 做了非破坏性版本，无从验证 |
| **拒答 / 元记忆**（"我到底知不知道"） | 只有 adversarial 一类 | 没测过 |
| **长尾召回**（三个月后还记得吗） | 时间戳是会话内的，无真实跨度 | 机制 D 做了双强度，无从验证 |

换基准之后我们才知道：**C 和 D 到底是修好了问题，还是只写了一段没人验证的代码。**

---

## 1. 候选对比（只列有区分度的）

| 基准 | 规模 | KU | ABS | 判分 | 同 reader 的 full-context 分母 |
|---|---|:--:|:--:|---|---|
| **LongMemEval** | 500 题 / 115k tok | **78** | **30** | GPT-4o 二分类 judge | ✅ 论文给三档 |
| MemoryAgentBench | 十余子集 / 6K–262K | 冲突消解（规则在 prompt 里） | ✗ | 子串精确匹配 | ✅ |
| MemBench | 参与式 ~4 万题 | **8k** | ✗ | 选择题（零 judge） | ✅ |
| MemoryBank / DMR | 500 段 × 5 session | ✗ | ✗ | 自写 | 已饱和（94–98%） |
| StructMemEval | case 级 | 结构更新 | ✗ | GPT-4o 0/1 | ✗ |
| MemoryArena / LME-V2 | agentic | — | premise | 任务特定 | ✅ |

---

## 2. 为什么是 LongMemEval

1. **一次接入补两个洞**：KU 78 题 + ABS 30 题，都是官方题型、官方判分、官方脚本。其他基准都只覆盖其中一个。
2. **有同 reader 的 full-context 分母**：论文给了 GPT-4o / Llama-70B / Llama-8B 三档。我们可以照跑 `deepseek-v4.1-flash` 的 full-context，得到**同一个 reader 下的净增益**——这正是我们现在缺的那个数。
3. **判分是二分类，不是 F1**：F1 测的是"reader 有多笨"，binary judge 测的是"答对没有"，对抽取式 reader 友好得多。
4. **规模刚好**：500 题 / 115k tok，128k 窗口能直接吃下 S 档；吃不下就先跑 oracle（1–6 个证据 session），把 reading 和 retrieval 分开定位。
5. **生态最全**：MIT、HF 可下、官方脚本支持 OpenAI 兼容端点（`OPENAI_BASE_URL` 指到我们的网关即可）。

---

## 3. 三个必须提前知道的坑

**① KU 的官方判分区分不了"覆盖"和"两个都留着"**

规则是：**只要回答里出现更新后的答案就算对，旧值同时出现也不扣分**。

对我们的含义：机制 C（非破坏性版本）在这个口径下会拿高分，但真实产品里"你以前在 A，现在在 B"是合格回答，"A 或 B"不是。所以：
- 官方口径照跑（对外可比）
- **另加一个严格 KU 子指标**：只认最新值，出现旧值即错

**② ABS 只有 30 题，且官方不分桶**

- 30 题在 p=0.8 时 95% CI 约 ±13–14pp，**0.75 和 0.85 统计上分不开**
- 官方脚本按 `question_type` 分桶，abstention **不是独立桶**，必须自己按 `_abs` 后缀切
- 必须同时报"非 abstention 题的正确率"，否则"到处说我也不知道"的系统会看起来很好

**③ 一批一 haystack，入库成本比判分贵一个数量级**

500 题 = 500 次冷启动入库（每次 40–60 sessions）。如果入库要走 LLM 抽取，是 2–3 万次调用。

缓解：先跑 oracle（每题只给证据 session），确认 reader/prompt 没问题，再跑 S。
若要更省，MemoryAgentBench 的 LME(S*) 是 5 个 haystack 配 300 题，摊薄 60 倍——适合先看"检索/更新逻辑对不对"。

---

## 4. 落地计划（3–5 天）

| 天 | 做什么 | 产出 |
|---|---|---|
| D1 | 下数据（**必须用 `longmemeval_s_cleaned.json`**，2025-09 清洗过，旧版不可比）、写 loader、跑 oracle 500 题 | oracle 准确率；低于 70% 先查 prompt 不查插件 |
| D2 | 跑 S（500 个 haystack 入库）+ 同 reader 的 full-context 基线 | 两条主曲线 |
| D3 | 接官方 judge（本地 judge 迭代，最后用 pinned gpt-4o 定版）；按 `question_type` + `_abs` 分桶；算 95% CI | 主表：overall / 6 类 / abstention / 非 abstention |
| D4–5 | KU 与 ABS 的错误分析；加严格 KU 变体 | 能回答"版本链到底有没有用"的证据 |

**省力路线**：fork [MemEval](https://github.com/ProsusAI/MemEval)，它已经把"同一 LLM / 同一 embedding / 同一评分管线 / full-context 基线 / token 成本"这套公平性框架写好了，加系统只需注册一个 `run_mysystem`。

---

## 5. 它能回答 / 答不了什么

**能回答**

> 在同一个 `deepseek-v4.1-flash` 下，我们的插件在**知识更新**上是否真的把旧值压下去、在**拒答**上是否既不乱答也不过度拒答；相对 full-context 的净增益/净损失是多少。

**答不了**

- 三个月长尾衰减（时间戳是合成的，没有真实跨度）→ 只能自己造，或等 LME-V2
- 精细拒答阈值（30 题分辨率 ±14pp）
- 跨话题推理（它的 multi-session 是"跨 session 聚合同一属性"，不是跨话题）

---

## 6. 第二步（不是现在）

**MemoryAgentBench 的 FactConsolidation**：把"多跳 + 覆盖旧事实"打到 5–28% 的区间，正是版本链该发挥的地方。
但两个折扣要记住：prompt 里明说"新事实序号更大，冲突以新为准"（测的是执行规则，不是自发更新意识），判分是严格子串匹配。

**当诊断，不当 headline。**

---

## 7. 不推荐现在碰

- **MemBench**：KU 题量最大（8k）但无 ABS、无官方脚本、数据在网盘 —— 等 LongMemEval 跑通后拿它做回归
- **StructMemEval**：和我们架构最对味（账本/状态机），但 work-in-progress、case 级、无 leaderboard
- **LME-V2 / MemoryArena / MemGym**：方向对，成本以周计，等有对外数字再考虑
- **DMR**：full-context 94–98%，区分度为零，只适合当 smoke test