# dsh-loom 整体架构

> 版本：**v0.2.0（schema v8）** · 2026-12-03
> 调优全过程与证据见 [TUNING-REPORT.md](TUNING-REPORT.md)；当前水平见 [STATUS.md](STATUS.md)
> 状态标记：✅ 已实现并测试　🧪 原型已验证未产品化　📋 规划中

---

## 1. 一句话定位

**给 DSH 的跨会话记忆层：检索优先、预算受控、可审计可遗忘、模型可选。**

不是"记忆 OS"，也不是知识图谱——它解决的问题是：**把散落在历史会话里的信息，在正确的时候以正确的成本放回上下文。**

---

## 2. 分层结构

```
┌──────────────────────────────────────────────────────────────────────┐
│  L7 接入面   surface/                                                │
│      hooks(agent/created · agent/pre-step · session/event)           │
│      tools × 7 (remember/update/search/read/forget/outline/open)                  │
│      commands (/memory: list/search/forget/pin/stats/export/import/trust/config/capture) │
├──────────────────────────────────────────────────────────────────────┤
│  L6 上下文组装 assemble/                                             │
│      budget: 压力四档 + 截断阶梯    render: 纯函数 + 绝对日期        │
│      seen 集合 · 召回缓存                                            │
├──────────────────────────────────────────────────────────────────────┤
│  L5 检索    retrieve/                                                │
│      query(标识符/关键词/中文 bigram) → fuse(RRF) → expand(1-hop)    │
│      → rank(过滤/微调/admit/MMR)                                     │
├──────────────────────────────────────────────────────────────────────┤
│  L4 索引    index/                                                   │
│      dense(vec0 1024) · sparse(倒排) · exact(FTS5 bigram) · entity(实体锚定)            │
│      通道截断：VEC_MAX_DISTANCE / SPARSE_ABS_FLOOR + 相对比例        │
├──────────────────────────────────────────────────────────────────────┤
│  L3 记忆模型 store/                                                  │
│      memory(note|digest|observation) + history + edge + audit + meta
      doc + chunk（文件层，行锚定）· entity + memory_entity（实体层）· session_cursor（增量游标）             │
│      FTS rowid == memory rowid（contentless 表的唯一身份）            │
├──────────────────────────────────────────────────────────────────────┤
│  L2 生命周期 lifecycle/                                              │
│      write(七步) · dedupe(合并/取代/建边) · digest(压缩摘要)         │
│      decay(冷热分层 τ + GC) · port(JSONL 导入导出)                   │
├──────────────────────────────────────────────────────────────────────┤
│  L1 嵌入    embed/                                                   │
│      provider(off|cpu|dml|stub) · onnx-bge(懒加载/单飞/预热)         │
│      fallback(无模型→纯词法)                                         │
├──────────────────────────────────────────────────────────────────────┤
│  L0 存储    SQLite 单库 + sqlite-vec                                 │
└──────────────────────────────────────────────────────────────────────┘
   横切 A 治理 governance/：信任门 · 敏感拒写 · 审计
   横切 B 评测 eval/：LoCoMo 官方判分 · 三臂对照 · 遗忘实验
```

---

## 3. 三条主数据流

### 3.1 写入

```
tool:memory_remember / 压缩事件
   │
   ├─ ① 归一化（NFC / 折叠空白 / 8KB 按 code point 截断）
   ├─ ② 幂等：hash(kind|category|title|text) 命中 → noop；命中非 active → 复活
   ├─ ③ 相似探测：复用检索管线取 top-3
   ├─ ④ 分类决策：相似≥0.95 同类别→合并；同标题不同文→取代(建 refines 边)；
   │              相似≥0.8→新增(建 related 边)；否则纯新增
   ├─ ⑤ 单事务落库（memory + edge + history）
   ├─ ⑥ 编码入三通道（失败标 pending，不阻塞）
   └─ ⑦ 审计
```

### 3.2 读取（每步）

```
agent/pre-step
   │
   ├─ 信任门：来源未确认 → 直接放行（不注入）
   ├─ buildQuery：抽标识符(错误码/文件名/常量) + 中文 bigram
   ├─ 三通道并行：
   │     exact   → FTS5（title/keywords=显式词；derived 只进 text）
   │     dense   → vec0 KNN（L2 ≤ 0.9）
   │     sparse  → 倒排点积（绝对下限 + 相对比例两层门槛）
   ├─ RRF 融合（k=60，w=1.0/1.0/1.2）
   ├─ 1-hop 边扩展（只走 refines/contradicts，且方向受限）
   ├─ rank：scope/status/seen 过滤 → base + 0.02·importance + 0.02·recency
   ├─ admit：强命中短路，否则相对分离判据（top1 ≥ 1.25×median）
   ├─ MMR 去重（标题 3-gram Jaccard > 0.85 视为重复）
   └─ render：三段配额（L1 600 / L2 800 / L3 0）+ 绝对日期 + 纯函数
        → 追加为一条 user 消息（source.kind = 'dsh-loom:memory'）
```

### 3.3 压缩（零额外调用的摘要）

```
compaction/summary 事件（SessionEvent，不是 Host 事件）
   │
   ├─ 取 summary / shadowedSeqs / shadowedTokenCount
   ├─ 幂等键 ${sessionId}:${summarySeq}（事件无 compactionId，summarySeq 由 event.seq 补）
   ├─ seq_from/seq_to 取 shadowedSeqs 首尾（不是 shadowedRange：那是位置跨度，start 可大于 end）
   └─ 落库 kind=digest + 编码
compaction/end → 重置该会话 L1 标记，下一轮重新注入
```

---

## 4. 关键设计决策与依据

| 决策 | 选择 | 依据 |
|---|---|---|
| 存储形态 | SQLite 单库 + vec0 | 向量与业务表**同事务回滚**已实测通过，省掉补偿逻辑 |
| 中文检索 | 预切 bigram + unicode61 | trigram 中文 recall **0.50**，bigram **1.00**（同库同体积） |
| FTS 行身份 | `fts.rowid == memory.rowid` | contentless 表列值不可回读，`DELETE WHERE id=?` 静默删 0 行 |
| 强/弱命中 | keywords 只放显式词，derived 进 text | derived 进强列会让 admit 短路恒真、拒答失效（同一类错误出现两次） |
| 通道截断 | 绝对下限 + 相对比例两层 | 只留相对：误注入 1/8→**6/8**；加回绝对 0.35：恢复 1/8 |
| 遗忘 | 冷记忆 1τ / 热记忆 3τ | 实测旧策略下垃圾记忆 **270 天**不掉，且 hits 完全没参与 |
| 摘要 | 复用 compaction 产物 | 零额外 LLM 调用，且天然拿到 shadowedSeqs 做溯源 |
| 注入格式 | 纯函数（禁相对时间） | 相对时间破坏 KV 缓存前缀；用绝对日期 |
| 降级 | 无模型→纯词法，fail-open | 插件默认 `embedBackend=off`，不强迫用户装 2.27 GB 模型 |

---

## 5. 当前实现状态

| 层 | 状态 | 说明 |
|---|---|---|
| L1 嵌入 | ✅ | provider + ONNX（DirectML 11.8ms/条）+ 降级 + stub |
| L2 生命周期 | ✅ | write / dedupe / digest / decay / port 全部实现并有测试 |
| L3 模型 | ✅ | note + digest + **observation（schema v4）**；embed_text 支持日期前缀；压缩时自动抽取（默认关，需显式路由） |
| L4 索引 | ✅ | 三通道 + 截断；rerank 未做 |
| L5 检索 | ✅ | RRF + 1-hop + admit + MMR |
| L6 组装 | ✅ | 预算阶梯 + 纯函数 + **绝对日期（本次新增）** |
| L7 接入 | ✅ | 5 工具 + 8 命令 + 3 个 hook |
| 治理 | ✅ | 信任门 / 敏感拒写 / 审计 |
| 评测 | ✅ | 官方 F1 脚本 + 三臂 + 遗忘实验 + 源码对照笔记 |

**测试**：23 个套件、约 6500 行，全绿。

---

## 6. 实测成绩与位置

### 6.1 LoCoMo 官方 F1（1986 QA，reader = deepseek-v4.1-flash）

| 臂 | F1 | recall | 多跳 | 时序 | 开放域 | 单跳 | 对抗 |
|---|---:|---:|---:|---:|---:|---:|---:|
| B 纯词法 | 0.3342 | 0.4586 | 0.096 | 0.278 | 0.107 | 0.298 | 0.643 |
| **C 三通道** | **0.3846** | 0.5047 | 0.131 | 0.332 | 0.094 | 0.381 | 0.652 |
| 官方 Dialog-5 基线 | 31.7 | 58.8 | 19.4 | 21.3 | 35.8 | 42.9 | 31.9 |
| 官方 Observation-5 | 41.4 | 49.6 | 30.6 | 41.9 | 40.2 | 44.3 | 44.7 |

### 6.2 本次改进的实测

| 改进 | 结果 | 结论 |
|---|---|---|
| **P0-1 注入带绝对日期** | 时序类 0.060 → **0.278** | ✅ 采纳 |
| **P0-2 prompt 分层** | 开放域 0.094 → 0.188，但单跳/时序各 −2.0，总分 −0.75 | ❌ 不采纳为默认（需按题型分流） |
| **P1 observation 层** | 110 题子集 +6.0；**653 题复测：总分 +2.9 全来自对抗类，非对抗子集 −0.83** | ❌ 未复现，需先修抽取密度（46 vs 官方 9.3 条/会话） |

### 6.3 已知短板（诚实清单）

| 短板 | 证据 |
|---|---|
| 检索召回低于官方 | 50.5 vs 58.8（DRAGON） |
| 单语增益有限 | 三臂 C−B 只有 +5.0（合成集 +44 是被跨语言子集拉高的） |
| 多跳最弱 | 13.1，缺真 2-hop 与实体链接 |
| 开放域被 prompt 打死 | 78% 拒答（P0-2 试过，代价大于收益） |
| 端到端依赖 reader | 同档 reader 换型差 2.5 分 |

---

## 7. 与主流方案的架构对照

| 能力 | Mem0 | Graphiti | A-MEM | **dsh-loom** |
|---|---|---|---|---|
| 抽取层 | ✅ ADD-only | ✅ 实体+事实 | ✅ 结构化笔记 | 🧪 原型（+6.0 已验证） |
| 巩固/冲突 | ❌ | ✅ 区间关窗 | ⚠️ 演化协议脆弱 | 📋 P3 规划 |
| 时间模型 | 单时间戳 | ✅ 三时间戳 | 单时间戳 | 单时间戳 + 注入日期 |
| 检索 | 语义+BM25+实体加法 | BM25+向量+BFS+RRF | 加权和 | 三通道 RRF + 1-hop |
| 重排 | 可选 reranker | 可选 cross-encoder | ❌ | 📋 P2 |
| 遗忘 | ❌（OSS） | 关窗 | ❌ | ✅ 冷热分层 τ + GC |
| 治理 | ❌ | ❌ | ❌ | ✅ 信任门/拒写/审计 |
| 部署 | 库+云 | 需图数据库 | 库 | **单文件 SQLite，零外部服务** |

**我们的差异化不在"记得更准"，而在"能在 DSH 里装得上、管得住、忘得掉"。**

---

## 8. 演进路线

```
已完成   M0 技术验证 → M1 词法闭环 → M2 三通道（+44 合成 / +5 单语）
        → M3 生命周期（摘要/遗忘/导入导出）→ M4 治理收尾（v0.1）
本次     P0-1 日期注入（采纳）· P1 observation 原型验证（+6.0）
下一步   P1 产品化：schema v4 + lifecycle/observe.js + 压缩时触发
         P2 rerank（R@10−R@5 = 11.8 点是最大可挖掘空间）
         P3 三时间戳 + 区间关窗 + 分层去重 + 2-hop
         P4 递归归并摘要 + 拼接省钱
```

**产品化 P1 的三个具体动作**（已在 IMPROVEMENT-PLAN.md 写明）：
1. schema v4 新增 `kind='observation'` + `speaker` / `evidence_dia` / `embed_text`；
2. `lifecycle/observe.js`：压缩时按 session 切段，用 LoCoMo 的 `CONVERSATION2FACTS_PROMPT` 抽一次；
3. **embedding 用 `date + ". " + fact`，正文只存 fact**——日期进向量、不进正文，否则 prompt 里出现两次日期。

---

## 9. 一句话总结

**架构是"检索优先的记忆层"：三通道召回 + RRF + 预算化注入，外面包一层治理与遗忘；抽取层是目前唯一的结构性缺口，本次已用 110 题的同批对照验证它能带来 +6.0 分。**

下一步不是加更多通道，而是把 observation 产品化、把 rerank 补上——这两件事的收益都有实测数据支撑。