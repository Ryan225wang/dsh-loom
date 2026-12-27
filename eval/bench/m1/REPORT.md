# M1 最小闭环报告

> 日期：2026-12-02 · 范围：只做词法通路（写入 → SQLite+FTS5 → 检索 → 注入）
> 结论：**通过**。5 个测试套件全绿，插件装配冒烟跑通一次完整"记住→搜到→注入"。

---

## 1. 交付

| 模块 | 文件 | 行数 |
|---|---|---:|
| 契约 | `lib/core.js` | 236 |
| 入口 | `lib/index.js` | 185 |
| 配置 | `lib/config.js` | 102 |
| 存储 | `lib/store/db.js` + `repo.js` | 307 + 700 |
| 索引 | `lib/index/exact.js` | 180 |
| 检索 | `retrieve/query.js` + `rank.js` | 74 + 161 |
| 组装 | `assemble/budget.js` + `render.js` | 128 + 118 |
| 生命周期 | `lifecycle/write.js` | 236 |
| 接口 | `surface/tools.js` + `commands.js` | 266 + 182 |
| **合计** | | **2888** |

测试：`test/` 下 5 个套件 + 1 个实验脚本，共 **1756 行**。

```
✓ integration.test.mjs   完整竖切片（真库）
✓ pipeline.test.mjs      写入分支 + 渲染纯函数（假 repo）
✓ plugin-smoke.test.mjs  apply() 装配 + 一次真实注入
✓ search.test.mjs        FTS / 查询构建 / 排序
✓ store.test.mjs         建库 / CRUD / 级联 / 历史 / 索引
```

---

## 2. 实现中发现并修掉的 4 个真实缺陷

这些都是"设计文档看着自洽、一接真东西就暴露"的问题，属于 M1 的主要产出。

### 2.1 事务嵌套（已修）

`lifecycle/write.js` 自建了一套 `BEGIN/COMMIT`，而 `store/repo.js` 的每个写函数内部又开一个事务。外层 BEGIN 之后内层再 BEGIN → `cannot start a transaction within a transaction`。

**修法**：`write.js` 统一走 `db.js` 的嵌套感知 `tx()`（内层用 SAVEPOINT）。

### 2.2 contentless FTS 的列不可回读（已修）

`content=''` 的表**读不出任何列值**：`SELECT id FROM memory_fts` 恒为 `NULL`；更隐蔽的是 `DELETE ... WHERE id=?` **不报错但删 0 行**。

**修法**：确立 **`memory_fts.rowid == memory.rowid`** 约定，写入用 rowid、删除按 rowid、检索 `JOIN memory m ON m.rowid = memory_fts.rowid` 还原 id。设计稿 04-IMPL §5 的写法是错的，已回写。

### 2.3 中文分词：trigram 不可用（已修，最重要的一个）

原设计用 `tokenize='trigram'`。实测（`test/exp-tokenizer.mjs`，同语料同库）：

| 方案 | recall | 库体积 |
|---|---:|---:|
| trigram | **0.50** | 24 KB |
| 预切 bigram + unicode61 | **1.00** | 24 KB |

两字词（"缓存""审批""衰减""压缩""名次"）在 trigram 下**全部零命中**。而 `unicode61` 直接吃原文中文时，整段汉字被当成**一个词元**，连整词都匹配不到（实测 phrase 命中 0）。

**修法**：入库前把中文切成空格分隔的 bigram，`tokenize='unicode61'`，查询同样走 bigram。

### 2.4 `keywords_derived` 污染强命中列（已修）

`keywords_derived` 是从全文规则抽的词。它原本和 `keywords_explicit` 一起进 `keywords` 列，而 `keywords` 列是 `searchStrong` 的判据——结果**几乎任何正文词都变成"强命中"**，`admit()` 的短路恒真，拒答直接失效。这与 REVIEW-2 的 N-1（索引正文 → 拒答失效）是**同一类错误第二次出现**。

**修法**：`keywords` 列只放显式关键词；`derived` 并入 `text` 列——保留召回收益，不抬高信号等级。

---

## 3. 其它偏差（需回写设计）

| # | 设计稿 | 实际 | 理由 |
|---|---|---|---|
| 1 | `bm25(fts, 3.0, 2.0, 1.0)` | `bm25(fts, 0.0, 3.0, 2.0, 1.0)` | 权重按列位置绑定，`id UNINDEXED` 占第 0 列，只给 3 个会让 title 变成 2.0 |
| 2 | `render` 返回 `{text, injected}` | 返回字符串 | 调用方直接当文本用；`injected` 由调用方自己记 |
| 3 | `updateMemory` 返回 `{version}` | `version` = 该记忆历史条数（首次更新为 1） | 语义更直白 |
| 4 | `related` 边双向各一条 | 只建 **新→旧** 一条 | 查询本来就双向，物理双写只会制造不一致 |
| 5 | supersede 判定 `hash(category+title)` | 同 `category + title` 且 `kind` 均为 `note` | digest 没有 category，放进来会互吃 |
| 6 | `admit()` 只看 `exactStrongCount>0` | 仍如此，但 strong 已不再被 derived 污染 | 见 2.4 |
| 7 | `includeSuperseded=true` 放开全部状态 | 只放开 `active + superseded` | `expired/deleted` 不应被召回 |

---

## 4. 验收对照（SRS）

| 需求 | 状态 | 证据 |
|---|---|---|
| FR-01 跨会话记忆 | ✅ | 首轮 L1 注入（smoke 验证） |
| FR-02 写入 | ✅ | `memory_remember` |
| FR-03 幂等 | ✅ | `action=noop`（integration / smoke） |
| FR-04 更新保 id 与边 | ✅ | `updateMemory` 原地改 + history |
| FR-05a 版本链可查 | ⚠️ 部分 | 字段与过滤已就绪，缺 `/memory history` 展示 |
| FR-05b 编辑历史可查 | ✅ | `memory_read(withHistory)` |
| FR-06 级联删除 | ✅ | store 用例：边/history/FTS/主表同事务 |
| FR-07 检索 | ✅ | 自建 6 条样本全召回 |
| FR-08 三通道 | ❌ | M2 |
| FR-09/10 边扩展与生成 | ⚠️ 部分 | `refines` 已在 supersede 时生成；扩展逻辑属 M2 |
| FR-11 拒答 | ✅ | 无关查询返回空且不注入 |
| FR-12/13 两档注入 | ✅ | L1 首轮 + L2 条件（smoke） |
| FR-14 预算 | ✅ | `render` 不超 `L1+L2` 字符 |
| FR-15 动态预算 | ⚠️ 部分 | `tier/budgetFor` 已实现，`index.js` 暂用 full |
| FR-16/17 压缩摘要 | ❌ | M3 |
| FR-18/19 衰减与 GC | ❌ | M3 |
| FR-20~22 治理 | ❌ | M4 |
| FR-23 命令 | ✅ | `/memory` 六子命令 |
| FR-24 trace | ⚠️ | 字段未落库，M4 |
| FR-25 降级 | ✅ | 全链路不依赖模型 |

---

## 5. 已知限制

1. **中文检索仍偏弱**：bigram 是字面匹配，同义改写（"缓存" vs "KV cache"）完全召回不到——这正是 M2 上 dense 的理由。
2. **写入 2 次编码**：M1 无向量，`probe` 只用 FTS；M2 接入后需实测。
3. **`render` 的 L2 详细度只有 full**：`summary/title` 两档的降级逻辑在 `budget.js`，尚未接到 `index.js`。
4. **FTS 写入有两份实现**（`repo.upsertFts` 与 `exact.upsertFts`），当前语义已对齐（都 bigram + 显式关键词），但仍是重复实现，M1.1 合并。
5. **未在真实 DSH 会话里验证注入**：`synthMessage` 用最后一条 user 消息克隆，字段形状未与运行时核对。这是 M1 唯一没闭环的验收点。

---

## 6. 复现

```bash
cd memory/src
npm i                      # 只装 @deepseek-ai/schemastery
node test/run.mjs          # 5 个套件
node --experimental-sqlite test/exp-tokenizer.mjs   # 分词对照实验
```