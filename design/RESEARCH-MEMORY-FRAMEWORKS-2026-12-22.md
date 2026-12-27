# 2026-12 记忆框架补调研：有没有更强的？

只做资料调研，未改代码/数据。重点看 2025–2026 的公开工作，而不是功能罗列。

## 结论先说

**有更强的公开方案，但不存在一个无条件“最强”的框架；dsh-loom 也不应整体替换。**
最值得看的两条线是：

1. **Mnemon（2026-09）** —— 目前机制上最接近“下一代记忆 agent”：
   raw dated records（不急着写 facts / graph）+ System 1 小决策模型 `Jev` 快速判 yes/no
   + System 2 LLM 计划搜索 + 后台一次性 consolidate（topic timelines / value histories /
   standing instructions）。公开评测（gpt-4.1-mini）：**LoCoMo 91.7% / LongMemEval-S 83.8%，
   <4k context/question**；reasoning reader 下 92.2 / 94.4。
2. **Hindsight（ACL 2026 demo）** —— 把“记忆”拆成 **world / experience / observation /
   opinion** 四张网络；`retain / recall / reflect` 三个操作；强调**事实与信念分离**、
   带置信度的 evolving opinions。这个理念正好补 dsh-loom 的短板。

## 2026 年值得关注的框架

| 框架 | 核心机制 | 公开证据 / 说明 | 对 dsh-loom 的适配 |
|---|---|---|---|
| **Mnemon** | raw records + System1 `Jev` 快速判断 + System2 搜索 + 后台 consolidate | arXiv:2609.36059；gpt-4.1-mini LoCoMo 91.7%、LME-S 83.8%、最低 ECI 之一；代码公开 | 高：raw L0/值历史/教训已有，可借 **fast judge** 与“写入不定型”思路 |
| **Hindsight** | 4 networks（world/experience/observation/opinion）、retain/recall/reflect | ACL 2026 demo 论文；PostgreSQL + pgvector；fact-belief 分离 | 中高：可借 **belief/opinion 置信度**；重，不适合直接搬 |
| **EverOS** | local-first、plain editable Markdown、Git-friendly | GitHub README 自报 LoCoMo 94.61%、LongMemEval 94.00%（厂商/自报，未独立复核） | 中：理念与 dsh-loom 的 local-first 最像；可观察其存储/合并设计 |
| **MemOS** | memory OS：MemCube、多模态/tool memory、企业级优化 | 2025-2026 项目，pypi 2.0；公开评测 ~88-89 级别 | 中：适合新系统；对 dsh-loom 偏重 |
| **Zep / Graphiti** | temporal knowledge graph，每条边有 valid_at/invalid_at；双时态 | 2026 仍有独立评测把它列为“时序推理”首选 | 中：dsh-loom 已有 value_history/superseded，可借 validity window |
| **Letta (MemGPT)** | agent 自己管理 memory blocks / 工具式记忆；分层上下文 | 成熟开源 agent 框架；2026 评测中上 | 中：适合自编辑记忆；dsh-loom 是 plugin 不是 agent runtime |
| **Mem0** | 托管记忆层 + graph memory | 产品最成熟；OmniMemEval 上已不是最强（LoCoMo 77.68 / LME 56.00） | 低：可作基线，但不如自研可控 |
| **A-MEM** | Zettelkasten 风格 agentic memory；动态链接/重组 | NeurIPS 2025 | 中：可借“写入时自动链接”的机制 |
| **Cognee / Supermemory / LangMem** | 图/向量 memory、API、LangGraph 记忆 | 各有生态位 | 低-中：借鉴 API/图设计 |

**OmniMemEval（2026-10 快照）**里还有一批数字很高的系统（如 AI-Memory-Book 自称
LoCoMo 92.14 / LongMemEval 96.00、Maasv 等）。但该页自己反复声明：各行的 memory service
模型、answer model、judge、prompt、context budget 并不一致，**不是 apples-to-apples 榜单**。
所以不能拿它直接给“最强”下定论。

## 评测本身的问题

- 《Anatomy of Agentic Memory》（arXiv:2602.19320，2026-05）指出：benchmark 规模不足、
  judge 敏感、backbone 依赖强、系统维护成本被忽略，当前 memory 系统经常达不到理论承诺。
- 《Memory for Autonomous LLM Agents》（arXiv:2603.07670，2026-03）把记忆统一为
  **write–manage–read loop**，三类维度（时间尺度/表示/控制策略），五类机制：
  context-resident compression、retrieval-augmented stores、reflective self-improvement、
  hierarchical virtual context、policy-learned management。
  → dsh-loom 属于 retrieval-augmented stores + reflective consolidation；
  缺 policy-learned / learned forgetting。
- 《Know It, Act on It》（2026）发现很多系统 **Know Acc 90%+ 但 Act/Utilization 只有 10-30%**：
  “记住了”≠“会用”。这正是我们前几天反复修 relevance gate / 注入相关性 的原因。
- Temporal Belief Reconstruction（2026-05）：即使答案值还正确，支撑它的证据已被替换时，
  系统应把答案标 POTENTIALLY_STALE。dsh-loom 的 value_history / 冲突扫描还没做到
  **推导依赖的失效传播**（审计里也是遗留）。

## dsh-loom 应补的机制（按性价比）

1. **快判模型（System 1）**：现在每轮 hint 用 qwen 做一次 2.5s 的语义 gate；
   Mnemon 的 Jev 思路是“大量独立 yes/no、很小很快”。可做本地小模型/轻量 scorer 二次筛，
   qwen 只兜底——直接改善延迟与质量。
2. **事实 / 信念分离**：给 observation/opinion 加 `claim_type`（fact/belief/opinion）+
   `confidence`；Hindsight 的四网络里我们只有类似 world 的东西。
3. **procedural memory**：lesson 现在还是“陈述句”，没有“何时/步骤/反例”的技能卡；
   可把反复命中的 lesson 升成 procedure（前 few 个系统都在做）。
4. **时间有效性**：在 value_key/value_history 上补 valid_at/invalid_at（我们现在只有
   valid_from/valid_to 的雏形 + superseded）。
5. **失效传播**：premise 被 supersede 时，依赖它的 derived claim 标“需复核”。
6. **测量 Utilisation**：除了 recall@5，再加“注入后是否影响回答”的指标；
   否则只提升命中率会像《Know It, Act on It》说的那样高 Know 低 Act。

## 对 dsh-loom 的建议

- **不建议整体换框架**：dsh-loom 的 local-first（SQLite + 本地 2 模型 + 插件 UI +
  可控 gate）是它的差异化；换成 Mem0/Zep/MemOS 会丢这些。
- **值得对标 Mnemon + Hindsight**：
  - 近期：fast judge / 置信度 / temporal validity / stale premise 传播
  - 中期：procedural memory、learned forgetting
- 若要做 experimental fork：优先试 **Mnemon**（机制与现有 raw records 最契合），
  **EverOS** 看其 local-first Markdown 存储做法；**Hindsight** 看 fact-belief 模型。

## 主要来源

- Mnemon: https://arxiv.org/abs/2609.36059
- Hindsight (ACL 2026 demo): https://aclanthology.org/2026.acl-demo.27/
- EverOS GitHub README: https://github.com/evermind-ai/everos (benchmark 自报)
- OmniMemEval results: https://github.com/MemTensor/OmniMemEval/blob/a396a2ed19c4b7e8c112d06dbf0d611227f0056a/docs/user_memory/results.md
- Memory for Autonomous LLM Agents: https://arxiv.org/abs/2603.07670
- Anatomy of Agentic Memory: https://arxiv.org/abs/2602.19320
- Know It, Act on It: https://arxiv.org/abs/2607.29433
- A-MEM: https://neurips.cc/virtual/2025/loc/san-diego/poster/119020
- Mem0 alternatives 2026 (vendor-leaning): https://atlan.com/know/mem0-alternatives/
