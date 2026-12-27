# dsh-loom 当前方案（整合版）

> 2026-12-03 · v0.2.0 · schema v8 · 33 套件全绿
> 这份文档是**当前方案的唯一入口**：它把散落在 `ARCHITECTURE.md`（怎么搭的）、
> `TUNING-REPORT.md`（为什么这么定）、`STATUS.md`（现在什么水平）合成一条主线。

---

## 1. 一句话

**给 DSH 的跨会话记忆层：文件是真相，索引可重建，检索走扁平多通道，注入按预算，遗忘按价值。**

不是"记忆 OS"，也不是知识图谱。

---

## 2. 五层结构（当前实际形态）

```
L7 接入   hooks(created/pre-step/session-event) · 7 工具 · 11 命令
          7 工具 = remember/update/search/read/forget + outline/open
L6 组装   预算阶梯（L1 600 / L2 800）+ 纯函数渲染（绝对日期，禁相对时间）
L5 检索   去停用词 → 四通道(exact/dense/sparse/entity) → RRF(k=10)
          → 1-hop 边扩展 → rank(score 加权/admit/MMR) → 取 5
L4 索引   FTS5(bigram) · vec0(1024) · 稀疏倒排 · 实体锚定
L3 存储   memory(note|digest|observation) + doc/chunk(行锚定) + entity + edge
          + history + audit + session_cursor
L2 生命周期 write(七步) · dedupe(归并/取代) · digest(压缩时) · decay(冷热×分数) · port
L1 嵌入   BGE-M3（dml/cpu/off），缺失自动降级为纯词法
L0 介质   单文件 SQLite（~/.dsh/memory/loom.db）+ append-only 文件（~/.dsh/memory/sessions/）
```

**两条不变量**（破了就会静默出错，各有测试守着）：

1. **文件 append-only** —— 行号永不移动，行锚定才可信；要重写就更新 `content_hash` 并重建。
2. **FTS rowid == memory rowid** —— contentless 表没有别的身份，丢了 rowid 老数据静默搜不到。

---

## 3. 三条主数据流

### 写入

```
memory_remember
  → 增量捕获（先补"上次捕获到现在"，≥4 轮才调模型）
  → 敏感拒写 → 归一化 → hash 幂等
  → 价值评分（agent 显式分 ?? 启发式）→ <0.35 丢弃
  → 相似探针 → merge(≥0.88) / supersede(同标题) / create+related(≥0.80)
  → 单事务落库(memory + edge + history + entity 关联)
  → 异步编码(dense/sparse) + L0 文件追加 + 行锚定 chunk + 索引页重渲染
```

### 读取

```
agent/pre-step
  → 信任门（来源未确认不注入）
  → 四通道召回 → RRF → 1-hop → rank → admit → MMR → 取 5
  → 渲染（绝对日期）→ 追加为一条 user 消息（source.kind='dsh-loom:memory'）
```

### 展开（按需，agent 主动）

```
memory_outline [doc]        → 列文件 / 返回小节表（行号 + 标题 + token）
memory_open(doc, from, to)  → 按行号读，必须带范围
```

**展开绝不由系统自动做**——实测整篇展开把证据命中从 0.739 拖到 0.492。

---

## 4. 五个层的职责边界（最容易做错的地方）

| 层 | 只干一件事 | 反例（我们踩过） |
|---|---|---|
| **文件（L0）** | 存原文，只追加 | 把索引写进文件头 → 整体重写 → 行号全移 |
| **块（chunk）** | 提供行号锚点 | 按固定轮数切 → 话题被切断 |
| **摘要** | 当索引键，让内容更容易被搜到 | 拿摘要当答案来源（LongMemEval −13.4pp） |
| **事实（observation）** | 当主力检索单元 | 抽成 51 字的原子碎片（密度不够，−5 分） |
| **实体** | 把"同一东西的不同方面"连起来 | 用相似边做多跳（找回来的还是"本来就相似"的） |

---

## 5. 当前参数（调优后的推荐值）

```js
RRF_K: 10                       // 召回优先；F1 上与 60 无显著差异
W: { dense:1.0, sparse:1.0, exact:1.2 }
注入条数: 5                      // 实测甜点，10/20 都更差
VEC_MAX_DISTANCE: 0.9           // L2 ⇔ cos≈0.6
SPARSE_ABS_FLOOR: 0.35 + SPARSE_MIN_RATIO: 0.3   // 两层门槛（只留相对会误注入翻倍）
SCORE_THRESHOLD: 0.35
τ_eff = TAU[类别] × (0.6 + 1.4×score) × 冷热(1 或 3)
MERGE_S: 0.88 / NEAR_DUP_S: 0.95 / MERGE_BOOST: 0.05
分段: 按用户发言分节，单节 ≤12 轮，单文件 ≤60 节 / ≤1500 行
索引页: MEMORY.md ≤200 行 / 25KB
```

---

## 6. 成绩（唯一可对外引用的两组）

| 管线 | 官方 F1 | 非对抗 F1 | 题数 |
|---|---:|---:|---:|
| 对话轮（出厂） | 0.3793 | 0.3098 | 1986 |
| observation（已验证未切换） | **0.5571** | **0.4498** | 1980 |

行业坐标：GPT-4-turbo 32.1 / RAG-Dialog 31.7 / **我们对话轮 37.9** / GPT-3.5-16K 37.8 / RAG-Observation 41.4 / **我们 observation 55.7** / 人类 87.9。

---

## 7. 还没闭合的四件事

| # | 事项 | 状态 | 卡在哪 |
|---|---|---|---|
| 1 | **切换到 observation 单元** | 已验证 +14.87 | 需要把 `observeOnCompaction` 变成主力路径并重跑全量 |
| 2 | **实体通道验证** | 代码已接进检索 | `eval-entity` harness 绝对值比主 harness 低 6 倍，不可信 |
| 3 | **文件层端到端** | 已实现（切分/行锚定/摘要/索引页） | 只有单测，没有在真实会话里跑过完整链路 |
| 4 | 2-hop | 代码有（实体二跳） | 相对 entity 无额外增益，需更大语料 |

---

## 7.5 注入格式：已验证无空间（2026-12-03）

四个变体（纯列表 / JSON / Chain-of-Note / 顺序反转），**同一份检索结果、同一 reader**：

| 变体 | F1 | vs 基线 |
|---|---:|---:|
| F0 纯列表（基线） | 0.3710 | — |
| F1 JSON | 0.3671 | −0.4 |
| F2 Chain-of-Note（修正抽取后） | 0.3655 | −0.6 |
| F3 顺序反转 | 0.3714 | +0.04 |

**全部落在噪声内。** 结论：不再在注入格式上投入。
细节见 [../eval/bench/bench/REPORT-FORMAT.md](../eval/bench/bench/REPORT-FORMAT.md)。

---

## 7.6 多跳与实体通道：负结果（2026-12-03）

1451 轮 / 74 道多跳题，只切换实体通道：

| 配置 | Recall@5 |
|---|---:|
| 三通道基线 | **0.378** |
| + 实体通道（30 条全灌） | 0.351（**−2.7**） |
| + 实体通道（前 3 条） | 0.378（中性） |
| + 稀有实体 / 二跳 | 0.378（中性） |

**收窄后零效应，全灌有害。** 已落地：`ENTITY_MAX_HITS=3`、`HOP2_DECAY=0`（二跳默认关）。
详见 [../eval/bench/bench/REPORT-MULTIHOP.md](../eval/bench/bench/REPORT-MULTIHOP.md)。

⚠️ 该结论**不能外推**到工程记忆：LoCoMo 的实体是人名（人人沾、无区分度），
我们真实语料的实体是 `ERR_MODULE_NOT_FOUND` 这类稀有标识符。要验得在自己库上建题。

---

## 7.7 reader 与答题政策（2026-12-03）

同检索、同注入，只换模型 / 只换拒答规则（全量 1986 题）：

| 组合 | F1 | 非对抗 | 时序 |
|---|---:|---:|---:|
| flash + 严格拒答（旧基线） | 0.3793 | 0.3098 | 0.257 |
| **flash + 软拒答** | **0.4218** | **0.3705** | **0.414** |
| pro + 严格拒答（400 题抽样） | 0.3096 | — | 0.061 |
| pro + 软拒答（400 题抽样） | 0.3732 | — | 0.238 |

- **更强的 reader 反而更差**：pro 严格照做"细节不在就拒答"，拒答率 74%，时序崩到 0.061
- **改一条拒答规则 +4.25**（非对抗 +6.06，时序 +15.7）

两种口径要分开引用：**记忆层 0.3793**（固定政策）／**产品层 0.4218**（宽松政策）。
详见 [../eval/bench/bench/REPORT-READER.md](../eval/bench/bench/REPORT-READER.md)。

---

## 8. 三个反复验证的判断（比分数更值钱）

1. **召回不是目标** —— 四次实验召回涨 3~5pp，F1 只动 0.3~1.3；唯一大幅提分的是换记忆单元（+14.87）。
2. **密度不是旋钮** —— 官方 9.3 条是 `max_tokens=500` 截断的产物；起作用的是每条承载多少信息（51 字 vs 154 字）。
3. **分层是存储结构，不是检索路径** —— 逐层下钻和自动展开都输给"摊平 + 按需展开"。
4. **答题政策比模型强度更重要** —— 换 pro 掉 8 分，改一条拒答规则涨 4.25。
5. **瓶颈不在"怎么摆"，在"摆什么"** —— 检索调优（k/停用词/条数/并集）只涨召回不涨 F1；
   注入格式（JSON/CoN/顺序）全部无效；唯一大幅提分的是换记忆单元（+17.9）。

---

## 8.4 full-context 基线：我们落后 16 分（2026-12-03）

同 reader、同 1986 题、官方 F1：

| 臂 | 注入 token | F1 | **非对抗 F1** |
|---|---:|---:|---:|
| **full-context** | 24,576 | 0.5800 | **0.6074** |
| observation 单元 | ~800 | 0.5571 | 0.4488 |
| 对话轮 + 软拒答 | ~1,000 | 0.4218 | 0.3705 |

**总分接近是非对抗被"拒答即得分"掩盖的**：多跳 −26.5、开放域 −19.3、单跳 −16.7。

结论：**记忆系统是净损失**（用 1/24 token 换来 16 分下降）。
正确目标从"提升 F1"改为"**用 1/10 预算逼近 full-context**"。
详见 [../eval/bench/bench/REPORT-FULLCTX.md](../eval/bench/bench/REPORT-FULLCTX.md)。

---

## 8.45 机制 A（512-token 完整块）：有效但只补回三分之一（2026-12-03）

全量 1986 题、同 reader、官方 F1：

| 臂 | token | F1 | **非对抗** |
|---|---:|---:|---:|
| full-context（天花板） | 24,576 | 0.5800 | **0.6074** |
| **双单元 3 块 + 5 事实** | **1,637** | 0.5682 | **0.4959** |
| 纯块 K=5 | 1,994 | 0.5616 | 0.4897 |
| observation（旧最好） | 800 | 0.5571 | 0.4488 |

**+4.7 非对抗**，多跳 0.204→0.249；但距 full-context 仍差 11.2。
把 K 从 5 加到 8，命中 0.767→0.819 而 F1 反降 —— **差距不在"多给"，在"没排对"**，指向机制 B。
详见 [../eval/bench/bench/REPORT-BLOCKS.md](../eval/bench/bench/REPORT-BLOCKS.md)。

---

## 8.44 写入方案调优：会话扩展（2026-12-03）

| 策略 | token | F1 | **非对抗** |
|---|---:|---:|---:|
| **命中块 → 回取整段会话** | 4,464 | **0.6143** | **0.5680** |
| full-context（天花板） | 24,576 | 0.5800 | 0.6074 |
| 双单元 3块+5事实 | 1,637 | 0.5682 | 0.4959 |
| observation | 800 | 0.5571 | 0.4488 |

**非对抗 +7.2，与天花板差距从 11.2 压到 4.0**，用 1/6 token。
切块维度已饱和（256/512/1024/块头/重叠/语义切块都试过，512 最优）。
关键洞察：**单元边界本身有语义**——同样 4.4k token，会话边界比 1024 固定窗口高 3.2 分。
详见 [../eval/bench/bench/REPORT-WRITE.md](../eval/bench/bench/REPORT-WRITE.md)。

---

## 8.46 机制 B（第二轮证据扩展）：三版都无增益（2026-12-03）

同切片对照（前 400 题）：

| 版本 | F1 |
|---|---:|
| 对照（关闭第二轮） | **0.5506** |
| 全量种子 top-10 / 20 词 | 0.5532 |
| 加命中下限 ≥2 | 0.5532 |
| 保守种子 top-3 | **0.5349** |

全量 1986 题：0.5689 vs 0.5682（+0.07，噪声）。

**结论：本地启发式的第二轮扩展无效。** 与 SAG-Mem 的 −4.93 不符，
差别在种子选择（他们有模型 evidence evaluator，我们用排名）与第一轮起点（他们纯词法）。
收窄种子反而更差，说明种子本身噪声大。
详见 [../eval/bench/bench/REPORT-EXPANSION.md](../eval/bench/bench/REPORT-EXPANSION.md)。

---

## 8.5 2026-12 调研结论（方向修正）

两份独立调研（SOTA 系统 / 认知科学）交叉验证后的三个判断：

1. **比较口径错了**：我们的 0.56 是 token-F1，头部 90+ 是 LLM-judge；同一批答案两个指标差 63 分。
   **必须先测 full-context 基线**才知道天花板在哪。
2. **头部系统的贡献排序**：reader(~14) > token 预算(~10) > 指标(~7-9) > 单元完整性(2-8) > 图结构(0-3)。
   我们过去两周调的是排最后的那一档。
3. **上限在写入侧，不在读取侧** —— 提取只能兑现编码时的承诺。这解释了为什么所有读时调优都是零效应。

三个证据最硬的新机制：**512-token 完整块并行检索**、**证据引导的第二轮词法扩展**、**非破坏性时间版本**。
详见 [RESEARCH-2026-12.md](RESEARCH-2026-12.md)。

---

## 9. 文档索引

| 想知道什么 | 看哪份 |
|---|---|
| 怎么搭的（分层图、数据流） | [ARCHITECTURE.md](ARCHITECTURE.md) |
| 为什么这么定（全部实验与失败记录） | [TUNING-REPORT.md](TUNING-REPORT.md) |
| 现在什么水平、短板排序 | [STATUS.md](STATUS.md) |
| 记忆模型逐步说明（写入/检索/老化） | [MEMORY-MODEL.md](MEMORY-MODEL.md) |
| 2026-12 调研与方向修正（含人类记忆） | [RESEARCH-2026-12.md](RESEARCH-2026-12.md) |
| 全部实验结果台账 | [../eval/bench/bench/REPORT-TUNING-SUMMARY.md](../eval/bench/bench/REPORT-TUNING-SUMMARY.md) |
| 分层检索的实验与结论 | [../eval/bench/bench/REPORT-PROGRESSIVE-EVAL.md](../eval/bench/bench/REPORT-PROGRESSIVE-EVAL.md)、`REPORT-UNION*.md` |
| observation 层全量验证 | [../eval/bench/bench/REPORT-OBS-FULL.md](../eval/bench/bench/REPORT-OBS-FULL.md) |
| 文件内索引设计 | [FILE-INDEX.md](FILE-INDEX.md) |
| 安装与依赖陷阱 | [../src/docs/INSTALL.md](../src/docs/INSTALL.md) |