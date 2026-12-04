# M3 生命周期报告

> 日期：2026-12-02 · 范围：压缩摘要（digest）、衰减与 GC、导入导出
> 结论：**通过**。16 个套件全绿，其中 4 个是 M3 新增（digest / decay / port / m3-e2e）。

---

## 1. 交付

| 模块 | 文件 | 内容 |
|---|---|---|
| 摘要入库 | `lib/lifecycle/digest.js` | `compactionKey` / `digestFromEvent` / `ingestDigest` |
| 衰减与 GC | `lib/lifecycle/decay.js` | `sweep` / `expireByTau` / `pruneHistory` / `pruneAudit` / `gc` / `backupJsonl` |
| 导入导出 | `lib/lifecycle/port.js` | `exportJsonl`（默认脱敏）/ `importJsonl`（幂等）/ `redactRow` |
| 接线 | `lib/index.js` | `session/event` 过滤压缩事件；`agent/created` 触发 sweep；`/memory import` |

---

## 2. 关键契约修正（M1 遗留的未知，现已确认）

官方文档与实现的差异，直接决定 M3 能不能落地：

| 项 | M1 的假设 | 实际 | 后果 |
|---|---|---|---|
| 事件名 | `ctx.on('compaction/...')` | **`compaction/*` 是 SessionEvent**，必须订阅 `session/event` 再过滤 | 按错误写法 digest 永不触发 |
| `shadowedRange` | 数值区间 | **surface 位置跨度，`start` 可能大于 `end`** | 用它算 `seq_from/seq_to` 会写反 |
| 权威集合 | — | `shadowedSeqs`（按 surface 顺序，不排序、不去重） | `seq_from = seqs[0]`、`seq_to = seqs.at(-1)` |
| `compactionId` | 认为事件里没有 | **事件 data 里其实有**；缺的是 `summarySeq`（= summary 事件自身的 `seq`） | 接线时补 `{...ev.data, summarySeq: ev.seq}` |
| 幂等键 | `compactionId` | `${sessionId}:${summarySeq}`，落在既有的 `compaction_id` 列 | 列名保留，语义在 DATA 里注明 |

`m3-e2e.test.mjs` 用一个 `shadowedRange={start:9,end:3}` + `shadowedSeqs=[9,5,3]` 的用例把这条钉死。

---

## 3. 验证要点

### 3.1 摘要入库（FR-16）

- ContentBlock 只取 `type==='text'`，图片等 block 不进正文
- `seq_from/seq_to` 取 `shadowedSeqs` 首尾；`token_count` 取 `shadowedTokenCount`
- `confidence`：有 provider+model 给 0.9，否则 0.7
- 幂等：同一事件 ingest 两次 → 库里 1 条、第二次 `noop`
- **摘要相同但事件不同** → 按 hash 判重为 `noop`，不写第二条
- `onIndexed` 失败不影响落库，返回 `{action:'created', indexError}`（行已在库，说 failed 会误导重试）

### 3.2 压缩后重注入（FR-17）

`compaction/end` 时把该会话的 `l1Done` 置回 false，下一个 `pre-step` 重新注入 L1。

`m3-e2e` 断言：重注入**包含** L1 的 user 记忆、**不包含**刚生成的 digest。后者是设计红线——把刚压掉的内容塞回去等于撤销压缩。

### 3.3 衰减与 GC

- 过期：按 category 的 τ 各跑一条 UPDATE，`created_at + 3τ < now` → `expired`，**同时写 `valid_to`**（表级 CHECK 要求）
- 历史裁剪：每条记忆只留最近 5 版
- 审计裁剪：默认 30 天
- GC：先备份（JSONL，原子写）再删；顺序 `expired → superseded → 最低分 active`；**没有受害者就不备份**
- 容错：四步各自 try/catch，失败写进 `errors` 继续，`sweep` 永不抛

### 3.4 导入导出

- 导出：按 `created_at, id` 升序，同库两次导出逐字节一致
- **默认脱敏**：PEM / `sk-` / `ghp_` / `AKIA` / `Bearer` / `password=` → `[REDACTED]`；`keywords_derived` 会用脱敏后的正文重算（否则派生关键词里残留原值）
- 导入：按 hash 幂等；同 id 不同 hash → `failed`（不覆盖）；单行坏不中断整批；`embed_state` 重置 `pending`

---

## 4. 验证命令

```bash
cd memory/src
node --experimental-sqlite test/digest.test.mjs   # 12 项
node --experimental-sqlite test/decay.test.mjs    # 9 项
node --experimental-sqlite test/port.test.mjs     # 11 项
node --experimental-sqlite test/m3-e2e.test.mjs   # 端到端
```

---

## 5. 仍然缺的（进 M4）

- **治理**：信任门（外部记忆库）、敏感拒写、作用域物理隔离、审计落库
- `/memory stats` 的真数据（hits / injectedTokens / sizeMB 仍是 0）
- M2.1 backlog 那 6 条（θ 失效、稀疏阈值非尺度不变等）

## 6. 一个值得记的教训

M3 的第一版设计（M1 时期写的）把 `compaction/*` 当成可 `ctx.on` 的 Host 事件。**这个错误在 M1 阶段就写进了文档，直到 M3 真正接线才暴露**——因为在此之前没有任何测试会去订一个不存在的事件。

对策已经生效：`m3-e2e` 里有一条 `assert.ok(sessionEvent, '必须订阅 session/event')`，把"订阅错事件"变成会红的事实。