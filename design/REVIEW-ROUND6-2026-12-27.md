# 第六轮评审（2026-12-27 13:0x）

子代理：r6-code（代码回归）、r6-quality（上线质量）、r6-index（索引/性能）。评审 HEAD 4fbf953。
期间修复：8ac9e76（revive/forget）、48863f6（directInject hits+测试去随机）。

## 已确认通过

- directInject 主契约：gate 后才取 top1 note，只把标题+300 字放进 `【记忆】`；只 top1 进 seen，
  l2/blocks 清空；note-only / 自会话 / heuristic 线索 / legacy block 过滤都在前面生效；
  directInject=false 仍旧 hint；默认 false，live config true。
- restore/restoreAll 的 pending/FTS/向量回填；backfillPending 含 superseded；
  41 superseded 的 FTS/vec/sparse 全在（vec/sparse 1134）。
- live 索引：1134=active1093+superseded41；archived/expired/deleted 均不在索引；
  默认 top3 无 superseded；includeSuperseded 可召回旧版。
- reindexAll/dream 计数 1134；decay 过期/GC 清理索引生效（r6-index 副本实测）。

## 修复

- **revive 同 hash remember**：expire 清索引后复活曾漏 FTS/向量（r6-code 中）。
  已：revive 分支 upsertFts + embed_state=pending，deps.remember 后 indexRow 补回。
- **forget 软删清索引**：memory_forget(false) 只 setStatus 会留 FTS/vec/sparse；已清。
- **directInject 反馈闭环**：直注真正展示后 touchHits + recordEvent(retrieve_ok)；
  hits 不再停 12-18。另修复 direct-inject 测试的 top1 随机（B 不再命中 query）并验证 6/6 稳定。
- **r6-index** 发现默认 exact top-k 仍被 superseded 占候选（最终 top3 无）；restoreAll 后台回填
  慢（60s 150/1045）；sparse 自愈/失败重试/dream 集合校验未做；leave backlog。

## r6-quality（上线观察）

- 03:00 后到 13:04 全 97 会话解码：**0 条新的 dsh-loom:memory 注入/hint，0 条直注格式**。
  最后注入 02:43:17（旧 hint）。总计 883 注入 / 51 hint（修正上一版 881/49）。
- 03:00 后有 7 会话、365 step、456 tool 调用，但仍无注入；13:02 一次 memory_search 报
  `unknown tool "memory_search"` 落在 13:01:49–58 disable→enable 窗口，是重载打断，非有效 usage。
- 03:00 后 memory_* 成功调用 0；last_hit_at/retrieve_ok 仍停 12-18（已在新代码记直注 hits，但尚无新直注样本）。
- 1066 active note 的 source_session 仍全 NULL；新 note 路径尚未有新样本。

## 仍需做

1. **直接在真实会话验证 directInject**：目前无新注入样本；需要一次过 gate 的请求 + 观察直注抽录是否被使用。
2. exact/dense/sparse 通道按 includeSuperseded 过滤（现在 rank 后置过滤，superseded 占候选配额）。
3. restoreAll 回填进度/完成等待；sparse 自愈、失败重试、drainBackfill 单飞。
4. sessionId provenance 并发、account/凭据 archived、511 note 未评、gate/排序校准、去重等。

## 评审后的继续整改（2026-12-27 13:2x）

- **directInject 真实验证**：13:24 当前会话的用户消息（“继续整改，继续评审”）前面出现了
  第一条真实直注记忆：`【记忆】· 可能相关的记忆（自动注入的当前候选，谨慎参考）：· 用户对反复未落实的需求会强烈不满，交付前必须逐条对照验证 [20261204T1420-a419b49d]`。
  说明 directInject 已在 live 生效；该条与当前“继续整改”要求语义匹配。
- **通道层 active 过滤**：`searchStrong/searchWeak` 新增 `opts.includeSuperseded`，
  retriev 默认传 false（exact SQL `AND m.status='active'`）；`searchVectors` 在 KNN 后按 active 过滤；
  `includeSuperseded=true` 时保留旧版；`memory_search` 的“以前/上次/改过”等 wantsHistory 自动开启。
  新增/reindex-restore 测试断言 superseded 默认不入候选。
- **directInject 命中反馈**：展示后 touchHits + retrieve_ok；修 direct-inject 测试与无关候选的
  查询重叠（之前 flaky 是 B 正文含“数据库迁移”导致 top1 随机）；重复 6 次稳定。
- `forget` 软删清 FTS/vec/sparse；revive(expired) 补 FTS+pending（r6-code 找出）。
- 仍待：restoreAll 进度/等待、sparse 自愈与失败重试、drainBackfill 单飞、dream 集合校验、
  sessionId 并发、gate/排序 calibration、511 note 未评、semantic 去重。

## 第七轮收尾复核（13:3x）

- 首个 directInject 实样已在会话日志确认：seq=38415、13:24:08、根会话、177 字；
  对应 turn 225 “继续整改，继续评审”；该记忆 hits=1、last_hit_at 13:24:08、
  memory_event retrieve_ok 已写入；但 03:00 后全部会话 memory_* 工具调用仍为 0（未被工具引用）。
  回答把它当作直注实样引用。`last_hit_at` 从 12-18 恢复更新。
- dense active 过滤此前在 KNN top-k 之后，superseded 仍占配额 → 现在 active-only 时取 2×k 再过滤、
  截回 requested；sparse search 增加 `includeSuperseded` 的 SQL active 条件；
  retrieve 已透传。
- drainBackfill 单飞增加 rerun 标志：在飞期间新来的回填请求会触发 do/while 再跑一轮，避免丢唤醒。
- 仍低风险：dream sparse 自检若 embedder 不再产 sparse 会每 24h 重复标 pending；restoreAll 返回
  全库 active pending 数而非本次恢复数；embedBackend=off 时回填提示仍可能说后台回填。
- 54/54 测试通过，src/dist 同步并重载。

## 最终整改批次（13:50–14:0x）

- **语义去重（r4 P1）**：按 r4 的 cos≥.90 簇（38 簇/77 行）重新核对当前 active，保留 39 个 loser 的
  keeper，备份 `backups/loom-2026-12-27T05-55-56-167Z-pre-semantic-dedup2.db`；
  39 条 loser 归档、重指/清理 93 条边、删除 39 FTS/vec/sparse 项；备份后 active 1097→1058；
  (当时) index 1138→1099。**备份**：`loom-2026-12-27T05-55-56-167Z-pre-semantic-dedup2.db`。
- **凭据旧备份脱敏**：16 个 backup .db 中 4 个凭据 id 的 title/text（共 64 行）替换为占位，
  VACUUM + wal_checkpoint；JSONL 备份不含这 4 个 id；无 failed。
- **gate 收紧**：prompt 增加“没有具体对象的继续/优化/再看看/认真一些，除非候选能直接给出具体下一步
  或事实，否则空数组，宁缺毋滥”（这是 prompt 层改动，未做真实 A/B）。
- **drain 失败重试**：一轮 indexed<perRound 时若>0 会再试，只有 0 进度才停（给失败行一次重试）。
- **最新 live**：active **1058**（note 1027 / observation 29 / digest 2），archived 1084，expired 130，
  superseded 41，deleted 3；FTS/vec/sparse **1099**；board 已重新生成（active 1058 / edges 236）。
- **未完成**：511 条未人工评 note（仍无完整评分）；sessionId 仍是全局变量（pre-step 并发归属未彻底修）；
  sparse 部分缺失无自动补；restoreAll 后续等待/回填进度仍有限；semantic 去重只做一次，无自动后续。
- **同轮追加**：pre-step 捕获局部 `sid`，本轮 L0 flush 与 self-echo 过滤不再随全局 activeSessionId
  被并发 agent 覆盖；工具路径（memory_remember 的 source_session）仍依赖全局，未彻底修。

## 第七轮后继续整改（13:3x）

- `restoreAll` 的 pending 改为本次 restored 数（不再用全库 active pending 冒充）。
- dream sparse 自检回退为仅观测：不再仅因 sparse 缺失就标 pending（避免 embedder 不产 sparse
  时每轮重嵌的循环）；sparse 补全仍由 backfillPending 在 e.sparse 可用时写入。
- dream FTS 自检补集合级校验：报告 `missing`/`extra`（active+superseded 缺 FTS、或 FTS 有
  inactive），任一 >0 或总数不等都会 reindexAll（不再只看总数）。
- 54/54 测试通过，src/dist 同步并重载。
