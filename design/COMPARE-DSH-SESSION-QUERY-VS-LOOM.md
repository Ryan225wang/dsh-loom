# DSH 自带「会话查询」 vs dsh-loom

> 2026-12-18 实测核对 · DSH Desktop 0.3.0-rc.3（`app.asar/dsh` 源码 + 当前 profile 运行时）
> 先说结论：**它们不是同一个东西，不能互相替代。** DSH 会话查询是会话日志的只读检索（找原文）；
> dsh-loom 是把会话蒸馏成记忆并主动注入（记结论）。

## 0. 「harness 的记忆插件」到底是什么

DSH **没有内置的跨会话记忆插件**。官方文档只有「连接第三方记忆 MCP 服务」
（Memorix / MCP Reference Memory / Engram），官方讨论也确认默认没有长期记忆。
「DSH 自带的会话查询」是另一码事——它是对 session store（会话原生日志）的**官方可选实验 bundle**：
`@deepseek-ai/dsh-experimental-session-search`（0.3.0-rc.3 自带，**默认关闭**，且不在默认插件列表里，
要在「插件 → 添加插件」里输入包名才看得到）。它的描述是
“Give agents tools to search and read earlier sessions from the current workspace.”
它插入两行：一个 isolate 的 `session-query-sqlite`（`:memory:` + `first-search`）和 `tool-session-query`。

| 包 | 角色 | 本机状态 |
|---|---|---|
| `@deepseek-ai/dsh-session-query` | 统一查询服务 `ctx.sessionQuery`（精确读、过滤、trace、搜索接口） | 已挂载 |
| `@deepseek-ai/dsh-session-query-sqlite` | FTS5 全文搜索后端（派生索引库） | 基座的一份是 `openAt: never`、`path: ':memory:'`（只服务元数据查询）；官方 bundle 会另起一个 isolate 的、`first-search` 的实例 |
| `@deepseek-ai/dsh-tool-session-query` | 面向模型的 5 个只读工具（session_search 等） | **未启用**（`listConfigs` 查无此项；当前工具的列表里也没有 session_search） |
| `@deepseek-ai/dsh-session-reference` | 对话里 `@label` 引用另一个会话 → 注入有界只读快照 | 已启用 |
| `@deepseek-ai/dsh-experimental-session-search` | 官方可选实验 bundle（上面两行的组合） | **已存在、enabled:false、installed:false（optional）** |

**关键：默认没开。** `dsh-base` 与 `dsh-web-app` 两层 bundle 里的基座实例写的是：

```yaml
- id: session-query-sqlite
  config:
    path: ':memory:'
    openAt: never        # 注释：Web 侧栏搜索只匹配标题与工作区名
```

当前 profile 的 `cordis.patch.yml` 没有覆盖它（也查不到任何 `session-search.db` 文件）。
所以此刻能用的只有：程序化 API 的精确读/过滤/trace、Web 侧栏的标题搜索、`@` 引用会话快照。
**全文搜索 + 5 个模型工具都在那个未启用的官方 bundle 里。**

**另一个必须先说的事实：dsh-loom 现在也是关的。** `plugin_manager list_bundles` 显示
`dsh-loom 1.1.0 · enabled:false · installed:true · error:null`；本会话的工具列表里没有 `memory_*`，
`listConfigs` 查不到它，最后一次 `dsh-loom:memory` 注入是 **2026-12-08 17:44（CST）**——
此后 9 天的会话（12-09 / 12-15 / 12-16 / 12-17）都没有注入记录。
（DSH 在 12-12 前后升到 0.3.0；dsh-ops 等显示 incompatible-version，dsh-loom 没报错但被禁用了。
它自己的 `package.json` 里 `dsh.engines.dsh` 仍写着 `>=0.2.2-rc.1 <0.2.3-0`，要在 0.3 上恢复需先改引擎范围并验证。）
**下面关于 dsh-loom 的实测数据（2255 条、7ms、5–7k 字注入）都来自 12-08 之前它还在跑的时候。**

## 1. 一览

| 维度 | DSH 会话查询 | dsh-loom |
|---|---|---|
| 一句话 | 会话日志（event log）的只读档案检索 | 从会话里蒸馏出来的记忆库 |
| 数据源 | 原生 session store（JSONL，71 会话 / 110,526 事件 / 83MB 压缩） | 自己的 SQLite + markdown（loom.db 36.3MB） |
| 写入/沉淀 | 无写入 API；会话照常产生，没有抽取、摘要、合并、冲突处理 | `memory_remember` 显式写 + compaction 摘要 digest + 自动 observation 抽取 |
| 分层 | 一条路：event 原样（current / shadowed / log-only 都能搜） | 原文 chunk(676) → memory 行(2,255：observation 1,016 / note 1,235 / digest 4) → 偏好、教训、值历史通道 |
| 召回 | FTS5「字面短语」；unicode61 token；按命中 span 数、文档短、时间排序；snippet ≤240 字 | FTS5 关键词(bigram) → exact 强/弱 → RRF → 分数/recency → MMR → 预算 8k 字；**embedding 已关，纯词法** |
| 是否自动注入 | **否，纯 pull**：模型得主动调工具（而工具默认还没装） | **是，每轮 pre-step 自动注入**（偏好/教训/事实/原文块）；也有 9 个 memory_* 工具 |
| 作用域 | 按 cwd 授权：跨会话要求 cwd **完全相等**；无 cwd 只能读自己；session_search **永远排除当前会话** | 全局库（scope global），**不分工作区** |
| 生命周期 | 跟着 session 走；无衰减、无过期、无取代 | status/valid_to/superseded_by、衰减、GC 隔离、memory_history、audit |
| 成本 | **零 LLM**、零维护（开了以后）；只付按需调用的小 snippet | 入库抽取要 LLM（上次 688 窗口 / 37 分钟）；每轮注入约 5–7k 字 |
| 治理/安全 | 只读；workspace 授权；一条整会话可见（同 cwd 内） | trust 门（.origin）、GC 先隔离可恢复、审计；全局可见意味着跨工作区可能泄露 |

## 2. 逐项展开

### 2.1 数据：全量原文 vs 蒸馏

- **会话查询**：索引的是 **event**（user/assistant 消息、tool call/result、请求头、compaction 标记、fork 关系……）。
  会话日志本身是权威、不可变（append-only）的。搜索覆盖 current / shadowed / log-only 三种 surface；
  能 `session_trace` 看祖先链与后代树、`session_event_trace` 看一条事件被谁替换、引用了谁。
  也就是**「上次到底怎么说的」**——一字不差，不用信模型总结。
- **dsh-loom**：把会话**重放**成 L0 原文文件（676 chunk / 92 文档），再用模型蒸馏成 observation（1,016 条）、
  digest（4 条）、note（1,235 条）。能回答**「结论是什么、我偏好什么」**，但原文是"过滤后的会话"（去掉了系统消息），
  不是权威日志。

### 2.2 触发：pull vs push

- **会话查询**：模型要主动调用。默认连能调的工具都没有——要启用官方 bundle
  `@deepseek-ai/dsh-experimental-session-search`（或自行挂 `dsh-tool-session-query`）；
  启用后「每次模型请求都会增加固定指引 + 5 个工具 schema」，**内置 chat 预设不提供这些工具**。
  没有自动注入，不会主动提醒。
- **dsh-loom**：`agent/pre-step` 每轮**自动注入**：偏好（cos 门槛 0.55）、教训（语义触发）、L2 事实（cos 0.50）、
  相关原文块（围绕命中段 ±20 行、总预算 8,000 字）；同轮缓存（一个 turn 只注入一次）。
  实测单次注入 5,556 / 6,887 字。**「不用问，它就在」是它唯一不可被替代的价值。**

### 2.3 检索

| | 会话查询 FTS5 | dsh-loom（纯词法） |
|---|---|---|
| 查询语法 | **字面短语**（引号/OR/NEAR/* 都当普通文本） | bigram OR 串（`"opengauss" OR "端口" OR …`） |
| tokenizer | `unicode61`：只匹配 token/短语，**不匹配子串**（`AI` 不命中 `BRAID`） | trigram/bigram FTS |
| 过滤 | 会话 id、cwd、创建时间、父级、availability、seq/时间/事件类型/surface | 无（只有 scope/seen/status） |
| 排序 | 命中 span 多 → 文档短 → 事件时间 → 会话 id/seq | RRF 融合 → 相对价值分 + recency → 阈值 → MMR |
| 分页 | cursor；默认 20，最大 100；snippet 240 字 | 一次给 top-N（默认 5）；无 cursor |
| 语义检索 | 无 | 原本 BGE-M3，**12-08 已关**（embedBackend=off），现在也没有 |
| 延迟 | 同步 `DatabaseSync`，会阻塞 JS 线程 | memory_search p50 ~7ms（纯词法） |

补：会话查询解不了「语义相似但词不同」的题（关闭 embedding 后的 dsh-loom 也一样）；
它**不会**把「上次的偏好」总结出来——它只把命中的原文片段给你。

### 2.4 作用域与授权

- 会话查询：**exact cwd** 才允许跨会话；无 cwd 只能看自己；session_search 结果里不含调用方会话。
  它是给「同一项目续前缘」设计的（coding agent 搜自己以前干过什么）。
- dsh-loom：**全局一个库**（scope=global），不看 cwd。优点是不用每个项目重新养；
  缺点是不同工作区之间可能互相串（我们回灌时还带了别的目录的会话）。

### 2.5 生命周期与治理

- 会话查询：无衰减、无「旧版本失效」，历史就是历史；也不会告诉你「这条现在还成立吗」。
- dsh-loom：有 status（active/superseded/expired/deleted/archived）、valid_to、superseded_by、hits、
  memory_history、衰减 τ、GC 先隔离再删（可 restore）、trust 门、审计事件。可以在编译后的记忆上做「时效性」。
  代价是：**这套是我们自己维护的**（46 个测试套件、若干次事故）。

### 2.6 成本

| | 会话查询 | dsh-loom |
|---|---|---|
| 入库 | 0 LLM（索引是派生的 SQLite） | 上次回灌：688 个窗口 × deepseek-v4.1-flash，8 并发 37 分钟 ≈ 3.1M token |
| 运行时 | 零注入；一次工具调用返回几条 snippet（≤240 字） | 每轮固定注入 5–7k 字（≈1.5–2k token） |
| 存储 | 官方 bundle 的索引是 **`:memory:`**（first-search 时打开，重启/重开要重建）；可改持久 path | 36.3MB 库 + 原文文件（持久） |

## 3. 强项 / 短板

**DSH 会话查询（启用官方 session-search bundle 以后）**
- ＋ 零 LLM、零失真、可溯源到 event seq（比 dsh-loom 的 `source_session/source_seq` 更细：每条事件）
- ＋ 内置、随 DSH 升级维护；有 workspace 授权；cursor、过滤、trace 完备
- － 只有 pull；不蒸馏；不主动注入
- － 是官方 opt-in 实验 bundle，默认关闭；chat 预设没这些工具
- － 无冲突/时效/重要度；无衰减；无全局跨工作区的「个人记忆」

**dsh-loom**
- ＋ 每轮主动注入（偏好/教训/事实/原文块）——用它的核心原因是这个
- ＋ 蒸馏层：observation/digest、合并/取代、历史、边、项目/线索、偏好、值历史
- ＋ 生命周期治理（衰减、GC 隔离、可恢复、审计）
- － 全局库不看 cwd（跨工作区串）
- － 现在纯词法（embedding 关了），语义召回退化
- － 回灌与维护成本高；按轮注入 5–7k 字是真金白银
- － 自研、要自己长期维护

## 4. 建议

1. **它们应该并存**：会话查询做「查原文/查上次怎么做」（on demand），dsh-loom 做「该记住的结论 + 主动推送」。
2. 想要会话查询的全文能力：在**插件 → 添加插件**里输入 `@deepseek-ai/dsh-experimental-session-search`，
   安装并启用（或把它加进 profile `package.json` 的 `dsh.profile.bundles`）。它用的是内存 FTS5 索引
   （`:memory:` + `first-search`），重启后会重建；要持久索引可再加 patch 把 `optional-session-query-sqlite`
   的 `path` 指到磁盘。等价的手写 patch（**未实施，先征求同意**）：
   ```yaml
   - id: optional-session-query-sqlite
     config:
       path: ~/.dsh/session-search.db
       openAt: first-search
   ```
   （启用 bundle 会给每次请求增加 5 个 tool schema + 固定指引；这是它的成本。）
3. 开了之后，**dsh-loom 的原文块注入可以缩**（`INJECT_TOTAL_CHARS` / `SESSION_EXPAND`）：原文检索交给会话查询，
   dsh-loom 专心做蒸馏层。这一步能省下每轮 3–5k 字的注入。
4. 会话查询**没有语义通道**（FTS5 literal）；dsh-loom 的 embedding 12-08 也关了（`embedBackend=off`）。
   要语义召回，得给 dsh-loom 开回 `embedBackend=cpu`，或给会话查询另加语义 provider（它本身没有）。
5. 先决定 **dsh-loom 要不要在 DSH 0.3.0-rc.3 上复活**：它现在 enabled:false（不是报错），
   但 `engines.dsh` 只声明到 0.2.x；要恢复需放宽引擎范围、重装、重测。

## 5. 尚未验证

- 会话查询的 FTS 实际检索质量/召回**没测**：它默认关闭，我没有启用它做对比；
  以上行为全部来自 0.3.0-rc.3 的包 README 与 bundle 配置。
- 「dsh-loom 现在关闭」是三处一致的观察：list_bundles enabled:false、工具列表没有 memory_*、
  12-08 17:44 之后无注入记录。升级时是**谁**把它禁用、能否在 0.3.0-rc.3 上直接重新启用——未验证。
- 「71 个会话 / 110,526 事件」是我扫 `~/.dsh/sessions` 的原始 v4 zstd 日志得到的（含子会话/各工作区）；
  dsh-loom 的回灌覆盖的是同一批目录（其中 Desktop-agent 58 个）。
