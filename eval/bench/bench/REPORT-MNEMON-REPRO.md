# 复现 Mnemon 论文数字（零 API key）

> 2026-12-05 · 目标：验证 arXiv 2609.36059 的全部数字是否真能由 run 记录复现
> 来源：`github.com/Grivn/mnemon-memory-agent`（研究快照）· 产品：`omdsh-dev/dsh-mnemon` v0.5.60

---

## 一、结论：**复现成功，数字完全对上**

按仓库 README 的四步做，不需要任何 API key：

```bash
python3 tools/restore_runs.py                                  # 展开 1405 个文件 → runs-expanded/
# 放入两个数据集
#   runs-expanded/benchmarks/locomo10.json
#   runs-expanded/benchmarks/longmemeval_s_cleaned.json
MNEMON_RUNS=$PWD/runs-expanded python3 docs/paper/scripts/collect.py
```

输出（原样摘录）：

```
locomo gpt-4.1-mini 1540  final: 91.7 / 91.4 / 成本 0.003274
locomo deepseek    1534  final: 92.2 /        成本 0.002372
lme    gpt-4.1-mini  500  final: 83.8 / 85.4 / 成本 0.003328
lme    deepseek      500  final: 94.4 /        成本 0.002528
```

**与论文和 README 声称的数字逐位一致。**

---

## 二、复现过程中的三个坑（Windows 上）

| 坑 | 现象 | 解法 |
|---|---|---|
| 路径风格 | `MNEMON_RUNS` 传 MSYS 路径 `/c/...` → Python 找不到文件 | 用 `cygpath -w` 转成 `C:\...` |
| 编码 | `UnicodeDecodeError: 'gbk' codec ...` | `PYTHONUTF8=1`（脚本里 `open()` 没写 encoding） |
| 大文件 | LME 数据 277MB，必须放同目录同文件名 | 直接用我们自己的 `lme/s.json` 改名即可 |

---

## 三、这次复现顺便校正了两件重要的事

### ① 他们的 LoCoMo 分母是 **1540**，不是 1986

输出里 `locomo ... 1540` —— 与我们的**非对抗子集**（1986 − 446 对抗 = 1540）完全一致。

**所以我们两家的 LoCoMo 分母相同**，差别只在指标。

### ② 指标不同：他们是 LLM 判分准确率，我们是官方 F1

| | Mnemon | 我们 |
|---|---|---|
| LoCoMo | **91.7%（gpt-4.1-mini）/ 92.2%（DeepSeek）** | **0.5603 官方 F1（非对抗）** |
| LongMemEval-S | **83.8% / 94.4%** | **65.25%** |
| 上下文/题 | 约 3.8k tok | 4,080 tok |

**分母相同、上下文相近，但一个是判分准确率、一个是官方 F1，不能直接比。**
这正是我们台账里那条纪律（"口径不同不可并列"）的又一次印证。

### ③ 他们用的 DeepSeek 就是 `DeepSeek-V4.1-Flash`

和我们跑评测用的是同一档模型。所以**模型不是差距来源**，方法才是。

---

## 四、他们的 run 记录里都有什么（可用于后续公平对比）

```
runs/                    1,405 个文件（88MB 压缩 / 320MB 展开）
├── bench-full-20260924/         LoCoMo 标签修订（locomo-refined.json）
├── jevmem-locomo-20260928/      写入时建图对照（construction + blind 评分）
└── phase03-20260925/            主实验：full / heldout / steps / sys1
```

`phase03/steps/` 里每个 case 一个目录（含 `replica/natural/consolidation-*.json`），
**逐题可再生**；`jevmem-locomo-20260928/blind/grades-*.jsonl` 是盲评结果。

**这意味着：如果要和他们做真正可比的对照，可以从这些逐题记录里取答案文本，
用我们的官方 F1 脚本重打一遍。** 这比重新跑一遍便宜得多。

---

## 五、与他们论文最相关的一条对照（对我们冲击最大）

论文 README 原文：

> **Raw records beat a write-time graph built by the same model.** Under one protocol,
> Jev-Mem, which uses Jev to organize memory into a graph as turns are written,
> scores **84.4%** on LoCoMo against Mnemon's **91.7%** (7.3 points).

即：**同一个模型下，"写入时建图"比"保留原始记录 + 读时快速判定"低 7.3 分。**

这和我们今天的总结报告（"上限在写入侧，必须提前生成答案"）**结论相反**。

两者可能都对，因为前提不同：

| | 我们的实验 | Mnemon |
|---|---|---|
| 选择机制 | top-k 向量/词法检索 | Jev 逐条判定（AUC 0.942）+ 显式预算 |
| 上下文 | 0.4k ~ 4k tok | 3.8k tok |
| 写入侧改动 | observation / 跨轮聚合（+14.9 / +6.1） | 不建图（对照组） |
| 结论 | 写入要提前"生成答案" | 写入不要做决策，读时判得更准 |

**它证明的不是"写入侧不重要"，而是"选择足够准时，不必在写入时牺牲信息"。**

---

## 六、可复现的最小步骤（我这边的实际命令）

```bash
# 1. 拿仓库（96MB）
curl -sL -o repo.tar.gz https://codeload.github.com/Grivn/mnemon-memory-agent/tar.gz/refs/heads/master
tar -xzf repo.tar.gz && cd mnemon-memory-agent-master

# 2. 展开记录
python tools/restore_runs.py          # → runs-expanded/（1405 文件）

# 3. 放数据集（同目录同文件名）
cp <我们的>/data/locomo10.json              runs-expanded/benchmarks/
cp <我们的>/lme/s.json                      runs-expanded/benchmarks/longmemeval_s_cleaned.json

# 4. 收集（Windows 注意路径与编码）
MNEMON_RUNS="$(cygpath -w "$PWD")\runs-expanded" PYTHONUTF8=1 python docs/paper/scripts/collect.py
```

产物：`docs/paper/data/results.json`（论文全部表格的来源）。

---

## 七、我的判断

1. **数字是真的**：全部可由记录复现，没有隐藏开关。
2. **对照是严谨的**：`jev-mem vs mnemon` 用的是同模型同协议，这是他们最硬的一条。
3. **我们该认真对待**：如果 Jev 级别的判定能被我们复刻（哪怕用一个便宜模型 + 严格规则），
   那我们"写入时重压缩"的策略可能该退回到"保留原文 + 更好的选择"。
4. **但先别推翻自己**：我们的 +14.9 是在**选择很弱**的前提下测的；要验证这条，
   正确做法是**在同样的选择强度下比较"原文 vs 聚合单元"**——我们还没做过这个对照。