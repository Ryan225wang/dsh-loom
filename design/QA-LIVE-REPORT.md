# 真机回归 + 独立 QA 报告（2026-12-06）

> QA 代理只写 `test/qa-live-*.test.mjs`，未改任何实现；实现改动由我完成。
> 全部用例只用 `mkdtemp` 临时目录，**线上库零访问**。

## 一、最终结果

```
node test/run.mjs  →  all suites passed（46 个套件，含 QA 新增 4 个）
```

QA 的 4 个文件共 31 个用例：修复前 **18 红 / 13 绿**，修复后 **31 全绿**。

## 二、修掉的缺陷（按严重度）

| # | 缺陷 | 根因 | 影响 |
|---|---|---|---|
| **D1** | 旧库升级时 **edge / memory_history / memory_entity 全部被清空** | 迁移在事务内 `PRAGMA foreign_keys=OFF`（no-op），`DROP TABLE memory` 触发 CASCADE | **数据丢失**：913 条边、111 条历史就是这么没的 |
| **D2** | 单条消息约 3000 字时 L0 会话原文**一条都不写** | 触发判据看 `transcript.length`，而 transcript 按 12000 字符裁剪 | 粘贴长日志/长代码的会话永远没有原文层 |
| **D3** | 写满 200 条后 L0 **永久停写** | 游标是数组下标，而数组是滑动窗口，`length - cursor ≡ 0` | 会话后半段全部丢失 |
| **D4** | 归并丢 `directive` | `mergePatch` 不带该字段，`updateMemory` 也不认 | 用户显式声明的偏好永远不生效 |
| **D5** | 归并丢 `value_key` | 同上 | 值历史写了却读不到（时间线永不可见） |
| **D6** | `MERGE_BOOST` 抬权是死写入 | `patch.score/score_source` 被 updateMemory 白名单丢弃 | 归并后分数不变 |
| **D7** | "复活成功"但检索不到 | revive 只 `setStatus(active)`，没复位 `stage` | active + archived 三处矛盾，用户无法自救 |
| **D8** | `/memory pin <隔离区行>` 抛内部错误 | 命令面直接 `await deps.update()` | 用户看到 `MEMORY_NOT_ACTIVE` 错误码 |
| **D9** | export→import 丢 archived 行 | `core.STATUSES` 没有 `'archived'` | 备份里最该救的那类恰好导不回去 |
| **D10** | GC 条数超限**空转** | `pickVictims` 先取 archived，随后被 filter 掉 | 超限了却什么都不发生 |
| **D11** | `quarantineCap` 是死代码 | early-return 在计算 capReached 之前 | 隔离区只增不减 |
| **D12** | 概览自相矛盾 | 空态查 active、计数查全表 | "记忆库为空" + "记忆 N 条" |
| **D13** | `config reset` 报"清空 0 项" | 先删再数剩余 | 误报 |
| **D14** | `config reset <不存在的键>` 谎报成功 | reset 无校验 | 误报 |
| **D15** | `archived 0` 回退成 20 | `Number(0) \|\| 20` | 参数被吃掉 |
| **D16** | 多消息批重复入 transcript | 只与尾部一条比较 | 原文重复落盘、observation 重复抽取 |

我自己另外发现并修掉的：

| 缺陷 | 说明 |
|---|---|
| `memory_update` 对 deleted/archived 行仍"改成功" | 说谎式成功：status 不变、检索永远看不到，却返回 `{version:1}` |
| `memory_open` 缺文件抛裸 `ENOENT` | 改为结构化提示（先 outline 再 open） |
| digest 失败**静默** | `ingestDigest` 返回 `{action:'failed'}` 而没人看，改为记日志 |
| 同轮缓存短路了 L0 落盘 | 无 user 消息的步骤直接 return，落盘代码在 return 之后 |

## 三、修复要点

- **迁移**：`migrate()` 在**事务外**关外键；v4/v17 重建包进 `withChildTablesPreserved()`
  （重建前整表读出三张子表，重建后写回），所以无论外键开不开、在不在事务里都不丢数据。
- **L0**：新增 `pending` 缓冲（不受窗口裁剪），触发判据改看 `pending.length`；
  游标改成"累计轮次"语义，不再当数组下标。
- **transcript**：改由 `session/event` 的 `user/message` + `assistant/message` 累积（宿主权威对话流），
  尾部 6 条窗口去重。
- **归并/复活**：`mergePatch` 带上 `directive`/`value_key`；`updateMemory` 支持
  `stage`/`directive`/`value_key`/`score`/`score_source`；revive 复位 `stage='active'`。
- **GC**：候选池移除 archived；`capReached` 在 early-return 之前计算，达阈值整批回收。
- **命令面**：pin 翻译状态错误、reset 如实计数并校验键、archived 参数区分 0、概览措辞统一。

## 四、探测后确认无缺陷

- 信任门：外来库（有数据、无 `.origin`）拒绝注入；`/memory trust` 后**同进程内**立即恢复注入
- GC：`quarantineCap:0` 强制回收；archived 不计入 `maxItems`；重复调用不连续隔离
- 导入导出：5 条往返条数一致；坏 JSON 只进 `failed` 并带行号
- 边界：8192 截断、emoji 按 code point 截断、JSON 特殊字符、并发 10 写无重复 id
- L0：同一事件重复投递不重复计数；非文本块/空消息被跳过；游标不倒退

## 五、遗留（非缺陷，供决策）

| 项 | 说明 |
|---|---|
| `captured_until` | 字段声明齐全、能写能读，但**无生产者也无消费者**，疑似死字段 |
| `/memory stats` 的 `injectedTokens` | 恒为 0（注释说交给宿主 tokenMeter），会误导 |
| `deleted` 行 | 没有任何命令能列出/恢复，GC 也不回收（`pickVictims` 无 deleted 桶）；只能靠同内容再 remember 复活 |
| `memory_vec` 8MB、`sparse_term` 6.5MB | 已在二次审计里列为 P1/P3 |