# LongMemEval 接入：oracle 档跑通（D1 完成）

> 2026-12-03 · 500 题 · reader `deepseek-v4.1-flash` · judge 同模型（**不可与公开榜直接比**）
> 数据：`longmemeval_oracle.json`（HF 镜像下载，2025-09 清洗版）

---

## 1. 结果（oracle 档 = 只给证据 session）

| 题型 | 正确率 |
|---|---:|
| single-session-user | **95.3%**（61/64） |
| single-session-assistant | **94.6%**（53/56） |
| **knowledge-update** | **87.5%**（63/72） |
| temporal-reasoning | 74.0%（94/127） |
| **abstention** | **70.0%**（21/30） |
| multi-session | 66.9%（81/121） |
| single-session-preference | **36.7%**（11/30） |
| **overall** | **76.8%** |
| 非拒答子集 | 77.2% |

---

## 2. 这组数回答了什么

**① reader 和 prompt 没问题。** oracle 76.8% 与公开的 GPT-4o oracle（约 82%）同档，
说明我们不是"读不懂"，后面的差距会来自检索与记忆结构。

**② 两个空洞现在有数了**（这是接 LongMemEval 的全部理由）：

- **知识更新 87.5%** —— 但注意官方口径"旧值同时出现也算对"，这个数**区分不了"覆盖"与"两个都留着"**。
  机制 C（非破坏性版本）到底有没有把旧值压下去，还得加严格口径再看。
- **拒答 70%** —— 30 题的分辨率约 ±14pp（0.60 与 0.80 统计上分不开）。
  只能说"有这个能力"，不能拿来排座次。

**③ 已知短板**

| 题型 | 现状 | 可能原因 |
|---|---|---|
| single-session-preference 36.7% | 最弱 | 问的是"我可能喜欢什么"，需要推断偏好而非查事实；我们的规则偏保守 |
| multi-session 66.9% | 次弱 | 需要跨 session 聚合同一属性，正是"块"该发挥的地方 |

---

## 3. 两个必须记下的装置坑

**① judge 的 `max_tokens` 被 reasoning 吃光**

第一次跑 judge 全是 0 分。查下来：

```
max_tokens: 10
→ 模型先产 reasoning_content（约 10 token）
→ content 返回空字符串
→ text.includes('yes') 恒为 false
```

修法：`max_tokens` 给到 400，content 为空时回落到 `reasoning_content`，
并取**最后一次**出现的 yes/no（避免推理里的 "answer yes if..." 被误判）。

**这是本项目第四次"reasoning 吃掉输出预算"**（前三次：观察抽取截断、reader 长答案）。

**② 下载：HuggingFace 直连不通，用 `hf-mirror.com`**

```
curl -L -o oracle.json https://hf-mirror.com/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_oracle.json
```

---

## 4. 下一步（D2）

| 事项 | 说明 |
|---|---|
| 跑 S 档 | 500 个 haystack 入库（每题 40–60 个 session），我们的记忆库 vs **同 reader 的 full-context 基线** |
| 严格 KU 口径 | 出现旧值即错，用来检验机制 C |
| 分桶口径 | 官方不按 `_abs` 分桶，我们已经自己切了 |

S 档的入库成本是 D2 的主要开销；如果太慢，先跑 MemoryAgentBench 的 LME(S*)（5 个 haystack 配 300 题）看检索逻辑对不对。

---

## 5. 复现

```bash
cd memory/eval/bench/bench/lme
node run-oracle.mjs                     # 500 题，约 55s
PREDS=preds.oracle-deepseek-v4.1-flash-full.json node judge.mjs
```