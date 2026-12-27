# GC 先隔离再删 + 文件层脱离模型依赖

> 2026-12-05 · schema v17 → v18 · 42 套件全绿

---

## 一、GC：从"静默硬删"改成"先隔离再删"

### 事故回顾

2026-12-05 19:46，插件重载触发 GC：库 24.8MB > 默认上限 20MB → **硬删 164 条记忆**，无任何提示。
（已从备份全部恢复，详见 `design/P1-SINGLE-DECLARATION.md`。）

### 新语义

```
触线
 ├─ 隔离区（archived）未满  → 只把候选标成 archived（正文、id 一个字都不改）
 └─ 隔离区超过阈值（maxItems 10%，至少 50）→ 回收 archived 行（真正 DELETE）
```

三条关键约束：

| 约束 | 为什么 |
|---|---|
| **条数上限只对 `active` 生效** | 以前连 archived 一起算，于是隔离完仍然"超限"，下一次 sweep 继续隔离 active —— 测试里 5 条被隔离 4 条，最终会把库清空 |
| **只超字节、不超条数时，绝不隔离 active** | 隔离不释放页面，只会让数据暂时不可见——那正是丢 164 条记忆的形态。宁可超一点体积 |
| **每次动作都写 `audit(event='gc')`** | 含 `deleted / quarantined / backupPath / phase / overItems / overBytes`。以前是完全静默的 |

### schema v17：给 status 加 `archived`

SQLite 改不了 CHECK，只能重建表。**这次不手抄 40 列**：

```js
// 从 sqlite_master 取现有 DDL → 只替换 status 的枚举 → 按 PRAGMA 列顺序整表搬运
const oldDdl = sqlite_master('memory').sql
const patched = oldDdl.replace(/CHECK \(status IN \('active',...,'deleted'\)\)/, "...'archived'))")
```

理由：v4 / v13 / v14 三次重建都是手写列清单，每次都要重列约束与索引——
而那正是"字段丢失"这类事故的来源。

**验证**（v16 库副本）：`1187 条完整 · CHECK 含 archived · 10 个索引全部恢复 · UPDATE 放行`。

### 一个必须说清的取舍

隔离区**不会自动过期**——它只在"隔离区超阈值"或"运维显式回收"时才清理。
这是有意的：宁可占几百 MB 磁盘，也不自动消失用户数据。
真需要腾空间时：`gc({ quarantineCap: 0 })` 会清空隔离区并留备份路径。

---

## 二、P2：文件层脱离模型依赖（让 chunk 真正跑起来）

### 病因

线上库长期 `doc=1 / chunk=5`，而**评测里 +7.2 的会话扩展就建立在 chunk 上**。

根因不是没数据，而是 `captureDelta()` 的第一行：

```js
if (!config.observeProvider || !config.observeModel) return { skipped: 'no-model' }
```

**它把"不需要模型"的原文写入也一起跳过了。**
而 L0（会话原文文件 + chunk 索引）完全是本地操作，一行 LLM 都不用。

### 改法

| 改动 | 内容 |
|---|---|
| 拆函数 | 新增 `writeSessionLayer(turns, from, sessionId)`：原文 + chunk + chunk 向量，纯本地 |
| 双游标 | schema **v18**：`session_cursor` 加 `last_l0_n`；L0 与 observation 独立推进 |
| 无模型时 | 仍写 L0，返回 `{skipped:'no-model', l0:N}` |
| 命令输出 | `/memory capture` 改成「未配置抽取模型…（**原文已写入 6 节**）」 |

**为什么用两个游标**：L0 推进了但抽取没跑，不能用同一个游标——
否则配好模型后那批对话**再也抽不到**。现在 L0 前进、抽取游标停在 0，
配好模型后会自动补抽。

### 验证（完全不配模型）

```
capture 输出: 未配置抽取模型：请先设置 observeProvider / observeModel。（原文已写入 6 节）

doc 1 · chunk 6 · observation 0
游标: last_l0_n=12  last_capture_n=0

✓ 没配模型也写了会话原文文件
✓ chunk 进了索引（会话扩展的原料）
✓ 没有模型时不应产生 observation
✓ L0 游标已推进
✓ observation 游标未推进（下次配好模型会补抽）
```

---

## 三、线上状态

| 项 | 值 |
|---|---|
| schema | **18** |
| 记忆 | 1187（archived 0） |
| 向量 | 1186（待编码 1） |
| doc / chunk | 1 / 5 —— L0 会在这条会话下次 `memory_remember` 时开始增长 |

---

## 四、补做的两项（2026-12-05 晚）

### ① 轮中自动落盘 L0

原先 L0 只在 `memory_remember` / `/memory capture` 时写。**用户不调 remember 的会话，原文永远不落盘**——
这正是线上 `doc=1 / chunk=5` 的另一半原因。

现在 `agent/pre-step` 里按轮数节流：距上次 L0 满 `CAPTURE_MIN_TURNS` 轮就写一次。

- **同步等待**：只写本地文件 + FTS，不调模型（`summarize:false`）。
  等待的代价远小于"异步竞态让行为不可复现"。
- **节摘要位置调整**：从 `writeSessionLayer` 移到 `captureDelta`。
  因为 chunk 可能是轮中刷新写的，摘要必须由 capture 统一补，否则那些节永远没有索引键
  （两个既有测试正是因为这一点暴露出来的）。

### ② `/memory archived` + `/memory restore`

GC 从"硬删"改成"先隔离"之后，隔离区是用户唯一能救回误伤数据的地方。
**没有恢复入口，"暂时不可见"和"丢失"就没有区别。**

```
/memory archived [n]     # 列出隔离区（归档日期 + id）
/memory restore <id>     # 恢复单条
/memory restore --all    # 全部恢复
```

恢复时**必须清 `valid_to`**：`active` 的 CHECK 要求它为空，否则 UPDATE 直接被拒。

### 验证（`scripts/verify-l0-and-restore.mjs`）

```
① 一次 remember 都没调，pre-step 跑 4 次后 → doc 1 · chunk 32   ✓
② 隔离 2 条 → /memory archived → restore 单条 → restore --all
   隔离区剩余 0，恢复行 status=active valid_to=null stage=active   ✓
```

---

## 五、仍然存在

1. **隔离区不会自动清理**（见上）。安全换空间的取舍，需要运维意识。
2. **轮中刷新是同步的**：写文件 + FTS 的耗时叠加在 pre-step 上。
   大会话首轮可能多出几十毫秒；若成问题可改回异步但需处理竞态。
3. **v17 的重建迁移依赖 DDL 文本匹配**（正则匹配 status 枚举）。
   如果以后有人改了这段 DDL 的写法，迁移会显式抛错（不会静默跳过），但仍需注意。
4. **恢复不重建向量**：恢复的行若此前没有向量，需要靠启动回填补（`embed_state` 保持原值）。

---

## 六、复现

```bash
python -c ...                                    # （迁移已内置，直接开库即可）
node --experimental-sqlite scripts/verify-l0-without-model.mjs   # 无模型也能写 L0
node --experimental-sqlite scripts/verify-l0-and-restore.mjs      # 轮中落盘 + 隔离区恢复
node --experimental-sqlite test/decay.test.mjs                    # 隔离 / 回收 / 备份 / 幂等
cd src && node test/run.mjs                                       # 42 套件
```