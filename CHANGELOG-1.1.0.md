# dsh-loom 1.1.0

精简阶段第一轮：删掉"写了没接"的部分，并把数据回收改成可恢复的。

## 主要变化

### 1. 字段声明合一（消灭一类 bug）
项目历史上四次因为"同一字段要在三处各写一遍、漏一处就静默丢数据"出事。
现在 `src/lib/store/fields.js` 是 **memory 表的唯一声明**：

- `MEMORY_COLUMNS` / `normalizeMemoryRow` / `write.TRANSIENT` / `core.makeRow` 四处全部派生
- 未知字段从"静默丢弃"变成抛 `UNKNOWN_FIELD`（`insertMemory` 抛错时 0 行落库）
- QA 独立测试抓到并修掉 4 个"声明了但归一化没读"的 bug（stage / stale_reason / captured_until / 拼错字段）

### 2. GC 改为"先隔离再删"（schema v17）
起因：插件重载时 GC 因库 24.8MB > 默认上限 20MB，**静默硬删 164 条记忆**（已从备份恢复）。

- 第一次触线只标 `archived`（正文与 id 不改），隔离区超阈值才真正回收
- **条数上限只对 active 生效**（以前连 archived 一起算，会连环隔离把库清空）
- 只超字节不超条数时，绝不隔离 active
- 每次动作写 `audit(event='gc')`，含备份路径
- 新增 `/memory archived`、`/memory restore <id>`、`/memory restore --all`

### 3. 文件层脱离模型依赖（P2 + schema v18）
线上长期 `doc=1 / chunk=5`，而会话扩展（+7.2）就建立在 chunk 上。
根因不是触发太苛刻，而是 `captureDelta` 在"没配模型"时把**不需要模型**的原文写入也跳过了。

- 拆出 `writeSessionLayer()`：原文 + chunk + chunk 向量，纯本地
- 双游标 `last_l0_n` / `last_capture_n`：L0 前进、抽取待命，配好模型后自动补抽
- `agent/pre-step` 里按轮数节流落盘（同步等待，只写本地文件，不调模型）

### 4. 精简
- 移出 193 行只被离线脚本使用的代码到 `src/offline/`（不再打包进 dist）
- 删 3 个空配置（`scope` / `injectMaxChars` / `gcMaxItems`）、3 个空常量、1 张空表（`cue`）
- 实体通道默认关闭（A/B 实测 −2.7）；二跳死分支删除
- 默认向量后端改为 `cpu`（实测比 dml 快 2.2 倍），插件加载即预热

### 5. 修复
- 归并会丢内容：长文本余弦饱和，30 段会话曾被合并成 2 条。现在只在「同身份 + 高词面重叠」
  或「字面几乎一致（Jaccard ≥ 0.90）」时归并
- 向量回填不可靠：只在 agent/created 跑一次、单轮上限 50、等待 5s 与冷启动踩线。
  现在启动即循环回填、预算 20s、失败打印原因，并新增 `/memory doctor`
- `sessionWriteCap` 是空配置（暴露但只认常量）→ 已接线

## 验证

- 42 个测试套件全绿（含 QA 新增 16 用例 / 187 断言）
- 线上库 schema v18：1187 条记忆、1186 条向量、0 条隔离
- 表列与声明 40/40 完全一致

## 已知遗留

见 `design/SIMPLIFY-AUDIT.md` 与 `design/GC-QUARANTINE-AND-L0.md` 末尾。要点：
- 隔离区不会自动清理（安全换空间的取舍）
- 轮中落盘是同步的，大会话首轮可能多几十毫秒
- 恢复不重建向量，依赖启动回填
- `coerce` 目前以类型标注为主