# dsh-loom（暂定名）实施计划 v1.1

> 状态：设计完成、评审完成、M0 通过、**M1 最小闭环通过**，待实施 M2
> v1.0 初版 · v1.1 按 [REVIEW-2026-12-02](REVIEW-2026-12-02.md) · v1.2 按 [REVIEW-2](REVIEW-2.md) · v1.3 按 [M0 报告](../eval/bench/m0/REPORT.md) · **v1.4 按 [M1 报告](../eval/bench/m1/REPORT.md)**
> 配套文档：[SRS](01-SRS.md) · [架构](02-ARCH.md) · [数据字典](03-DATA.md) · [详细实现](04-IMPL.md) · [测试计划](05-TEST.md)

---

## 0. v1.1 修订摘要

关闭评审提出的 3 个 P0、6 个 P1、8 个 P2，并吸收 T-1~T-4 与两条基准遗漏。

| 编号 | 问题 | 修订 |
|---|---|---|
| P0-1 | 检索扩的边没人写 | 新增**边生成策略**：supersede 时建 `refines`；`edge.origin` 区分来源 |
| P0-2 | 纯词法降级只能搜标题 | **FTS5 索引正文**；容量估算上调；B 臂基线改为完整索引 |
| P0-3 | 记忆无法纠正 | 新增 `memory_update`（工具数 4→5），配 `memory_history` 表 |
| P1-1 | 硬过滤掉历史版本 | 检索加 `includeSuperseded`，时间类查询自动开启 |
| P1-2 | `kind` 与 `type` 撞名 | `kind ∈ {note,digest}`；`type → category ∈ {user,fact,lesson,topic}` |
| P1-3 | 两套强信号判据 | 统一为 `exact 命中 OR top1.rrf ≥ θ`，θ 待 M2 标定 |
| P1-4 | importance 措辞矛盾 | 改为"由 category 给默认，工具可覆盖" |
| P1-5 | 无写入配额 | `perSessionWriteCap = 20`（摘要路径不受限） |
| P1-6 | L1 无上限 | L1 ≤ 8 条，按 importance×recency 淘汰 |
| P2-1~8 | 反思/技能/bi-temporal/多人归因/import/同步/seq 漂移/信任密钥 | 全部落进 §1 非目标或 §8 待定 |
| T-1 | fp16 混淆 | 明确"fp16 是推理精度；向量按 fp32 存" |
| T-2 | 魔数阈值 | 改写成物理含义，数值标为待标定 |
| T-3 | 评测样本不足 | 查询集 100 → 160（拒答 50、语义 50） |
| T-4 | M0 无门禁 | 新增 go/no-go 判据 |
| B-1 | 漏了索引扩展 | 写入时生成 `keywords.derived`，与 explicit 一起进索引 |
| B-2 | 漏了选择性遗忘测例 | 测试计划补 5 条遗忘/覆写用例 |

**v1.2 修订**（关闭二次核对发现的"修订互斥"问题）

| 编号 | 问题 | 修订 |
|---|---|---|
| N-1 | 索引正文 → exact 恒命中 → 拒答失效 | exact 拆 **strong（title/keywords）/ weak（正文）**；只有 strong 才短路放行 |
| N-2 | 注入位置文档与实现矛盾 | 统一为"插在最后一条 user 消息之前" |
| N-3 | 订阅了不存在的 Host 事件 | 改为订阅 `session/event` 并过滤 `compaction/summary` / `compaction/end` |
| N-4 | supersede 未隔离 kind，digest 会互吃 | supersede 分支前置 `kind='note'` |
| N-5 | update 的历史查不到 | `includeSuperseded` 管版本链；新增 `memory_read(withHistory)` 管编辑历史 |
| N-6 | L1 双约束冲突 | **字符为硬约束，条数为软上限** |
| N-7 | 边扩展会拉回更旧版本 | `refines` 只允许"旧→新"方向，邻居为 superseded 时丢弃 |
| N-8/13 | 配额边界未定义 | `update` 不计配额；resume 后计数清零 |
| N-9 | `deleted` 未写 `valid_to` | 不变量补全为"非 active ⇒ valid_to 非空" |
| N-10 | 写入 2 次编码未记录 | 记入风险；M1 实测，>150ms 则 probe 降级为仅 exact |
| N-11 | FTS5 contentless 不支持普通 DELETE | M0 增加第 4 项验证；`hardDelete` 按版本分支 |
| N-12 | trace 无落点 | 复用 `audit(event='inject')` + `--trace-file` |

**v1.3 修订**（M0 实测驱动）

| 项 | 原计划 | 实测后 |
|---|---|---|
| 后端 | transformers.js / node-llama-cpp | **onnxruntime-node 直调** |
| 模型导出 | "BGE-M3 级" | **`aapot/bge-m3-onnx`**（官方与 Xenova 导出均无 sparse 头） |
| GPU | CUDA | **DirectML**（11.8 ms，开箱可用；CUDA 默认包无后端） |
| 精度 | fp16 | **fp32**（导出仅此一种；DML 已达标） |
| 向量一致性 | 独立写 + 补偿 | **与业务表同事务** |
| FTS 删除 | 按版本分支 | `contentless_delete=1` 直接删 |
| 风险 | R1/R2/R3 未定 | **全部关闭**；新增 R11/R12 |
| NFR-03 | 显存 ≤1.5 GB | **≤2 GB（含权重）** |

**v1.4 修订**（M1 实现驱动）

| 项 | 原设计 | 实际 |
|---|---|---|
| 中文分词 | FTS5 `trigram` | **预切 bigram + `unicode61`**（trigram 中文 recall 0.50，bigram 1.00） |
| FTS 行身份 | `SELECT id FROM memory_fts` | **contentless 列不可回读**，改用 `rowid == memory.rowid` + JOIN |
| 关键词列 | explicit + derived 同列 | **derived 只进 text 列**（否则 strong 恒真、拒答失效） |
| bm25 权重 | 3 个 | **4 个**（`id UNINDEXED` 占第 0 列） |
| related 边 | 双向各一条 | **只建新→旧一条**，查询双向 |
| includeSuperseded | 放开全部状态 | **只放开 active + superseded** |

**v1.5 修订**（M2 实现驱动）

| 项 | 原设计 | 实际 |
|---|---|---|
| 通道返回形状 | `{id, distance}` / `{id, score}` | **统一 `{id, rank}`**（RRF 直接消费，距离/分数只用于内部截断） |
| 通道截断 | 未定义 | **`VEC_MAX_DISTANCE=0.6`、`SPARSE_MIN_SCORE=0.3`**（vec0 的 KNN 无上限，实测无关记忆会拿 rank 2） |
| 测试用嵌入 | 无 | **`embedBackend:'stub'`**（零模型，验证三通道接线，禁止生产） |
| 模型就绪策略 | 懒加载、未就绪降级 | 显式检索等 5s、pre-step 等 200ms、写入等 5s，其余走词法 |
| 迁移修复 | 无 | **`ensureVecTable`**：先迁 v3 后装扩展的库补建 vec0 表 |

**v1.6 修订**（M2 验收驱动）

| 项 | 原设计 | 实际 |
|---|---|---|
| A6 判据 | C−B ≥ +15 点 | **实测 +44.4 点 → PASS，保留向量** |
| `VEC_MAX_DISTANCE` | 0.6（注释按 cosine） | **0.9（L2）**；vec0 返回 L2，`cos = 1 − d²/2`，0.6 ⇔ cos 0.82 会把跨语言正确项全砍 |
| 稀疏通道定位 | dense+sparse 互补 | **sparse 不补跨语言**（英文查询对中文记忆的稀疏命中恒为 0） |
| 配置项 | 8 项 | **9 项**（新增 `embedModelPath`）；`DEFAULTS` 必须与 schema 同步，否则静默失效 |

**M2.1 backlog**（qa 复核提出，不阻塞 M3）：θ 判据实质失效、稀疏阈值非尺度不变、`render` 极端冲突超预算、`normalizeText` 切断代理对、`makeRow` 丢字段、软删后重复写入被判 noop。

---

## 1. 目标与非目标

**目标**：给 DSH 一个可用的跨会话记忆插件——记得住、找得到、不烧 token、看得见、可纠正。

**非目标（v0.1 明确不做，且是清醒的选择）**

| # | 非目标 | 理由 |
|---|---|---|
| N1 | 图数据库 | 用显式边 + 1-hop 代替 |
| N2 | 轮末自动抽取 | 唯一持续 LLM 成本 + 唯一主要噪声源 |
| N3 | 后台反思/巩固（dream） | 无周期性整理；记忆只增不精炼（P2-1） |
| N4 | 程序性记忆/技能 | 只做陈述性；`lesson` ≠ 技能（P2-2） |
| N5 | bi-temporal（事件时间 vs 事务时间） | 只有单时间 + 有效期（P2-3） |
| N6 | 多用户/多主体归因 | 单人单机（P2-4） |
| N7 | 跨机同步 | 本地单机（P2-6） |
| N8 | UI 面板 | 用 `/memory` 命令替代 |
| N9 | 人类可读的 Markdown 记忆库 | 用户已确认不需要 |

---

## 2. 决策清单

完整理由见 [ARCH](02-ARCH.md) 与 [DATA](03-DATA.md)。

### L0 嵌入运行时

| 项 | 决定 |
|---|---|
| 模型 | **`aapot/bge-m3-onnx`**（唯一 dense+sparse+colbert 三头齐全的导出），dense 1024 |
| 推理后端 | **`onnxruntime-node` 直调**（`transformers.js` pipeline 拿不到 sparse） |
| 执行设备 | **DirectML**（实测 11.8 ms；CUDA 默认包不含） |
| 推理精度 | **fp32**（该导出只有 fp32；DML 下已达标，fp16 降为可选优化） |
| 硬件 | RTX 4060 8 GB |
| 加载 | 懒加载；交互模式未就绪则降级；批量模式预热 |
| 降级链 | DML 不可用 → CPU（56 ms）→ 纯词法 |
| sparse 构造 | `sparse_vecs [1,S,1]` 逐词元权重，用 input_ids 散射聚合成 `{token_id:weight}` |

### L1 存储

| 项 | 决定 |
|---|---|
| 形态 | SQLite 单库（正文 + 索引 + 向量 + 边 + 历史） |
| 向量 | `sqlite-vec` `vec0`，float32[1024] |
| 位置 | 全局 `~/.dsh/memory/` 与项目 `<ws>/.dsh-memory/` **两个独立库** |
| 一致性 | **向量与业务表同事务写入**（M0 已验证）｜`embed_state='pending'` 仅用于编码失败 |

### L2 数据模型

| 项 | 决定 |
|---|---|
| 维度 | `kind ∈ {note, digest}` × `category ∈ {user,fact,lesson,topic}`（digest 无 category） |
| digest 来源 | 压缩时生成，复用 `CompactionResult.summary`，零额外 LLM |
| 版本 | `valid_from/valid_to/superseded_by` |
| 编辑历史 | 独立 `memory_history` 表（不污染主表与检索） |
| 溯源 | `source_kind/source_session/source_seq` |
| 边 | `{related, refines, contradicts, part_of}` + `origin` |

### L3 索引

| 项 | 决定 |
|---|---|
| 三通道 | dense(vec0) / sparse(倒排) / exact(FTS5) |
| **exact 范围** | **`title + keywords + text`（含正文）** ← v1.1 改 |
| **exact 强弱分级** | `strong` = title/keywords 命中；`weak` = 仅正文命中 ← v1.2 |
| exact 限流 | 只取 top-10，列权重 title 3.0 / keywords 2.0 / text 1.0 |
| keywords | `explicit`（模型给）+ `derived`（规则抽），两者都进索引 ← B-1 |
| sparse 剪枝 | 查询侧 top-40 且 >0.05；文档侧 top-100 |

### L4 检索

| 项 | 决定 |
|---|---|
| 融合 | RRF，k=60，w=1.0/1.0/1.2 |
| 过采样 | dense 150→50；sparse 50；exact 10 |
| 边扩展 | 只扩 `refines`/`contradicts`，**双向查**，≤5 条，×0.5 |
| 微调 | 加法 `rrf + 0.02·importance + 0.02·recency` |
| **注入判据** | `exactStrong 命中 OR top1.rrf ≥ θ`；weak 只参与计分不放行。θ 物理含义＝"至少一个通道进前 ~23 名"，数值 M2 标定 |
| 历史通道 | `includeSuperseded=false` 默认；时间类查询自动 true |
| rerank | v0.1 不做 |

### L5 上下文组装

| 项 | 决定 |
|---|---|
| 位置 | 插在最新用户消息之前 |
| 三段配额 | L1 **≤600 字符（硬）且 ≤8 条（软）** / L2 ≤800 字符且 ≤3 条 / L3 = 0 |
| 动态预算 | <60% 完整；60–80% 减半；80–90% 仅 L1；>90% 不注入 |
| 注入文本 | 纯函数：禁相对时间 |
| 去重 | 每会话 `seen`；压缩后只重置 L1 |
| 截断阶梯 | 条数 → 详细度 → L1 长度 → 留一句指路 |

### L6 生命周期

| 项 | 决定 |
|---|---|
| 写入路径 | 仅两条：显式工具、压缩摘要 |
| 状态机 | `active → superseded / expired / deleted` |
| importance | 由 category 给默认（user .9 / lesson .8 / fact .6 / digest .5 / topic .4），工具可覆盖 |
| 衰减 τ | user 365d / lesson 180d / fact 90d / digest 30d / topic 14d |
| 取代 | 仅 `kind='note'`：同 `hash(category+title)` 且 text 不同 → supersede **并建 `refines` 边** |
| 写入配额 | `perSessionWriteCap=20`；digest 路径不计；**`update` 不计**；resume 后清零 |
| 压缩后 | 重注入 L1 + 本会话 note；**不注入刚生成的 digest** |
| 幂等 | `hash(kind+category+title+text)` |

### L7 接入面

| 项 | 决定 |
|---|---|
| 工具 | **5 个**：remember / update / search / read / forget |
| 三档注入 | A 首轮常驻 / B 条件自动 / C 按需工具 |
| 配置 | 8 项封顶 |
| UI | 不做 |

### 横切 A 治理

信任门（`.origin`）+ 边界标记 · 敏感拒写 · 作用域物理隔离 · 级联删除 · 溯源三字段 · 审批仅两类（hard 删除、写 global）。

### 横切 B 评测

三臂对照（无记忆 / 纯词法全索引 / 三通道）· 自建集 **160 条**（5 类，拒答 50、语义 50）· 六项验收线。

---

## 3. 文档体系

| 文档 | 内容 | 读者 |
|---|---|---|
| [01-SRS](01-SRS.md) | 功能/非功能需求、验收标准、**需求-设计-测试追溯矩阵** | 验收方 |
| [02-ARCH](02-ARCH.md) | 分层、模块、接口契约、数据流、时序 | 实现者 |
| [03-DATA](03-DATA.md) | 数据字典、完整 DDL、迁移策略 | 实现者 |
| [04-IMPL](04-IMPL.md) | 模块级函数签名、算法、伪代码 | 实现者 |
| [05-TEST](05-TEST.md) | 测试计划、用例清单、判分方式 | 测试 |
| 本文件 | 里程碑、WBS、风险、变更控制 | 全体 |

---

## 4. 里程碑

```
M0 技术验证  ✅ 已完成  → GO（4/4 通过，见 eval/bench/m0/REPORT.md）
M1 最小闭环  ✅ 已完成  → 5 套件全绿（见 eval/bench/m1/REPORT.md）
M2 三通道    ✅ 已完成  → A6 通过：C−B = +0.444（见 eval/bench/m2/REPORT.md）
M3 生命周期  ✅ 已完成  → 16 套件全绿（见 eval/bench/m3/REPORT.md）
M4 治理收尾  ✅ 已完成  → 19 套件全绿，v0.1 打 tag（见 eval/bench/m4/REPORT.md）
M3 生命周期  2–3d
M4 治理+评测 3–4d
合计 11.5–18.5 天
```

### M0 技术验证 ✅ 已完成（2026-12-02）

结果：**4/4 通过，GO**。详见 [M0 报告](../eval/bench/m0/REPORT.md)。三项方案修订（后端/模型/设备）已落入 v1.3 §2。

| 验证项 | 通过标准 | 不通过对策 |
|---|---|---|
| BGE-M3 能出 sparse | 拿到 `{term_id:weight}` | 退回 dense+BM25（§2 L0） |
| 编码延迟/显存 | 单条 ≤80ms；常驻 ≤1.5GB | 降精度或换档 |
| `sqlite-vec` 加载+事务 | `loadExtension` 成功；vec 可入事务 | 换 `better-sqlite3`；vec 独立写 |
| **FTS5 contentless 删除** | SQLite ≥3.43 用 `contentless_delete=1`；否则 'delete' 命令可行 | 改存 rowid 映射表手动删 |

**go/no-go**：三项全挂 → 停止，回到设计；两项挂 → 按降级表改方案再进 M1；一项挂 → 带降级进 M1。

### M1 最小闭环（3–5 天）

只做词法：`remember/search/read/update/forget` → 存库 → FTS 检索 → 首轮 + L2 注入 → `/memory`。
**不含 dense/sparse。**

验收：真实对话中能记住并说出三件事；`update` 能纠正且边不断。

### M1.5 排版对照（0.5 天）【新增】

同一份候选集，两种注入排版（A 纯列表 / B 带时间与冲突标注），跑 30 条查询看端到端差异。

**判据**：若排版差异 > 通道差异预期（15 点），M2 的重心移到 L5，三通道缩为"只上 dense"。

### M2 三通道（2–4 天，视 M1.5 缩）

dense + sparse 接入、RRF、条件注入（θ 标定）、预算分档、seen、召回缓存、纯函数化。

### M3 生命周期（2–3 天）

digest 入库 + 重注入、衰减、过期、supersede+refines 边、GC、import/export。

### M4 治理与评测（3–4 天）

信任门、敏感拒写、审计、160 条评测集、三臂对照、六项验收。

---

## 5. WBS

| 模块 | M0 | M1 | M2 | M3 | M4 |
|---|---|---|---|---|---|
| `embed/` | 选型验证 | 桩（无向量） | BGE 接入 | — | — |
| `store/` | vec 扩展验证 | 建库/迁移/CRUD | 向量表 | history 表 | 级联删除 |
| `index/` | — | exact | dense+sparse | — | — |
| `retrieve/` | — | 阈值判定 | RRF+扩展+微调 | includeSuperseded | — |
| `assemble/` | — | 首轮注入 | 三段配额+缓存 | — | 截断阶梯 |
| `lifecycle/` | — | 幂等+配额 | — | 衰减/supersede/GC/digest | — |
| `surface/` | — | 5 工具+命令 | — | import/export | — |
| `governance/` | — | — | — | — | 信任门/拒写/审计 |
| `eval/` | 基准 | 冒烟 | 三通道召回 | 生命周期 | 三臂+验收 |

---

## 6. 风险登记册

| ID | 风险 | 概率 | 影响 | 应对 | 触发条件 |
|---|---|---|---|---|---|
| R1 | ~~拿不到 sparse~~ | — | — | **已关闭**：`aapot/bge-m3-onnx` 三头齐全（M0） | 已验证 |
| R2 | ~~`vec0` 事务不兼容~~ | — | — | **已关闭**：与业务表同事务回滚通过（M0） | 已验证 |
| R3 | ~~CUDA 打包困难~~ | — | — | **已关闭**：改用 DirectML，11.8 ms（M0） | 已验证 |
| R4 | HF 不可达 | 确定 | 低 | hf-mirror/ModelScope | 已发生 |
| R5 | 中文 sparse 效果差 | 中 | 中 | exact 兜底 | M2 分项 |
| R6 | 注入过量致模型忽略任务 | 中 | 高 | 配额+阈值 | M2 标定 |
| R7 | **exact 索引正文后与 sparse 重复计票** | 中 | 中 | exact 限 top-10 + 标题加权 | M2 对照 |
| R8 | **history 表无限增长** | 中 | 低 | 每记忆保留最近 5 版 | M3 |
| R9 | **边表稀疏，扩展仍空转** | 中 | 高 | M1 就验证 `refines` 生成 | M1 验收 |
| R10 | 评测样本仍不足 | 中 | 中 | 160 条 + 报置信区间 | M4 |
| **R11** | 依赖第三方导出（`aapot`），上游若删库/改图则无法复现 | 中 | 高 | 权重本地固化 + 记录 commit | M1 前 |
| **R12** | **中文 sparse 被切碎**（`缓`/`计`/`471` 权重高），可能打不过 BM25 | 中高 | 中 | M2 三臂对照裁决；不达标则砍 sparse | M2 |

---

## 7. 变更控制

| 变更类型 | 谁批 | 记录位置 |
|---|---|---|
| §2 决策表任一行 | 用户 | 本文件 §0 修订摘要 |
| 数据模型 / DDL | 用户 | DATA + 迁移脚本 |
| 验收线 | 用户 | SRS §5 |
| 模块内实现细节 | 实现者 | 04-IMPL |

**硬规则**：任何偏离 §2 的实现，必须先在 §0 留一条修订记录，否则视为缺陷。

---

## 8. 待定 / 待验证

| # | 事项 | 何时定 |
|---|---|---|
| 1 | 正式命名（`dsh-loom` 暂定，需查 npm/GitHub/插件目录重名） | M1 前 |
| 2 | θ 的具体数值 | M2 标定 |
| 3 | 是否发布 npm | M4 后 |
| 4 | v0.2 是否加自动抽取 + candidate 状态 + 审批门 | M4 后 |
| 5 | v0.2 是否加条件 rerank | M4 后 |
| 6 | subagent 是否共享记忆（当前：不注入） | v0.2 |
| 7 | `.origin` 的 HMAC 密钥来源（credentials 服务 or 降级为 device id） | M4 前 |
| 8 | **2.27 GB 权重的分发方式**（预置 / 首次拉取 / 量化） | M1 前 |
| 9 | **sparse 是否真的优于 BM25**（M0 已证可取，未证有效） | M2 三臂对照 |
| 10 | DML 下的实际显存占用 | M2 |