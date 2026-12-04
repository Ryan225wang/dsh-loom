# Agent 记忆框架与产品：工程实现侧调研

> 核实时点：2026-12-01。每条均附本次真实抓取成功的 URL；抓取失败的官方页在正文标注，改用可抓取的二手来源并明确标记。所有 benchmark 分数均为厂商自报口径，未做独立复现。

## 0. 方法与口径

- 只用官方 README、官方文档站、官方 MCP/协议仓库作为一手依据；文档站为 JS 渲染时改抓 `.md` 变体（Mintlify/Astro 站点普遍支持）。
- 抓取失败：`cursor.com/docs/rules`（连续 408）、`github.com/basicmachines-co/basic-memory`（408）、`platform.claude.com` 的 memory tool 文档（区域限制）。Cursor 一节因此以「逐条引用官方文档的第三方指南」为依据，并标注为二手。
- 未覆盖：Anthropic API 侧 memory tool、Basic Memory、OpenMemory、Windsurf/Copilot 规则体系、各家定价。

---

## 1. 记忆层产品与框架

### 1.1 Mem0

1. **类型**：开源库（Apache-2.0）+ 自托管 Docker 服务 + 云平台（Mem0 Platform）。
2. **链接**：https://github.com/mem0ai/mem0 （抓取时 69.9k stars / 8.3k forks）
3. **记忆模型**：以「事实」为单位，不保留逐字对话。作用域三元组 `user_id` / `agent_id` / `run_id` 是三个 scope 而非三套存储；内部为「SQL 存事实与元数据 + 向量库存 embedding + entity store」三存储。2026-04 新算法改为 **ADD-only 累积**：记忆只增不覆盖，实体被抽取、embedding 并跨记忆链接。
4. **写入路径**：显式 `add()` 触发，单次 LLM 调用完成抽取（官方称 single-pass）；随后去重 + embedding + 实体抽取。注意这与论文版「LLM 逐条决定 ADD/UPDATE/DELETE/NOOP」已不同——现在没有自动 UPDATE/DELETE，纠错要自己调 `update` / `delete`。
5. **读取路径**：显式 `search()`，多信号**并行**打分融合：语义相似度 + BM25 关键词 + 实体匹配；可选 rerank。召回结果由应用自己拼进 prompt（README 示例写入 system prompt）。开源版要用 BM25/实体两路需装 `mem0ai[nlp]` + spaCy 模型，否则退化为纯语义。
6. **部署形态**：进程内库（pip/npm）→ 自托管 `docker compose`（默认开 auth）→ 云 API；三种形态共用同一套调用语义。另有 CLI 与面向 Claude Code / Codex / Cursor 的 skills。
7. **借鉴 / 短板**：借鉴 scope 三元组的实用性、多信号并行融合、ADD-only 降低写路径复杂度。短板：官方 benchmark 明确注明「平台版含开源版没有的优化」，开源用户不能照抄分数；每次 `add` 至少一次 LLM 调用；旧事实不失效，靠排序压制，长期会累积矛盾记录；官方文档站本次未抓取成功，细节以 README 为准。

### 1.2 Zep / Graphiti

1. **类型**：Graphiti = 开源框架（Apache-2.0，33.2k stars / 3.4k forks）；Zep = 企业级上下文层产品（托管或 BYOC）。二者不是同一层东西：Graphiti 只造图，Zep 负责统一、治理、服务化。
2. **链接**：https://github.com/getzep/graphiti ，https://help.getzep.com/
3. **记忆模型**：时序知识图谱，四类一等对象——**Entities**（节点，带可演化 summary）、**Facts/Relationships**（边，三元组 + 有效期窗口）、**Episodes**（原始摄入数据，作为 ground truth 与溯源）、**Custom Types**（Pydantic 定义本体）。双时间：事实在世界中成立的时间段，与进入系统的时间；新事实与旧事实冲突时**关闭旧事实有效期而非删除**。Zep 侧进一步组织为 Context Graph，由自研图数据库 Konig 承载数百万张图。
4. **写入路径**：LLM 自动抽取——`add_episode` 摄入原始 episode → 抽实体 → 实体解析/去重 → 抽边 → 时间抽取 → 使重叠矛盾失效；社区检测与摘要更新是独立的后台维护任务。增量构图，不重算全图；并发摄入是 opt-in（window 内并行，commit 时修复冲突）。
5. **读取路径**：混合检索三路并行：embedding 语义 + BM25 关键词 + 图遍历（BFS 扩展）；再 rerank（RRF/MMR/图距离/可选 cross-encoder）；最后有显式「context constructor」把事实+有效期+实体摘要拼成稳定可注入的文本。官方称 Zep 托管侧 sub-200ms。
6. **部署形态**：Graphiti 自托管，必须自带图数据库（Neo4j 5.26+ / FalkorDB 1.1.2+ / Amazon Neptune + OpenSearch Serverless / Relate 嵌入式）；`mcp_server/` 与 `server/` 只是参考实现，README 明写**无鉴权、无授权、无 prompt 注入防护，不得暴露到不可信网络**。Zep 为托管或 BYOC。
7. **借鉴 / 短板**：借鉴「失效而非删除」+ 每条派生事实可回溯到 episode + 显式 context constructor（把检索结果格式化成稳定 prompt 结构，而非把 chunk 直接丢进去）。短板：图数据库是重量级有状态依赖；抽取与社区摘要都是 LLM 成本；参考 MCP server 明确不可用于生产，安全要自己做；论文自报的 DMR 94.8% vs 93.4%、LongMemEval 提升与 90% 延迟下降均为自评（论文 arXiv:2501.13956，本次未直接抓取原文，数值来自多个镜像页的摘要引用，按二手处理）。

### 1.3 Letta（原 MemGPT）

1. **类型**：agent 运行时（记忆是 runtime 状态的一部分）+ 云服务 + 桌面/CLI。开源。
2. **链接**：https://github.com/letta-ai/letta ，https://docs.letta.com/agent-sdk/memory/index.md ，https://docs.letta.com/concepts/memfs/index.md
3. **记忆模型**：**记忆 = 属于该 agent 的一个 git 仓库**（MemFS / context repository）。每条记忆是带 YAML frontmatter 的 Markdown 文件，label 即路径（`persona` → `persona.md`）。**根目录文件每轮进 system prompt**；带自己 `MEMORY.md` 索引的子目录不进上下文，靠目录名/文件名做路标，agent 按需读取。`skills/` 也版本化在同一个仓库里。**默认没有向量/语义索引**。
4. **写入路径**：agent 用普通文件工具自己编辑，**commit + push 之后才算成为记忆**（本地未提交的改动不算）。另有 `dreaming`：用后台 subagent 复盘近期对话、整合经验、更新记忆，trigger 可选 `step-count`（如每 25 步）/ `compaction-event` / `off`，behavior 可选 `reminder`（提醒 agent 去写）或 `auto-launch`（自动起后台 subagent）。
5. **读取路径**：根目录记忆常驻上下文（无检索，直接注入）；深层记忆按需 `read`；需要检索时装 `@letta-ai/memfs-search` mod——关键词检索开箱可用，语义/混合需要额外装 QMD 并建索引。会话历史检索是另一条链路（Cloud 支持全文/向量/混合，本地目前只有全文）。
6. **部署形态**：Agent SDK 进程内 / App Server 自托管 / Letta Cloud / Desktop。**重要变化：V1 API server 已退休进 `archive` 分支，当前源码在 `letta-ai/letta-code`**（含 harness、TUI、App Server、channels）。
7. **借鉴 / 短板**：借鉴「记忆即文件系统 + git」——可 review、可 diff、可回滚、可共享（多 agent 用同一仓库）；`system/` 常驻 vs 其他按需，是很干净的上下文预算分层；dreaming 把「整合」显式化为可配置的后台任务，而不是藏在检索里。短板：默认无向量检索，记忆库大了只能靠命名导航；写入依赖 agent 自觉；与 runtime 强绑定，迁移成本高。

### 1.4 Cognee

1. **类型**：开源库 + 可自托管服务（另有 Cognee Cloud）。
2. **链接**：https://docs.cognee.ai/core-concepts/architecture.md ，https://docs.cognee.ai/core-concepts/main-operations/remember.md ，https://docs.cognee.ai/core-concepts/main-operations/recall.md
3. **记忆模型**：三存储并行——**关系库**（文档、chunk、provenance）、**向量库**（chunk 与 DataPoint 的语义指纹）、**图库**（实体与关系）。记忆分两层：**session memory**（缓存，默认 SQLite，可换 Redis）与**permanent memory**（按 dataset 组织的知识图谱）。同一信息可能同时索引在多个存储里，换取检索效率。
4. **写入路径**：单一入口 `remember()`。不带 `session_id` → 跑完整 ingestion（规范化 → 切块 → 实体关系抽取 → embedding → 默认再跑一轮 `improve` 补充检索结构）；带 `session_id` → 只写 session cache 并立即返回（~0.02s 量级），默认 `self_improvement=True` 在后台把 session 桥接进永久图。`self_improvement=False` 时需手动 `cognee.improve()`。支持 `graph_model` 自定义 schema、`extractor="gliner"` 走无 LLM 抽取。
5. **读取路径**：`recall()` 默认 **auto-route，但路由是 5 条正则规则、不调 LLM**（引号整句→词法、coding rules→规则检索、代码提问→CODE 图、how many→BROAD、绝对日期→TEMPORAL），都不匹配则落到 `HYBRID_COMPLETION`（一次 LLM 调用同时看 chunk、summary、实体邻域）。带 `session_id` 时先查 session cache，未命中再落图。每条结果带 `source` 标签（`graph` / `session` / `trace` / `session_context`），可 `only_context=True` 只拿「本来要喂给 LLM 的 prompt」。
6. **部署形态**：库 / HTTP API / 单进程服务。**默认嵌入式（Ladybug 图库 + SQLite + LanceDB）不能多进程共享**，多进程/多 agent 必须换 Neo4j + Postgres + pgvector 并统一走一个 Cognee 服务。
7. **借鉴 / 短板**：借鉴「快慢双写路径」（session 热路径先返回，后台 bridge 到永久图）、「检索路由用规则不用 LLM」（省一次调用且行为可预测）、结果带 source/provenance。短板：嵌入式后端不能共享是硬约束；默认写入很重（抽取 + improve 两轮 LLM）；auto-route 只覆盖 5 类意图，其余必须显式 `query_type`。

### 1.5 LangMem + LangGraph Store

1. **类型**：开源库（MIT，1.8k stars）；store 是 LangGraph 平台内置能力。
2. **链接**：https://github.com/langchain-ai/langmem ，https://docs.langchain.com/oss/python/langgraph/memory.md
3. **记忆模型**：长期记忆 = 任意 **JSON 文档**，放在自定义 `namespace`（类似文件夹）+ `key`（类似文件名）下，可层级组织、跨 namespace 用 content filter 搜。概念层沿用 CoALA 的 semantic（事实）/ episodic（经历）/ procedural（指令，实现上就是 system prompt）三分，但 schema 不强制。短期记忆是 thread-scoped checkpoint。
4. **写入路径**：两条明确的路线——**hot path**：agent 在对话中调 `create_manage_memory_tool` 自己决定存什么（官方点名 ChatGPT 的 `save_memories` 就是这个模式）；**background**：独立的 memory manager 异步抽取、合并、更新。文档还对比了 profile（单文档持续 upsert）与 collection（多条追加）两种语义取舍：profile 省事但易丢信息、越长越易错；collection 召回更高但要模型自己决定删改，容易过插入。
5. **读取路径**：`create_search_memory_tool` 语义检索；或把 profile / instructions 直接注入 system prompt。procedural memory 用 reflection 让模型改写自己的 prompt 并存回 store，下一轮再从 store 取。
6. **部署形态**：库；存储可插（`InMemoryStore` / Postgres-backed / LangGraph Platform 默认 store）。memory tools 在任意 LangGraph app 可用。
7. **借鉴 / 短板**：借鉴它对 hot path vs background、profile vs collection 取舍的显式讨论——这是少有的把「设计权衡」写进文档而不是只给 API 的项目。短板：原语很薄，抽取质量、合并策略、去重都要自己写；工具式写入强依赖模型自觉。

### 1.6 Memobase

1. **类型**：开源（Apache-2.0，3.0k stars）+ Memobase Cloud。
2. **链接**：https://github.com/memodb-io/memobase
3. **记忆模型**：**以用户画像为记忆单位**，口号是 "Memory for User, not Agent"。画像结构化到 `topic` / `sub_topic` / `content`（如 `basic_info:name`、`interest:foods`），另有**事件时间线**（0.0.37 起增加细粒度 event gist）用于时间类问题。数据模型只有 user 与 blob。
4. **写入路径**：客户端 `insert(ChatBlob)` 写入每用户 buffer；buffer 达阈值（如 1024 tokens）或闲置（如 1 小时）或手动 `flush()` 才真正处理。0.0.40 把单次处理从 3–10 次 LLM 调用压到**固定 3 次**，token 成本降约 40–50%。默认处理完即删 blob（可配置保留）。
5. **读取路径**：`profile()` 返回结构化画像；`context(max_token_size, prefer_topics)` **直接产出可插入 prompt 的字符串**（含 "Unless the user has relevant queries, do not actively mention those memories" 这类注入约束）。画像/时间线读取只需几次 SQL，官方称在线延迟 <100ms；`context` 检索 500–1000ms（取决于 embedding API）。
6. **部署形态**：FastAPI + Postgres + Redis，全 docker；Cloud；MCP 版存在；Python/Node/Go SDK。
7. **借鉴 / 短板**：借鉴「画像而非对话片段」的记忆单位、buffer 批处理摊平 LLM 成本、`context()` 直接产出 prompt 片段（把注入格式收进记忆层）。短板：为 chatbot 用户画像设计，不适合任务/代码记忆；批处理意味着记忆有延迟，必须显式 flush；固定 3 次 LLM 调用仍是持续成本。

### 1.7 Supermemory

1. **类型**：开源（MIT，31.9k stars）+ 云 API + 本地单二进制 + MCP + 各家 IDE 插件。
2. **链接**：https://github.com/supermemoryai/supermemory
3. **记忆模型**：三层——**facts**（对话抽取，处理时间变化/矛盾/自动遗忘）、**user profile**（`static` 长期事实 + `dynamic` 近期活动）、**文档 RAG**（connectors、多模态抽取）。官方强调 "Memory is not RAG"：RAG 取 chunk 是无状态的，memory 跟踪的是「关于用户的事实随时间变化」，两者默认一起跑。
4. **写入路径**：`client.add()` 自动抽取（可 `settings.update()` 配置抽取与 chunking）；装插件后由 agent 在对话中自动调 `memory` 工具（存/忘）。矛盾自动消解，临时事实（"明天有考试"）过期后自动失效。
5. **读取路径**：`profile(containerTag, q)` **一次调用返回 profile + 相关记忆**（官方称 ~50ms）；`search()` 支持 `hybrid`（RAG+memory 合并）与 `memories` 两种模式；MCP 暴露三个工具 `memory` / `recall` / `context`（Cursor/Claude Code 里可直接 `/context` 注入全量 profile）。
6. **部署形态**：云 API（`https://mcp.supermemory.ai/mcp`）/ 本地 `supermemory-server`（`localhost:6767`，默认本地 embedding `Xenova/bge-base-en-v1.5`，数据在 `~/.supermemory`，可配 Ollama 离线）/ Docker（镜像 `server-v0.0.9`）/ 插件（Claude Code、Cursor、Codex、OpenCode 等）。云与本地同一套 API，只换 `baseURL`。
7. **借鉴 / 短板**：借鉴 profile 的**静态/动态二分**（稳定事实与近期上下文分开注入）、MCP + 插件把记忆做成「客户端能力」而非「库」、云/本地同 API。短板：95% Recall@15、99.4% 上下文压缩等均为自家口径；本地模式仍依赖托管 reader 服务做 URL 抓取（非完全离线）；产品面大量精力在 connectors，抽取算法公开细节较少。

### 1.8 MemU

1. **类型**：开源（Apache-2.0，14.6k stars）+ MemU Cloud。定位「personal memory, stored as Wiki」，以 **sidecar** 形态服务桌面 coding agent。
2. **链接**：https://github.com/NevaMind-AI/memU
3. **记忆模型**：Markdown 记忆文件（wiki 式）+ 独立的 **skill track**（把 agent 历史蒸馏成可复用技能）。本地 SQLite（暴力余弦）或 Postgres + pgvector；Cloud 为共享后端。
4. **写入路径**：宿主 adapter 读各 agent 的会话日志（`~/.codex/sessions/**/*.jsonl`、`~/.claude/projects/<project>/*.jsonl`、`~/.cursor/projects/.../agent-transcripts`、OpenClaw SQLite、Hermes `state.db` 等），scheduled bridging task 把新会话切片成自包含 job；**由 agent 自己决定** 什么都不做 / patch 既有技能 / 新建技能；`commit` 把结果回传。**MemoryService 自身不做任何 LLM 或 chat 调用**，只负责存储、embed、检索。
5. **读取路径**：在宿主的 instruction 文件里写一条常驻指令，让 agent 回答前先跑 `<binary> retrieve`（内部 `progressive_retrieve`）；返回最多 5 条自包含 `hits` + 独立 `resources`（含 track、path、score、时间戳），数据库 id 与 scope 元数据对 agent 隐藏。
6. **部署形态**：每宿主一个二进制（`memu-codex` / `memu-claude-code` / `memu-cursor` / `memu-openclaw` / `memu-hermes` / `memu-workbuddy` / `memu-pi`），共用 `~/.memu/config.env` 指向同一个本地或云后端；`pip install memu-cli`。
7. **借鉴 / 短板**：借鉴「不动 runtime，改宿主 instruction 文件 + 外部 CLI」的寄生式集成，让多 agent/多设备共享一份记忆；把「技能」当一等记忆类型；明确把判断留在 agent 侧、memory service 保持无 LLM（成本与可控性）。短板：依赖修改宿主 instruction 文件与注册计划任务，侵入且随宿主升级易碎；召回靠 agent 自觉执行指令；平台支持矩阵不齐（如 Linux 上 Codex 只支持 retrieve 不支持 memorize）。

### 1.9 memary

1. **类型**：研究型开源（MIT，2.7k stars）。
2. **链接**：https://github.com/kingjulio8238/Memary
3. **记忆模型**：受 Microsoft Research 记忆流设计影响，分 **Memory Stream**（所有进图实体 + 时间戳，代表知识「广度」）与 **Entity Knowledge Store**（每个实体的引用频次 + 最近时间，代表「深度」），底层是 Neo4j/FalkorDB 知识图谱 + 用户/系统 persona 文件。
4. **写入路径**：agent 交互后自动把实体写入 memory stream，回答后 `write_back()` 把最终回答注入 KG；"Auto-generated Memory" 是其明确原则。
5. **读取路径**：从 query 抽关键实体 → 构建最大深度 2 的子图 → 用子图构建上下文（多实体时 join 子图）→ 加上摘要压缩后的聊天历史 → 组成新 context window。检索本质是图检索 + LlamaIndex query engine。
6. **部署形态**：Python 库（要求 Python ≤ 3.11.9）+ Streamlit demo；模型默认走本地 Ollama（Llama 3 8B/40B、LLaVA）或 OpenAI；需图数据库与若干外部 API key。
7. **借鉴 / 短板**：借鉴用「频次 + 最近性」给实体做轻量重要性评分、用深度 2 子图控制上下文规模。短板：工程化程度低（无托管、无多租户/并发设计）；强绑定本地模型与特定 Python 版本；README 自述未来会移除内置 ReAct agent 以支持任意 agent——说明其 agent 层尚未定型。

### 1.10 Motorhead（已弃用）

1. **类型**：开源（Apache-2.0，915 stars），**README 标题即 "Motorhead (DEPRECATED)"，明写不再维护**。
2. **链接**：https://github.com/getmetal/motorhead
3. **记忆模型**：只有会话消息窗口 + 递进摘要（`context` 字段），可选用 Redis Search VSS 做长期检索。没有事实抽取、没有图谱、没有分层。
4. **写入路径**：`POST /sessions/:id/memory` 追加消息；窗口达 `MOTORHEAD_MAX_WINDOW_SIZE`（默认 12）后取一半消息摘要，后续摘要增量叠加。
5. **读取路径**：`GET /sessions/:id/memory` 返回窗口内消息 + 摘要 + token 数；`POST /sessions/:id/retrieval` 按 session 过滤做向量检索。
6. **部署形态**：独立 Rust 服务 + Redis（Docker 镜像 `ghcr.io/getmetal/motorhead`）。
7. **借鉴 / 短板**：它的价值是历史坐标——记忆层最早只是「上下文窗口压缩 + 增量摘要」，`window_size/2` 的触发策略是那个阶段的典型解。短板：无事实层、无多租户语义、无溯源；已停止维护，本身是这一层产品淘汰速度的证据。

### 1.11 Redis Agent Memory Server → Redis Agent Memory

1. **类型**：`redis/agent-memory-server` 是开源参考实现（Apache-2.0，327 stars），**已 deprecated**；继任者 **Redis Agent Memory** 是独立重写的产品服务（Cloud 托管或自管 K8s）。
2. **链接**：https://github.com/redis/agent-memory-server
3. **记忆模型**：两层——**session（working）memory** 保存当前对话，**long-term memory** 保存持久事实、偏好、摘要；后台进程决定什么从前者流向后者。V0 技术栈 Python + FastAPI + RedisVL + LiteLLM（REST + Python client + CLI + MCP server）。
4. **写入路径**：官方推荐「把消息加进 working memory，让服务后台抽取」，而不是手写记忆；也支持显式 `create_long_term_memory([{text, user_id, memory_type}])`。
5. **读取路径**：`search_long_term_memory(text, user_id)` —— Redis 向量检索 + metadata filter；MCP server 供桌面客户端（stdio 或 `--mode sse`）。
6. **部署形态**：Docker（`api` / `task-worker` / `redis` / `mcp` 四组件；单容器可 `--task-backend=asyncio`），镜像 `redislabs/agent-memory-server:0.15.2`，Docker Hub 与 ghcr.io 双发布。继任产品额外提供 store 开通、store 级 API key 与访问控制、托管后台 worker、retention 设置。
7. **借鉴 / 短板**：借鉴它对职责边界的表述（两层 + 后台抽取 + MCP 一等接口），以及官方坦白「V0 与新产品不可 drop-in 兼容、迁移不复制既有记忆」——这是记忆层接口不稳定性的直接证据。短板：V0 已弃用；自管要自己扛 Redis、LLM、鉴权、worker、扩缩容、备份。

---

## 2. 托管服务

### 2.1 AWS Bedrock AgentCore Memory

1. **类型**：AWS 全托管服务。
2. **链接**：https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/memory.md ，https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/memory-types.md ，https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/long-term-configuring-built-in-strategies.md
3. **记忆模型**：两层。**短期**：session 内逐轮事件（`CreateEvent`），可带 key-value metadata 供 `ListEvents` 过滤（明确提示 metadata 不加密、不放敏感内容）。**长期**：跨 session 的 memory records，只保留偏好、事实、摘要等关键洞察，由 **strategy** 定义抽什么。内置四种策略：`UserPreferenceMemoryStrategy`、`SemanticMemoryStrategy`、`SummaryMemoryStrategy`、`EpisodicStrategy`（后者把交互记成 scenario/intent/thought/action/outcome 的 episode，并跨 episode 做 reflection 提炼）。组织由 `namespaceTemplates` 决定，如 `/users/{actorId}/preferences/`、`/support_cases/{sessionId}/facts/`、`/summaries/{actorId}/{sessionId}/`。
4. **写入路径**：**异步**——事件先进短期记忆，后台跑 **Extraction + Consolidation** 生成长期记录；也可用 `IngestData` 直接灌入。内置策略可配 `recordExpirySpecification`（TTL）；自定义策略可写自己的抽取逻辑。
5. **读取路径**：`RetrieveMemoryRecords` 做语义检索；`ListMemoryRecords` / `GetMemoryRecord` 做列举与读取；短期侧用 `ListSessions` / `ListEvents` / `GetEvent` 重放会话。
6. **部署形态**：云 API（boto3、各语言 SDK、agent 框架集成；控制面 `bedrock-agentcore-control`）。
7. **借鉴 / 短板**：借鉴**把「记忆策略」产品化成一等配置对象**——用户选策略 + 定 namespace + 设 TTL，而不是自己写抽取 prompt 流水线；短期/长期的 API 边界清晰。短板：强绑定 AWS；内置策略是预置抽取器，定制自由度受限（要自定义策略才行）；TTL 与部分操作需要额外 IAM 权限。

---

## 3. 编码 agent 的记忆（产品内置 / 文件约定）

### 3.1 Claude Code：CLAUDE.md + auto memory

1. **类型**：产品内置（文件约定 + 运行时自动记忆）。
2. **链接**：https://code.claude.com/docs/en/memory.md
3. **记忆模型**：两条正交的线。**CLAUDE.md** 是人写的指令，四级作用域按加载顺序：managed policy（组织级，`/etc/claude-code/CLAUDE.md` 等）→ user（`~/.claude/CLAUDE.md`）→ project（`./CLAUDE.md` 或 `./.claude/CLAUDE.md`）→ local（`./CLAUDE.local.md`，进 gitignore）。另有 `.claude/rules/*.md` 可按 `paths` frontmatter 做路径作用域。**auto memory** 是 Claude 自己写的：`~/.claude/projects/<project>/memory/` 下 `MEMORY.md` 作索引 + 每主题一个 `.md`，frontmatter 的 `type` 分四类：`user`（角色/偏好）、`feedback`（纠正与确认）、`project`（代码推不出的进行中工作/决策）、`reference`（外部信息在哪）。按 git 仓库归并，所有 worktree 共享一个目录。
4. **写入路径**：CLAUDE.md 人工 curated（`/init` 生成、`/memory` 编辑、`@path` import 最多 4 跳）；auto memory 由 Claude 在会话中自己写，只写「未来对话有用」且「代码里推不出、CLAUDE.md 又没说」的东西，并非每会话都写。
5. **读取路径**：会话启动加载 CLAUDE.md **全文**（单文件上限 4 MiB，官方建议 <200 行）+ `MEMORY.md` 的**前 200 行或 25KB**（先到为准）；主题文件不在启动时加载，用普通文件工具按需读。**以 user message 形式在 system prompt 之后注入**，官方明说「是上下文不是强制配置，不保证严格遵守」，要硬约束请用 PreToolUse hook。`/compact` 后 project 根 CLAUDE.md 会重新从磁盘读取并重注入。
6. **部署形态**：本地 CLI / IDE / 桌面 / cloud；auto memory **机器本地、不跨机器**，但同仓库 worktree 共享；subagent 可用 `memory` 字段拥有独立记忆目录（主会话记忆默认不注入 subagent）。
7. **借鉴 / 短板**：借鉴**上下文预算的硬约束 + 强制自压缩**（超限就报错让 Claude 重写索引，而不是静默截断）、path-scoped rules 的按需加载、以及明确承认「记忆是上下文而非配置」的分层。短板：纯文件、无检索（靠索引 + 文件名导航）；auto memory 不跨设备；文件超限只截断不报错的设计在子目录 CLAUDE.md 上仍有边界（只给开头，余下要 Claude 自己去读）。

### 3.2 Cursor Rules

> 官方页 `https://cursor.com/docs/rules` 在本环境连续抓取失败（408），以下依据逐条引用官方文档的第三方指南：https://asitis.app/guides/cursor-rules 。**该条为二手核实**，官方原文未直接读到。

1. **类型**：产品内置（`.cursor/rules/*.mdc` + `AGENTS.md` + User Rules / Team Rules）。
2. **链接**：官方 https://cursor.com/docs/rules （未抓取成功）；二手依据见上。
3. **记忆模型**：没有「记忆库」，只有**声明式加载的 prompt 规则**。四种规则：project rules（`.cursor/rules`，必须 `.mdc`，`.md` 会被忽略）、User Rules（应用内）、Team Rules（Team/Enterprise 后台）、`AGENTS.md`。三个 frontmatter 字段决定行为：`alwaysApply`（布尔）、`globs`（逗号分隔的文件模式）、`description`（供 agent 判断相关性的一句话）。`.cursorrules` 为 legacy。
4. **写入路径**：**纯人工 curated**（无自动写入）。官方建议 <500 行/条，按需拆分可组合规则。
5. **读取路径**：`alwaysApply: true` → 每次会话全量进 prompt（globs/description 被忽略）；`alwaysApply: false` + `globs` → 当匹配文件在上下文中时自动附加；`alwaysApply: false` + `description` 无 globs → description 常驻，由 Agent 自行决定是否拉入正文；三者皆无 → 只有 `@`-mention 才加载。合并优先级 **Team → Project → User**，冲突时前者优先。仅作用于 Agent/Chat，不影响 Tab 与 Inline Edit。`@file` 是**指针不是内联**，内容不进 prompt。
6. **部署形态**：IDE 内（随仓库版本化）。
7. **借鉴 / 短板**：借鉴**把「何时加载」做成 frontmatter 声明式契约**——always / glob-scoped / description 驱动 / 手动，是四种成本模型清晰的上下文路由，比「全塞进 system prompt」精细得多。短板：无自动写入、无检索、无版本化记忆；描述里有坑（`globs: *.ts` 未加引号在 YAML 里是别名、`alwaysApply: "true"` 是字符串）；Cursor 会读根 `CLAUDE.md` 且**总是应用**，所以为 Claude Code 写的长文件在 Cursor 里也全额计费。

### 3.3 Cline Memory Bank

1. **类型**：产品内置的**方法论**（不是代码能力）——靠一份 custom instructions + 一组 Markdown 文件。
2. **链接**：https://docs.cline.bot/prompting/cline-memory-bank.md
3. **记忆模型**：项目内 `memory-bank/` 目录，六个核心文件构成层级：`projectbrief.md`（地基）→ `productContext.md` / `systemPatterns.md` / `techContext.md` → `activeContext.md`（当前焦点，更新最频繁）+ `progress.md`（状态与里程碑）。可加任意扩展文件。
4. **写入路径**：**人工 + agent 协同 curated**：初始化说 "initialize memory bank"，续接说 "follow your custom instructions"，检查点说 "update memory bank"（强制全量 review 所有文件）。更新时机由 custom instructions 规定（发现新模式、重大变更、用户显式要求、上下文需要澄清）。
5. **读取路径**：custom instructions 硬性要求「每个任务开始必须读全部 memory bank 文件，这不是可选项」；即在会话开始全量注入，不检索。配合 `/newtask`、`/smol`、Auto Compact 管理上下文窗口。
6. **部署形态**：VS Code 扩展内；文件随仓库版本化；instructions 放 `.clinerules/memory-bank.md`（项目级）或全局 custom instructions。
7. **借鉴 / 短板**：借鉴**用「文件角色分工 + 更新触发词」把记忆维护变成可执行流程**，而不是丢给模型自由发挥；`activeContext.md` / `progress.md` 的分离（当前 vs 历史）值得抄。短板：全量读入，规模不扩展；完全依赖 agent 遵守指令；本质是文档纪律，没有检索、没有去重、没有冲突检测。

### 3.4 AGENTS.md

1. **类型**：开放格式 / 社区约定，现由 Linux Foundation 下的组织托管。
2. **链接**：https://agents.md/
3. **记忆模型**：纯 Markdown，**无必填字段、无 schema**。仓库根放一份；monorepo 可在每个子包放嵌套文件（官方举例 OpenAI 主仓当时有 88 个 AGENTS.md），**目录树上最近的一份生效**，显式 chat 指令覆盖一切。定位是「README 给人类，AGENTS.md 给 agent」。
4. **写入路径**：**人工 curated**（可让 agent 生成骨架，官方 FAQ 明确它该被当活文档维护）。
5. **读取路径**：agent 启动读取最近的一层并全文注入；无检索、无分层加载。Aider 用 `.aider.conf.yml` 的 `read: AGENTS.md`，Gemini CLI 用 `.gemini/settings.json` 的 `context.fileName` 指过来。
6. **部署形态**：文件，跨工具（Codex、Cursor、Copilot、Claude Code、Gemini CLI 等；Claude Code 在仓库无 CLAUDE.md 时直接读 AGENTS.md，v2.1.277+ 支持）。
7. **借鉴 / 短板**：借鉴**用「路径就近」解决作用域**，零 schema、零工具依赖，是跨 agent 互通的最小公分母。短板：只有静态指令，没有「学到的东西」；冲突只靠「最近者胜」；长度与质量全靠人（第三方指南称 Codex 默认合并上限 32 KiB，**此数字未从官方页核实**）。

---

## 4. 其他主流方案

### 4.1 MemOS

1. **类型**：开源（Apache-2.0，12.6k stars）+ 云 API + 本地/云插件。
2. **链接**：https://github.com/MemTensor/MemOS
3. **记忆模型**：「Memory OS」。记忆**以图结构存储且可检查可编辑**（官方明确对标黑盒 embedding store）；多模态（文本/图像/工具轨迹/persona）统一进一个记忆系统；**memory cube** 作为多知识库的组合/隔离单位。本地插件分三层：L1 traces / L2 policies / L3 world models，外加「结晶化」的 Skills。
4. **写入路径**：`add` / `/add/message`，可走 `MemScheduler` 异步摄入；支持自然语言 feedback 做纠正、补充、替换；插件在每轮结束后把新消息回存。
5. **读取路径**：`/search/memory`，本地插件为**混合检索（FTS5 + 向量）**；插件在首个模型步之前 recall。
6. **部署形态**：云 API（`memos.memtensor.cn/api/openmem/v1`）/ 自托管 docker（API + Neo4j + Qdrant）/ 本地插件（SQLite，100% 端侧）。已提供 DeepSeek Harness、OpenClaw、Hermes 的官方插件。
7. **借鉴 / 短板**：借鉴**记忆与技能/策略分层（L1/L2/L3）**、memory cube 作为多租户/多项目隔离单位、反馈驱动的记忆修正。短板：benchmark 全部出自自家 OmniMemEval 口径；产品面铺得很宽（云 + 多 agent 插件 + 多模态），公开文档对抽取细节的描述不如 Mem0/Cognee 细；自托管要同时运维 Neo4j 与 Qdrant。

### 4.2 A-MEM（Agentic Memory）

1. **类型**：研究型开源（MIT，1.2k stars）。
2. **链接**：https://github.com/agiresearch/A-mem
3. **记忆模型**：Zettelkasten 式原子笔记——每条记忆生成结构化属性（content / tags / category / context / keywords / timestamp）+ 与历史记忆的**链接**；向量存 ChromaDB。强调「记忆网络」而非扁平列表。
4. **写入路径**：`add_note()` 时 LLM 生成笔记属性、检索历史找相关记忆、建立链接，并触发「memory evolution」——反过来更新邻居记忆的 context / tags。
5. **读取路径**：`search_agentic(query, k)` 向量检索。
6. **部署形态**：Python 库（`pip install .`），LLM 后端 OpenAI 或 Ollama。
7. **借鉴 / 短板**：借鉴**写入即建链（link-on-write）**——把「记忆组织」放在写入侧而不是查询时补救，这是与 Mem0 单点事实最不同的取向。短板：写入成本高（每条都要 LLM 生成 + 链接 + 演化邻居）；只有向量检索，没有图查询与时间维度；研究代码，无多租户/运维/并发设计。

### 4.3 MemoryOS

1. **类型**：研究型开源（Apache-2.0，1.6k stars，EMNLP 2025）+ MCP server + playground。
2. **链接**：https://github.com/BAI-LAB/MemoryOS
3. **记忆模型**：OS 式分层存储——**short-term**（最近交互）/ **mid-term**（对话段，带 heat 热度）/ **long-term persona**（用户画像 + 知识）。mid-term 靠热度阈值晋升到 long-term，是少见的显式重要性衰减机制。四个模块：Storage / Updating / Retrieval / Generation。
4. **写入路径**：`add_memory(user_input, agent_response)`；`updater.py` 负责层间晋升与画像更新，摘要在这一侧完成。
5. **读取路径**：`retriever.py` 跨三层检索 + `get_user_profile()`；MCP 暴露 `add_memory` / `retrieve_memory` / `get_user_profile` 三个工具。
6. **部署形态**：pip 包（`memoryos-pro`）/ MCP server / Docker（`ghcr.io/bai-lab/memoryos`）/ ChromaDB 变体 / playground。
7. **借鉴 / 短板**：借鉴「热度」作为晋升信号、三层对应三种时间尺度。短板：以 chatbot 画像为中心，不适合代码/任务记忆；`short_term_capacity`、`mid_term_heat_threshold` 等参数敏感且需手调；工程质量与文档偏研究（playground 为主入口）。

### 4.4 Memori

1. **类型**：开源（Apache-2.0，17.8k stars）+ 云 + MCP。
2. **链接**：https://github.com/MemoriLabs/Memori
3. **记忆模型**：三级归因——**entity**（人/物，如 user）/ **process**（agent 或程序）/ **session**（三者间的当前交互）；「Advanced Augmentation」在此之上补 attributes、events、facts、people、preferences、relationships、rules、skills。口号是 "Memory from what agents do, not just what they say"——覆盖工具调用、决策、结果，而不只是对话。
4. **写入路径**：SDK 包住 LLM 客户端（`Memori().llm.register(client)`），对话自动持久化；`attribution(entity_id, process_id)` 是**必需前置**（不归因就不产生记忆）；也可用 OpenClaw / Hermes 插件。增强在后台跑，不占在线延迟。
5. **读取路径**：自动 recall；显式工具 `memori_recall` / `memori_recall_summary`；MCP 一行接入（`api.memorilabs.ai/mcp`，带 `X-Memori-*` 头）。
6. **部署形态**：pip / npm SDK、云 API、MCP、BYODB（自带数据库，文档给出 TiDB 等路径）、VPC/on-prem。
7. **借鉴 / 短板**：借鉴**把归因做成 API 必需参数**（强制想清楚「这是谁的记忆」）、以及把执行轨迹而非对话文本纳入记忆。短板：不传 attribution 就没有记忆，接入门槛；LoCoMo 87% 与 721 tokens/query 为自评；Augmentation 默认走云且有速率限制。

### 4.5 MCP Knowledge Graph Memory Server（协议参考实现）

1. **类型**：协议参考实现（MIT），MCP 官方 servers 仓库自带。
2. **链接**：https://github.com/modelcontextprotocol/servers/tree/main/src/memory
3. **记忆模型**：本地知识图谱，落地为 JSONL。三类原语：**entities**（`name` / `entityType` / `observations`）、**relations**（`from` / `to` / `relationType`，要求主动语态）、**observations**（挂在实体上的原子事实字符串，要求「一条事实一条 observation」）。
4. **写入路径**：**纯显式工具调用**，无自动抽取、无 LLM 参与——`create_entities` / `create_relations` / `add_observations` / `delete_entities` / `delete_observations` / `delete_relations`，由模型自己决定何时调。整图读-改-写，写时加 `<memory file>.lock` 排他锁，临时文件 + 原子 rename，进程崩溃留旧图而非半截文件。可选限额 `MEMORY_MAX_ENTITIES` / `MEMORY_MAX_RELATIONS` / `MEMORY_MAX_FILE_BYTES`。
5. **读取路径**：`read_graph`（可只取某类实体、可 `observationLimit` 只取前 N 条观察做「廉价概览」）/ `search_nodes`（在名称、类型、observation 内容里做子串匹配）/ `open_nodes`；另暴露 MCP Resource `memory://knowledge-graph`，变更时发 `notifications/resources/updated`，客户端可订阅。
6. **部署形态**：stdio MCP server（`npx @modelcontextprotocol/server-memory` 或 Docker `mcp/memory`），或 `--transport streamable-http` 起在本地端口的 HTTP 服务（只有显式监听所有网卡时才对外，非 localhost 来源的浏览器请求被 403）。
7. **借鉴 / 短板**：借鉴**极简 schema 就能支撑跨会话记忆**、以及很扎实的持久化工程（文件锁 + 原子写 + 限额 + 订阅）。短板：每次写都要全量读改写，成本随图线性增长（README 自述 10 万实体约 24 MB、单次写约 0.4s）；**无 embedding，只有子串搜索**；无多租户/并发设计。

---

## 5. 横向对照表

| 方案 | 存储 | 写入 | 召回 | 部署 | 适合场景 |
|---|---|---|---|---|---|
| Mem0 | 向量 + SQL + entity store | 自动抽取，单次 LLM，ADD-only 累积 | 语义 + BM25 + 实体三路并行，应用注入 | 库 / 自托管 / 云 | 通用 chat 个性化，要求低接入成本 |
| Zep / Graphiti | 图数据库（Neo4j/FalkorDB/Neptune/Relate） | LLM 抽实体与边，冲突关窗不删 | 语义 + BM25 + 图 BFS → rerank → 构造上下文 | Graphiti 自托管 / Zep 托管或 BYOC | 需要「事实何时成立」与多跳关系 |
| Letta | agent 自有的 git 仓库（Markdown 文件） | agent 写文件 + commit；dreaming 后台整合 | 根文件常驻；深层按需读；检索靠可选 mod | SDK / App Server / Cloud / Desktop | 长生命周期、要可 review 可回滚的 agent |
| Cognee | 关系库 + 向量库 + 图库，三存储并行 | `remember()`：快写 session / 慢建永久图 | `recall()` 规则路由；session 优先；带 source 标签 | 库 / API / 单进程服务（多进程需换后端） | 文档 + 知识图谱混合的领域记忆 |
| LangMem + LangGraph Store | 任意 JSON 文档（namespace + key） | hot path 工具 / background manager | 语义检索工具或直接注入 profile | 库（存储可插） | 已在 LangGraph 生态内，要自己掌控策略 |
| Memobase | Postgres + Redis（画像 + 事件时间线） | buffer 批处理，固定 3 次 LLM | `context()` 直接产出 prompt 片段 | 自托管 docker / 云 | 虚拟陪伴、教育等重用户画像的产品 |
| Supermemory | facts + profile + 文档 RAG | 自动抽取 + 自动遗忘；插件自动调工具 | `profile()` 一次返回画像+结果；hybrid/memories 两模式 | 云 / 本地单二进制 / Docker / MCP / 插件 | 既要个人记忆又要知识库 RAG |
| MemU | 本地 SQLite 或 Postgres+pgvector；Markdown wiki | 读宿主 session 日志，agent 自己蒸馏成记忆/技能 | 宿主指令触发 CLI retrieve，返回 top-5 hits | 每宿主一个 sidecar 二进制 / 云 | 跨多个 coding agent 共享个人记忆与技能 |
| memary | Neo4j / FalkorDB + JSON 文件 | 自动写实体，回答后回写 KG | 实体 → 深度 2 子图 → 上下文 | Python 库 + Streamlit | 研究/演示，图检索教学 |
| Motorhead（弃用） | Redis（消息窗口 + 摘要） | 追加消息，窗口满则摘要一半 | 读窗口 + 可选 VSS | 独立 Rust 服务 | 仅作历史参考 |
| Redis Agent Memory | Redis（session + long-term 两层） | 推荐加消息由后台抽取；也可显式写 | 向量检索 + metadata filter；MCP | Docker 多组件 / 云 / K8s | 已用 Redis、要低延迟 session 记忆 |
| AWS AgentCore Memory | AWS 托管（events + memory records） | 异步 Extraction + Consolidation，strategy 定义 | `RetrieveMemoryRecords` 语义检索 | 云 API | AWS 栈内、要策略化与合规治理 |
| Claude Code | 仓库内 CLAUDE.md + 本地 `memory/` Markdown | 人工写 CLAUDE.md；Claude 自写 auto memory | 启动全量注入 + MEMORY.md 索引按需读 | CLI / IDE / 桌面 / cloud | 编码 agent，强调可读可编辑 |
| Cursor Rules | 仓库内 `.cursor/rules/*.mdc` | 纯人工 curated | alwaysApply / globs / description / 手动四种加载 | IDE 内 | 需要按文件路径精细路由的编码规则 |
| Cline Memory Bank | 仓库内 `memory-bank/` 六个 Markdown | 人工 + agent 按触发词更新 | 每任务全量读入 | VS Code 扩展 | 小中型项目、要结构化交接文档 |
| AGENTS.md | 仓库内 Markdown，可嵌套 | 纯人工 curated | 就近一份全文注入 | 文件（跨工具） | 多 agent 工具共用的最小公分母 |
| MemOS | 图（Neo4j）+ 向量（Qdrant）/ 本地 SQLite | add（可异步）+ 自然语言 feedback 修正 | FTS5 + 向量混合；插件前置 recall | 云 / 自托管 / 本地插件 | 要多模态、多知识库隔离、技能演化 |
| A-MEM | ChromaDB + 笔记链接 | 写入即 LLM 生成笔记 + 建链 + 演化邻居 | 向量检索 | Python 库 | 研究 Zettelkasten 式记忆组织 |
| MemoryOS | 本地文件 + 向量（Chromadb 变体） | `add_memory` + 热度晋升 | 跨三层检索 + 用户画像 | pip / MCP / Docker | 个性化对话，要显式重要性衰减 |
| Memori | 云或自带 DB（entity/process/session 归因） | SDK 包住 LLM client 自动持久化 | 自动 recall + 显式 recall 工具；MCP | SDK / 云 / MCP / BYODB | 要把 agent 执行轨迹也记下来 |
| MCP Memory Server | 本地 JSONL 知识图谱 | 纯显式工具调用，无 LLM | 子串搜索 + 整图读取 | stdio / HTTP MCP | 轻量跨会话记忆，零依赖 |

---

## 6. 工程侧共识与分歧

### 6.1 已经收敛的

1. **四段式骨架固定**：抽取 → 存储 → 检索 → 注入。二十多个方案没有一个跳出这个循环；差异全在每段谁来做、做多重。连文件派（Claude Code、Letta、Cursor、AGENTS.md、Cline）也是等价结构，只是把「抽取」交给 agent 或人，把「检索」退化成索引 + 文件名导航。
2. **两层时间尺度成为默认**：短期（session / thread / working）与长期（跨会话）分离，几乎是所有方案的默认形状——Mem0 的 user/session/agent scope、Cognee 的 session/permanent、AWS 的 short/long、Redis 的 working/long-term、LangGraph 的 thread checkpoint vs namespace store。三层也有（MemoryOS 短/中/长、MemOS L1/L2/L3、Graphiti episode/entity/community），但都是「两层 + 一个更高层抽象」的同构变体。
3. **写入侧做重活，读取侧做轻活**：抽取、摘要、去重、建链都前移到写入，检索时尽量只做「召回 + 少量 rerank」。Mem0、Cognee、Zep、AWS、A-MEM、Supermemory 都是这个取向。反例（把 LLM 放在读路径反复推理）在主流方案里基本消失——延迟和成本扛不住。
4. **混合检索取代纯向量**：语义 + 关键词（BM25/FTS5）+ 结构化信号（图遍历/实体匹配）多路并行再融合，已经是新方案的标配。Mem0（2026-04 起三路并行）、Graphiti（+ 图 BFS）、MemOS（FTS5 + 向量）、Cognee（hybrid）、Letta（可选 mod）、Supermemory（hybrid）都如此。「vector-first 再 rerank」的串形结构正在被并行融合取代。
5. **记忆必须对人类可检查**：Markdown / JSON / JSONL 明文成为主流选择——Letta 的 MemFS、Claude Code 的 memory 目录、Cline 的 memory-bank、AGENTS.md、MCP memory 的 jsonl、MemU 的 wiki。纯黑盒 embedding 库被普遍认为不可运维（MemOS 直接把「不是黑盒 embedding store」写进 README 当作卖点）。
6. **部署双轨 + MCP 成为第二接口**：开源库与托管服务成对出现（Mem0、Zep/Graphiti、Supermemory、MemOS、Memori、Memobase、Redis），MCP 已经是事实上的第二标准接口（Graphiti、Memobase、MemoryOS、Memori、Supermemory、Redis、Letta 都提供），用来把「服务」塞进不改造的客户端。
7. **溯源成为基本要求**：Graphiti 的 episode provenance、Cognee 的 `source` 标签、AWS 的 event→record 链、MemU 的 `track`/`path`——都在回答「这条记忆从哪来」，只是实现深度不同。

### 6.2 仍有分歧的

1. **自动写入 vs 显式写入**：三条路线并存。自动抽取（Mem0、Cognee、Zep、AWS、Supermemory）把判断交给写入管线；显式工具调用（LangMem hot path、MCP memory server、Memori 的 recall 工具）把判断交给模型在对话中决定；人工 curated（CLAUDE.md、Cursor Rules、AGENTS.md、Cline）把判断交给人。中间态是「模型自己判断但由运行时调度」（Claude Code auto memory、Letta dreaming）。分歧的实质是**谁承担判断成本、以及错了谁负责**，目前没有共识。
2. **要不要「忘」、怎么忘**：这是最尖锐的分歧。Mem0 2026-04 转向 ADD-only，什么都不覆盖、靠排序压制旧事实；Graphiti 用有效期关窗，永不删除；AWS 提供 consolidation + TTL；Supermemory 做自动遗忘（临时事实到期、矛盾消解）；MemoryOS 用热度晋升（隐含衰减）。「只增不减」与「主动遗忘」在工程上直接冲突：前者可审计、后者省上下文。
3. **存储基底：向量 / 图 / 文件三分**：图派（Zep、Cognee、memary、MemOS、A-MEM 部分）要表达关系与时间；向量派（Mem0、Supermemory、Memori）要低延迟与规模；文件派（Letta、Claude Code、MemU、Cline、AGENTS.md）要可读、可 diff、可版本化。三者正在互相借：文件派加可选向量（Letta memfs-search），向量派加图（Mem0 graph memory），图派加全文（Graphiti BM25）。但**没有一派能同时给出低延迟、可解释、可运维**。
4. **写入是否必须 LLM**：成本敏感的阵营正在往「少 LLM / 无 LLM」走——MemU 明确 memory service 不做 LLM 调用、Memobase 把单次处理压到固定 3 次、Cognee 提供 GLiNER 无 LLM 抽取路径、MCP memory server 完全无 LLM（纯显式工具）。而追求抽取质量的阵营（Mem0、Zep、AWS 内置策略）默认至少一次 LLM。这条分歧会随推理成本变化而移动。
5. **时效性建模的深度**：bi-temporal（Graphiti 区分事件时间与事务时间）、单时间戳 + 事件时间线（Mem0、Memobase）、纯 TTL 过期（AWS、Supermemory）、完全不建模（多数文件派、MCP memory server）。核心争论是「是否需要把 event time 与 transaction time 分开」——分开能回答「上周三这件事是不是真的」，代价是写入管线复杂度翻倍。
6. **记忆单位是什么**：事实（Mem0、Supermemory）、episode/对话段（Graphiti、AWS、MemoryOS mid-term）、文档/文件（Letta、Claude Code）、技能/策略（MemU 的 skill track、Claude Code 的 skills、MemOS 的 L2/L3）。**「技能算不算记忆」是 2026 年新出现、尚未收敛的分歧**——MemU 和 MemOS 已经把它做成与记忆并列的一等对象。
7. **集成位置：库 / 服务 / runtime 内置 / 协议**：四种形态都活着。库（Mem0、LangMem、Cognee）易嵌入但难治理；服务（Zep、Redis、AWS、Memobase）易治理但有网络跳数；runtime 内置（Letta、Claude Code）体验最好但强绑定；协议（MCP、AGENTS.md）最通用但能力最薄。MCP 正在模糊「服务」与「内置」的边界，但还没有任何一方取得支配地位。

### 6.3 两个需要提醒综述读者的事实

- **benchmark 全部是自报口径**。Mem0 在 README 里直接声明「分数反映托管平台，含开源 SDK 没有的专有优化」；Supermemory、MemOS、Memori 各自宣称 LongMemEval/LoCoMo 第一。同一 benchmark 上的跨方案数字不可直接比较（数据集切分、答案模型、检索预算、是否允许 agentic 多轮检索都不同）。Mem0 与 Supermemory 都把评测框架开源（`mem0ai/memory-benchmarks`、`supermemoryai/memorybench`），这是当前唯一可复现的入口。
- **这一层的接口极不稳定**。Motorhead 已停止维护；Redis Agent Memory Server 的 V0 已被重写且不兼容、迁移不复制记忆；Letta 的 V1 API server 已退休、源码迁到 `letta-code`。做综述时应把「接口稳定性」当成一个评估维度，而不是假设这些 API 已经定型。