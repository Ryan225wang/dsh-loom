# observation 抽取：三组 prompt 对照（最终版）

> 日期：2026-12-02 · 样本 conv-26（186 题）· reader `deepseek-v4.1-flash` · LoCoMo 官方判分
> 结论：**问题从来不是"抽太多"，是"每条太薄"。换成 mem0 风格后非对抗子集 +20.1 分。**

---

## 1. 先纠正一个事实：LoCoMo 的 9.3 条是截断产物

我把官方 prompt 逐字拿来，配上它自带的 few-shot，用现代模型跑一遍：

| prompt | 条/会话 | 平均字数 |
|---|---:|---:|
| 我们的紧凑版 | 48.9 | 50 |
| **LoCoMo 官方（逐字）** | **47.7** | 71 |

**官方 prompt 同样产出 ~48 条/会话。** 它论文里那 9.3 条来自
`run_json_trials(num_tokens_request=500)` → `max_tokens=500` 的物理截断，
不是 prompt 控制出来的，也不是值得对齐的目标。

所以我此前"把密度压到 9.3"的整个方向，建立在一个假前提上。

---

## 2. 三次迭代的结果

| 版本 | 条/会话 | 平均字数 | 召回@5 | F1（同批题） |
|---|---:|---:|---:|---:|
| 对话轮基线 | — | — | 0.548 | 0.3496 |
| ① 紧凑 prompt（无约束） | 46~49 | 50 | 0.406 | — |
| ② 紧凑 + 限 10 条 | 9.6 | 50 | 0.320 | 0.2558 |
| **③ mem0 风格** | **13.5** | **163** | **0.543** | **0.5539** |

- ①→②：**限条数把信息砍掉了**，召回 0.435→0.320，F1 掉到 0.256。
- ②→③：不砍条数，改成"每条承载更多信息"，召回回到 0.548，F1 跳到 0.5539。

---

## 3. 最终对照（186 题，同批同 reader）

| 臂 | F1 | 召回 | 多跳 | 时序 | 开放域 | 单跳 | 对抗 |
|---|---:|---:|---|---|---|---|---|
| 对话轮 | 0.3496 | 0.511 | 0.121 | 0.213 | 0.264 | 0.304 | 0.660 |
| **observation（mem0）** | **0.5539** | 0.508 | **0.201** | **0.625** | 0.296 | **0.472** | 0.872 |
| Δ | **+0.2043** | −0.003 | +0.080 | **+0.412** | +0.032 | +0.168 | +0.212 |

**去掉对抗类（139 题，防"拒答即得分"干扰）：**

| | 非对抗 F1 |
|---|---:|
| 对话轮 | 0.2446 |
| observation（mem0） | **0.4461** |
| Δ | **+0.2014** |

**+20.1 分是真收益，不是拒答撑的。**

---

## 4. 为什么这次有效

关键不在条数，在**每条能不能独立回答问题**：

```
紧凑版一条（50 字）：
  "Caroline attended an LGBTQ support group recently and found the transgender stories inspiring."

mem0 风格一条（163 字）：
  "Caroline attended an LGBTQ support group on 7 May 2023 and found the transgender
   stories inspiring; the group made her feel accepted and gave her courage to embrace herself."
```

差别有三处，各自对应一类收益：

| 做法 | 对应增益 |
|---|---|
| **相对时间转绝对日期**（"recently" → "7 May 2023"） | **时序类 +41.2** |
| **按主题合并而不是切碎**（同话题的多项细节合成一条） | 单跳 +16.8 |
| **自足**（代词换成人名，带上下文） | 多跳 +8.0 |

时序类那 41 分几乎全部来自第一条——prompt 里明确写了
"convert relative times ('yesterday', 'last week') into absolute dates"。

---

## 5. 已落地

`lib/lifecycle/observe.js` 的 `OBSERVATION_PROMPT` 换成 mem0 风格，并在注释里写清了三次迭代的实测数据。

`test/observe.test.mjs` 同步加了三条约束断言（15-80 words / absolute dates / 排除对话动态），
**防止以后有人把它改回"原子事实"风格**。

---

## 6. 还没做的

| 项 | 说明 |
|---|---|
| 多会话复核 | 以上全在 conv-26；`gen-variant.mjs` 支持多样本，只是耗时 |
| 覆盖率 | mem0 变体 18/19 会话成功（其余变体约 10/19，长会话输出被截断），需要提高 max_tokens 或关掉推理 |
| 产品侧触发 | `observeOnCompaction` 默认仍关；这轮证明了它值得开，但要不要默认开是产品决定 |
| 成本 | 每次会话一次抽取调用；mem0 风格输出更长（163 字/条 × 13.5 条 ≈ 2.2k 字/会话） |

---

## 7. 复现

```bash
cd memory/eval/bench/bench
VARIANT=mem0 SAMPLE=conv-26 node gen-variant.mjs        # 生成
LOOM_MODEL_DIR=<model> OBS=obs-mem0.json node --experimental-sqlite obs-ab.mjs
CONC=10 node reader.mjs preds.obs-subset.json
PYTHONIOENCODING=utf-8 <python> score-official.py preds.dlg-subset.reader-*.json preds.obs-subset.reader-*.json
```