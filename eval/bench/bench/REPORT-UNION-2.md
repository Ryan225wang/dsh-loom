# 跨层并集（二）：换成我们自己的事实层后反超

> 日期：2026-12-03 · conv-26 / 199 题 / 统一 1200 token 预算
> 结论：**并集 + 我们自己的 observation 层 = F1 0.4472，比摊平基线高 6.5 分，几乎全部来自时序类。**

---

## 1. 结果

| 臂 | 事实层来源 | 层权重 | F1 | 时序 | 单跳 | 开放域 | 证据命中 | tokens |
|---|---|---|---:|---:|---|---|---:|---:|
| **A 摊平** | — | — | 0.3824 | 0.061 | 0.333 | 0.331 | **0.739** | 1013 |
| D 并集 | LoCoMo 自带（184 条，短） | fact 1.2 | 0.3703 | 0.039 | 0.334 | 0.354 | 0.613 | 988 |
| D 并集 | LoCoMo 自带 | fact 0.8 | — | — | — | — | 0.623 | 1015 |
| **D 并集** | **我们自己抽的（243 条，163 字，带日期）** | **fact 1.0** | **0.4472** | **0.527** | 0.306 | 0.327 | 0.487 | 1024 |

**+6.5 分，时序从 0.061 跳到 0.527。**

---

## 2. 为什么是时序

抽查上下文（4747 条里 12% 带绝对日期）：

```
问题：When did Caroline go to the LGBTQ support group?
gold：7 May 2023

上下文：
  · Melanie said, "Thanks, Caroline! I really appreciate your help..."   ← chunk，没有日期
  · On 7 May 2023, Caroline attended an LGBTQ support group and found the experience powerful.  ← fact，直接可答
```

- **chunk 是原始对话轮**，说"yesterday"、"last week"，没有绝对日期 → 时序题答不出（0.061）
- **fact 是我们用 mem0 风格抽的 observation**，prompt 里要求"把相对时间转成绝对日期" → 直接可答（0.527）

这也解释了为什么"证据命中率"反而下降了（0.739 → 0.487）却仍然更准：
**命中率是按 dia_id 逐条对齐算的，而事实层是改写过的、天然对不上原文 id。**
（LoCoMo 论文里也是同一个现象：observation 的 recall 最低但 F1 最高。）

---

## 3. 层权重扫了一遍，几乎没差别

| 权重 | 证据命中 |
|---|---:|
| fact 1.2 | 0.613 |
| fact 0.8 / summary 0.4 | 0.623 |
| chunk 1.2 / fact 0.6 | 0.623 |
| fact 1.0 / summary 0.2 | 0.623 |

在 1200 token 预算下，权重的边际影响很小——**真正起作用的是"事实层里有没有绝对日期"**，不是排序微调。

---

## 4. 与上一轮结论的关系（不矛盾）

上一轮说"并集 + **自动展开** = 负收益（−10.3）"，这一轮说"并集 + **不展开** = 正收益（+6.5）"。

两句话合起来才是完整结论：

```
并集有用（提供不同粒度，尤其带日期的事实）
展开有害（把高密度的短条目换回低密度的窗口）
```

**所以设计定稿：并集进候选，注入条目本身，展开只由 agent 主动发起。**

---

## 5. 复现

```bash
cd memory/eval/bench/bench
LOOM_MODEL_DIR=<model> SAMPLE=conv-26 BUDGET=1200 ARM=D \
  FACTS_SRC=ours OBS=obs-mem0.json WEIGHTS="chunk:1.0,fact:1.0,summary:0.4" \
  node --experimental-sqlite eval-union.mjs
CONC=10 node reader.mjs preds.union-D.json
PYTHONIOENCODING=utf-8 <python> score-official.py preds.prog-A.reader-*.json preds.union-D.reader-*.json
```

（注意：`FACTS_SRC=ours` 时事实层条目更长，所以证据命中率会下降但 F1 上升——这正是"命中率不是目标"的又一个例证。）