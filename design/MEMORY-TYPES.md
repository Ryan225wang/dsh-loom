# 记忆要不要按类型分开处理：调研与方案

> 2026-12-05 · 调研对象：CoALA（认知科学）、LangGraph/LangChain（工程）、dsh-mnemon（产品）
> 每条结论附出处；未核实的不写。

---

## 一、三套分类法，先看它们的**处理差异**而不是名字

### ① CoALA —— 认知科学的四分法（论文原文）

arXiv 2309.02427v3《Cognitive Architectures for Language Agents》（Sumers, Yao, Narasimhan, Griffiths）

| 类型 | 论文原文定义 | 它回答什么 |
|---|---|---|
| **Working** | "maintains active and readily available information as symbolic variables for the current decision cycle" | 这一轮此刻要用什么 |
| **Episodic** | "stores experience from earlier decision cycles … history event flows, game trajectories" | 以前发生过什么 |
| **Semantic** | "stores an agent's knowledge about the world **and itself**" | 世界/自己是什么样 |
| **Procedural** | Soar 里是 "the set of rules that can be applied to working memory to determine the agent's behavior" | 该怎么做 |

**注意**：CoALA 的 procedural 在符号系统里是"产生式规则"，在 LLM 语境下**通常落到系统提示词/代码/权重**上，不是"存进记忆库的文本"。这一条对我们后面判断"技能该不该入库"很关键。

### ② LangGraph / LangChain —— 工程三分法

来源：<https://docs.langchain.com/oss/python/concepts/memory>（实抓，页面表格原文）

| Memory Type | What is Stored | Agent Example |
|---|---|---|
| Semantic | Facts | Facts about a user |
| Episodic | Experiences | Past agent actions |
| Procedural | Instructions | **Agent system prompt** |

同一页还有两条比分类本身更有价值的内容：

1. **两种写入时机**："on the hot path"（回答前同步写）vs "as a background task"（异步后台写），并明确说两者有权衡。
2. **Semantic 的两种管理形态**：
   - **Profile** —— "a profile (one JSON document)"，**单文档、覆盖式**
   - **Collection** —— "a collection of small records"，**多条记录、可检索**

> 这两条才是工程上真正分叉的地方：**同一类"事实"，存成 Profile 还是 Collection，处理方式完全不同。**

### ③ dsh-mnemon —— 产品四分块（源码实证）

来源：`plugins/dsh-mnemon-strategy-jev-optmem/src/consolidation.ts:75-83`（提示词）、`:183`（预算）

| 块 | 内容 | 硬预算 |
|---|---|---|
| **records** | 原始带日期对话，不重写 | 判定后取 ≤8 条 / 6000 字符 |
| **events → threads** | 发生了什么；每条一句话 ≤30 词，挂到具体子话题 | timelines 3500，每 thread 1500 |
| **facts（值历史）** | `thing · attribute` 的值随时间变化，矛盾显式标 `conflict` | values 1500 |
| **directives** | 用户对助手的长期指令与持久偏好 | instructions 1500 |

它把"偏好"**从事实里拆出来单独一层**，而且给了独立的问法（`tailored`：用它会不会让回复更贴合用户）。

---

## 二、横向对照：差异在六个处理维度上

| 维度 | 事实（semantic） | 偏好/指令（directive） | 事件/经历（episodic） | 技能（procedural） |
|---|---|---|---|---|
| **写入时机** | 热路径或后台（LangGraph 明确两种） | 热路径（用户当下说的） | 后台整理 | **不入库**（LangGraph 显式存 system prompt） |
| **存储形态** | Profile 单文档 **或** Collection 多条 | 单文档（画像） | 多条记录/时间线 | 代码/提示词/技能文件 |
| **是否常驻** | 否，按需检索 | **是**（Mnemon directives 常驻 1500 字） | 否 | 是（进系统提示） |
| **检索方式** | 语义/词法/实体 | **不检索**（匹配不上，撞运气） | 语义 + 时间序 | 由 agent 显式调用 |
| **失效方式** | 值历史 + 冲突标记 | 被新偏好覆盖 | 时间线自然排序 | 版本化替换 |
| **预算** | 小（每条 ≤1 行） | 小且固定 | 中 | 不占记忆预算 |

**一句话**：分类的意义不在"贴标签"，在于**这六个维度上的处理不同**。只加一个 `type` 字段而不改处理，等于没做。

---

## 三、我们现状：已有分类，但没有分处理

我们当前的字段与结构：

| 已有 | 语义 | 处理是否分化 |
|---|---|---|
| `category`: user / fact / lesson / topic | 粗分类 | ❌ 只影响 importance 与 τ 衰减，检索/注入完全同构 |
| `kind`: note / digest / observation | 来源形态 | 部分（observation 是单元） |
| `directive`（v15 新加） | 偏好 | ✅ 常驻块，不参与排序 |
| `value_key` + `value_history`（v15） | 值历史 | ✅ 有独立渲染 |
| 线索 thread / 项目 project | 事件线 | ✅ 有独立工具与渲染 |
| 教训 lesson | —— | ❌ 和 fact 一样处理 |

**结论：事实 / 偏好 / 事件 已经分化了；技能与教训还没有。**

---

## 四、建议的分类（5 类 + 1 个"不该进库"）

| 类 | 单位 | 写入 | 存储 | 注入 | 检索 |
|---|---|---|---|---|---|
| **事实 fact** | 一条结论 + 可选 `value_key` | 显式或抽取 | Collection | L2 检索命中 | 三通道 |
| **偏好 directive** | 一条祈使句 | 显式（工具参数）+ 句式识别 | 单列 `directive=1` | **常驻**（≤3 条 / 420 字） | 不检索 |
| **事件 event / 线索 thread** | 一个子话题 + 时间线 | 后台抽取（已有） | thread + part_of | 按需（`memory_threads`） | 语义 + 时间序 |
| **教训 lesson** | 一条"别这么干" | 显式（用户纠正时） | 复用 fact 表 + `category=lesson` | **优先级高于 fact 同分时** | 三通道 + 触发词 |
| **技能 skill** | ❌ **不进记忆库** | —— | DSH skills | 由 agent 显式加载 | —— |

### 为什么技能不该进记忆库（最重要的一条判断）

1. **CoALA 的 procedural 在 LLM 语境下是系统提示/代码**，不是检索出来的文本。
2. **LangGraph 的 procedural 明确落成 "Agent system prompt"**，不是 store 里的一条记录。
3. **DSH 本身已有 skill 机制**（skill 目录 + `skill` 工具 + `SKILL.md`），我们的库再存一份就是双份真相，必然不同步。

**但有个折中值得做**：记"技能的使用经验"而不是技能本身。

```
技能：自建服务器搭建    ← 在 DSH skills 里
经验：它的第 3 步在 CGNAT 环境下不适用   ← 这条才是记忆
```

也就是 procedural 的**元数据/教训**进记忆库，procedural 的**内容**留在 skills。

### 教训（lesson）现在的处理是错的

`lesson` 目前与 `fact` 完全同构。但两者的**触发方式不同**：
- fact 是"问到了才需要"
- lesson 是"**做之前就该看到**"——它的价值在"防止重复犯错"，而重复犯错的场景往往**不会用教训里的词去提问**

这正是"偏好"当初遇到的问题（词法匹配不上）。**教训应该和偏好一样走"常驻/强触发"通道，而不是靠检索。**

---

## 五、落地顺序（按性价比）

| 阶段 | 做什么 | 依据 | 验收 |
|---|---|---|---|
| **P0 ✅ 已做** | `lesson` 升级为强触发通道（语义匹配 + 动作意图决定条数） | 教训的价值在防错，不在被问到 | 15 条真实教训、请求不含关键词：**语义 67% > 词法 47%**；top-5 达 80%。见 `eval/bench/bench/REPORT-LESSON-TRIGGER.md` |
| **P1** | 事实拆 Profile / Collection 两形态 | LangGraph 明确区分；我们的 `user` 类其实是画像 | 画像类问题（"我是谁/我的偏好/我的环境"）答题率 |
| **P2** | 技能的"经验"入口：`skill_experience` 单元，链到 skill 名 | procedural 内容留 skills，经验进库 | 需要先有 skills 使用记录，暂缓 |
| **❌ 不做** | 把技能正文搬进记忆库 | 双份真相，必不同步 | —— |

---

## 六、必须说清的局限

1. **没有直接证据证明"分类越多越准"**。三套方案都是*设计主张*，公开的消融里我没有找到"分类 vs 不分类"的对照实验。
2. Mnemon 的四块是**产品选择**，它论文里的消融是"原始记录 vs 写入时建图"，**不是**"分四块 vs 不分块"。
3. 所以这件事应按**工程收益**判断（能不能防错、能不能答画像题），而不是按"认知科学这么分"。

---

## 七、出处

| 内容 | 出处 |
|---|---|
| CoALA 四分法与原文定义 | arXiv 2309.02427v3（PDF 实抓，pp.1-9） |
| LangGraph 三分法表、hot path / background、Profile vs Collection | <https://docs.langchain.com/oss/python/concepts/memory> |
| Mnemon 四分块与预算 | `Grivn/mnemon-memory-agent` → `plugins/dsh-mnemon-strategy-jev-optmem/src/consolidation.ts:75-83,183` |
| 我们现有的 directive / value_history | 本仓库 `src/lib/lifecycle/{preference,values}.js`、schema v15 |