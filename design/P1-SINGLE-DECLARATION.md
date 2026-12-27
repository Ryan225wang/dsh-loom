# P1：三处白名单合一（并附一次真实的 GC 事故）

> 2026-12-05 · 42 套件全绿 · 线上库 1187 条记忆已恢复

---

## 一、先说事故：GC 静默删掉了 164 条记忆

**这是在验证 P1 时发现的，不是本次改动引入的。**

| 项 | 值 |
|---|---|
| 时间 | 2026-12-05 19:46（插件重载时 `agent/created` → `sweep()`） |
| 触发条件 | 库 **24.8MB** > GC 默认上限 **20MB** |
| 后果 | **164 条记忆被硬删除**，没有任何用户可见提示 |
| 备份 | `~/.dsh/memory/backups/loom-backup-20261205T114637-715Z.jsonl`（164 行） |
| 恢复 | 已全部恢复，1187 条回来了，向量已重新编码 1186/1187 |

### 根因

`decay.js` 的 `DEFAULTS.maxBytes = 20MB`、`maxItems = 5000`。而**向量让每条记忆约占 4KB**：
1187 条 × 1024 维 float = 4.8MB 向量 + 7.3 万条稀疏倒排 + FTS —— 24.8MB 是正常体量。
也就是说：**任何认真用起来的库，一加载就会触线。**

### 已修

| 改动 | 内容 |
|---|---|
| GC 上限 | `maxItems 5000 → 20000`、`maxBytes 20MB → 256MB`（向量开销是主因） |
| 审计 | GC 硬删除现在写一条 `audit(event='gc')`，含删除数、受害者数、备份路径 |
| 恢复工具 | `scripts/restore-gc-backup.mjs`（幂等，按 hash 去重；恢复时把 `embed_state` 标回 `pending` 以便重新编码） |

**这里我要明确一句**：这次数据消失是我让你重装插件触发的，属于我的责任，不是"插件正常行为"就够了——
正常行为也该先告警再删。

---

## 二、P1 做了什么

### 目标

消灭这个项目**反复四次**的事故：同一个字段要在三处各写一遍，漏一处就静默丢数据。

### 新增唯一声明：`src/lib/store/fields.js`

```js
MEMORY_FIELDS = [{ name, coerce, fallback?, aliases? }, ...]   // memory 表的全部 40 列
MEMORY_COLUMNS = MEMORY_FIELDS.map(f => f.name)
INPUT_ONLY = [...]                                              // 允许但不落库的控制参数
collectFromInput(input)     // 按声明收集（含 aliases）
fillFallbacks(row)          // 只补 undefined，不覆盖显式值
assertKnownRowFields(row)   // 未知字段 → 抛 UNKNOWN_FIELD
isKnownInput(key)
```

### 三处全部改为派生

| 原位置 | 现在 |
|---|---|
| `repo.MEMORY_COLUMNS`（手写 39 列） | `re-export` 自声明 |
| `repo.normalizeMemoryRow`（手写行字面量） | `{ ...collectFromInput(input), ...归一化值 }` |
| `write.TRANSIENT`（手写透传白名单） | `[...MEMORY_COLUMNS, ...INPUT_ONLY]` |

外加 **`core.makeRow` 这第四处**（QA 抓到）也改成 `collectFromInput` + 派生覆盖。

### 静默丢变成响亮失败

| 层 | 行为 |
|---|---|
| `insertMemory` | 未知字段 → `UNKNOWN_FIELD`，**抛错时 0 行落库** |
| `normalizeInput`（`writeMemory`） | 未知字段 → `UNKNOWN_FIELD`（以前被白名单静默过滤掉） |
| `assertKnownRowFields(数组)` | 明确报"期望一行对象" |

---

## 三、QA 抓到 4 个 bug（我第一版没修完）

QA 独立写了 `src/test/qa-fields.test.mjs`（16 用例 / 187 断言），并给出 4 个最小复现：

| # | 症状 | 根因 |
|---|---|---|
| **1** | 显式 `stage: 'dormant'` 落库变成 `'active'` | 行字面量没读 `input.stage`，fallback 补了默认值 |
| **2** | `stale_reason` 声明了却永远 NULL | 声明了但归一化没读它 |
| **3** | `writeMemory` 收到拼错字段（`valuekey`）不报错 | `normalizeInput` 的白名单过滤发生在校验之前 |
| **4** | `core.makeRow` 丢 `captured_until` / `stale_reason` / `stage` | 它是**第四处**手写白名单 |

**四个都是同一模式：声明了 / 收下了 / 不报错 / 没进库。**

修复后 QA 的探测区打印：**`[qa-fields] 未发现缺陷`**。

### 附带清理

- `isKnownInput` 原本是死导出 → 恢复并让 `write.js` 真的用它做校验
- `coerce` 字段注释写明"目前是类型标注为主"，不假装它已在起作用
- 断言 `aliases` 现在确实被 `collectFromInput` 消费（`valueKey → value_key` 实测通过）

---

## 四、验证

| 项 | 结果 |
|---|---|
| 表列 ⇔ 声明 | **40 / 40 完全一致**（双向比对） |
| `repo.MEMORY_COLUMNS === fields.MEMORY_COLUMNS` | 同一引用 |
| 显式 `stage: 'dormant'` | 落库 `dormant` ✓ |
| `stale_reason` / `captured_until` | 落库非空 ✓ |
| `valueKey` → `value_key` | ✓ |
| 拼错字段 `valuekey` | 抛 `UNKNOWN_FIELD ["valuekey"]` ✓ |
| 套件 | **42 套件全绿**（含 QA 新增 16 用例） |

---

## 五、仍然存在（诚实清单）

1. **`coerce` 目前只是标注**：真正生效的只有 `bool01`（`bindValue` 把 boolean 转 0/1）。
   数值/JSON 的类型强制仍靠各处的 `toNumber` / `toJsonArray`。
2. **`INPUT_ONLY` 与列名有重叠**（`kind/category/title/text/directive`），无害但不干净。
3. **GC 的"先告警再删"还没做**：现在只是把上限放大 + 留审计。
   更好的做法是删除前让用户确认，或先移到"隔离区"而不是硬删。
4. **`decay.js` 里还有裸 UPDATE/DELETE**（`events.js` 改 stage、`derivation.js` 写 stale_reason），
   它们绕过声明——声明只覆盖 `insertMemory`/`updateMemory` 这条路径。

---

## 六、复现

```bash
cd src
node --experimental-sqlite test/qa-fields.test.mjs   # 16 用例 / 187 断言
node test/run.mjs                                    # 42 套件
cd .. && node --experimental-sqlite scripts/restore-gc-backup.mjs <backup.jsonl> --dry
```