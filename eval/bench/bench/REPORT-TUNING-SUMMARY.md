# 实验台账（全部结果）

> 2026-12-03 汇总 · 所有跑过的对照实验、数字、条件、结论、产物文件
> **口径铁律**：跨条件不可比。每行都标了题数与 reader。

---

## 0. 怎么用这份台账

- 想引用某个数字 → 先看「条件」列，确认是同口径
- 想复跑 → 看「产物/脚本」列
- 想避免重复踩坑 → 看「结论」列里的负结果

四种最容易搞混的口径：

| 缩写 | 含义 |
|---|---|
| **全量** | LoCoMo 1986 题（个别实验剔除了证据损坏的 6 题 → 1980） |
| **单会话** | conv-26 的 199 题（CI 约 ±3.5pp，小差异不可信） |
| **抽样400** | 分层抽样 400 题（用于快速迭代） |
| **非对抗** | 剔除对抗类（cat5）后的加权 F1，防"拒答即得分" |

---

## 1. 最终可引用成绩

| 口径 | 管线 | F1 | 非对抗 F1 | 产物 |
|---|---|---:|---:|---|
| 全量 | 对话轮 + 三通道 + 严格拒答 | 0.3793 | 0.3098 | `fix2.C.reader-*.json` |
| 全量 | 对话轮 + 三通道 + **软拒答** | **0.4218** | **0.3705** | `fix2.C.reader-*-fullsoft.json` |
| 全量 1980 | **observation 单元** + 软拒答 | **0.5571** | **0.4498** | `preds.obs-multi.reader-*.json` |

**引用规则**：
- 「记忆层」= 0.3793（固定答题政策）
- 「产品层」= 0.4218（宽松政策）
- 「observation 层」= 0.5571（单元不同，且出自另一轮实验）

---

## 2. 检索层实验

| # | 实验 | 条件 | 结果 | 结论 | 产物 |
|---|---|---|---|---|---|
| R1 | 三通道 vs 单路 | 全量 | exact 0.206 / dense 0.402 / dense+exact 0.337 / 三路 0.492（R@5） | 弱通道直接相加会掉点，但 sparse 与 dense 互补 | `REPORT-RETRIEVAL-TUNING.md` |
| R2 | RRF k=60→10 | 单会话 199 | F1 0.3985→0.4409（**+4.24**），时序 +13.8 | 单会话有效 | 同上 |
| R3 | **RRF k 全量复核** | 全量 | F1 0.3846→0.3759（**−0.87**），时序 −8.2 | **未复现**，改口为"neutral on F1" | `REPORT-FULL-RUN.md` |
| R4 | 注入条数 5/10/20 | 单会话 | F1 0.4409 / 0.4144 / 0.4127 | **5 最优**，召回涨 F1 跌 | `REPORT-RETRIEVAL-TUNING.md` |
| R5 | 交叉编码器重排 | 单会话 | +0.77 F1，220ms/query，recall 不变 | **不采纳** | 同上 |
| R6 | 稀疏两层门槛 | 抽样 8 题 | 只留相对比例 → 误注入 1/8→6/8 | **必须绝对下限 + 相对比例** | 同上 |
| R7 | 中文 bigram vs trigram | 同库同体积 | trigram recall 0.50 / bigram 1.00 | **必须预切 bigram** | 同上 |
| R8 | **FTS 停用词修复** | 全量 | C: F1 0.3759→0.3793，R@5 0.557→0.592 | 召回 +3.5~5.3，F1 +0.3~1.3 | `REPORT-FULL-RUN.md` |
| R9 | 跨层并集（LoCoMo 事实） | 单会话 199 | F1 0.3703（基线 0.3824） | 并集不亏，开放域更高 | `REPORT-UNION.md` |
| R10 | 跨层并集（我们的事实） | 单会话 199 | F1 **0.4472**（+6.5），时序 0.061→0.527 | 并集有效，收益来自**带日期的事实** | `REPORT-UNION-2.md` |
| R11 | 层权重扫描 | 单会话 | 四组权重命中 0.613~0.623 | 权重不敏感 | `REPORT-UNION-2.md` |
| R12 | **实体通道 + 2-hop** | 1451 轮 / 74 多跳题 | base 0.378 / 全灌 30 条 **0.351** / cap3 0.378 / rare 0.378 / 2hop 0.351 | **负结果**，收窄后零效应 | `REPORT-MULTIHOP.md` |

---

## 3. 记忆单元实验（收益最大的一类）

| # | 实验 | 条件 | 结果 | 结论 | 产物 |
|---|---|---|---|---|---|
| U1 | observation（LoCoMo 官方 prompt） | 单会话 110 题 | +6.0 F1 | 机制可行 | `REPORT-OBSERVATION-VALIDATION.md` |
| U2 | observation 薄版（46 条/会话） | 653 题 | 总分 +2.9，**非对抗 −0.83** | **负结果**（被拒答虚高掩盖） | 同上 |
| U3 | observation 限 10 条/会话 | 197 题 | F1 0.2558 | 砍条数=丢信息 | `REPORT-OBSERVATION-PROMPT.md` |
| U4 | 官方 prompt 逐字实测密度 | conv-26 | **47.7 条/会话**（论文 9.3 是 max_tokens=500 截断） | 纠正前提 | 同上 |
| U5 | **mem0 风格厚观察** | 单会话 199 | F1 0.5539（对话轮 0.3496，+20.4） | **+20**，主要来自时序 | 同上 |
| U6 | **全量验证** | 全量 1980 | F1 0.5571 vs 0.3783（**+17.88**）；非对抗 **+14.87**，CI [+12.86,+16.88]，10/10 会话为正 | **缩水但复现** | `REPORT-OBS-FULL.md` |
| U7 | 日期口径 | 单会话 | 只在正文 0.061 / 只在 embed 0.045 / **两处都有 0.278** | 必须两处一致 | `REPORT-OBSERVATION-VALIDATION.md` |

---


## 3b. 成本维度：每千 token 得分（2026-12-04 起强制）

> 以前的台账只有"效果"，没有"成本"，导致 `+6.1` 和 `−20.6` 看起来一样重。
> 现在每项都要能回答：**这个改动花了多少上下文、值不值**。

| 臂 | 非对抗 F1 | 平均上下文（每題） | 每千 token 得分 | 相对成本 |
|---|---:|---:|---:|---:|
| grep k=5 | 0.3929 | **290 tok** | **1.35** | 0.07× |
| observation | 0.4488 | 376 tok | 1.19 | 0.09× |
| 对话轮基线 | 0.3705 | 452 tok | 0.82 | 0.11× |
| 双单元 3块+5事实 | 0.4959 | 1,495 tok | 0.33 | 0.37× |
| **会话扩展（当前产品）** | **0.5680** | **4,080 tok** | 0.14 | **1.00×** |
| full-context（天花板） | 0.6074 | ~24,576 tok | 0.025 | 6.0× |

**读法：**
- 要**绝对最高分** → 会话扩展：用 10.8 倍于 observation 的上下文换 +11.9pp
- 要**性价比** → grep k=5：290 tok 拿 0.39，效率第一
- **两个答案都对，取决于上下文预算** —— 以前算不出这条账，因为没量上下文

**计量工具**
- `usage.mjs`：耗时 + token + 上下文，落盘 `runs/<ts>-<name>.json`
- `measure-context.mjs`：只量 `context_texts`，不调模型，可给历史预测补算

**实测账单**：reader 197 题 = 17s / 113,614 tokens（每題 577 tok、上下文 376 tok）；
一次全量 LoCoMo 评测 ≈ 20 分钟 / 135 万 tokens。

---

## 4. 分层与展开实验

| # | 实验 | 条件 | 结果 | 结论 | 产物 |
|---|---|---|---|---|---|
| L1 | 整篇展开 vs 摊平 | 单会话 1200 token | 摊平 0.3824 / 整篇展开 **0.2733** / 锚点窗口 0.3405 | **整篇展开 −10.9** | `REPORT-PROGRESSIVE-EVAL.md` |
| L2 | 跨层并集 + 展开 | 单会话 | 并集+展开 0.2672 / 并集不展开 0.3703 | **展开有害** | `REPORT-UNION.md` |
| L3 | 大语料版本 | 190 文件 / 6000 块 | 作废 | **评测设计 bug**：dia_id 跨会话重复 | `REPORT-PROGRESSIVE-EVAL.md` |

---

## 5. 注入格式实验（负结果）

| # | 变体 | 全量 F1 | vs 基线 |
|---|---|---|---|
| F0 | 纯列表（基线） | **0.3710** | — |
| F1 | JSON 结构化 | 0.3671 | −0.4 |
| F2 | Chain-of-Note | 0.3655 | −0.6 |
| F3 | 顺序反转 | 0.3714 | +0.04 |

**全部噪声内。** 产物：`REPORT-FORMAT.md`

---

## 6. reader 与答题政策

| # | 组合 | 条件 | F1 | 结论 |
|---|---|---|---|---|
| P1 | flash + 严格拒答 | 全量 | 0.3793 | 基线 |
| P2 | **flash + 软拒答** | 全量 | **0.4218**（+4.25，时序 +15.7） | 政策比模型强度重要 |
| P3 | pro + 严格拒答 | 抽样400 | 0.3096 | **更强模型更差**：拒答率 74% |
| P4 | pro + 软拒答 | 抽样400 | 0.3732 | 仍不如 flash |

产物：`REPORT-READER.md`

---

## 7. 生命周期与治理实验

| # | 实验 | 结果 | 产物 |
|---|---|---|---|
| M1 | 遗忘（修复前） | 所有记忆一律 3τ，`hits` 不参与 → 热记忆与垃圾同刻被清 | `REPORT-LOCOMO.md` |
| M2 | 遗忘（修复后） | 冷 1τ / 热×3：垃圾 270 天从 100 条→0 条，热记忆 10 条全留 | 同上 |
| M3 | 分数缩放寿命 | `τ_eff = τ × (0.6+1.4×score)` | `MEMORY-MODEL.md` |
| M4 | 命中抬分 | `score += 0.02×(log2(2+h)-log2(1+h))`，上限 1.0 | 同上 |
| M5 | 归并抬权 | 相似 ≥0.88 归并，score +0.05 | 同上 |

---

## 8. 真机才暴露的 bug（都修了，都加了回归）

| # | bug | 根因 | 回归 |
|---|---|---|---|
| B1 | tool 报 "must declare output" | 宿主契约 | `tools-contract.test` |
| B2 | "value is not lossless JSON" | 返回 `{history: undefined}` | `json-safety.test` |
| B3 | score 被丢（第 1 次） | `tools.execute` 构造 input 时白名单 | `score.test` |
| B4 | score 被丢（第 2 次） | `write.normalizeInput` 的 TRANSIENT 白名单 | `score.test` |
| B5 | "value must be an object" | `memory_outline` 无参返回数组 | `tools-contract.test` |
| B6 | **捕获永不触发** | `ctx.llm` 未 inject，`ctx.get('llm')` 才行；异常被 try/catch 吞 | `capture.test` |
| B7 | 压缩写 8KB 原文且无分数 | digest 没走评分 | `integration-chain.test` |
| B8 | 观察不建实体（实体通道看不到捕获内容） | 只有 deps.remember 路径建 | `integration-chain.test` |
| B9 | 语义冲突：`'要'` 是 `'不要'` 子串 | 极性词表 | `polarity.test` |

---

## 9. 方法论教训（比数字值钱）

1. **验证脚本本身要被验证** —— 用 `run-locomo` 的 `ENTITY=1` 开关跑了两遍全量，结果与基线一字不差，我却当成"没效果"。实际是开关失效。**一次实验给出完全相同的数字，先怀疑装置。**
2. **prompt 技巧掉 10 分时，先怀疑抽取** —— CoN 掉到 0.27，根因是我的 `extract()` 取到的是笔记而不是答案。
3. **单会话结论不可外推** —— k=10 单会话 +4.24、全量 −0.87。
4. **召回转 F1 会有大量损耗** —— 四次实验召回涨 3~5pp，F1 只动 0.3~1.3。
5. **厂商自评分数不可信** —— MemoryAgentBench 里 MemGPT 28.3 / Zep 有排名矛盾。

---

## 10. 全部产物索引

| 类型 | 文件 |
|---|---|
| 汇总报告 | `REPORT-TUNING-SUMMARY.md`（本文件）、`../design/TUNING-REPORT.md`、`../design/CURRENT.md` |
| 实验报告 | `REPORT-{FORMAT,FULL-RUN,LOCOMO,MULTIHOP,OBS-FULL,OBSERVATION-PROMPT,OBSERVATION-VALIDATION,OFFICIAL-SCORE,PROGRESSIVE-EVAL,READER,READER-E2E,RETRIEVAL-TUNING,UNION,UNION-2}.md` |
| 预测/分数 JSON | `preds.*.json`、`official-scores.json`、`nonadv-scores.json`、`by-sample.json` |
| 生成脚本 | `gen-variant.mjs`、`gen-observations.mjs`、`eval-progressive*.mjs`、`eval-union.mjs`、`eval-entity.mjs`、`entity-ab.mjs`、`format-ab.mjs`、`reader.mjs`、`score-official.py`、`bootstrap.py` |
| 守卫 | `eval-guard.mjs`（评测库只能落临时目录，禁止写真实库） |