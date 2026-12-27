# Agent 记忆方案综述（2026 年 12 月）

> 范围：不限 DSH、不限具体 agent 框架，覆盖 2023–2026 年的代表性论文、工程实现与评测基准。
> 写作原则：**每个数字都标注来源**；未核实的条目明确标记；对"相对提升 X%"这类不可横比的数字保持怀疑。

---

## 摘要：十条结论

1. **记忆已经不是 RAG 的变体，而是"系统资源管理 + 持续学习"的接口。** 2026 年的两篇 TMLR/ACL 综述（[2602.06052](https://arxiv.org/abs/2602.06052)、[2605.06716](https://arxiv.org/abs/2605.06716)）都把叙事从"存什么"推向"如何治理"。
2. **工程侧已经收敛成四段流水线**：抽取 → 巩固 → 检索 → 注入。剩下的分歧不在流程，而在"写入由谁决定"（自动 / 显式 / 人工）。
3. **学术侧的真正分歧是"建边时机"**：离线建图（HippoRAG，索引贵、查询便宜）vs 写入时建边（A-MEM / Zep，查询便宜、写放大且错误沿边传播）。
4. **多数头条数字是成本-精度前沿的平移，不是纯精度突破。** Mem0 的 −91% p95 延迟 / >90% token 节省，HippoRAG 的便宜 10–30× 快 6–13×，这些比 accuracy 更能说服人。
5. **自评与他评严重分裂。** 各家在自己论文里都是 SOTA；放到第三方基准 MemoryAgentBench 上，Mem0 21.1 / Zep 24.0 / MemGPT 28.3（GPT-5-mini 同场 60.6），头部商业系统排在末位。
6. **评测协议本身对分数的贡献可能大于方法。** 只换 judge 能移动 7.2 分，只换答案 prompt 能移动 9.3 分（[2611.19199](https://arxiv.org/abs/2611.19199)）；换评分口径（source-aware vs reference-only）能移动 2.4–12.7 分（[2610.05343](https://arxiv.org/abs/2610.05343)）。
7. **LoCoMo 已经饱和而失去区分度**（最好系统 94.37%，人类 87.9），但同一批 agent 在多 session 闭环基准 MemoryArena 上表现很差——这是典型的构造效度危机。
8. **最被引用、最缺验证的机制是"遗忘"。** MemoryBank 的艾宾浩斯曲线几乎没有基准数字；而唯一标准化的冲突/覆写题库（FactConsolidation）上，所有方法多跳最多 28%。
9. **读取端（reader）常被误诊为检索端。** LongMemEval 在 oracle 检索下仍有最多 10 点差距；Regimes 论文进一步指出 LongMemEval-S 的主导失败是"证据已在上下文里但答错"，即 reconciliation 而非 retrieval。
10. **便宜方案并未被证明更差。** SAG-Mem 构建期零模型推理（BM25 + 证据引导扩展），在 LoCoMo 83.08 / LongMemEval 80.20 上超过多数重管线——这条对自研插件最实用。

---

## 0. 可信度声明

| 等级 | 含义 | 本文中的典型内容 |
|---|---|---|
| ✅ 已核实 | 我实际抓取了 arXiv abs / API 原文 | 所有 arXiv 编号、论文摘要中的数字、GitHub star 数 |
| ⚠️ 二手 | 来自综述/博客转述，未取原文 | 部分基准的构造细节、产品功能描述 |
| ❌ 未核实 | 只见到名字或线索 | 个别新基准的题量、部分商业产品能力 |

**三条硬提醒**（贯穿全文）：

- arXiv 编号全部经 `export.arxiv.org` API 复核，标题对得上才写入。
- star 数是抓取时点（2026-12-01）快照，且本轮检索中该指标明显膨胀，**不与质量挂钩**。
- 跨论文的"相对提升 X%"**不可横比**：基线、评委、数据分布三者只要有一个不同，数字就不可加。

---

## 1. 问题定义：为什么"记忆"是系统问题而不是提示词问题

三个物理约束决定了记忆必须是系统问题：

1. **窗口有限**：上下文窗口是硬上限，且注意力成本随长度超线性增长。
2. **注意力不均**：长上下文存在"中间遗忘"，塞得进 ≠ 用得上。
3. **跨会话为零**：新会话默认从空白开始；DSH 这类 agent runtime 尤其如此（我实测本机 DSH 的 Host Service 目录中**没有任何 memory 服务**，只有 compaction）。

由此派生出记忆的四个动作，构成后文所有方案的坐标系：

| 动作 | 关键决策 | 失败模式 |
|---|---|---|
| **写** | 谁来写（自动抽取 / 模型显式调用 / 人工 curated）、写什么粒度 | 写放大（token 爆炸）、污染、写错无法回溯 |
| **存** | 存哪（参数 / 上下文 / 向量 / 图 / 文件 / 事件日志） | 结构僵化、schema 演进、删除困难 |
| **取** | 何时取（每步自动 / 按需工具）、取多少、如何排序 | 召回噪声、漏召回、注入撑爆预算 |
| **忘** | 何时降权、覆写、过期、删除 | 旧事实残留、冲突无法消解 |

**任何记忆方案，本质都是这四个动作上的一组取舍。** 后文的分类、对照与评测，全部可以映射回这张表。

---

## 2. 概念框架：三篇综述的分歧与统一

### 2.1 三套框架对照

| 框架 | 出处 | 切分维度 | 好处 | 短板 |
|---|---|---|---|---|
| **CoALA** | [2309.02427](https://arxiv.org/abs/2309.02427)（TMLR） | 信息存储（工作记忆 + 长期记忆）/ 动作空间（内部、外部）/ 决策循环 | 术语统一，能横向比较不同 agent | 概念框架，不给写入/遗忘算法 |
| **生命周期视角** | [2610.35089](https://arxiv.org/abs/2610.35089) | 记忆生命周期 × 存储基质 × 系统角色 | 强调构建/维护/检索/巩固/遗忘/治理全链路 | 覆盖面广导致单机制深度不足 |
| **基质-机制-主体** | [2602.06052](https://arxiv.org/abs/2602.06052)（TMLR） | 记忆基质（参数 vs 外部）× 认知机制（感官/工作/情景/语义/程序）× 记忆主体（用户中心 vs agent 中心） | 同时容纳"记住用户"和"积累经验"两类目标 | 对同期并行工作有后见之明式归类风险 |
| **存储→反思→经验** | [2605.06716](https://arxiv.org/abs/2605.06716)（ACL 2026 Findings） | 演化三阶段：轨迹保存 → 轨迹精炼 → 轨迹抽象 | 解释了"为什么记忆研究从 OS 工程漂向认知科学" | 三阶段划分有目的论色彩 |

**我的统一建议**：用 **2602.06052 的"基质 × 机制 × 主体"做强分类**，用 **2605.06716 的三阶段做时间轴**，用 **CoALA 做术语表**。三者不冲突，分别回答"存在哪 / 是什么 / 到哪一步了"。

### 2.2 四种存储基质及其真实取舍

| 基质 | 代表 | 优势 | 代价 | 适用 |
|---|---|---|---|---|
| **参数化**（权重 / 激活） | Titans（[2501.00663](https://arxiv.org/abs/2501.00663)，>2M 上下文）、MemOS 的 parameter 级记忆 | 推理零检索开销、泛化平滑 | 不可审计、难删除（隐私/遗忘权）、灾难性遗忘、需改架构训练 | 模型厂商，不是插件作者 |
| **上下文内**（压缩后塞回） | ReadAgent（[2402.09727](https://arxiv.org/abs/2402.09727)，3.5–20× 有效上下文）、RECOMP（[2310.04408](https://arxiv.org/abs/2310.04408)，可压到 6%） | 零基础设施、延迟最低 | 有损且**损失发生在写入时**、不可恢复 | 长文档阅读 |
| **外部结构化**（向量/图/文件/事件日志） | Zep、HippoRAG、A-MEM、Mem0、MemoryBank | 容量近乎无限、可审计、可更新 | 检索召回瓶颈 + 索引成本 | 99% 的工程实现 |
| **结构化编排**（agentic） | MemGPT（[2310.08560](https://arxiv.org/abs/2310.08560)）、A-MEM（[2502.12110](https://arxiv.org/abs/2502.12110)） | 适应性强，无需为每个任务改架构 | 多一次 LLM 决策 = 多一次失败模式与延迟 | 探索期 / 研究 |

> 关键判断：**这四类不是演进序列，而是同一条成本-精度前沿上的不同取点。** ①④ 省基础设施但吃模型能力，②③ 吃基础设施但把负担前移到索引/训练时。

---

## 3. 学术脉络：三条演化线

### 3.1 论文总表（全部经 API 复核）

| 名称 | 年份 / 出处 | 核心机制 | 摘要级量化结论 |
|---|---|---|---|
| [MemGPT](https://arxiv.org/abs/2310.08560) | 2023 | 借 OS 分层内存做"虚拟上下文管理"，靠中断与函数调用在层间搬数据 | 摘要未给数字 |
| [MemoryBank](https://arxiv.org/abs/2305.10250) | 2023 | 用艾宾浩斯遗忘曲线建模记忆强度，按时间与重要性遗忘/强化 | 摘要未给数字（评估以模拟对话 + 定性为主） |
| [Generative Agents](https://arxiv.org/abs/2304.03442) | 2023（UIST） | 记忆流（完整经历）+ 反思合成高层记忆 + 动态检索驱动规划 | 消融显示 observation/planning/reflection 各自关键 |
| [Reflexion](https://arxiv.org/abs/2303.11366) | 2023 | 不更新权重，用语言化反馈把反思文本写入情景记忆缓冲 | HumanEval **pass@1 91%**（此前 SOTA GPT-4 为 80%） |
| [CoALA](https://arxiv.org/abs/2309.02427) | 2023（TMLR） | 认知架构框架：记忆组件 + 动作空间 + 决策循环 | 概念框架，无实验 |
| [ReadAgent](https://arxiv.org/abs/2402.09727) | 2024 | 划记忆片段边界 → 压成 gist → 需要细节时回查原文 | 有效上下文扩展 **3.5–20×** |
| [RECOMP](https://arxiv.org/abs/2310.04408) | 2023 | 检索文档先压成摘要再入上下文，无关时返回空串 | 压缩率低至 **6%** 而性能损失极小 |
| [HippoRAG](https://arxiv.org/abs/2405.14831) | 2024（NeurIPS） | 海马体索引：LLM 抽三元组建 KG + Personalized PageRank 一次多跳 | 多跳 QA 最多 **+20%**；比 IRCoT 便宜 **10–30×**、快 **6–13×** |
| [HippoRAG 2](https://arxiv.org/abs/2502.14802) | 2025（ICML） | 加深段落级整合，修补图方法在基础事实回忆上的退化 | 联想类任务 **+7%**，事实性不退化 |
| [Zep / Graphiti](https://arxiv.org/abs/2501.13956) | 2025 | 时序知识图谱：融合非结构化对话与结构化业务数据，保留历史关系 | DMR **94.8% vs MemGPT 93.4%**；LongMemEval 最高 **+18.5%**，延迟 **−90%** |
| [Mem0](https://arxiv.org/abs/2504.19413) | 2025 | 动态抽取—巩固—检索；图变体捕捉关系结构 | LLM-as-Judge 相对 OpenAI **+26%**；图变体仅 **+2%**；p95 **−91%**、token **−90%** |
| [A-MEM](https://arxiv.org/abs/2502.12110) | 2025（NeurIPS） | Zettelkasten 式自组织笔记网络：写入时生成笔记并自动建链，新记忆可"演化"旧记忆 | 摘要未给具体百分比 |
| [MemOS](https://arxiv.org/abs/2507.03724) | 2025 | 把记忆当系统资源调度：MemCube 统一明文/激活/参数三级记忆 | 系统与框架性论文，摘要无对比数字 |
| [Titans](https://arxiv.org/abs/2501.00663) | 2024 | 神经长期记忆模块 + 注意力（短期）双系统，测试时学习 | 可扩展到 **>2M** 上下文 |

### 3.2 三条线的分工

**① 容量线**：MemGPT → ReadAgent / RECOMP → Titans。
解决"塞不下"。演进方向从"外部搬页"（工程）到"压进窗口"（有损）再到"写进权重"（参数化）。

**② 结构线**：Generative Agents → MemoryBank → HippoRAG → Zep → A-MEM → Mem0。
解决"找不准"。演进方向从"平铺记录 + 打分检索"到"图结构 + 时序边"再到"自组织笔记网络"。

**③ 学习线**：Reflexion → 经验/技能抽象 → MemOS / 2026 两篇综述。
解决"记得但没变强"。这是 2026 年真正的新东西：记忆的产出不再是"事实"，而是**可复用的经验与技能**。

> 三条线的关系：① 管窗口，② 管检索，③ 管成长。**做插件的人最容易在 ② 上内卷，而 ③ 才是 2026 年的增量空间。**

---

## 4. 工程生态

### 4.1 通用框架（元数据经 GitHub API 核实）

| 方案 | 类型 | 存储 | star（2026-12-01） | 许可 |
|---|---|---:|---:|---|
| [Mem0](https://github.com/mem0ai/mem0) | 开源库 + 云 | 向量 + 可选图 | 69,861 | Apache-2.0 |
| [Cognee](https://github.com/topoteretes/cognee) | 开源平台 | 知识图谱 + 向量 | 33,779 | Apache-2.0 |
| [Graphiti](https://github.com/getzep/graphiti)（Zep 内核） | 开源库 | 实时时序 KG | 33,223 | Apache-2.0 |
| [Letta](https://github.com/letta-ai/letta)（原 MemGPT） | 有状态 agent 平台 | 记忆块 + 归档 | 25,611 | Apache-2.0 |
| [MemOS](https://github.com/MemTensor/MemOS) | 框架 | 明文/激活/参数三级 | 12,553 | Apache-2.0 |
| [OpenViking](https://github.com/volcengine/OpenViking) | 服务端上下文库 | Memory + RAG + Skill 统一 | 43,098 | AGPL-3.0 |
| [Supermemory](https://github.com/supermemoryai/supermemory) | 开源 + 云 + 本地单二进制 | facts + profile + 文档 RAG | ~31.9k | MIT |
| [Memori](https://github.com/MemoriLabs/Memori) | 开源 + 云 + MCP | entity / process / session 三级归因 | ~17.8k | Apache-2.0 |
| [MemU](https://github.com/NevaMind-AI/memU) | 开源 sidecar | Markdown wiki + 独立 skill track | ~14.6k | Apache-2.0 |
| [Memobase](https://github.com/memodb-io/memobase) | 开源 + 云 | **以用户画像为记忆单位** + 事件时间线 | ~3.0k | Apache-2.0 |
| [memary](https://github.com/kingjulio8238/Memary) | 研究型开源 | memory stream + entity store（Neo4j） | ~2.7k | MIT |
| [MemoryOS](https://github.com/BAI-LAB/MemoryOS) | 研究型开源 + MCP | 短/中/长三层，**靠"热度"晋升** | ~1.6k | Apache-2.0 |
| [A-MEM](https://github.com/agiresearch/A-mem) | 研究型开源 | Zettelkasten 原子笔记 + 写入即建链 | ~1.2k | MIT |
| [LangMem](https://github.com/langchain-ai/langmem) | 开源库 | 记忆 = namespace/key 下的 JSON 文档 | ~1.8k | MIT |
| [MCP Memory Server](https://github.com/modelcontextprotocol/servers/tree/main/src/memory) | 协议参考实现 | 本地 JSONL 知识图谱，**零 LLM** | — | MIT |
| AWS Bedrock AgentCore Memory | 全托管 | 短期 events + 长期 records，**策略即配置** | — | 商业 |

> 除前六行外，star 数为同一日（2026-12-01）抓取的近似值，仅示量级。**已废弃但值得注意**：Motorhead（已明写 deprecated）、Redis Agent Memory Server V0（已被不兼容的新产品取代）。

### 4.2 DSH 生态（前序工作的结论）

DSH 本体**没有内置跨会话记忆**（只有 compaction）。社区已填补：GitHub 上 `topic:dsh-plugin` + `topic:memory` 约 **725** 个仓库，"memory" 进仓库名且带 dsh 的约 **1209** 个。

按思路分 13 类，头部代表：

| 类型 | 代表（star 为快照） | 关键设计 |
|---|---|---|
| 全功能框架 | [dsh-mnemon](https://github.com/omdsh-dev/dsh-mnemon)（1179）、[dsh-memory-evolve](https://github.com/csyangwen/dsh-memory-evolve)（931） | 五轨记忆 + 技能自进化；可插拔 source/strategy |
| 可审计 / 证据链 | [memory-eternal](https://github.com/EternalNight996/memory-eternal)（233）、[dsh-memento](https://github.com/PerryLink/dsh-memento)（147）、[dsh-engram](https://github.com/kenz1117/dsh-engram)（82） | 先审后入库 + 不可篡改审计；**22 个窄工具** + 证据门 |
| Markdown 可读 | [dsh-memoir](https://github.com/Qinling-Melon-Farmers/dsh-memoir)（42）、[dsh-plugin-memory](https://github.com/justhalfbit/dsh-plugin-memory)（18） | BM25 + 缓存友好 + 专题文件渐进披露 |
| 分层 / 遗忘 | [dsh-memory-tiers](https://github.com/1129742588/dsh-memory-tiers)（15）、[dsh-layered-memory](https://github.com/JunNanLYS/dsh-layered-memory)（22） | "忘掉无关的才省钱"；生活/工作记忆隔离 |
| 陪伴 / 角色 | [dsh-fish-memory](https://github.com/Yuuyuko-uu/dsh-fish-memory)（558）、[dsh-memu-memory](https://github.com/Tkingxiao/dsh-memu-memory)（15） | **会淡忘、会不确定、只知道它该知道的事** |

完整 73 仓库目录见同目录 [dsh-memory-catalog.md](dsh-memory-catalog.md)。

### 4.3 文件即记忆：编码 agent 的四代做法

这是最被学术综述忽略、却在实际工作中用得最多的一条线。它不叫 memory，但就是 memory——**纯文本、随仓库走、人工或 agent curated 的程序性记忆**。

| 代 | 代表 | 记忆模型 | 何时加载 | 写入 |
|---|---|---|---|---|
| 一 | [AGENTS.md](https://agents.md/) | 无 schema 的纯 Markdown，可嵌套 | **目录树上最近一份**全文注入 | 人工 |
| 二 | [Claude Code CLAUDE.md](https://code.claude.com/docs/en/memory.md) | 四级作用域：managed policy → user → project → local；`.claude/rules/*.md` 可按路径作用域 | 启动全文加载（官方建议 <200 行），`/compact` 后**重新从磁盘读取并重注入** | 人工（`/init`、`/memory`） |
| 三 | Cursor Rules | `.cursor/rules/*.mdc` + frontmatter | **四种成本模型**：`alwaysApply` 全量 / `globs` 按文件命中 / `description` 让 agent 判断 / 手动 `@` | 人工 |
| 四 | [Claude Code auto memory](https://code.claude.com/docs/en/memory.md) + [Letta MemFS](https://docs.letta.com/concepts/memfs/index.md) | `memory/` 下 `MEMORY.md` 作索引 + 每主题一文件（frontmatter `type` 分 user/feedback/project/reference）；Letta 更彻底——**记忆就是一个 git 仓库** | 索引的前 200 行 / 25KB 起注，主题文件按需读 | agent 自写；Letta 要 `commit + push` 才算成为记忆 |

**三个立刻可抄的设计**：

1. **上下文预算硬约束 + 强制自压缩**。Claude Code 的 `MEMORY.md` 超限时不是静默截断，而是报错让模型自己重写索引——把"遗忘"变成一次显式的写作任务。
2. **声明式加载契约**。Cursor 的 `alwaysApply / globs / description` 把"何时加载"从代码逻辑变成 frontmatter，四种成本模型一目了然。这比"每轮全量检索"精细得多。
3. **索引 + 按需展开**。`MEMORY.md` 只放索引，正文单独成文——这是渐进披露在记忆上的直接应用（DSH 社区里 `dsh-plugin-memory` 也是同一路子）。

**共同短板**：只增不减、无检索、无冲突消解、跨项目不共享；且"agent 是否会遵守指令"完全不可控。Claude Code 官方文档对此很诚实：**记忆是上下文，不是强制配置，不保证严格遵守**——要硬约束得用 hook。

> 这条线最重要的启示：**"可读、可 diff、可回滚"本身就是一种记忆能力**，而且比向量检索更能建立信任。凡是走向大规模使用的方案，几乎都能让人直接打开看。

### 4.4 共识与分歧

**已经收敛的七点**（二十多个方案里找不到反例）：

1. **四段式骨架固定**：抽取 → 存储 → 检索 → 注入。文件派只是把"抽取"交给 agent 或人、把"检索"退化成索引 + 文件名导航。
2. **两层时间尺度是默认**：短期（session / thread / working）+ 长期（跨会话）。三层方案（MemoryOS 短/中/长、MemOS L1/L2/L3）都是"两层 + 一个更高抽象"的同构变体。
3. **写入侧做重活、读取侧做轻活**。抽取/摘要/去重/建链前移；读路径只做召回 + 少量 rerank。**把 LLM 放在读路径反复推理的主流方案基本消失**——延迟和成本扛不住。
4. **混合检索取代纯向量**：语义 + BM25/FTS5 + 结构化信号（图遍历、实体匹配）多路并行再融合。串形的"vector-first 再 rerank"正在被并行融合取代。
5. **记忆必须对人类可检查**：Markdown / JSON / JSONL 明文成为主流。MemOS 直接把"不是黑盒 embedding store"写进 README 当卖点。
6. **部署双轨 + MCP 成第二接口**：开源库与托管服务成对出现；MCP 是把"服务"塞进不改造成本最低的客户端的事实标准。
7. **溯源是基本要求**：Graphiti 的 episode provenance、Cognee 的 `source` 标签、AWS 的 event→record 链——都在回答"这条记忆从哪来"。

**仍分歧的七点**（选型必须自己拍板）：

| 分歧 | A 派 | B 派 | 判据 |
|---|---|---|---|
| **写入时机** | 自动抽取（Mem0、Cognee、Zep、AWS） | 显式工具调用（LangMem hot path、MCP Memory Server）；第三派人工 curated（CLAUDE.md、AGENTS.md） | 噪声容忍度 vs 漏记代价；**错了谁负责** |
| **要不要"忘"** | 只增不减、靠排序压制（Mem0 2026-04 起的 **ADD-only**） | 主动失效/删除（Graphiti 关窗不删、AWS TTL、Supermemory 自动遗忘、MemoryOS 热度衰减） | 可审计 vs 省上下文，工程上直接冲突 |
| **写入是否必须 LLM** | 是（Mem0、Zep、AWS 内置策略） | 否（MemU 明确 service 零 LLM；Memobase 压到固定 3 次；Cognee 有 GLiNER 路径；MCP Memory Server 完全无 LLM） | 抽取质量 vs 单位成本 |
| **存储基底** | 图（Zep、Cognee、MemoryOS） | 向量（Mem0、Supermemory）／文件（Letta、Claude Code、MemU） | 关系与时序 vs 延迟 vs 可 diff |
| **时效建模深度** | bi-temporal：事件时间与事务时间分开（Graphiti） | 单时间戳（Mem0）、纯 TTL（AWS）、完全不建模（多数文件派） | 能否回答"上周三这件事是否成立" |
| **记忆单位** | 事实（Mem0）／episode（Graphiti、AWS） | 文件（Letta）／**技能**（MemU skill track、MemOS L2/L3） | 产品形态 |
| **集成位置** | 库（易嵌入难治理） | 服务（易治理有网络跳数）／runtime 内置（体验好但强绑定）／协议（通用但最薄） | 团队规模与运维能力 |

> **"技能算不算记忆"是 2026 年新出现、尚未收敛的分歧。** MemU 与 MemOS 已把技能做成与记忆并列的一等对象，而多数方案仍停在"事实"层。

⚠️ **另一个必须提醒的事实：这一层的接口极不稳定。** Motorhead 已停止维护；Redis Agent Memory Server 的 V0 被重写且不兼容、迁移不复制既有记忆；Letta 的 V1 API server 已退休、源码迁到 `letta-code`。**做选型时应把"接口稳定性"当成一个评估维度，而不是假设这些 API 已定型。**

---

## 5. 评测：基准全景

### 5.1 十二个基准（元数据经核实）

| 基准 | 出处 | 规模 | 测什么 | 主指标 |
|---|---|---|---|---|
| [LongMemEval](https://arxiv.org/abs/2410.10813) | ICLR 2025 | 500 题；S≈115k tok/题，M=500 sessions≈1.5M tok | 5 能力：信息抽取 / 多会话推理 / 时序 / 知识更新 / 拒答 | QA accuracy、Recall@k、NDCG@k |
| [LoCoMo](https://arxiv.org/abs/2402.17753) | 2024 | 50 段对话，均 300 turns / 9K tok，最长 35 sessions | QA（单跳/多跳/时序/开放域/对抗）、事件摘要、多模态 | 归一化 **F1 部分匹配**；ROUGE + FactScore；MM-Relevance |
| [MemBench](https://arxiv.org/abs/2506.21605) | ACL 2025 Findings | 事实 8 类 + 反思 2 类；参与/观察双场景；10K / 100K 两档 | 记忆层级 × 交互场景 | Accuracy / Recall / Capacity / **Efficiency（WT + token）** |
| [MemoryAgentBench](https://arxiv.org/abs/2507.05257) | 2025（v4 2026） | 4 能力 × 11 数据集；含 355k / 534k / 262k 档 | 准确检索 / 测试时学习 / 长程理解 / **选择性遗忘** | accuracy / F1 / Recall@5 + 延迟 + 显存 |
| [PerLTQA](https://arxiv.org/abs/2402.16288) | SIGHAN 2024 | 141 profiles、8,593 题、30 角色 | 语义记忆 + 情景记忆的 分类→检索→综合 | wP/wR/wF1、Recall@K、MAP |
| [MSC](https://arxiv.org/abs/2107.07567) | 2021（FAIR） | 5 sessions/对话；test 30,382 utt | persona 一致性、多会话 | perplexity、engaging 率 |
| [PrefEval](https://arxiv.org/abs/2502.09597) | ICLR 2025 oral | 3,000 偏好对、20 主题、最长 100k | 偏好遵循（显式 + 隐式） | 生成/分类准确率 |
| [MemoryBench](https://arxiv.org/abs/2510.17281) | ICML 2026 | 20k cases、4 种输入输出形态 | 陈述性 + **程序性**记忆、显式/隐式反馈 | 效果 + 时间消耗 |
| [EverMemBench](https://arxiv.org/abs/2602.01313) | KDD'26 | 多人多群、>1M tok、2,400 QA | 细粒度召回 / 记忆意识 / 用户画像 | 三维度分项 |
| [MemGym](https://arxiv.org/abs/2605.20833) | 2026 | 5 track / 4 类 agent 场景 | **memory-isolated 增益**（同 reasoner 配对） | 配对 Δ、压缩比 |
| [MemoryArena](https://arxiv.org/abs/2602.16313) | ICML 2026 | 多 session 闭环，子任务显式互依 | 记忆驱动的后续决策 | 任务成功率 |
| [AFTER](https://arxiv.org/abs/2606.23127) | 2026 | 382 企业任务 / 6 职业 / 22 技能 | 程序性记忆 | 任务准确率 |

### 5.2 指标谱系：四层，别混用

| 层 | 常见指标 | 归一化建议 |
|---|---|---|
| 检索层 | Recall@k、NDCG@k、Memory Recall、检索命中率 | 这**是同一个东西的四种叫法**，报数时统一成 Recall@5/10 + NDCG |
| 端到端 | QA accuracy、归一化 F1、选择题 accuracy、judge score | 至少四种口径，**混用即不可比** |
| 效率 | WT（写入秒/操作）、PT/TPT（每轨迹 token）、p95 延迟、显存、压缩比 | 必须与质量同批跑，不能事后补 |
| 遗忘/冲突 | FactConsolidation-SH/MH、knowledge-update 子项 | 唯一标准化题库，且是所有人的地板 |

### 5.3 三个方法论陷阱

**陷阱一：judge 与 prompt 的方差大于方法差异。**
[2611.19199](https://arxiv.org/abs/2611.19199) 在完全相同的答案上做了受控实验：**只换 LLM judge 移动最多 7.2 分，只换答案 prompt 移动最多 9.3 分**。同一篇还发现，用 gpt-4o-mini 作答时记忆系统明显赢全上下文（79.7 vs 73.0），换成 gpt-4.1-mini 后两者打平（83.2 vs 83.1）——**"记忆是否优于长上下文"的结论取决于 reader 型号**。

**陷阱二：评分口径能造出 12 分的差距。**
[2610.05343](https://arxiv.org/abs/2610.05343) 对比"source-aware grading（评委可查原文）"与"reference-only grading（只对参考答案）"：同一批答案在 LongMemEval-S 上是 **95.0% vs 92.6%**，在 LoCoMo 上是 **90.91% vs 78.25%**。LoCoMo 上 **12.7 个百分点**的差距完全来自评分口径。

**陷阱三：基准饱和 ≠ 能力达成。**
LoCoMo 已被做到 94.37%（Synthius-Mem，[2604.11563](https://arxiv.org/abs/2604.11563)），超过人类 87.9 F1；但 MemoryArena 的结论是"**在 LoCoMo 上接近饱和的 agent，在闭环 agentic 场景中表现很差**"。MemGym 更给了一个诚实的反例：SWE-Gym 上记忆增益 ≈ 0（0.0 / −1.0 / −3.2 pp），因为"状态可以从文件系统重读"时记忆是信息中性的。

### 5.4 用数字说话：同一批系统，名次翻转

这是本综述最重要的一张表。**同一批商业/开源记忆系统，在两份榜单上的位置几乎相反。**

| 系统 | 自评（论文宣称） | 他评（MemoryAgentBench 总均） |
|---|---:|---:|
| MemGPT | Zep 论文中 DMR 93.4% | **28.3** |
| Zep | DMR 94.8% 胜 MemGPT；LongMemEval +18.5% | **24.0** |
| Mem0 | LOCOMO 上相对 OpenAI +26% | **21.1** |
| GraphRAG | — | 23.4 |
| GPT-5-mini（纯长上下文，无记忆） | — | **60.6** |

数据来源：[MemoryAgentBench 表 3](https://arxiv.org/abs/2507.05257)；Zep 数据见 [2501.13956](https://arxiv.org/abs/2501.13956)；Mem0 数据见 [2504.19413](https://arxiv.org/abs/2504.19413)。

**读法**：这不是说这些系统"假"，而是说它们**优化的是不同的构造**——自评多在"个性化对话召回"，他评在"增量多轮 + 四能力全覆盖"。**结论：任何单一 benchmark 的排名都不足以支撑选型。**

补充三个同向证据：

- **LongMemEval 的 oracle 实验**：即使把金标证据直接喂给 reader，不同读取策略仍差最多 10 点 → 读取是独立瓶颈。
- **Regimes**（[2606.10241](https://arxiv.org/abs/2606.10241)）：在 LongMemEval-S 上，"**证据已经在组装好的上下文里，但 reader 答错了**"是主导失败模式 → 优化索引的边际收益很低。
- **厂商自己都承认口径不同**：Mem0 的 README 明确声明其 benchmark 分数"反映托管平台，含开源 SDK 没有的专有优化"；Supermemory、MemOS、Memori 各自宣称 LongMemEval/LoCoMo 第一。**同一 benchmark 上的跨方案数字不可直接比较**（数据切分、答案模型、检索预算、是否允许多轮 agentic 检索都不同）。

> 唯一的好消息：Mem0（`mem0ai/memory-benchmarks`）与 Supermemory（`supermemoryai/memorybench`）都把评测框架开源了——这是目前少有的可复现入口。自研插件应当直接复用它们的数据切分与判分脚本，而不是自造一套。

---

## 6. 怎么给自己的记忆插件做评测（L0–L4）

核心原则：**固定同一个 reasoner，只替换 memory 模块，报配对差值**（MemGym 的 memory-isolated 思路）。

| 层 | 目标 | 用什么 | 报什么 |
|---|---|---|---|
| **L0 单元** | 确定性、幂等、删除、schema 演进 | 自建 100–300 条 `(旧事实, 新事实, 查询, 期望终态)` 编辑对，长度扫 6K/32K/262K；加 50 条"删除后必须拒答" | 通过率 + **终态正确率**（不是"检索到新事实"，而是"回答用了新事实"） |
| **L1 检索** | 主力迭代信号 | LongMemEval 的 Recall@5/10 + NDCG（带 evidence 标注）；PerLTQA 的 Recall@K（带 anchor，可做片段级） | session 级 recall + **片段级 recall**（两者差距大 → 切块粒度有问题）+ **oracle 上限** |
| **L2 端到端** | 对外主榜 | LongMemEval_S（115k，成本适中，5 项可分解）；MemoryAgentBench 的 AR + SF 子集（抓增量写入）；PrefEval 隐式子集（最容易翻车） | 分能力分项 + 总均 + n + 置信区间 |
| **L3 成本** | 工程决策依据 | MemBench 口径：WT、TPT；加 P50/P95 检索延迟、存储增长、压缩比 | **质量–token 曲线**，并按 reader 分档（LongMemEval 已证明 8B 与 GPT-4o 的最优预算差 6 倍以上） |
| **L4 回归** | 发布前必跑 | FactConsolidation 全长度档；多主体归因小集（EverMemBench 的失败模式）；no-memory / distractor-only / leakage-prone 三臂消融 | 衰减斜率（1×/5×/20× 历史长度），而非绝对值 |

**如果只能跑三件事**：LongMemEval_S 的 5 项分项 + FactConsolidation + 质量–token 曲线。前者给可比性，中者给最容易被忽略的能力地板，后者给工程决策依据。

**报告纪律**（否则结果不可比）：
- 固定并公开 judge 模型版本与 prompt（陷阱一）。
- 声明评分口径是 source-aware 还是 reference-only（陷阱二）。
- 声明是否在 prompt 里给了"新事实优先"这类护栏——MemoryAgentBench 明确给了，不给就不能横向比。
- 选择题与生成题分开报。

---

## 7. 八个关键张力与开放问题

1. **自动 vs 显式写入**：自动召回降低模型决策成本，但把治理压力转移到"噪声会不会污染上下文"。目前无公认最优解。
2. **建边时机**：离线索引查询便宜但不可演化；写入时建边可演化但写放大且错误沿边传播。**A-MEM 的"记忆演化"是双刃剑**：旧记忆被新记忆改写，提升自适应性，也破坏可追溯性——这与 2026 综述强调的 governance 正好对撞。
3. **遗忘缺少标准评测**。艾宾浩斯曲线是设计隐喻，不是经验律；唯一标准化的 FactConsolidation 上多跳最多 28%。**这是最明确的研究缺口。**
4. **多主体归因几乎未解**。EverMemBench 显示：即使给 oracle 证据，多跳推理在多人归因下只有 **26%**。
5. **时间语义**：没有显式版本语义时，光有时间戳不足以做时序推理（EverMemBench）。多数实现只有 `created_at`，没有 `valid_from / valid_to`。
6. **程序性记忆刚起步**：MemoryBench 区分了 declarative 与 procedural，AFTER 专门测企业流程，但工程实现几乎都停在"事实"层。
7. **成本模型缺失**：几乎没人报"每次会话的边际成本"，而这是决定插件能否默认开着的关键。
8. **隐私与删除权**：参数化记忆无法删除；外部存储的删除语义在多数方案里未定义（软删？真删？衍生摘要怎么办？）。

---

## 8. 对设计 DSH 记忆插件的启示

结合前两轮对 DSH 本体的实测（**无 memory 服务，只有 compaction**）与本综述：

**接缝已经给得很足**：`agent/created`（首轮注入）、`agent/pre-step`（waterfall，可替换进入本步的消息）、`system-prompt` 的 section/context、`session/event`（捕获）、`session/flush`（落盘确认）、`ctx.compaction`（压缩后重注入）、`ctx.tools` / `ctx.commands`、`ctx.approval`（写入审批）、`ctx.storageDomain`（带 schema 的持久化）、`ctx.tokenMeter.contextPressure()`（预算）。

**在这个底座上，五条设计建议**：

1. **注入位置选 `pre-step` 而不是改写系统提示词**。理由：静态段必须文本恒定才不破坏 KV 缓存（meow-memory 的教训）；动态命中放 `pre-step` 可按轮次增减。
2. **写入走"证据门 + 状态机"，但别学 Mem0 的 ADD-only**。Mem0 在 2026-04 转向只增不覆盖、靠排序压制旧事实——这简化了写路径，却把"旧事实残留"永久化。你的插件应当显式维护 `superseded` 状态，并复用 DSH 现成的 `ctx.approval` 做敏感写入门控。
3. **检索用 BM25/词法起步，别一上来上向量**。依据：SAG-Mem 构建期零模型推理即达 LoCoMo 83.08 / LongMemEval 80.20；MemU 更是明确让 memory service 完全不调 LLM。词法 + 证据引导扩展的性价比远高于重管线。
4. **必须内置"遗忘 + 版本"语义**。这是全行业最薄的环节，也是唯一能同时改善成本与正确性的机制。至少要有 `valid_from / valid_to / superseded_by`，并且**在无时间戳时也要能正确覆写**（EverMemBench 已证明没有版本语义就会崩）。
5. **认真考虑"记忆即文件/仓库"**。Letta 把记忆做成一个 git 仓库：可 diff、可回滚、可共享，且天然满足"人类可检查"这条共识。DSH 的 `ctx.storageDomain` 适合做结构化索引，但**正文放 Markdown 文件**往往比放数据库更耐用——这也和 DSH 社区头部插件的选择一致。

**评测上**：L0 用 FactConsolidation 式编辑对（这也顺便验证你的遗忘语义），L1 用 LongMemEval 的 Recall@5/NDCG@5 + oracle 上限，L2 用 LongMemEval_S 五项分项，L3 出质量–token 曲线。**别用 LoCoMo 做唯一主榜**——它已饱和。

---

## 9. 参考文献（按类型）

**综述（3）**
- [A Survey on the Memory Mechanism of LLM-based Agents](https://arxiv.org/abs/2404.13501)（2024）
- [A Survey of Agent Memory in the Second Half](https://arxiv.org/abs/2602.06052)（TMLR）
- [From Storage to Experience](https://arxiv.org/abs/2605.06716)（ACL 2026 Findings）
- 补充：[From Cognitive Architectures to Language Agents](https://arxiv.org/abs/2607.23942)、[Learning to Remember](https://arxiv.org/abs/2610.35089)

**架构（14）**
MemGPT [2310.08560](https://arxiv.org/abs/2310.08560) · MemoryBank [2305.10250](https://arxiv.org/abs/2305.10250) · Generative Agents [2304.03442](https://arxiv.org/abs/2304.03442) · Reflexion [2303.11366](https://arxiv.org/abs/2303.11366) · CoALA [2309.02427](https://arxiv.org/abs/2309.02427) · ReadAgent [2402.09727](https://arxiv.org/abs/2402.09727) · RECOMP [2310.04408](https://arxiv.org/abs/2310.04408) · HippoRAG [2405.14831](https://arxiv.org/abs/2405.14831) · HippoRAG 2 [2502.14802](https://arxiv.org/abs/2502.14802) · Zep [2501.13956](https://arxiv.org/abs/2501.13956) · Mem0 [2504.19413](https://arxiv.org/abs/2504.19413) · A-MEM [2502.12110](https://arxiv.org/abs/2502.12110) · MemOS [2507.03724](https://arxiv.org/abs/2507.03724) · Titans [2501.00663](https://arxiv.org/abs/2501.00663)

**基准（12）**
LongMemEval [2410.10813](https://arxiv.org/abs/2410.10813) · LoCoMo [2402.17753](https://arxiv.org/abs/2402.17753) · MemBench [2506.21605](https://arxiv.org/abs/2506.21605) · MemoryAgentBench [2507.05257](https://arxiv.org/abs/2507.05257) · PerLTQA [2402.16288](https://arxiv.org/abs/2402.16288) · MSC [2107.07567](https://arxiv.org/abs/2107.07567) · PrefEval [2502.09597](https://arxiv.org/abs/2502.09597) · MemoryBench [2510.17281](https://arxiv.org/abs/2510.17281) · EverMemBench [2602.01313](https://arxiv.org/abs/2602.01313) · MemGym [2605.20833](https://arxiv.org/abs/2605.20833) · MemoryArena [2602.16313](https://arxiv.org/abs/2602.16313) · AFTER [2606.23127](https://arxiv.org/abs/2606.23127)

**方法学（4）**
LoCoMo 分数敏感性 [2611.19199](https://arxiv.org/abs/2611.19199) · 评分口径 [2610.05343](https://arxiv.org/abs/2610.05343) · 失败模式诊断 [2606.10241](https://arxiv.org/abs/2606.10241) · 证据引导检索 [2611.33124](https://arxiv.org/abs/2611.33124) · 冲突消解质疑 [2610.09193](https://arxiv.org/abs/2610.09193)

**工程**
mem0 / graphiti / letta / cognee（star 与许可见 §4.1，均经 GitHub API 核实）

> 附：本文 §4 的工程细节（含每个方案的原语、写入路径、部署形态、短板）另有一份逐条核实的长文 —— [agent-memory-frameworks-survey.md](agent-memory-frameworks-survey.md)；DSH 插件目录见 [dsh-memory-catalog.md](dsh-memory-catalog.md)。

---

*本文中所有 arXiv 编号均经 `export.arxiv.org` API 复核；所有 GitHub star 数为 2026-12-01 抓取快照。标注 ⚠️/❌ 的内容未经一手核实，引用前请自行复核。*