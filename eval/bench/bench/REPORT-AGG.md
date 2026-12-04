# 实验 1：跨轮聚合（schema 改造）——成功

> 2026-12-04 · conv-26 全 19 个 session · 同 186 题对照 · reader `deepseek-v4.1-flash` + 软拒答

---

## 1. 机制验证（先看这个）

| 指标 | 旧 prompt（mem0 风格） | **新 prompt（多来源）** |
|---|---:|---:|
| **多来源 observation 占比** | **1.6%** | **66.0%** |
| 条数/会话 | 12.7 | 8.4 |
| 平均长度 | 154 字符 | **231 字符** |
| 含绝对日期 | 25.7% | **45.9%** |

**判据是"多来源占比 ≥20%"，实测 66.0%，远超。**

来源数分布：1 源 54 条 / 2 源 57 条 / 3 源 33 条 / 4 源 9 条 / 5 源 5 条 / 6 源 1 条。

这验证了那个假设：**98.4% 单轮不是模型不会合并，是 schema 锁死的**
（官方 prompt 的自然语言写 "dialogs" 复数，但唯一的 few-shot 16 条全是单 id）。

---

## 2. 下游效果（同 186 题）

| 臂 | F1 | **非对抗** | 多跳 | 时序 | 开放域 | 单跳 |
|---|---:|---:|---|---|---|---|
| base（单轮来源） | 0.5483 | 0.4600 | 0.160 | 0.692 | 0.293 | 0.483 |
| **agg（多来源）** | **0.5994** | **0.5213** | 0.176 | **0.780** | 0.348 | 0.549 |
| Δ | **+0.0511** | **+0.0612** | +1.6 | **+8.8** | +5.5 | +6.6 |

**每一项都涨了，没有一项变差。**

非对抗 +6.1 是我们目前为止单次改动里第二大的（第一是会话扩展 +7.2）。

---

## 3. 为什么它有效

旧 observation 做的是**句内展开**：把一轮对话里的信息榨干（时间换算、指代消解）。
新 observation 多做了**跨轮聚合**：把多轮里关于同一主题的碎片合成一条，并引用所有来源。

例子（真实的聚合结果）：

```
[2 源] On 20 May 2023 Melanie ran a charity race for mental health,
       which she found rewarding...

[3 源] 把"pottery / camping / painting / swimming"合成一条爱好列表
```

这正好命中我们诊断出的那 66%——**"答案不在任何一条原文里，需要跨轮聚合"**。

而且条数反而更少（8.4 vs 12.7）：**聚合同时是压缩**，避免了"信息多反而稀释"的陷阱。

---

## 4. 与之前结论的关系

| 之前的结论 | 现在的位置 |
|---|---|
| observation 单元 +14.9 | 那是**句内展开**的收益 |
| **本次 +6.1** | 这是**跨轮聚合**的收益，叠加在它之上 |
| 会话扩展 +7.2 | 读侧补连续性；与写侧聚合成正交 |

三条加起来，非对抗从 0.37（对话轮基线）走到 0.52（conv-26 口径）。

---

## 5. 落地清单

1. **prompt**：加"多轮同主题必须合并并引用所有 id" + 2 个多来源 few-shot
2. **schema**：`evidence_dia` 存逗号分隔的多个 id（当前 TEXT 字段已可容纳）
3. **校验**：`len(dia_ids)==1` 打标 `single_source`，作为持续诊断指标
4. **评分**：多来源应加权（跨轮聚合本身是价值信号，与归并抬权同理）

---

## 6. 复现

```bash
cd memory/eval/bench/bench
VARIANT=agg SAMPLE=conv-26 CONC=3 OUT=obs-agg.json node gen-variant.mjs
LOOM_MODEL_DIR=<model> OBS=obs-agg.json node --experimental-sqlite obs-ab.mjs
CTX_CHARS=1500 MODE=soft TAG=agg node reader.mjs preds.obs-subset.json
PYTHONIOENCODING=utf-8 <python> score-official.py preds.int-agg.json preds.int-base.json
```

---

## 7. 下一步

四项实验里这是第一项，也是最便宜的一项。剩下三项：

| # | 实验 | 状态 |
|---|---|---|
| 2 | 实体-槽位 timeline rollup（替换索引） | 待做 |
| 3 | Contextual Retrieval 三臂（含等长安慰剂） | 待做 |
| 4 | derived 结论注入 | 待做（可与 2 合并） |