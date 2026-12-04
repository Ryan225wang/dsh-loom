# 二次核对（REVIEW-2）

> 对象：v1.1 修订后的 [PLAN](PLAN.md) + [SRS](01-SRS.md) + [ARCH](02-ARCH.md) + [DATA](03-DATA.md) + [IMPL](04-IMPL.md) + [TEST](05-TEST.md)
> 方法：先核对旧问题是否真的关闭，再检查修订本身是否引入新冲突
> 结论：**旧问题 13 项全部关闭，但修订引入了 3 个新 P0**，需打 v1.2 补丁

---

## 一、旧问题关闭核对

| 编号 | 修订内容 | 核对方式 | 结论 |
|---|---|---|---|
| P0-1 | supersede 建 `refines` 边 + `edge.origin` | DATA §2.4 有四种关系与生成时机；IMPL §13 有 `edges:[{relation:'refines'}]`；TEST T-207 有回归 | ✅ 关闭 |
| P0-2 | FTS 索引正文 | DATA §2.7 含 `text` 列；容量估算已上调到 ~74MB | ✅ 关闭（**但引入 N-1**） |
| P0-3 | 加 `memory_update` + history 表 | SRS FR-04；IMPL §17 五工具；DATA §2.3 | ✅ 关闭（**但引入 N-5**） |
| P1-1 | `includeSuperseded` | SRS FR-05；IMPL §9 rank；TEST T-204/T-305 | ⚠️ 部分（**见 N-5**） |
| P1-2 | `kind/type → kind/category` | DATA 全表一致；SRS 术语表 | ✅ 关闭（**但引入 N-4**） |
| P1-3 | 统一强信号判据 | PLAN §2 L4；IMPL §9 `admit()` | ⚠️ 部分（**见 N-1**） |
| P1-4 | importance 措辞 | PLAN §2 L6；SRS FR-02 | ✅ 关闭 |
| P1-5 | 写入配额 20 | PLAN §2 L6；TEST T-209 | ✅ 关闭（**但 N-8/N-13 未定义边界**） |
| P1-6 | L1 ≤8 条 | PLAN §2 L5 | ⚠️ 与 600 字符冲突（**见 N-6**） |
| P2-1~8 | 落入非目标 | PLAN §1 N1–N9 | ✅ 关闭 |
| T-1 | fp16 澄清 | PLAN §2 L0 注明"推理精度"；DATA §4 按 fp32 计 | ✅ 关闭 |
| T-2 | 阈值物理含义 | PLAN §2 L4 | ✅ 关闭 |
| T-3 | 评测集 160 条 | SRS A1–A6；TEST §5 | ✅ 关闭 |
| T-4 | M0 go/no-go | PLAN §4 | ✅ 关闭 |
| B-1 | keywords.derived | DATA §2.2 / §3；IMPL §5 进 FTS | ✅ 关闭 |
| B-2 | 遗忘测例 | TEST T-503/T-505 | ✅ 关闭 |

---

## 二、新发现问题

### N-1（P0）exact 索引正文后，"拒答"失效

**链路**

1. P0-2 的修法让 `memory_fts` 索引了 `text`（DATA §2.7）。
2. IMPL §9 的放行逻辑是：`if (exactCount > 0) return true`。
3. 正文索引 + trigram 使 exact **几乎每次都有命中**（任意三字片段都会匹配）。
4. ⇒ 短路条件恒真，阈值 θ 永远不被检查，**每轮都会注入**。

这直接摧毁了 SRS FR-11（拒答 ≤10%）和 A3 验收线。

**修法**：exact 通道拆成强弱两级。

```ts
// IMPL §5 exact.search 返回带 strength
strong: memory_fts MATCH '(title:{q} OR keywords:{q})'   // 标题/关键词命中
weak:   memory_fts MATCH 'text:{q}'                       // 仅正文命中

// IMPL §9 admit
if (exactStrong.length > 0) return true        // 只有强命中才短路
return top1.rrf >= THETA                        // weak 仍参与 RRF 计分，但不放行
```

---

### N-2（P0）注入位置：文档与实现矛盾

| 出处 | 写法 |
|---|---|
| PLAN §2 L5 | "插在**最新用户消息之前**" |
| IMPL §16 | `return { messages: [...messages, memoryMessage(...)] }` ← **追加到末尾** |

两处必有一处错。追加到末尾会让模型把记忆当成"用户刚补充的话"，且之前论证过的阅读顺序优势消失。

**修法**：IMPL 改为

```ts
const at = Math.max(0, messages.length - 1)
return { messages: [...messages.slice(0, at), memoryMessage(render(r)), ...messages.slice(at)] }
```

---

### N-3（P0）压缩订阅路径不存在

IMPL §16 写的是 `ctx.on('compaction/…', …)` 占位。但 Host Event 目录里**只有 `compaction/summary-error`**（waterfall），没有 `compaction/summary` 这个 Host 事件——`compaction/start|summary|end` 是 **SessionEventMap 的持久化事件**，不是可 `ctx.on` 的 Host 事件。

按现在的写法，digest 永远不会被触发。

**修法**：

```ts
ctx.on('session/event', (session, event) => {
  if (event.type === 'compaction/summary') pending.set(session.id, event.data)
  if (event.type === 'compaction/end')     digest.ingest(pending.take(session.id), session)
})
```

**遗留待验证**：`compaction/summary` 与 `compaction/end` 的 **payload 形状**（是否直接含 summary 文本与 shadowedRange）。列入 M1 任务；若只含 seq 引用，则用 `session.eventAt(seq)` 回读。

---

### N-4（P1）supersede 判定未隔离 kind

IMPL §13 的 `sameHashTitle(t, n)` 没检查 kind。而 digest 的 `category` 为 null、标题来自首句——两条 digest 首句相同就会互相 supersede，把归档摘要链打断。

**修法**：`classify` 中所有 supersede 分支前置 `n.kind === 'note' && t.kind === 'note'`。

---

### N-5（P1）"历史版本"有两个来源，`includeSuperseded` 只覆盖一个

| 来源 | 产生方式 | 存储位置 | 谁能查到 |
|---|---|---|---|
| 版本链 | supersede | `memory` 表（status=superseded） | `includeSuperseded=true` |
| 编辑历史 | update | `memory_history` 表 | 目前**没有任何接口** |

SRS FR-05 写的是"更新/取代后旧版本仍可查"，但 update 产生的旧版根本查不到。

**修法**：FR-05 拆两条，并给 `memory_read` 加参数。

```
FR-05a 取代版本可查：includeSuperseded=true（检索层）
FR-05b 编辑历史可查：memory_read(id, withHistory=true)（工具层）
```

---

### N-6（P1）L1 双约束主次未定

PLAN 同时写了"≤600 字符"和"≤8 条"。8 条 × 平均 100 字 = 800 > 600，两个上限必有一个先触发，但没规定谁优先、超了怎么退。

**修法**：**字符是硬约束，条数是软上限**。渲染时逐条累加，超字符即停，条数只作二次保护。

---

### N-7（P1）边扩展双向查会拉回更旧版本

`refines` 方向是 新→旧。IMPL §8 的双向查询在命中**新版**时也会沿 `src` 拉到**旧版**，正好与"只带更新的版本"相反——会把已废弃的信息重新注入。

**修法**：扩展时对候选邻居加状态过滤：

```
若 relation='refines' 且邻居 status='superseded' → 丢弃
```

即只允许"从旧到新"的扩展方向。

---

### N-8 / N-13（P1）写入配额的边界未定义

- `update` 算不算一次写入？（建议**不算**——纠错不应被限流）
- 会话 resume 后计数是否清零？（建议**清零**，进程内 Map，重启即新）

**修法**：写进 IMPL §12 与 PLAN §2 L6 的注释。

---

### N-9（P1）`status`/`valid_to` 不变量对 deleted 未定义

DATA §2.2 只写了 `active ⇔ valid_to IS NULL`。`softDelete` 设了 status 但没设 `valid_to`，会让"过期/历史"查询漏掉已删记录，也让不变量自相矛盾。

**修法**：

```
active ⇔ valid_to IS NULL
superseded | expired | deleted ⇒ valid_to IS NOT NULL
```

`softDelete` 必须同时写 `valid_to`。

---

### N-10（P1）写入路径的 embed 次数被低估

`write()` 里 `probe`（相似度查重）需要对**新文本**编码一次，落库后又要编码一次 → **每次写入 2 次编码**。按 20ms/次算，写入延迟 +20ms；批量导入时翻倍。

**修法**：M1 实测。若 >150ms，probe 降级为"仅 exact 通道"（不需要编码），只牺牲一点查重精度。

---

### N-11（P2）FTS5 contentless 表的删除语法

`memory_fts` 是 `content=''`（contentless）。这种表**不支持普通 `DELETE FROM`**，需要：
- SQLite ≥ 3.43：建表时加 `contentless_delete=1`，可直接 DELETE
- 否则：`INSERT INTO memory_fts(memory_fts, rowid, ...) VALUES('delete', ...)` 逐列回填

IMPL §3 的 `hardDelete` 直接写了 `DELETE FROM memory_fts WHERE id=?`，可能报错。

**修法**：M0 增加第 4 个验证项（SQLite 版本 + contentless 删除方式），并在 `hardDelete` 里按版本分支。

---

### N-12（P2）trace 没有存储设计

SRS FR-24 要求"可导出 trace"，TEST T-702 要验收，但 ARCH/DATA 里没有 trace 的落点。

**修法**：复用 `audit` 表（`event='inject'`，`detail` 存 JSON），并提供 `--trace-file` 落盘开关。

---

## 三、结论

| 项 | 数量 | 处理 |
|---|---:|---|
| 旧问题关闭 | 16 项 | 已确认 |
| 新 P0 | 3（N-1/N-2/N-3） | **必须进 v1.2**，否则拒答失效、注入位置错、digest 不触发 |
| 新 P1 | 6（N-4~N-10） | v1.2 一并修 |
| 新 P2 | 2（N-11/N-12） | v1.2 记录 + M0 增加验证项 |

**一句话结论**：v1.1 把"功能缺失"补齐了，但补的方式带来了"功能互相抵消"——尤其是 N-1（索引正文 → 拒答失效）和 N-3（订阅了不存在的事件）。这两类错误只有交叉核对才能发现，单看任何一份文档都是自洽的。

---

## 四、残余风险（v1.2 之后仍需盯）

| # | 风险 | 观测点 |
|---|---|---|
| R-1 | `compaction/*` 事件 payload 形状未知 | M1 首日验证 |
| R-2 | θ 标定依赖真实分布，占位值可能偏差大 | M2 标定 |
| R-3 | 写入 2 次编码可能拖慢批量导入 | M1 实测 |
| R-4 | exact 强/弱分级后，强命中可能过少（标题太短） | M2 统计强命中率 |