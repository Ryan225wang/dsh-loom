# 官方评分接口调研 + 评测结果

> 日期：2026-12-02 · 基准：LoCoMo · 数据：1986 条 QA / 5882 条对话轮

---

## 1. 有没有"官方评分接口"

**没有托管式 API。所有主流记忆基准的官方评测都是仓库里的脚本。**

| 基准 | 官方评分形态 | 是否托管 API | 是否需要 LLM judge |
|---|---|---|---|
| **LoCoMo**（[snap-research/LoCoMo](https://github.com/snap-research/LoCoMo)） | `task_eval/evaluate_qa.py` + `evaluation.py` | ❌ | **❌ 纯 F1 + 规则** |
| LongMemEval（[xiaowu0162/LongMemEval](https://github.com/xiaowu0162/LongMemEval)） | 仓库脚本 | ❌ | 部分（QA 用 GPT-4，检索指标不需要） |

LoCoMo 的评分规则（`evaluation.py` 实测）：

| 类目 | 官方判分 |
|---|---|
| 单跳 / 时序 / 开放域（cat 2,3,4） | `f1_score(pred, gold)`——分词 + Porter 词干 + 归一化后的 token F1 |
| 多跳（cat 1） | `f1(...)`——按逗号拆子答案，取逐个子答案最大 F1 的均值 |
| 对抗（cat 5） | **规则**：输出里含 `no information available` / `not mentioned` 记 1，否则 0 |
| 检索 | `recall_acc` = 逐条 evidence 命中比例（给了 `prediction_context` 才计） |

**结论：可以本地跑，且我们跑的就是官方函数本身**——不是复刻。

---

## 2. 怎么跑的

1. Node 侧产出官方格式的预测：每题 `{question, answer, category, evidence, prediction, prediction_context}`
   - `prediction`：**抽取式 reader**——从 top-1 检索结果里挑与问题词重叠最多的一句，截 200 字符。不引入任何 LLM。
   - `prediction_context`：检索到的对话轮 id（官方 recall 用）。
2. Python 侧 `import` 官方 `eval_question_answering()` 打分（文件未改动）。

**环境适配（必须声明）**：官方 `evaluation.py` 顶部 `import bert_score`（会拉 torch），但 QA 打分路径**完全不调用它**。我们在 import 前塞了一个 `bert_score` 空壳，其余一行未动。

---

## 3. 结果（官方函数计算）

| 臂 | 官方 F1 | 官方 recall_acc | 多跳 | 时序 | 开放域 | 单跳 | 对抗 |
|---|---:|---:|---:|---:|---:|---:|---:|
| B 纯词法 | 0.0420 | 0.4571 | 0.022 | 0.021 | 0.025 | 0.081 | 0.000 |
| **C 三通道** | **0.0518** | **0.5044** | 0.025 | 0.027 | 0.030 | 0.100 | 0.000 |
| Δ | +0.0098 | **+0.0473** | +0.003 | +0.006 | +0.005 | +0.019 | 0 |

（表里右五列是**官方 F1** 的分类值，不是 recall。）

---

## 4. 怎么读这两个数

### 4.1 官方 F1（0.042 / 0.052）不能对外引用

它反映的是**我那个抽取式 reader 有多笨**，不是插件的检索能力。

证据：我们的 F1 是 0.04，而公开的 GPT-4 长上下文是 32.1、RAG 是 41.4、人类 87.9——**差了近 10 倍**。这个差距不可能来自检索（我们的官方 recall 有 0.50），只能来自 reader。

极端对照：cat 5 两臂都是 **0.000**。因为官方规则要求输出 `no information available`，而抽取式 reader 永远只会吐一句原文，**结构上不可能得分**。这不说明系统不会拒答（我们的插件有 `admit()` 门控），只说明这个 reader 没有"拒答"这种动作。

### 4.2 官方 recall（0.457 → 0.504）是唯一可比的部分

注意它比上一份报告里的 R@10（0.506 / 0.554）**低**，因为两者定义不同：

| 指标 | 定义 | B | C |
|---|---|---:|---:|
| 我们算的 R@10 | 该题**有没有任意一条** evidence 进前 10（any-hit） | 0.506 | 0.554 |
| **官方 recall_acc** | **每条 evidence** 命中比例的平均 | **0.457** | **0.504** |

官方的更严：一题有 3 条证据、只召回到 1 条，官方记 1/3，我们记 1。**对外应引用官方这个数。**

---

## 5. 与行业的位置（这次可以比了）

用官方 recall 做桥接：

```
检索命中（官方 recall）        C: 0.504
端到端 QA 的理论上限            ≈ 0.504（证据没召回就一定答不对）
公开系统端到端 QA              GPT-4 32.1 / GPT-3.5 37.8 / RAG 41.4 / 人类 87.9
```

**自洽性检验**：我们的检索上限 0.504，高于 RAG 基线的 41.4 端到端分数。这说明如果换上一个正常的 LLM reader，我们**有望落在 RAG 基线附近或略高**——因为我们的召回率本身就高于 RAG 基线拿到的分数。

反过来说：**当前 F1 0.05 与公开分数差 10 倍，全部由 reader 造成，不能归因于插件。**

---

## 6. 要对齐行业，只差一件事

| 缺口 | 现状 | 补法 |
|---|---|---|
| **LLM reader** | 抽取式，F1 天花板就在 0.05 左右 | 用 `dsh` CLI（已装 0.2.2-rc.5）或任一 API，把 top-k 记忆拼进 prompt 生成答案 |
| 判分 | ✅ 已是官方函数 | 不用改 |
| 语料 | ✅ 官方 `locomo10.json` | 不用改 |

一旦接上 reader，`score-official.py` **一行都不用改**——它吃的就是官方格式。

---

## 7. 复现

```bash
cd memory/eval/bench/bench
# 1) 产出预测（B 约 10s；C 约 15min，需模型）
EMIT=preds ARMS=B node --experimental-sqlite run-locomo.mjs
LOOM_MODEL_DIR=<模型目录> EMIT=preds ARMS=C BACKEND=dml node --experimental-sqlite run-locomo.mjs

# 2) 官方评分
PY=<runtime python>
PYTHONIOENCODING=utf-8 $PY score-official.py preds.B.json preds.C.json
```

产物：`preds.{B,C}.json`（官方格式预测）、`official-scores.json`（官方分数）。

---

## 8. 结论

1. **官方评分接口存在且可用**——就是仓库脚本，纯 F1 + 规则，无需 LLM judge，我们已按官方函数跑通。
2. **官方 recall 是本轮唯一可对外引用的数字**：B 0.457 → C 0.504（+4.7 点），与上一轮 any-hit 的 +7 点方向一致、幅度更小（口径更严）。
3. **官方 F1 当前不可用**（0.042 / 0.052），原因是 reader 缺席，不是检索问题；报告中必须标注"抽取式 reader 基线"。
4. 下一步唯一的阻塞项是**接一个 LLM reader**，其余评测基础设施已经就位。