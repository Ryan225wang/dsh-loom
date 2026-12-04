# 04 详细实现方案（LLD）

> 版本 v1.1 · 上游 [ARCH](02-ARCH.md) / [DATA](03-DATA.md) · 所有魔数集中在 §9

---

## 1. 模块与规模预算

| 文件 | 职责 | 预算行数 |
|---|---|---:|
| `index.ts` | 插件入口 | 80 |
| `config.ts` | 8 项配置 schema | 60 |
| `store/db.ts` | 连接/迁移/扩展 | 150 |
| `store/repo.ts` | 仓储与事务 | 300 |
| `embed/provider.ts` | 接口 + 选择 | 80 |
| `embed/bge.ts` | BGE-M3 后端 | 200 |
| `embed/fallback.ts` | BM25 分词 | 100 |
| `index/dense.ts` | vec0 | 120 |
| `index/sparse.ts` | 倒排 | 120 |
| `index/exact.ts` | FTS5 | 100 |
| `retrieve/query.ts` | 查询构建 | 150 |
| `retrieve/fuse.ts` | RRF | 60 |
| `retrieve/expand.ts` | 边扩展 | 80 |
| `retrieve/rank.ts` | 过滤/微调/阈值 | 150 |
| `assemble/budget.ts` | 配额/截断 | 120 |
| `assemble/render.ts` | 纯函数渲染 | 120 |
| `assemble/cache.ts` | 召回 LRU | 60 |
| `lifecycle/write.ts` | 七步流水线 | 200 |
| `lifecycle/dedupe.ts` | 合并/取代/建边 | 120 |
| `lifecycle/digest.ts` | 压缩接入 | 120 |
| `lifecycle/decay.ts` | 衰减/GC | 120 |
| `surface/tools.ts` | 5 工具 | 200 |
| `surface/hooks.ts` | 事件接线 | 120 |
| `surface/commands.ts` | `/memory` | 150 |
| `governance/trust.ts` | 信任门 | 100 |
| `governance/redact.ts` | 敏感检测 | 80 |
| `governance/audit.ts` | 审计 | 60 |

---

## 2. store/db.ts

```ts
async function open(path: string): Promise<DB> {
  const db = new Database(path)              // node:sqlite 或 better-sqlite3
  db.exec(PRAGMAS)                            // 见 DATA §1
  if (isOnSyncedVolume(path)) db.exec('PRAGMA journal_mode = DELETE')  // 同步盘降级
  await migrate(db)                           // user_version 顺序迁移
  db.loadExtension(resolveVecExtension())     // 失败则 vecEnabled=false
  return db
}
```

```ts
async function migrate(db) {
  const want = CODE_SCHEMA_VERSION           // 1
  const have = db.pragma('user_version')
  if (have > want) throw new Error('SCHEMA_TOO_NEW: 请升级插件')
  for (const m of MIGRATIONS.filter(m => m.v > have).sort((a,b)=>a.v-b.v)) {
    db.transaction(() => { db.exec(m.sql); db.pragma(`user_version = ${m.v}`) })()
  }
}
```

---

## 3. store/repo.ts

关键函数（全部同步，事务由调用方开）：

```ts
findByHash(hash): Row | null
findByCompactionId(id): Row | null
insert(row): void                       // INSERT OR IGNORE
updateContent(id, patch): void          // 原地更新 + 写 history
setSuperseded(oldId, newId, at): void   // status/valid_to/superseded_by + refines 边
softDelete(id, at): void
hardDelete(id): void                    // 主表 + 边 + 三索引 + history（同事务）
touchHit(ids: string[], at): void       // hits++ / last_hit_at
```

```ts
function hardDelete(db, id) {
  db.transaction(() => {
    db.run('DELETE FROM edge WHERE src=? OR dst=?', id, id)
    db.run('DELETE FROM memory_history WHERE memory_id=?', id)
    db.run('DELETE FROM sparse_term WHERE memory_id=?', id)
    // v1.2：memory_fts 是 contentless 表，普通 DELETE 可能不支持。
    // SQLite≥3.43 且建表带 contentless_delete=1 → 可直接 DELETE；
    // 否则走 'delete' 命令逐列回填。M0 验证后二选一。
    deleteFtsRow(db, id)
    db.run('DELETE FROM memory_vec WHERE memory_id=?', id)   // vec 失败可容忍
    db.run('DELETE FROM memory WHERE id=?', id)
  })()
}
```

> 顺序：先删引用方（边/索引），再删主表，满足外键与不变量。

---

## 4. embed/bge.ts

```ts
class BgeM3 implements EmbedProvider {
  private state: 'idle'|'loading'|'ready'|'failed' = 'idle'

  ready() { return this.state === 'ready' }

  async load(signal) {                       // 懒加载，单飞
    if (this.state !== 'idle') return
    this.state = 'loading'
    try { await this.backend.init(MODEL_PATH, { fp16: true }); this.state = 'ready' }
    catch (e) { this.state = 'failed'; log(e) }
  }

  async embed(texts, signal) {
    if (!this.ready()) { await this.load(signal) }        // 超时由调用方控制
    const out = []
    for (const batch of chunk(texts, BATCH)) {
      const r = await this.backend.embedBatch(batch)      // dense + sparse
      for (const x of r) out.push({ dense: l2norm(x.dense), sparse: prune(x.sparse) })
    }
    return out
  }
}
```

- **超时策略**：调用方给 `embed()` 一个 200 ms 的 `AbortSignal`；超时则本次走词法，加载继续在后台进行。
- **显存释放**：`idleTimer = 10 min` → `backend.dispose()`，`state='idle'`。

---

## 5. index/*.ts

```ts
// dense
upsert(row, vec) { db.run('INSERT OR REPLACE INTO memory_vec(memory_id, embedding) VALUES(?,?)', row.id, vec.dense) }
search(qvec, k)  { return db.all(`SELECT memory_id, distance FROM memory_vec
                                  WHERE embedding MATCH ? AND k = ? ORDER BY distance`, qvec, k) }

// sparse
upsert(row, vec) { tx: delete old; insert (id, termId, w) for top-100 }
search(qsparse, k) {
  const [ids, ws] = qsparse.slice(0,40).filter(([,w]) => w > 0.05)
  // 逐 term 求和：权重随行绑定，用 CASE 或参数化 IN + 临时表
  return db.all(`SELECT memory_id, SUM(s.weight * q.w) s
                 FROM sparse_term s JOIN (SELECT ? term_id, ? w UNION ALL ...) q
                 USING(term_id) GROUP BY memory_id ORDER BY s DESC LIMIT ?`, ...)
}

// exact（v1.2：强/弱分级）
searchStrong(text, k) {   // 标题/关键词命中 → 可短路放行
  return db.all(`SELECT id, bm25(memory_fts, 3.0, 2.0, 1.0) AS rank
                 FROM memory_fts
                 WHERE memory_fts MATCH '(title:' || ? || ' OR keywords:' || ? || ')'
                 ORDER BY rank LIMIT ?`, q, q, k)
}
searchWeak(text, k) {     // 仅正文命中 → 参与计分但不放行
  return db.all(`SELECT id, bm25(memory_fts, 3.0, 2.0, 1.0) AS rank
                 FROM memory_fts WHERE memory_fts MATCH 'text:' || ?
                 ORDER BY rank LIMIT ?`, q, k)
}
```

**exact 的列权重**：`bm25(fts, title, keywords, text)` 依次 3.0 / 2.0 / 1.0——标题命中权重最高（R7 缓解）。

**查询清洗**：`toFtsQuery` 转义引号与 `*`，多词默认 OR，标识符整体加引号精确匹配。

---

## 6. retrieve/query.ts

```ts
const IDENT = [
  /\bERR[_-]?\d{3,}\b/gi,           // 错误码
  /\b[A-Z][A-Z0-9_]{2,}\b/g,        // 常量/枚举
  /\b[\w-]+\.(ts|js|py|json|md|sql)\b/gi,  // 文件名
  /@[\w./-]+/g,                     // 路径引用
  /\b[0-9a-f]{7,40}\b/gi,           // commit/哈希
]

function buildQuery(messages: Message[]): Query {
  const recent = messages.slice(-2).map(textOf).join('\n')
  const idents = uniq(IDENT.flatMap(r => recent.match(r) ?? []))
  const lex = recent.replace(allIdentPattern, ' ')      // 标识符不进 dense
  return {
    text: recent,
    idents,
    denseText: lex.slice(0, 512),
    sparseText: lex.slice(0, 512),
    ftsQuery: buildFts(idents, lex),
    wantsHistory: /曾经|以前|改过|之前|历史|旧版/.test(recent),   // P1-1 自动开历史
  }
}
```

---

## 7. retrieve/fuse.ts

```ts
interface ChannelHit { name: ChannelName; id: string; rank: number }

function rrf(hits: ChannelHit[], { k = 60, weights }: RrfOpts): Fused[] {
  const acc = new Map<string, Fused>()
  for (const h of hits) {
    const e = acc.get(h.id) ?? { id: h.id, rrf: 0, rank: {} as any }
    e.rrf += weights[h.name] / (k + h.rank)     // rank 从 1 开始
    e.rank[h.name] = h.rank
    acc.set(h.id, e)
  }
  return [...acc.values()].sort((a, b) => b.rrf - a.rrf)
}
```

---

## 8. retrieve/expand.ts

```ts
function expand(db, top: Fused[], max = 5): Fused[] {
  const extra: Fused[] = []
  for (const f of top.slice(0, 5)) {
    const rows = db.all(`SELECT CASE WHEN src=? THEN dst ELSE src END AS nb, relation,
                                (CASE WHEN src=? THEN 'out' ELSE 'in' END) AS dir
                         FROM edge
                         WHERE (src=? OR dst=?) AND relation IN ('refines','contradicts')
                         LIMIT ?`, f.id, f.id, f.id, f.id, max)
    for (const r of rows) {
      // v1.2：refines 只允许"旧→新"方向，别把已取代的旧版拉回来
      if (r.relation === 'refines' && r.dir === 'out') continue
      extra.push({ id: r.nb, rrf: f.rrf * 0.5, rank: { edge: 0 }, via: r.relation })
    }
  }
  return dedupeById([...top, ...extra])
}
```

**必须双向查**：`refines` 是 新→旧，命中旧时要能沿 dst 反查到新（P0-1 的配套）。

---

## 9. retrieve/rank.ts

```ts
function rank(fused, rows, ctx): Candidate[] {
  const out = []
  for (const f of fused) {
    const r = rows.get(f.id)
    if (!r) continue
    if (r.scope !== ctx.scope && r.scope !== 'global') continue
    if (!ctx.includeSuperseded && r.status !== 'active') continue
    if (ctx.seen.has(r.id)) continue
    const recency = Math.exp(-daysSince(r.updated_at) / TAU[r.category ?? 'digest'])
    out.push({ ...f, final: f.rrf + A_IMP * r.importance + B_REC * recency, row: r })
  }
  return out.sort((a, b) => b.final - a.final)
}

function admit(cands, exactStrongCount, theta): boolean {
  if (exactStrongCount > 0) return true          // 只有强命中才短路（v1.2）
  return (cands[0]?.final ?? 0) >= theta          // weak 仅参与计分
}
```

```ts
function mmr(cands, n, lambda = 0.7) {   // 去重：标题 3-gram Jaccard > 0.85 视为重复
  const picked = []
  while (picked.length < n) {
    let best = null, bestScore = -Infinity
    for (const c of cands) {
      if (picked.includes(c)) continue
      const sim = Math.max(0, ...picked.map(p => jaccard(c.row.title, p.row.title)))
      const s = lambda * c.final - (1 - lambda) * sim
      if (s > bestScore) { bestScore = s; best = c }
    }
    if (!best) break
    picked.push(best)
  }
  return picked
}
```

---

## 10. assemble/budget.ts

```ts
function tier(pressure: number): Tier {
  if (pressure < 0.60) return 'full'
  if (pressure < 0.80) return 'half'
  if (pressure < 0.90) return 'l1only'
  return 'none'
}

function budgetFor(t: Tier): Budget {
  return {
    full:   { l1: 600, l2: 800, maxItems: 3 },
    half:   { l1: 600, l2: 400, maxItems: 2 },
    l1only: { l1: 300, l2: 0,   maxItems: 0 },
    none:   { l1: 0,   l2: 0,   maxItems: 0 },
  }[t]
}
```

**截断阶梯**（超预算时依次尝试）：

```
1) maxItems 3→2→1
2) 条目详细度 full→summary→title
3) l1 600→300
4) 全砍，只留一行 "有 N 条相关记忆，可用 memory_search 查看"
```

---

## 11. assemble/render.ts（纯函数）

```ts
function render({ candidates, budget, seen }): RenderOut {
  const l1 = pinnedAndProfile.slice(0, L1_MAX)          // ≤8 条
  const l2 = candidates.slice(0, budget.maxItems)
  const lines = []
  lines.push('【记忆】')
  for (const x of l1) lines.push(`· ${x.title} [${x.id}]`)
  for (const x of l2) lines.push(`· ${detail(x, budget)} [${x.id}]`)
  for (const x of l2.filter(x => x.via === 'contradicts'))
    lines.push(`⚠ 与 [${x.id}] 存在冲突，建议先确认`)
  const text = lines.join('\n')
  return { text: fit(text, budget.l1 + budget.l2), injected: l2, dropped }
}
```

**纯函数约束**：
- 不读 `Date.now()`（时间只能来自 `row.updated_at`）
- 渲染时间用 `YYYY-MM-DD` 绝对格式
- 禁止"最近/上次/今天"

---

## 12. lifecycle/write.ts

```ts
async function write(input, ctx) {
  const n = normalize(input)                              // ①
  const hash = sha256(`${n.kind}|${n.category}|${n.title}|${n.text}`)
  const dup = repo.findByHash(hash)
  if (dup) { repo.touchHit([dup.id], now()); return { id: dup.id, action: 'noop' } }   // ②

  const probe = await retrieve.probe(n, 3)                // ③
  const d = dedupe.classify(n, probe)                     // ④

  const id = newId()
  db.transaction(() => {                                  // ⑤
    if (d.action === 'merge') repo.updateContent(d.targetId, n)
    else repo.insert(toRow(id, n, hash))
    for (const e of d.edges) repo.insertEdge(e)
    if (d.action === 'supersede') repo.setSuperseded(d.targetId, id, now())
  })()

  embedAsync(id, n)                                       // ⑥ 不阻塞返回
  audit('write', id, { action: d.action })                // ⑦
  return { id, action: d.action }
}
```

---

## 13. lifecycle/dedupe.ts

```ts
function classify(n, probe): Decision {
  const t = probe[0]
  const bothNotes = n.kind === 'note' && t?.kind === 'note'      // v1.2：digest 不参与合并/取代
  if (bothNotes && t.similarity >= MERGE_S && t.category === n.category)
    return { action: 'merge', targetId: t.id, edges: [] }
  if (bothNotes && sameHashTitle(t, n) && t.text !== n.text)
    return { action: 'supersede', targetId: t.id,
             edges: [{ src: NEW, dst: t.id, relation: 'refines', origin: 'auto' }] }   // P0-1
  if (t && t.similarity >= RELATED_S)
    return { action: 'create', edges: [{ src: NEW, dst: t.id, relation: 'related', origin: 'auto' }] }
  return { action: 'create', edges: [] }
}
```

> `NEW` 在插入时才知道 id，实现上先 insert 再补边（同事务）。

---

## 14. lifecycle/digest.ts

```ts
async function ingest(res: CompactionResult, ctx) {
  if (repo.findByCompactionId(res.compactionId)) return          // 幂等
  const text = blocksToText(res.summary).slice(0, MAX_DIGEST)
  const row = {
    kind: 'digest', category: null,
    title: firstSentence(text).slice(0, 80),
    text,
    session_id: ctx.sessionId,
    seq_from: res.shadowedRange.start, seq_to: res.shadowedRange.end,
    summary_seq: res.summarySeq, compaction_id: res.compactionId,
    token_count: res.shadowedTokenCount,
    source_kind: 'compaction', source_session: ctx.sessionId, source_seq: res.summarySeq,
  }
  db.transaction(() => repo.insert(row))()
  embedAsync(row.id, row)
}

function reinject(ctx): string {                                 // 不含新 digest
  return render({ candidates: recentNotes(ctx, 3), budget: fullBudget(), seen: ctx.seen })
}
```

---

## 15. lifecycle/decay.ts

```ts
function sweep(now = Date.now()) {
  // 1) 过期
  db.run(`UPDATE memory SET status='expired', valid_to=?
          WHERE status='active' AND valid_to IS NULL
            AND created_at + ? < ?`, now, THREE_TAU, now)      // 逐 category 的 τ 需分条执行
  // 2) history 裁剪（每记忆保留 5 版）
  // 3) audit 30 天
  // 4) 容量 GC（>5000 条 / >20MB）→ 先备份 → expired → superseded → 低分 active
}
```

---

## 16. surface/hooks.ts

```ts
ctx.on('agent/created', async ({ agent }) => {
  const text = renderL1(agent)
  if (text) injectOnce(agent, text)                              // A 档
})

ctx.on('agent/pre-step', async ({ messages, agent }, next) => {
  const q = query.build(messages)
  const r = await withTimeout(retrieve(q), 200).catch(() => null)   // 超时即降级
  if (!r || !r.admitted) return next()
  // v1.2：插在【最后一条 user 消息之前】，不是追加到末尾
  const at = Math.max(0, messages.length - 1)
  return { messages: [...messages.slice(0, at), memoryMessage(render(r)), ...messages.slice(at)] }
})

// v1.2：compaction/* 是 SessionEvent，不是 Host 事件，必须走 session/event 过滤
const pending = new Map<SessionId, CompactionEvent>()
ctx.on('session/event', (session, event) => {
  if (event.type === 'compaction/summary') pending.set(session.id, event.data)
  if (event.type === 'compaction/end') {
    const p = pending.get(session.id); pending.delete(session.id)
    if (p) digest.ingest(p, session)                              // M1 核对 payload 形状
  }
})
```

> **M1 必核**：`compaction/summary` 与 `compaction/end` 的 payload 是否直接含 `summary` 文本与 `shadowedRange`；若只含 seq，则用 `session.eventAt(seq)` 回读。

---

## 17. surface/tools.ts（5 个）

| 工具 | 参数 | 返回 |
|---|---|---|
| `memory_remember` | `category, title, text, keywords?, importance?` | `{id, action}` |
| `memory_update` | `id, title?, text?, keywords?, importance?` | `{id, version}` |
| `memory_search` | `query, category?, limit?, includeSuperseded?` | `[{id,title,snippet,score}]` |
| `memory_read` | `id` | `{row, edges, history?}` |
| `memory_forget` | `id, hard?` | `{ok, cascaded}` |

**描述必须是"何时调用"**（SRS FR-02 验收点），见 PLAN §2。

---

## 18. governance

```ts
// trust.ts
function check(dir): 'trusted'|'untrusted'|'foreign' {
  const o = readOrigin(dir)
  if (!o) return 'untrusted'
  if (o.device !== DEVICE_ID && !isTrustedHash(dir)) return 'untrusted'
  return isTrustedHash(dir) ? 'foreign' : 'trusted'
}

// redact.ts
const PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(sk|pk|rk)-[A-Za-z0-9]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\b\d{17}[\dXx]\b/,                     // 身份证
]
function rejectSensitive(text): string | null
```

---

## 19. 常量表（唯一真源）

```ts
export const K = {
  // 融合
  RRF_K: 60, W: { dense: 1.0, sparse: 1.0, exact: 1.2 },
  OVERSAMPLE: { dense: 150, sparse: 50, exact: 10 },
  // 排序
  A_IMP: 0.02, B_REC: 0.02, THETA: 0.012 /* 待 M2 标定 */,
  MMR_LAMBDA: 0.7, MMR_DUP: 0.85,
  // 扩展
  HOP_MAX: 5, HOP_DECAY: 0.5,
  // 写入
  MERGE_S: 0.95, RELATED_S: 0.80, SESSION_WRITE_CAP: 20,
  MAX_TEXT: 8192, HISTORY_KEEP: 5,
  // 注入
  L1_MAX_ITEMS: 8, L2_MAX_ITEMS: 3, L1_CHARS: 600, L2_CHARS: 800,
  // 衰减（天）
  TAU: { user: 365, lesson: 180, fact: 90, topic: 14, digest: 30 },
  THREE_TAU: 3,
  // 运行时
  EMBED_TIMEOUT_MS: 200, IDLE_RELEASE_MS: 600_000, BATCH: 16,
}
```