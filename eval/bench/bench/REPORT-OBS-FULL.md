# observation 层全量复测（LoCoMo 1986 题）

> 日期：2026-12-03 · 数据集 `data/locomo10.json`（10 会话 / 272 session / 1986 QA）
> 抽取模型：`deepseek-v4.1-flash`，mem0 风格 prompt（`gen-variant.mjs` 的 `VARIANT=mem0`，temperature=0）
> reader：`deepseek-v4.1-flash`（`reader.mjs` 默认 prompt，top-5，max_tokens=256，temperature=0）
> 判分：LoCoMo 官方 `official/evaluation.py::eval_question_answering`（metric=f1）+ 非对抗子集
> 结论：**observation 单元在全量上复现为正收益，但 +20.1 缩水到 +14.87（非对抗口径）。不是反向。**

---

## 0. TL;DR

| 指标（1980 题，reader 与判分均同上） | 对话轮单元 | **observation 单元** | Δ |
|---|---:|---:|---:|
| 官方 F1（含对抗 5 类） | 0.3783 | **0.5571** | **+17.88** |
| 官方 recall（两臂都是前 5 条口径） | 0.4668 | 0.4801 | +1.33 |
| **非对抗 4 类加权 F1（1534 题）** | 0.3011 | **0.4498** | **+14.87** |

- 非对抗 Δ 的配对 bootstrap 95% CI：**[+12.86, +16.88]**（n=1534，5000 次重采样）。
- **10 个会话每一个都是正收益**（非对抗 Δ 从 conv-50 的 +8.88 到 conv-26 的 +19.12）。
- conv-26 单会话的 +20.1/186 题 **能复现**（本次重跑该子集：非对抗 Δ +19.81）；扩到全量后**缩水约 5 分**，但没有任何一个会话反向。
- 旧记忆里"observation 层是负结果（653 题 −0.83）"说的是**另一个变体**（compact 薄观察，51 字/条）。本次 mem0 厚观察（154 字/条）在同一套判分下是明确正收益。两者不矛盾，不能互相引用。

---

## 1. 实际评测题数（不是 1986）

| 项 | 数 | 说明 |
|---|---:|---|
| 数据集 QA 总数 | 1986 | `data/locomo10.json` |
| **实际评测** | **1980** | 99.7% |
| 非对抗（cat1-4） | 1534 | 多跳 281 / 时序 321 / 开放域 92 / 单跳 840 |
| 对抗（cat5） | 446 | 全部保留 |

被排除的 6 题（逐条可查；筛选条件即 `obs-ab-multi.mjs` 里的 `evidence` 非空 + 所有证据 id 的 session 都已抽取）：

- 4 题 cat3：`evidence` 为空（conv-26 ×2、conv-50 ×2）。官方判分对空 evidence 的 recall 恒为 1、F1 无对应证据，纳入会污染分母。
- 2 题 evidence 格式损坏：`["D1:18","D","D1:20"]`（conv-42 cat4）、`[..., "D:11:26", ...]`（conv-43 cat1）。`D` / `D:11:26` 无法归属到任何 session，按"证据不在已抽取 session 内"剔除。

> 另：1980 条预测里存在 **12 条重复 question 文本**（同一会话内两题问句完全一样），是数据集本身的性质，官方判分按条计算，未做去重。

### 抽取覆盖率（分母 272）

| 阶段 | 成功 session | 覆盖率 | facts |
|---|---:|---:|---:|
| 首轮 | 264 / 272 | 97.1% | 3133 |
| 第 2 次补跑 | 270 / 272 | 99.3% | 3255 |
| **第 3 次补跑（最终）** | **272 / 272** | **100%** | **3285** |

- 3285 条 observation，**12.1 条/session**，平均 **154 字/条**（旧 compact 变体是 46 条/会话、51 字/条）。
- 如果**不补跑**，8 个失败 session 会让 **100 题（5.0%）** 因"证据落在未抽取 session"被剔除（conv-50 29 题、conv-43 22 题、conv-42 16 题、conv-44 16 题、conv-48 15 题、conv-41 2 题）。所以补跑不是可选项。

---

## 2. 总体对照表（官方判分，1980 题）

| 臂 | 官方 F1 | 官方 recall | 多跳 281 | 时序 321 | 开放域 92 | 单跳 840 | 对抗 446 |
|---|---:|---:|---:|---:|---:|---:|---:|
| 对话轮单元 | 0.3783 | 0.4668 | 0.1265 | 0.2509 | 0.1240 | 0.3982 | 0.6435 |
| **observation 单元** | **0.5571** | **0.4801** | **0.2042** | **0.5462** | 0.1229 | **0.5310** | **0.9260** |
| Δ | **+17.88** | +1.33 | +7.77 | **+29.53** | −0.11 | +13.28 | +28.25 |

口径说明（避免混用）：

- 官方 recall 是"逐 evidence 命中比例"，不是 any-hit。两臂的 `prediction_context` 都截到 **前 5 条**，所以这一列是 **recall@5 同口径**。对话轮若按 top-10 算官方 recall 是 0.5567（`full.C` 原文件），**不可与 obs 的 5 条口径直接比**。
- 检索层（any-hit@5，与官方 recall 不同指标）：对话轮 **0.5152**（1020/1980），observation **0.5318**（1053/1980）。
- **对抗类 0.9260 是"拒答率"得分，不是知识**：obs 臂在 cat5 的拒答率 92.6%（对话轮 64.3%）。所以 0.5571 这个总分**不能**当成"知识水平"对外引用；对外请标口径。

### 分会话（官方 F1 / 非对抗 F1）

| sample | 总QA | 评测QA | dlg F1 | obs F1 | ΔF1 | dlg 非对抗 | obs 非对抗 | Δ非对抗 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| conv-26 | 199 | 197 | 0.3486 | 0.5450 | +19.63 | 0.2579 | 0.4491 | +19.12 |
| conv-30 | 105 | 105 | 0.3897 | 0.5362 | +14.65 | 0.3324 | 0.4358 | +10.35 |
| conv-41 | 193 | 193 | 0.3898 | 0.5670 | +17.72 | 0.3041 | 0.4633 | +15.92 |
| conv-42 | 260 | 259 | 0.3761 | 0.5318 | +15.56 | 0.2799 | 0.4027 | +12.28 |
| conv-43 | 242 | 241 | 0.3768 | 0.5501 | +17.32 | 0.3153 | 0.4326 | +11.72 |
| conv-44 | 158 | 158 | 0.3697 | 0.5801 | +21.04 | 0.3285 | 0.4769 | +14.84 |
| conv-47 | 190 | 190 | 0.3619 | 0.5874 | +22.55 | 0.3117 | 0.4974 | +18.57 |
| conv-48 | 239 | 239 | 0.3781 | 0.5812 | +20.31 | 0.3056 | 0.4759 | +17.04 |
| conv-49 | 196 | 196 | 0.3545 | 0.5598 | +20.53 | 0.2659 | 0.4534 | +18.75 |
| conv-50 | 204 | 202 | 0.4400 | 0.5333 | +9.33 | 0.3326 | 0.4213 | +8.88 |
| **合计** | **1986** | **1980** | **0.3783** | **0.5571** | **+17.88** | **0.3011** | **0.4498** | **+14.87** |

（分会话的 obs 非对抗是按样本各自 cat1-4 均值；合计行是全部 1534 题的均值，不是 10 个样本均值的平均。）

---

## 3. 非对抗子集（唯一能防"拒答虚高"的指标）

cat5 的官方规则是"输出 no information available 就得 1 分"，所以它只会抬高总分。剔掉 cat5 后：

| | 非对抗 F1 | n |
|---|---:|---:|
| 对话轮单元 | 0.3011 | 1534 |
| **observation 单元** | **0.4498** | 1534 |
| **Δ** | **+14.87** | |

- 配对 bootstrap（逐题配对，5000 次重采样）95% CI：**[+12.86, +16.88]**。
- 按类目加权复算（这才是"加权"的显式形式）：
  `(0.2042×281 + 0.5462×321 + 0.1229×92 + 0.5310×840) / 1534 = 0.4498`；
  对话轮同式 = 0.3012（与 0.3011 差 0.0001，来自类目均值的四舍五入）。
- 总 Δ +17.88 比非对抗 Δ +14.87 **虚高 3.01 分**——全部来自对抗类（obs 92.6% 拒答 vs dlg 64.3%）。

### 为什么涨在 F1 而不在 recall

两臂的检索命中几乎一样（any-hit@5 0.5152 → 0.5318，+1.7pp；官方 recall@5 0.4668 → 0.4801，+1.3pp），但 F1 差 +14.9（非对抗）。

推断（**未验证**）：observation 一条 154 字、自带上下文与日期，答一道题需要的信息在一条里就齐了；对话轮一条只是一句话，同样 top-5 里信息量差一个量级。另外官方 recall 按"citation 是否命中 gold dialog id"算，而 observation 的 citation 可能指向相邻轮（答案写在 observation 文本里、但 dia id 不是 gold），因此 recall **系统性低估** observation 的可用性。这条只是解释，没有做归因实验（例如"把 obs 的 citation 全换成 gold 的邻居"）。

类目结构与 conv-26 一致：**时序 +29.53、单跳 +13.28、多跳 +7.77，开放域 −0.11（92 题，没变化）**。mem0 prompt 里"把相对时间换算成绝对日期"那条规则，看起来是时序收益的主要来源（未验证）。

---

## 4. 与 conv-26 单会话 +20.1 的对比：**复现，但缩水，未反向**

三个层次分开说，不混：

| 口径 | n | dlg 非对抗 | obs 非对抗 | Δ非对抗 | Δ总 F1 |
|---|---:|---:|---:|---:|---:|
| ① 历史结果（2026-12-02，conv-26 单会话） | 139 | 0.2446 | 0.4461 | **+20.14** | +20.43 |
| ② 本次复现，同一批 186 题 + 旧 `obs-mem0.json` | 139 | 0.2582 | 0.4563 | **+19.81** | +21.25 |
| ③ 本次全量跑里的 conv-26 子集（197 题，新抽取 19 session） | 150 | — | — | **+19.12** | +19.63 |
| ④ 本次全量 10 会话 | 1534 | 0.3011 | 0.4498 | **+14.87** | +17.88 |

- ②→①：非对抗差 −0.33（139 题，噪声级），旧 artifact 与整条链路**可复现**；差异来自我本轮 reader 重跑与官方判分的正常波动（同一份输入重跑 reader，F1 会漂 ±0.2~0.3，见 §5）。
- ③：conv-26 换成"重新抽取 19 个 session、197 题"后仍是 +19.12，与历史 +20.1 在误差内。
- ④：全量非对抗 +14.87，比 conv-26 的 +19.1 **缩水 4.3~5.3 分**。缩水来源是会话间差异：最好的 conv-26 +19.12，最差的 conv-50 +8.88；10 个样本里 4 个 Δ 在 +15 以上、3 个在 +11~+13、1 个 +8.9。

**判断：conv-26 的 +20 是真实的局部效应，但不是全量的期望值。全量期望约 +15（非对抗口径），而且方向在 10/10 个会话上一致。** 这与 k=10 那次"单会话 +4.24、全量 −0.87"的性质不同：那次是符号翻转，这次只是幅度缩水。

---

## 5. 稳健性检查（都做过，不是空口）

1. **基线没有被我做弱**：用本轮之前产出的原始 `full.C.reader-deepseek-v4.1-flash.json`（未经我改动）在同一 1980 题上判分 = F1 **0.3758**、非对抗 **0.3032**。我重跑 reader 的基线是 0.3783 / 0.3011。用原始基线算，非对抗 Δ = 0.4498 − 0.3032 = **+14.66**，结论不变。公开的全量 1986 题基线 F1 0.3759 也一致。
2. **配对 bootstrap**：全部 1980 题 Δ +17.88 [+15.96, +19.81]；非对抗 +14.87 [+12.86, +16.88]；conv-26 +19.63 [+13.08, +26.14]（197 题，CI 宽是样本小）。
3. **批量编码不影响结果**：obs-ab-multi 为了速度把问题按 32 条批量编码（逐条 ~4s，全量单条要 2 小时）。`check-embed-batch.mjs` 实测单条 vs 批量：dense 最大绝对差 **0**，sparse 完全一致。
4. **refusal 率对比**（防止"obs 只是更会拒答"）：
   - 总体拒答率：对话轮 51.3% → observation **41.2%**（obs 更少拒答）
   - 非对抗各类拒答率：多跳 63.0%→39.1%，时序 50.8%→26.5%，单跳 40.0%→18.8%，开放域 56.5%→53.3%
   - 对抗类：64.3%→**92.6%**（这里才是拒答变多，且只影响 cat5）

   也就是说：**obs 在真正需要答的题上答得更多，在对抗题上更会拒答**——两个方向都对，但后者会把总分抬高，必须用非对抗口径看。

---

## 6. 与旧"负结果"的关系（重要，避免误引用）

记忆里"observation 层是负结果：653 题总分 +2.9、非对抗 −0.83"这次也复现了，但它用的是**另一个 observation 变体**：

| 变体 | 条/会话 | 字/条 | 653 题总 F1 | 非对抗 F1 |
|---|---:|---:|---:|---:|
| compact（`obs-multi.json`，97 session / 4488 条 / 51 字） | 46.3 | 51 | 0.3875 | 0.2551 |
| 同批对话轮 | — | — | 0.3585 | 0.2633 |
| **Δ（compact）** | | | **+2.90** | **−0.82** |
| **mem0（本次全量，1980 题）** | 12.1 | 154 | 0.5571 | 0.4498 |
| 同批对话轮 | — | — | 0.3783 | 0.3011 |
| **Δ（mem0）** | | | **+17.88** | **+14.87** |

结论：**"observation 层无效"这个结论只对薄观察（compact/cap10）成立；mem0 风格的厚观察（每条 154 字、自包含）在全量上是 +14.9 的真收益。** 两条结论的差别是"每条 observation 承载多少信息"，不是"有没有 observation 层"。

> 口径提醒：653 题那组的对话轮基线来自旧 `preds.C.json`（k=60 时代），那一组没有用本轮 `full.C` 基线重跑；所以 §6 的两行只用于说明"变体差异"，不要与 §2 的 1980 题对照表混用。

---

## 7. 失败 session 与原因

- **首轮 8/272 失败（2.9%）**：conv-41/session_20、conv-42/session_27、conv-43/session_27、conv-44/session_14、conv-44/session_26、conv-48/session_29、conv-50/session_21、conv-50/session_28。
  - 3 个 `parse-failed`（返回内容不是合法 JSON）
  - 5 个 `http-failed`（网关异常/超时）
- **全部通过重试恢复**（第 2 次救回 6 个，第 3 次救回 2 个），最终 272/272。
- 失败样本的原始输出头尾已存档在 `obs-mem0-full.json.failed-raw.jsonl`。其中 conv-48/session_29 的那次返回**在 token 中间被切断**（558 字符处，`"on Sunday 10 September 202"`），说明至少部分失败是**响应被截断**。
- 可能原因（**未验证**）：`max_tokens=8192` 与 reasoning tokens 共享预算；长会话（>5000 字符）更容易撞上。已通过"失败重试 + 加大超时"规避，没有改 prompt/max_tokens（保持与 conv-26 实验同参数）。
- 另一类风险已处理：网关偶发**不返回的挂起连接**会把 worker 永久卡死（首轮曾出现）。`gen-variant.mjs` 现在给每次请求加 `AbortSignal.timeout(120s)` + 3~4 次重试 + 每 10 个 session 落盘续跑。

---

## 8. 局限与不确定

- **单次运行**：reader temperature=0，但同一输入重跑仍有 ±0.2~0.3 的 F1 漂移（实测 0.3758 vs 0.3783）。非对抗 Δ +14.87 远大于该噪声。
- **抽取与 reader 用同一个模型**（deepseek-v4.1-flash）。observation 是"模型读完整会话后写摘要、再由模型读摘要"，存在自我一致性偏好（未验证其量级）。换 reader 模型后 Δ 是否保持，本次没测。
- **成本不对称**：obs 臂多花 272 次抽取调用（3285 条 observation）；对话轮臂没有这部分成本。LoCoMo 论文的 observation 臂也是这个设置（人写 observation），所以对比本身是公平的，但"单位成本下的收益"没有算——如果要算，得把抽取 token 成本摊进去。
- **官方 recall 口径**：obs 的 `prediction_context` 是"5 条 observation 引用的 dialog id"，不是"5 个 dialog 本身"，语义上更接近"证据覆盖"而非纯检索 recall；已在 §2 标注。
- 6 题被排除（4 空 evidence / 2 坏 evidence id），对总量影响 <0.3%。
- 本报告只评"证据在已抽取 session 内"的题，不把抽取覆盖率算成检索失败；这是设计选择，覆盖率单独在 §1 报告。

---

## 9. 复现命令

```bash
cd <repo>/eval/bench/bench

# 1) 抽取 observation（272 session，首轮约 19 分钟；失败会自动重试，RESUME=1 可续跑）
VARIANT=mem0 SAMPLES=conv-26,conv-30,conv-41,conv-42,conv-43,conv-44,conv-47,conv-48,conv-49,conv-50 \
  CONC=6 OUT=obs-mem0-full.json TIMEOUT_MS=120000 node gen-variant.mjs
# 若有失败，再跑一次（只补缺失 session）
VARIANT=mem0 SAMPLES=conv-26,conv-30,conv-41,conv-42,conv-43,conv-44,conv-47,conv-48,conv-49,conv-50 \
  CONC=4 RESUME=1 OUT=obs-mem0-full.json TIMEOUT_MS=240000 node gen-variant.mjs

# 2) observation 检索 + 同题对话轮基线（约 10 分钟；DB 都在 os.tmpdir()，assertEvalDb 守卫）
LOOM_MODEL_DIR="C:/Users/<user>/Desktop/agent/memory/eval/bench/m0/models/bge-m3-sparse" \
  OBS=obs-mem0-full.json node --experimental-sqlite obs-ab-multi.mjs
# 产出 preds.obs-multi.json（1980）与 preds.dlg-multi.json（1980，基线 full.C.json，截到 top-5）

# 3) reader + 官方判分
CONC=16 node reader.mjs preds.obs-multi.json
CONC=16 node reader.mjs preds.dlg-multi.json
PY=~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/python/python.exe
PYTHONIOENCODING=utf-8 $PY score-official.py \
  preds.dlg-multi.reader-deepseek-v4.1-flash.json \
  preds.obs-multi.reader-deepseek-v4.1-flash.json

# 4) 非对抗加权 F1 / 分会话 / 配对 bootstrap
PYTHONIOENCODING=utf-8 $PY score-nonadv.py \
  preds.dlg-multi.reader-deepseek-v4.1-flash.json preds.obs-multi.reader-deepseek-v4.1-flash.json
PYTHONIOENCODING=utf-8 $PY score-by-sample.py \
  preds.obs-multi.reader-deepseek-v4.1-flash.json preds.dlg-multi.reader-deepseek-v4.1-flash.json
PYTHONIOENCODING=utf-8 $PY bootstrap.py \
  preds.dlg-multi.reader-deepseek-v4.1-flash.json preds.obs-multi.reader-deepseek-v4.1-flash.json
```

本轮对脚本的改动（全部在 `eval/bench/bench/` 下，**未碰 `src/lib`**）：

- `gen-variant.mjs`：新增 `OUT` / `--dry` / `RESUME` / `TIMEOUT_MS`；每 10 个 session 落盘；失败样本写 `*.failed-raw.jsonl`（失败原因诊断用）。抽取参数（prompt、max_tokens=8192、temperature=0）未改。
- `obs-ab-multi.mjs`：对话轮基线改用当前参数的 `full.C.json`（可用 `DIALOG_SRC` 覆盖），并把上下文截到 top-5 以统一 recall 口径；问题编码改成 32 条一批（已用 `check-embed-batch.mjs` 验证与逐条编码**逐位相同**）；加了阶段耗时日志。
- 新增只读分析脚本：`score-nonadv.py`、`score-by-sample.py`、`bootstrap.py`、`check-embed-batch.mjs`。

隔离：所有评测库都建在 `os.tmpdir()/loom-mab-*`，经 `eval-guard.assertEvalDb()` 断言；**没有写入 `~/.dsh/memory/`，本会话没有执行任何 git 写操作**。跑前已把旧产物备份为 `*.653.bak.json`（旧 653 题那组），旧 checkpoint 存为 `obs-mem0-full.checkpoint10.json`。

> 关于提交：跑的过程中主 agent 在 09:37 的统一提交把我在改的 `gen-variant.mjs` / `obs-ab-multi.mjs` / `score-nonadv.py` 一并带上了（HEAD 里已包含这些改动），本报告与 `bootstrap.py`、`score-by-sample.py`、`by-sample.json` 仍未提交，交给主 agent 统一处理。`src/lib/core.js` 在 git 里显示被改，是主 agent 的并行工作，**不是本次测量改的**（本次只新建/修改 `eval/bench/bench/` 下的文件）。

---

## 10. 产物清单

| 文件 | 内容 |
|---|---|
| `obs-mem0-full.json` | 272 session / 3285 条 observation（mem0 风格） |
| `obs-mem0-full.json.failed-raw.jsonl` | 失败样本返回内容的头尾（诊断截断/格式） |
| `preds.obs-multi.json` / `preds.dlg-multi.json` | 1980 题，observation 臂 / 对话轮臂（同批题） |
| `preds.{obs,dlg}-multi.reader-deepseek-v4.1-flash.json` | reader 输出（n=1980，failed=0） |
| `official-scores.json` | 官方 F1 / recall / 五类目（含本轮两臂） |
| `nonadv-scores.json` | 非对抗 4 类加权 F1（逐臂） |
| `by-sample.json` | 分会话 obs vs dlg（F1 / 非对抗 / recall） |
| `preds.repro-conv26-{obs,dlg}.reader-*.json` | conv-26 / 186 题的复现检查 |
| `*.653.bak.json` | 旧 compact 653 题产物备份（对照用） |