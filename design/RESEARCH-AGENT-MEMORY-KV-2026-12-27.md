# 成熟 Agent 记忆 / 大模型 KV 机制再调研（2026-12-27）

问题：为什么 Codex / Claude Code / Antigravity / Copilot / ChatGPT 的记忆“更像真的有用”？
dsh-loom 的下一步应怎么做，才能让记忆系统真正影响回答？
（调研时点 2026-12-27；官方文档优先，二手资料注明。）

## 结论

1. **它们很少只靠“检索一个 hint 让模型自己来查”。** 成熟产品把“必须始终生效的规则”和“从经验中学到的记忆”分开：
   - 规则/说明：`CLAUDE.md` / `AGENTS.md` / `.claude/rules` / skills，**确定性地始终加载或按路径加载**；
   - 记忆：后台抽取、可审阅、可删除，通常是**小索引 + 主题文件/条目**；
   - 任务型知识：沉淀为规则或 skill，而不是无限增长的记忆数据库。
2. **记忆要有用，必须改变真正的上下文，不是只改变数据库。**
   我们的会话审计：49 条 hint、0 次 `memory_search/memory_inject` 打开候选，普通任务使用≈0。
   因此 dsh-loom 的首要改动应是 **“直接注入 1–2 条短的事实摘录”**，而不是继续优化 hint 或召回率；
   hint/tool 只保留为详情入口。
3. **KV/prompt cache 不是长期记忆。** 它只复用相同前缀的 K/V 张量来省算力，TTL 内有效、不能语义检索、
   不能跨会话更新/遗忘、不会改模型权重。持久记忆必须落到外部文件/数据库（或 fine-tune），再进当前上下文。
4. **背景“dreaming”是让记忆保鲜的关键**：ChatGPT 的 Dreaming、Copilot Dreaming、Copilot Memory 都强调
   后台整理、修正过时、去重、权限/审阅；不是写一次终身有效。
5. 最值得借鉴的不是某个向量库，而是 **规则 vs 记忆分层、始终加载的小核心、后台整合、可审阅可修订、
   以及真正的任务级评估**。

---

## 1. Codex（OpenAI）

官方 [Memories](https://learn.chatgpt.com/docs/customization/memories)：

- 本地 Codex 客户端使用**独立的 local memory store**，与 ChatGPT web 的 memory 分开；Off by default，
  要显式开启（Settings → Personalization / config `features.memories = true`）。
- **AGENTS.md 是确定性、始终加载的指令层**，是“必须始终遵守的规则”的地方；官方明确说不要把 memory 当
  规则唯一来源。
- 本地记忆存在 `$CODEX_HOME/memories_v2/`（或旧 `memories/`），内容是后台生成的 summary + evidence。
- **后台生成，不在每次聊天结束立即写**：跳过 active/short-lived session；等聊天 idle；套餐剩余额度低于
  `min_rate_limit_remaining_percent` 时跳过；`disable_on_external_context` 可禁止用了 MCP/web search 的会话
  参与记忆生成。
- 生成时**脱敏 secrets**，但官方说不要存 secret，分享 home 前要审阅。
- 每聊天的 `/memories` 可以选择是否使用已有记忆/是否给未来贡献记忆；可重置本地 memory。
- 配置里有 `generate_memories` / `use_memories` / `extract_model` / `consolidation_model` 等，
  说明“抽取模型”和“整合模型”是分开的。

启示：**规则是硬上下文，记忆是辅助召回**；记忆生成异步、受控、可开关、可清理；避免用 dirty session 写脏记忆。

## 2. Claude Code（Anthropic）

官方 [How Claude remembers your project](https://code.claude.com/docs/en/memory.md)：

- `CLAUDE.md`（以及 `AGENTS.md`）：用户写的持久指令，作用域有 managed policy / user / project / local；
  目录层级从根部到 cwd 拼接；子目录在访问到该目录文件时才加载。
- 组织规则：`.claude/rules/*.md`，可 `paths` frontmatter 按文件 glob 加载；导入 `@path` 不会省 context。
- **Auto memory 默认开启**（本地 session），Claude 自动保存四类笔记：`user`、`feedback`、`project`、`reference`；
  跳过代码可推断的架构/路径/调试修复，也跳过 CLAUDE.md 已写的。
- 存储：`~/.claude/projects/<project>/memory/MEMORY.md`（一行一条索引） + 每个主题一个 `.md` 文件；
  **session 开始时只加载 MEMORY.md 的前 200 行或 25KB（先到者）**，主题文件按需由工具读取。
- MEMORY.md 接近上限会提醒 Claude 压缩（一行一项、详情移到主题文件、合并/丢弃过期项）；
  超上限时下一次加载会被截断（写入成功但会报错）。
- memory 文件带 `modified` frontmatter；`/memory` 可打开/编辑/删除；/doctor prompt-audit 审计过时/冲突说明；
  compaction 后项目 CLAUDE.md 会重读并重注入。
- subagent 也可以有自己的 auto memory。

启示：**小索引始终加载 + 详情按需**；文件是真相、用户可改；维护（审计/压缩/合并）是一等公民；不要把所有东西塞进索引。

## 3. Google Antigravity（“反重力”）

- 旧版 [Knowledge](https://antigravity.google/docs/knowledge?hl=zh-tw) 文档：**Knowledge Items (KI)** 是
  persistent memory，自动捕获 coding sessions 的 insights/patterns/solutions，跨会话复用；每个 KI 有
  title、summary 和 artifacts；第三方逆向文档说存储位于 `~/.gemini/antigravity/knowledge/`（非官方，仅供参考）。
- 新版官方 [Learn command `/learn`](https://antigravity.google/docs/commands/learn.md) 更明确地走向“规则/技能”：
  - agent 回看最近交互，找 correction、constraint、multi-step setup，进行分类；
  - 分类为 **Rule**（guardrail/constraint/格式化不变量）或 **Skill**（可复用多步流程/flag 组合/cheat sheet）；
  - **优先更新已有文件，不重复新建**；
  - 先创建 `learning_proposal.md` artifact，经用户 review/approve 后才写文件；没可复用经验就退出；
  - 写入 `.agents/rules`、`AGENTS.md`/`GEMINI.md`、`.agents/skills/<name>/SKILL.md` 等**可版本控制的定制文件**。

启示：**记忆应流向规则/技能**；重要变更先 proposal 再写入；重复学习要更新旧规则而不是不断堆 memory 行。

## 4. 通用产品（消费级/企业级）

- **ChatGPT**：[Dreaming: Better memory for a more helpful ChatGPT](https://openai.com/index/chatgpt-memory-dreaming/)
  （2026-06-04）：从 2024 的 Saved memories → 2025 Saved memories + Dreaming V0 → 2026 Dreaming V3；
  后台从多轮对话合成 memory，强调 **carry forward useful context / follow preferences / stay current over time**；
  “dreaming” 的记忆在 memory summary 页可审阅、可添加/更正、可指示什么时候提起。
  [2026-05-05 release notes](https://help.openai.com/en/articles/6825453-chatgpt-release-notes) 还引入 **memory sources**：
  回答下方可查看哪些 saved memory / past chat / files / connected Gmail 影响了回答，并可编辑/标记不再相关。
- **GitHub Copilot Memory**：[文档](https://docs.github.com/zh/enterprise-cloud@latest/copilot/concepts/prompting-and-context/copilot-memory)
  存两类：repository facts（全仓库共享，有读权限且 eligible 的可见）和 user-level preferences（跨 repo 跟随用户）；
  cloud-backed；创建需写权限 + opt-in；有权限/管理/删除；个人偏好不一定给 owner 看。
  [Copilot Dreaming](https://docs.github.com/en/enterprise-cloud@latest/copilot/concepts/prompting-and-context/copilot-dreaming)
  后台分析 eligible sessions + PR review feedback，**识别有用信息、修正过时指导、删除重复 memory**；
  对 memory 内容自动增删改，对版本控制的 instructions/skills 变更走 PR 提案；**更新的是 context，不是基础模型**。
  说明：成熟产品把“自动整理”和“受审的规则变更”分开处理。
- **Claude 应用**：有 memory 每用户 opt-in、敏感主题 opt-in、可查看/删除条目、项目记忆随项目删除等；
  这是权限/生命周期问题而非检索问题。
- **Cursor Memories**：已 GA，按项目独立存储、后台生成，后来加入用户审批机制；仍以 `.cursor/rules` / AGENTS.md 为规则层。
- **Windsurf Cascade Memories**：自动生成的 Memories + 用户写规则（global/workspace）。
- **Gemini**：past chats personalization，默认/opt-in 因地区而异；强调用户可控。
- 共同点：**scope（repo/user/global/org）、可审阅、可删除、后台维护、权限/隐私**；
  规则/技能与自动 memory 分开。

## 5. 大模型上下文 / KV 机制

### 5.1 KV cache 是什么

- Transformer 生成每个新 token 时，要关注此前所有 token；每个 attention 层的 **Key / Value** 张量对
  token 计算后会被缓存并在下一步复用，这就是 KV cache。无 cache 时生成要反复重算之前 token（开销
  ~二次增长）；有 cache 后每步只算新 token 的 K/V 和 attention。
- KV 大小 ≈ `batch × sequence_length × 层数 × (K+V) × 头数 × head_dim × dtype`。
  上下文越长、并发越高，KV 占用越大（可能超过模型权重）；因此有 GQA/MQA、PagedAttention/分页块、
  prefix sharing 等；vLLM 用 block pool 做 prefix-cache 复用、分页分配。
- 它是**推理期的状态**：不是权重、不是语义数据库、不是长期记忆；序列结束/换会话/TTL 到期/
  被驱逐后就没有了。不能按 query 做语义检索，也不能“记住用户上周说的偏好”除非文本重新进入上下文。

### 5.2 Prompt caching（API 级复用）

- [OpenAI Prompt Caching](https://developers.openai.com/zh-Hans/api/docs/guides/prompt-caching)：模型把可复用
  prompt **前缀**的 KV 状态保存；后续请求前缀必须完全匹配才能复用；缓存的是 KV tensors，不存 token 本身；
  默认开启（GPT-5.6+ 最小 1024 token 等）；可显式设缓存断点；缓存读取可省计算/延迟/费用（约 50% 输入折扣）。
- [Anthropic Prompt Caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)：`cache_control`
  显式断点，5 分钟或 1 小时 TTL；**cache 在 TTL 内保存在内存，到期立即删除**；不存 prompt/output 文本。
- 这些 cache 只对“同一前缀最近又被请求”有意义；不是跨会话 memory，不负责正确性/时效/权限/遗忘。
- 对我们的启示：把稳定的 system/rules 放前面、动态检索放在后面，有利于 prefix cache；但不要用缓存寿命
  当“记忆持久性”。

### 5.3 Context window ≠ memory；Context rot

- 即使模型宣称 128K/1M context，长上下文也会显著降低性能：[Chroma Context Rot](https://www.trychroma.com/research/context-rot)
  测 18 个模型，输入变长时简单任务表现也系统性下降；不是“塞得下就能用”。
- 因此：**少而相关的上下文 + 规则固定层 + 明确的摘要/压缩/管理**，通常比塞入更多历史更有效；
  这也解释了为什么 Claude Code 只加载 MEMORY.md 200 行，而把详情放主题文件按需读。
- 结论：**KV/prompt cache 是性能；context window/compression 是工作记忆；外部可检索/规则/技能才是长期记忆。**

## 6. dsh-loom 真正“起作用”的 redesign 建议

结合我们自己的审计（49 hint → 0 direct tool reads；p@2 30.4% after filtering；普通任务使用≈0）：

### A. 混合注入：稳定规则 + 少量直接记忆摘录（最重要）
1. **Core rules（始终加载，800–1500 字符内）**：用户长期偏好、项目约定、已验证的操作规则；像 CLAUDE.md/AGENTS.md
   的 dsh-loom 对应物。当前 preference/lesson 块存在但 directive 全 0，需要真正的“核心记忆”维护 UI/写入口。
2. **Direct memory（自动注入内容，不是 title/id）**：gate 通过后，直接注入 1–2 条 note 的 **200–400 字事实摘录**
   （可压缩成 1–3 句），不让模型先看到 hint 再决定要不要读；hint 管“可能相关”，只作为低置信层。
   这是改变“0/49 被使用”的最直接实验。
3. **On-demand search/inject**：仅用于用户明确要更多细节或模型感知不足时；保留现有工具作为二级入口。

### B. 把长期价值沉淀为规则/技能
- 对重复出现的 correction/lesson，生成 **rule** 或 **procedure/skill**（先 proposal，经用户批准/审阅），
  而不是无限加 DB 行；更新已有规则而不是重复新建（Antigravity `/learn` 做法）。
- 我们已有 `claim_type='procedure'` 这个数据位，但没落地成可执行 skill；建议先做 `procedure` 的展示/抽取与
  “动手前先看”增强。

### C. Background consolidation & lifecycle
- 真正需要：**去重/过期/失效/合并/更新**（Copilot Dreaming / ChatGPT Dreaming）。
- 我们现在：dream 有，但 digest 从不自动 supersede、旧 obs 靠人工审计才归档；应先建立自动的 freshness/ownership policies。
- 记忆来源可审阅（memory sources）；用户能编辑/删除（已具雏形）；provenance/session 要补齐。

### D. 评估：从 recall/p@2 到 **utility / behavior change**
- 定义“好记忆”三类：carry-forward useful context、preference adherence、currency。
- 做 A/B：同一请求 with memory vs without memory；指标：任务成功率、正确性、用户纠正次数、时延/token 成本。
- 记录 hint 事件 → 是否被 read/inject/cited（我们的统计显示 hint 没被读；这就是系统级失败）。
- 不能只看“检索命中/人工相关”，我们实测 p@2 30% 仍可能 0 使用。

### E. 先做验证性小实验（建议）
- 取真实会话中 15 个有 2 分 note 的历史请求，比较：
  1) 当前 hint-only；2) 直接注入 top1 的 300 字摘录；3) 无记忆。
- 人/LLM blind judge 回答正确性/有用性；若 2 明显优于 1，就应重构注入模式而不是继续调召回。
- 同时保留 KV/prompt cache 前缀稳定（core rules 先、动态摘录后）。

## 7. 参考链接（主要）

- Claude Code memory: https://code.claude.com/docs/en/memory.md
- Codex memories: https://learn.chatgpt.com/docs/customization/memories
- Antigravity `/learn`: https://antigravity.google/docs/commands/learn.md
- Antigravity Knowledge (旧文档): https://antigravity.google/docs/knowledge?hl=zh-tw
- OpenAI Dreaming memory: https://openai.com/index/chatgpt-memory-dreaming/
- ChatGPT memory sources: https://help.openai.com/en/articles/6825453-chatgpt-release-notes
- GitHub Copilot memory: https://docs.github.com/zh/enterprise-cloud@latest/copilot/concepts/prompting-and-context/copilot-memory
- GitHub Copilot Dreaming: https://docs.github.com/en/enterprise-cloud@latest/copilot/concepts/prompting-and-context/copilot-dreaming
- Cursor memory changelog: https://cursor.ac.cn/changelog/page/10
- Windsurf memories: https://docs.windsurf.com/fr/windsurf/cascade/memories
- Gemini past chats personalization: https://blog.google/intl/en-ca/feed/use-past-chats-to-get-more-personalized-responses/
- OpenAI prompt caching: https://developers.openai.com/zh-Hans/api/docs/guides/prompt-caching
- Anthropic prompt caching: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
- vLLM block pool: https://docs.vllm.ai/en/v0.34.0/api/vllm/v1/core/block_pool/
- Context Rot: https://www.trychroma.com/research/context-rot
