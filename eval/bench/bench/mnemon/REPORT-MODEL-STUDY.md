# Mnemon 记忆模型研究：哪些值得拿

> 2026-12-05 · 来源：论文 arXiv 2609.36059（16 页）+ 研究仓库 `Grivn/mnemon-memory-agent` 源码
> 所有结论都标了 `文件:行号`，可逐条核。

---

## 一、它的模型一句话

```
原始记录（带日期，不重写）
   ↓ 每个新回合
判定层（System 1）：对来源与候选批量打分 → 阈值 → 排序 → 贪心装预算
   ↓ 一次性
View（约 3.8k tok）交给**不变的**答题模型
   ↓ 后台
整合（System 2）：events → threads；facts（值历史）；directives（长期指令）
```

关键取舍：**写入时不做决策**（只存原文），**决策全部推到读时**，且决策是**批量概率判定**而不是生成。

---

## 二、五个真正有价值的设计

### ① 一次请求判 96 个候选（成本结构的关键）

`SystemOneRequest<Questions>` 一次提交**大量 yes/no 问题**，返回每个问题的概率（`noul`）。
`validateDecision` 逐个校验类型与 0..1 概率 —— 也就是说**模型输出的是一组概率，不是一段文字**。

- `agent-loop-jev/src/decisions.ts:1-30`
- 我们现在的做法是"LLM 生成 + 解析"，一次只能判一条；它一次判上百条。
- **这是它能在 3.8k 上下文下做到 91% 的根本原因：判定便宜。**

### ② 候选必须用 `id` 引用，不能用数组下标

源码注释直接写：

> `positional references (candidates[17]) collapse JEV's discrimination.`

- `optmem/src/judge.ts:11`
- 它们把每个候选标成 `c0/c1/...`，问题里写 `` the item in `candidates` whose `id` is "c7" ``（`judge.ts:31`）。
- **这条我们没测过**，但成本极低，属于可直接拿的细节。

### ③ 每个候选问**两个**问题：要不要用 + 是否已过时

```js
n{i}: Should the assistant's next reply ... use the information in {ref}?
s{i}: Is the claim in {ref} no longer current because a later message ...
     explicitly changes, cancels or completes it?
```

- `judge.ts:14-30`
- 注意 `superseded` 的定义是**"后续消息显式改变/取消/完成"**，而且 yes/no 里专门写了
  "**旧、相似、被再次提到都不算改变**"（`judge.ts:29`）——这条判据写得比我们的 supersede 规则细。
- 我们用 `superseded` 只在**写入时**判一次；它是**每次读**都对候选重判。

### ④ 第三种问法 `tailored`：专治"给建议"类请求

```js
Would the assistant's next reply ... fit the user better by using what {ref} tells about them?
yes: It shows the user's tastes, habits, past choices, experiences, skills, constraints or plans
     in the area the last message asks suggestions or advice about.
```

- `judge.ts:19-25`
- 注释里给了动机：**phase 1 用 `needed` 问法时，只有 6.7% 的证据被选中**——
  因为"这条回复要不要用"对"推荐类问题"根本不成立，用户的口味往往**不与问题共享词汇**。
- **这直接对着我们最弱的一类**：LongMemEval 偏好 14.3%、开放域语义准确率 52%。

### ⑤ 预算规则是确定性的，不交给模型

| 层级 | 阈值 | 上限 |
|---|---|---|
| 来源（source） | **0.35** | 前 **4** 个 |
| 条目（item） | **0.55** | **8 条 / 6000 字符** |
| 是否值得写（capture） | **0.75** | 1 次判断 |
| optmem 版 | **0.45** | 24 次读 / 2 轮 / 每轮 6 |

- `strategy-jev-context/src/index.ts:14-15`、`optmem/src/index.ts:33-39`
- 流程：`filter(p ≥ threshold)` → 按概率降序 → **贪心装到字符上限**（`index.ts:67` 起）。
- **没有"让模型决定取几条"这种环节**，全是显式数值。

---

## 三、后台整合：三层结构 + 一个目录，都有硬预算

抽取提示词（`consolidation.ts:75-83`）规定得很死：

| 层 | 定义 | 约束 |
|---|---|---|
| **events** | 发生了什么/决定/计划/改变/完成 | **一句话 ≤30 词**，保留准确的名字、数字、金额、版本、日期；每条挂到 1 个 **thread** |
| **thread** | 一个**具体子话题**（功能、组件、问题、决策、文档、考试、事件、关系、目标） | "**能装下整段会话的 thread 就太宽**"；继续同一子话题时**复用已有 id** |
| **facts** | 会变的"某物的值"：数量、金额、日期、截止、地点、选择、状态、版本、工具、名字 | 键写成 `thing · attribute`；值变了就**重复同一个键**；与旧值矛盾且用户没说它变了 → 显式 `conflict: true` |
| **directives** | 用户对助手的**长期指令**（格式、风格、必须/禁止）与**持久偏好** | 简短，不重复 |

**预算（`consolidation.ts:183`）**：

```js
LAYER = { instructions: 1500, directory: 1500, timelines: 3500,
          thread: 1500, values: 1500, nearThreads: 12, nearValues: 16 }
```

渲染顺序固定为 `1-instructions → 2-topics → 3-timelines → 4-values`（`consolidation.ts:226-265`），
每个块有独立预算，超了就按规则裁剪（时间线被裁时**优先保留与问题记录相连的事件**，其次最新的）。

---

## 四、和我们现在的模型对照

| 维度 | 我们（dsh-loom） | Mnemon | 差距性质 |
|---|---|---|---|
| 写入 | 生成 observation（句内展开 + 跨轮聚合） | **只存原文** + 一次"值得存吗"判定 | 路线相反 |
| 判定时机 | 写入时判冲突/supersede | **每次读**对候选重判 needed + superseded | 我们读时不做二次判定 |
| 判定成本 | 每候选要一次 LLM 或规则 | **一次请求上百条概率** | 结构性差距 |
| 候选引用 | 数组/字段 | **显式 id**（有对照依据） | 可抄 |
| 偏好 | 混在 fact/observation 里 | **独立 directives 块（1500 字）** + **tailored 问法** | 我们缺这一层 |
| 值历史 | supersede 抛旧条 | **facts 保留整条值线**，矛盾显式标注 | 我们丢掉了历史 |
| 预算 | 条数 + 总字符 | **按块分预算**（4 块各有上限） | 可抄 |
| 线索 | threads（`part_of` 归项目） | threads（子话题，**强制具体**，复用 id） | 结构相近 |

**结论：我们的"四层"（价值/索引/召回/生命周期）和它的"四块"（instructions/topics/timelines/values）
是同一件事的两种切法，但它在两个地方比我们狠：**

1. **判定粒度到"每个候选两个问题"**，而且读时重判；
2. **偏好与值历史是独立层**，不是事实的附属。

---

## 五、可落地的三件事（按性价比排序）

### P0 · 加一个 `tailored` 问法（成本最低，直击最弱项）

我们已经有注入管线，只差一个**问题模板**：当问题是"建议/推荐/怎么做"时，
把候选的判定问题从"这条回复要不要用"换成"用它会让回复更贴合这个人吗"。

- 依据：他们 phase 1 用前者只有 **6.7%** 命中；换成后者才让偏好类问题可用。
- 验证：LongMemEval preference 只有 7 题 → 不可验证。**改用 LoCoMo 开放域（96 题）+ 我们自己的偏好用例集**。

### P1 · `facts` 的值历史（key · attribute）

我们现在 supersede 是**抛旧条、立新条**，历史只剩 `valid_to`。
它保留 `key: date value; date value (contradicts)` 一条线——**回答"以前是多少、什么时候变的"直接可读**。

- 对我们的价值：这正是"知识更新"类问题的标准形态（我们 LME KU 82.4%，还有空间）。
- 实现成本：schema 加一张 `value_history(key, value, date, conflict)` 或复用 edge。

### P2 · 廉价扫描通道

它有两级：**扫描用 120–160 字符摘要**（`judge.ts:65,77`），**正式判定用 600 字符**（`judge.ts:45`）。
而且 `recallText()` 会把 JSON 元数据行与 UUID 去掉（`judge.ts:71-74`）——纯粹为了省 token。

- 对我们的价值：我们每次注入 4k tok，候选池大时可以用"摘要扫描 → 少数细判"两段式。
- 但这需要"一次判很多条"的接口，我们没有 → **属于 P1 之后的工程改造**。

---

## 六、不该照搬的

| 项 | 原因 |
|---|---|
| Jev / TypeSafe 概率接口 | 商业 API（`TYPESAFE_API_KEY`）；它的"replica"用第二个 DSH 实例替身，成本不低 |
| 完全不做写入时聚合 | 我们的实测：observation +14.9、跨轮聚合 +6.1 是在**弱选择**前提下拿到的；两边前提不同，不能直接否定 |
| 长答案风格 | 官方 F1 0.2555（我们 0.5631）；用户要的是答对，不是 F1，但也不能靠"长"来蒙判官 |

---

## 七、一句话总结

> **它最值钱的不是"保留原文"这个主张，而是"判定被做成了批量、可概率化、可阈值化的一件事"。**
> 我们缺的不是存储结构，是**读时对每个候选做两三个廉价的、可比较的判断**这个环节。

---

## 八、出处

| 内容 | 位置 |
|---|---|
| 论文 | arXiv 2609.36059（2026-09-28），16 页 |
| 研究仓库 | `github.com/Grivn/mnemon-memory-agent`（MIT，master） |
| 判定问题库 | `plugins/dsh-mnemon-strategy-jev-optmem/src/judge.ts` |
| 判定接口/校验 | `plugins/dsh-mnemon-agent-loop-jev/src/decisions.ts` |
| 预算策略 | `plugins/dsh-mnemon-strategy-jev-context/src/index.ts:10-15,67` |
| 整合与块预算 | `plugins/dsh-mnemon-strategy-jev-optmem/src/consolidation.ts:75-83,183,226-265` |