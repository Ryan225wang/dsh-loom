# 改进计划（基于四个仓库的源码精读）

> 日期：2026-12-02
> 依据：Mem0 `main@v2.2.1`、Graphiti `main@736cc2a1`、A-MEM `main@ceffb860`、LoCoMo 官方仓库
> 起点：LoCoMo 官方 F1 **38.46**（C 臂）/ **33.42**（B 臂），检索 recall **50.5**（官方基线 58.8）
> 目标：先修掉"虚高的 7.5 分"，再补上架构性缺口

---

## 0. 结论先行：三个动作的顺序决定收益

| 优先级 | 动作 | 依据 | 预期 | 成本 |
|---|---|---|---:|---|
| **P0** | 注入带绝对时间 + prompt 分层 | 我们自己的 bench 实测 | **+4.5** | 半天 |
| **P1** | 新增 observation 抽取层 + 日期前缀 embedding | LoCoMo 同条件 +9.7；**我们复测未复现**（见下） | **−0.8（非对抗）** | 3–4 天 |
| **P2** | cross-encoder rerank | 我们 R@10−R@5 = **11.8 点**（候选已有，排不上来） | +2~4 | 2 天 |

P0 必须先做：它把我们 38.5 里 **7.5 分的虚高**挤掉，之后所有对比才有意义。

---

# P0 便宜的确定性修复（半天，+4.5）

## P0-1 注入格式带绝对时间

**依据**：我们自己跑出来的对照。同一检索，只把会话日期加进送给 reader 的上下文：

| | 检索 R@5 | 官方 F1 | 时序类 |
|---|---:|---:|---:|
| 无日期 | 0.367 | 0.3014 | 0.060 |
| 日期写进正文 | 0.320（↓） | — | — |
| **日期只进 reader 上下文** | 0.367 | **0.3342** | **0.278** |

**改法**（`lib/core.js` + `lib/assemble/budget.js`）：

```js
// core.js: toBrief 增加绝对日期（UTC，纯函数）
export function toBrief(row) {
  const at = row.updated_at ?? row.created_at
  return {
    ...,
    // 只输出日期，不输出相对时间；UTC 保证跨时区确定性
    date: at ? new Date(at).toISOString().slice(0, 10) : '',
  }
}

// budget.js: itemLine 带上日期
export function itemLine(item, detail = 'full') {
  const date = collapse(item?.date)
  const head = `· ${title} [${item?.id}]${date ? ` (${date})` : ''}`
  ...
}
```

**纪律**：`render` 是纯函数，日期只能来自行内时间戳，**不得读 `Date.now()`**。UTC 格式避免时区漂移。

**验收**：`injection.test.mjs` 增加"注入文本含 `YYYY-MM-DD` 且不含相对时间"；LoCoMo 复跑，时序类目标 ≥ 0.30。

## P0-2 prompt 分层（开放域别再拒答）

**依据**：开放域 9.4 分、**拒答率 78%**，而检索到的上下文是对的。原因是 system prompt 写了
"using **only** the provided memories"。

**改法**（`eval/bench/bench/reader.mjs` 是评测脚本；产品侧对应 `lib/assemble/render.js` 的头部说明与未来的 system 段）：

```
You answer questions about a long conversation.
- Factual questions: use ONLY the memories. If they don't contain it, reply exactly: no information available
- Inference / "would ... likely" questions: combine the memories with general knowledge, and say what you infer
Answer with a short phrase (max 10 words). Do not explain.
```

**风险**：放宽后对抗类会掉分（现在 0.652）。这是**应该掉的**——那个分数本来就是 prompt 送的。
验收时同时报"非对抗子集"分数，避免用一个虚高的类目掩盖。

## P0-3 给检索加分项（Mem0 的 `explain`）

**依据**：Mem0 `utils/scoring.py:126-135` 每条结果返回 `score_details`（semantic/bm25/entity/raw/final/threshold）。
我们调参全靠猜。

**改法**：`lib/retrieve/rank.js` 的返回值带上 `parts: { base, importance, recency }`；`lib/index.js` 的 `stats()` 暴露最近 N 次检索的分项分布；`/memory stats` 打印。

**验收**：能回答"这条为什么没召回"——是被阈值拦、被 seen 拦、还是根本没进候选。

---

# P1 抽取层：补上架构性缺口（3–4 天，+5~9）

这是唯一一个"再加工程努力也补不上"的缺口。

## P1-1 依据：LoCoMo 源码里的 +9.7 只差一个 DB

`gpt_utils.py:78-109`（dialog，自行建库） vs `:112-116`（observation，load 预建 pkl）。
**两条路径共用同一个 `get_rag_context`、同一个 `QA_PROMPT`、同一个 top-5、同一个 dragon、同一组解码参数。**
唯一变量是检索单元。而 observation 库的 embedding 输入还多了一个日期前缀（`get_facts.py:80-85`）：

```python
if args.use_date:
    inputs = ['. '.join([k, v]) for k, v in zip(date_times, observations)]
```

## P1-2 抽取 prompt（逐字照搬，`memory_utils.py:22-24`）

```python
CONVERSATION2FACTS_PROMPT = """
Write a concise and short list of all possible OBSERVATIONS about each speaker that can be gathered from the CONVERSATION. Each dialog in the conversation contains a dialogue id within square brackets. Each observation should contain a piece of information about the speaker, and also include the dialog id of the dialogs from which the information is taken. The OBSERVATIONS should be objective factual information about the speaker that can be used as a database about them. Avoid abstract observations about the dynamics between the two speakers such as 'speaker is supportive', 'speaker appreciates' etc. Do not leave out any information from the CONVERSATION. Important: Escape all double-quote characters within string output with backslash.
"""
```

**输入构造**（同 `memory_utils.py:42-57`）：整段 session，每轮
`[dia_id] <speaker> said, "<text>"`，首行是 session 日期。

**输出 schema**：`{ "<speaker>": [["<fact>", "<dia_id>"], ...] }`，一句一事实、第三人称、以名字开头。

**实测数据**（官方 `locomo10.json` 自带 observation）：2541 条 / 272 session，**每 session 9.3 条**，每条约 **88 字符**，**0.43 条/轮**。

## P1-3 落地设计（✅ 已实现，2026-12-02）

**数据模型**（schema v4，`lib/store/db.js` 新增迁移）：

```
kind: 'note' | 'digest' | 'observation'      ← 新增第三种
observation 专有：
  speaker     TEXT      -- 归属人
  evidence_dia TEXT     -- 来源对话轮 id（可逗号分隔）
  embed_text  TEXT      -- 专门用于 embedding 的文本（= date + ". " + fact）
```

调 embedding 时用 `embed_text`，注入与展示时用 `text`。**这一点必须遵守**——LoCoMo 把日期只放进 embedding 输入、不放进 context 文本，否则 prompt 里会出现两次日期。

**写入路径**（`lib/lifecycle/` 新增 `observe.js`）：

```
compaction/summary 事件 → 拿 shadowedSeqs 对应的事件区间
  → 按 session 切段，拼 CONVERSATION2FACTS_PROMPT 的输入
  → 一次 LLM 调用（temperature=0）
  → 逐条落库 kind='observation'，带 speaker / evidence_dia / embed_text
  → 编码入三通道
```

**成本**：每 session 一次调用（不是每轮）。按 LoCoMo 的 272 session / 10 会话算，约 27 次调用/会话，可接受。

**为什么放在 compaction 时**：与现有的 digest 搭同一班车——压缩本来就在丢弃历史，那一刻抽取最合适；且不需要新的触发点。

**落地状态**： +  触发已实现，config 三个开关（ /  / ，默认全关）。插件不猜路由：provider+model 缺一即跳过。 用假 llm 流验证三条路径（开启写入 / 默认不调 / 半配置跳过）。

## P1-4 检索单元与通道

`lib/retrieve/`：observation 作为**主通道**，dialog（现有 note）作为**补充**（用于 observation 抽取不到的细节）。

融合时给 observation 更高权重：`K.W.observation = 1.3`（高于 exact 的 1.2）。

## P1-5 验收

| 指标 | 现状 | 目标 |
|---|---:|---:|
| 官方 recall@5 | 50.5 | ≥ 58.8（追平 DRAGON） |
| 官方 F1（同 reader） | 38.5 | ≥ 45 |
| 开放域 F1 | 9.4 | ≥ 30 |
| 时序 F1 | 33.2 | ≥ 40 |

---

# P2 排序与切块（2–3 天，+2~4）

## P2-1 cross-encoder rerank

**依据**：我们 R@10 = 0.555，R@5 = 0.437，**差 11.8 点**——候选里已经有，排不进前 5。
Graphiti 的 `cross_encoder` reranker 是"先 RRF 剪到 2×limit，再送 cross-encoder"（`search.py:404-420`）。

**改法**：`lib/retrieve/rerank.js` 新增；在 `rank()` 之后、`mmr()` 之前插入；只对 top-20 精排。
**降级**：模型不可用时跳过（fail-open）。

## P2-2 分项加法融合（Mem0 的做法）

Mem0 的公式（`scoring.py:94-119`）：

```
combined = (semantic + bm25 + entity_boost) / max_possible
max_possible = 1.0 (+1.0 if bm25) (+0.5 if entity)
```

而**阈值只卡语义分，在融合之前**（`scoring.py:110-112`）——这是个很聪明的设计：过滤与排序解耦。

我们的 RRF 只看名次，丢了"分数差距"。计划：**保留 RRF 作为基础分，把 BM25/实体的分项作为加法微调**，并复用 P0-3 的分项输出。

## P2-3 切块粒度

observation 平均 **88 字符**，我们的一条记忆是一整轮（平均 124 字符，长尾可到几百）。
计划：note 入库时按句子切，一条记忆一个事实；超过 300 字符的轮拆成多条。

## P2-4 BM25 自适应归一（顺手抄）

Mem0 按 query 词数选 sigmoid 参数（`scoring.py:16-54`）：`≤3 词 → (5.0, 0.7)`，`≤6 → (7.0, 0.6)` …… `>15 → (12.0, 0.5)`。
理由：长 query 的原始 BM25 分天然更高。我们的稀疏通道绝对值不可移植（qa 早就指出过），这个做法能一次解决。

---

# P3 时间与关系（3–4 天）

## P3-1 三时间戳（Graphiti，最值得抄的一条）

`edges.py:266-286` 把时间拆成三个，含义完全不同：

| 字段 | 含义 | 谁写 |
|---|---|---|
| `valid_at` | 事实在世界里何时开始为真 | 抽取时判定 |
| `invalid_at` | 何时不再为真（**世界时间**） | 冲突时写对方开始的那一刻 |
| `expired_at` | 我们何时**才知道**它失效（**账本时间**） | 只由系统写 `now()` |

我们现在只有一个 `created_at`，**补录历史对话时会全错**。schema v4 加两列。

## P3-2 纯区间算术的关窗（不需要 LLM）

`edge_operations.py:795-830` 三条判据：

```
旧边结束 ≤ 新边开始  → 不重叠，不矛盾
新边结束 ≤ 旧边开始  → 不重叠，不矛盾
旧边开始 < 新边开始  → 旧边.invalid_at = 新边.valid_at   ← 写对方开始那一刻，不是 now
```

**不要抄**它的双路候选检索（同端点对 + 全图两次 hybrid search）；我们退化成"同实体对最近 N 条"即可。

## P3-3 分层去重 + entropy gate（8 行代码，防经典错误）

`dedup_helpers.py:321-380` 的四级：

| 级 | 判据 | 成本 |
|---|---|---|
| 1 | `(src, tgt, 归一化 fact)` 全等 | 0 |
| 2 | 归一化名精确命中且**唯一** | 0 |
| 3 | MinHash/LSH 召回 + **Jaccard ≥ 0.9** + entropy gate | 本地 CPU |
| 4 | 其余送 LLM | 贵 |

**entropy gate 原文**（`:80-86`）：

```python
_NAME_ENTROPY_THRESHOLD = 1.5
_MIN_NAME_LENGTH = 6
_MIN_TOKEN_COUNT = 2
def _has_high_entropy(normalized_name):
    token_count = len(normalized_name.split())
    if len(normalized_name) < _MIN_NAME_LENGTH and token_count < _MIN_TOKEN_COUNT:
        return False
    return _name_entropy(normalized_name) >= _NAME_ENTROPY_THRESHOLD
```

防的是 `Bob` vs `Rob`（Jaccard 高但不同人）。**短名/低熵名不许走模糊匹配，直接降级 LLM。**

## P3-4 关系网（多跳 13.1 是最弱项）

现状：`refines` 只在取代时生成、`contradicts` 从未写入、扩展只 1-hop 且 `HOP_MAX` 是"邻居数"不是跳数。

计划：
1. 写入时按 P3-3 的分层去重产生 `related` 边（相似度 0.8–0.95）；
2. 关窗时同时写 `contradicts`；
3. 扩展改成**真 2-hop**（`depth` 参数），并对第 2 跳降权 ×0.25。

---

# P4 摘要与规模（可选，按需）

## P4-1 递归两两归并（Graphiti `community_operations.py:208-235`）

12 行 while 循环，把"n 条摘要合成 1 条"从 O(n) 上下文变成 O(log n) 层、每层可并发。
我们现在是"一次塞进 prompt"，记忆一多就爆。

## P4-2 "先拼接、超限才 LLM"（`node_operations.py:1203-1214`）

2000 字符以内直接拼接新内容，不调模型。可以省掉大量摘要调用。

---

# 不该抄的东西（同样重要）

| 机制 | 出处 | 为什么别抄 |
|---|---|---|
| **Graphiti 整套架构** | 338 个 py，4 套图数据库后端 | 我们不需要 Cypher 层；值得拿的只有 prompt 资产和三时间戳 |
| **A-MEM 的 evolution 协议** | `memory_system.py:127-157` | 靠"返回数组顺序"对齐邻居，模型少返一个就整段错位；且只改 `context`/`tags`，收益无从体现 |
| **A-MEM 主仓的 hybrid** | `retrievers.py` | `_search()` 把同一个调用跑两遍、`score` 返回的是 distance（越小越近却当相似度）、四个 import 是死的 |
| **Mem0 OSS 的链接字段** | `main.py:1037-1039` | prompt 产出的 `linked_memory_ids` **在 OSS 里被直接丢弃**，记忆→记忆的链是断的 |
| **Mem0 OSS 的巩固** | 全仓 | 只有 ADD + md5 去重，语义重复/偏好变更/冲突都不处理 |
| **LoCoMo 的观测去重** | `get_facts.py` | 完全没有去重，语义重复各占一个 top-5 槽位 |

**一个反面对照**：A-MEM 主仓把笔记的 `context`/`keywords`/`tags` 都抽出来了，但 **embedding 只喂 `content`**（`memory_system.py:258`）——等于把自己的核心贡献在实现里抹掉。
**照抄教训**：如果我们新增字段（speaker/date/evidence），**必须进 embedding 的输入文本**，否则白抽。

---

# 里程碑与验收

| 阶段 | 内容 | 工期 | 验收（同一 1986 QA / 同一 reader / 官方判分） |
|---|---|---|---:|
| **P0** | 时间戳注入 + prompt 分层 + 分项输出 | 0.5 天 | F1 ≥ 40；非对抗子集单独报 |
| **P1** | observation 层 + 日期前缀 embedding | 3–4 天 | F1 ≥ 45；recall@5 ≥ 58.8 |
| **P2** | rerank + 切块 + 加法融合 | 2–3 天 | F1 ≥ 48；R@5 与 R@10 差距 ≤ 6 点 |
| **P3** | 三时间戳 + 关窗 + 分层去重 + 2-hop | 3–4 天 | 时序类 ≥ 40；多跳 ≥ 19.4 |
| **P4** | 归并摘要 + 拼接省钱 | 1–2 天 | 记忆数 10k 时注入不炸 |

**报告纪律**（沿用前几轮）：
1. 每阶段必须重跑同一份 1986 QA，用**同一个 reader**（`deepseek-v4.1-flash`）与官方脚本；
2. 对抗类单独报，且必须同时报"非对抗子集"总分；
3. reader 换型要单独标注（实测同档换 reader 就差 2.5 分）；
4. 任何"超过某基线"的表述都必须写明检索单元与上下文设置。

---

# 一句话总结

**P0 是还债（把 prompt 送的 7.5 分挤掉），P1 是补课（observation 层，论文里同条件差 9.7 分），P2 是精修（排序差 11.8 点），P3 是补骨架（时间与关系）。**

四项做完，目标是把 38.5 抬到 **48 左右**，并且这个数字不再依赖 prompt 技巧。