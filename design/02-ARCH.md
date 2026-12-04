# 02 架构设计（ARCH）

> 版本 v1.1 · 上游 [SRS](01-SRS.md) · 下游 [DATA](03-DATA.md) / [IMPL](04-IMPL.md)

---

## 1. 分层视图

```
┌──────────────────────────────────────────────────────────┐
│ surface/      DSH 接线：hooks · tools · commands          │
├──────────────────────────────────────────────────────────┤
│ assemble/     预算 · 渲染 · seen · 召回缓存                │
├──────────────────────────────────────────────────────────┤
│ retrieve/     查询构建 · 融合 · 扩展 · 排序 · 阈值          │
├──────────────────────────────────────────────────────────┤
│ index/        dense · sparse · exact                      │
├──────────────────────────────────────────────────────────┤
│ lifecycle/    写入流水线 · 去重 · 衰减 · digest · GC        │
├──────────────────────────────────────────────────────────┤
│ store/        连接 · 迁移 · 仓储 · 事务                    │
├──────────────────────────────────────────────────────────┤
│ embed/        provider 接口 · bge · fallback               │
└──────────────────────────────────────────────────────────┘
     横切：governance/（信任·拒写·审计）  eval/（评测）
```

**依赖方向严格向下**。`surface` 不直接碰 `store`；`retrieve` 不碰 `assemble`。

---

## 2. 模块职责与边界

| 模块 | 职责 | 明确不做 |
|---|---|---|
| `surface` | 注册 hook/工具/命令，参数校验，错误转译 | 业务逻辑 |
| `assemble` | 把候选变成注入文本，管预算与去重 | 相关性判断 |
| `retrieve` | 决定"谁进候选"及其排序 | 预算裁剪 |
| `index` | 三通道的写入与查询 | 融合 |
| `lifecycle` | 写的七步流水线、衰减、digest、GC | 检索 |
| `store` | SQL、事务、迁移、级联 | 业务规则 |
| `embed` | 文本 → 向量 | 存储 |
| `governance` | 信任/拒写/审计 | 拦截之外的策略 |

---

## 3. 接口契约

```ts
// embed/provider.ts
interface EmbedProvider {
  readonly id: string;          // 'bge-m3' | 'fallback'
  readonly dim: number;         // 1024
  readonly hasSparse: boolean;
  ready(): boolean;
  load(signal?: AbortSignal): Promise<void>;
  embed(texts: string[], signal?: AbortSignal): Promise<EmbedResult[]>;
  release(): void;
}
interface EmbedResult {
  dense: Float32Array;                  // L2 归一化
  sparse?: Array<[termId: number, weight: number]>;
}

// index/channel.ts
interface Channel {
  readonly name: 'dense' | 'sparse' | 'exact';
  upsert(row: MemoryRow, vec?: EmbedResult): void;
  remove(id: string): void;
  search(q: ChannelQuery, k: number): Hit[];   // 不含业务过滤
}
interface Hit { id: string; score: number; rank: number }

// retrieve/fuse.ts
interface Fused { id: string; rrf: number; channels: Record<string, number> }
function rrf(hits: Hit[][], opts: { k: number; weights: number[] }): Fused[]

// assemble/render.ts
interface RenderInput {
  candidates: Fused[];
  rows: Map<string, MemoryRow>;
  budget: Budget;
  seen: Set<string>;
}
function render(input: RenderInput): { text: string; injected: InjectedItem[]; dropped: DropReason[] }
```

**关键契约**：`render` 必须是**纯函数**——同输入必得逐字节相同的输出（SRS FR-14 / 缓存要求）。

---

## 4. 三条主时序

### 4.1 写入

```
tool:memory_remember
  → surface/tools 校验参数
  → lifecycle/write
      ① normalize      (去空白/NFC/截断)
      ② idempotent     store.findByHash
      ③ similar        retrieve.probe(text)   ← 复用检索
      ④ decide         dedupe.classify
      ⑤ persist        store.tx { row, edges, history }
      ⑥ encode         embed → index.upsert   (异步, 失败标 pending)
      ⑦ provenance     写 source_*
  → 返回 {id, action}
```

### 4.2 检索 + 注入

```
agent/pre-step
  → assemble.budget(pressure) → 配额
  → retrieve.query  抽标识符 + 关键词
  → Promise.all([
        dense.search(q.dense, 150),
        sparse.search(q.sparse, 50),
        exact.search(q.text, 10),
    ])
  → fuse.rrf            → 候选 + 分数
  → expand.neighbors    → 只 refines/contradicts, ≤5
  → rank.filter(scope/valid/seen)
  → rank.threshold(θ)   → 可能全空 → 不注入
  → assemble.render     → 纯函数产出文本
  → pre-step 返回替换后的 messages
```

### 4.3 压缩

```
compaction 完成 (CompactionResult)
  → lifecycle/digest.ingest
      取 summary / shadowedRange / summarySeq / shadowedTokenCount / compactionId
      → 写入 kind=digest（幂等键 compactionId）
      → 编码入索引
  → lifecycle/digest.reinject
      → L1 + 本会话 note（≤3）  ← 不含新 digest
  → 由 assemble 按预算渲染
```

---

## 5. 运行形态与生命周期

| 阶段 | 行为 |
|---|---|
| 插件加载 | 只建连接、跑迁移；**不加载模型** |
| 首次检索 | 触发懒加载（异步）；未就绪则本次走词法 |
| 空闲 N 分钟 | 释放模型显存（可配） |
| 卸载 | flush 事务、释放模型、落审计 |

**单进程假设**：插件运行在 DSH host 进程内，SQLite 单写者。多窗口共用同一库时靠 `busy_timeout` + 写锁。

---

## 6. 失败矩阵（fail-open 的具体化）

| 故障 | 行为 | 用户可见 |
|---|---|---|
| 模型未就绪 | 本次词法检索 | 无感 |
| 编码失败 | 标 pending，词法仍可召回 | 无感 |
| vec 表损坏 | 跳过 dense 通道 | `/memory stats` 提示 |
| 库打不开 | 整个记忆功能禁用 | 一次性提示 |
| 注入超预算 | 按阶梯截断 | 无感 |
| 预排版异常 | 不注入 | 无感 |

**任何情况下都不得抛到 agent loop**。

---

## 7. 全局不变量

1. 主表行存在 ⇒ 至少一个通道可检索到（dense 可 pending，exact 必须有）。
2. 删主表行 ⇒ 三索引 + 双向边 + history 同时删（同事务）。
3. `render()` 纯函数：同 `(candidates, rows, budget, seen)` ⇒ 同字节输出。
4. 任何写入都带 `source_kind`；无溯源的记录不允许入库。
5. `valid_to != null` 的行默认不出现在注入中，但可被 `includeSuperseded` 检索到。