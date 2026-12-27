# 第五轮评审（索引清理 / 恢复 / 质量复审）2026-12-27

子代理：r5-quality、r5-regression（r5-index 进行中）。基线：a8bf340。

## 已落地

- `scripts/prune-inactive-indexes.mjs` 备份后清理 archived/expired/deleted 的 FTS/向量/稀疏索引：
  - FTS 2312→**1137**（active 1096 + superseded 41）
  - memory_vec 2311→**1136**（40 superseded 从 pre-prune 备份恢复；1 条原缺）
  - sparse ids→**1136**
  - nonActiveInFts 0
- **r5-regression 指出的 Medium**：第一版把 superseded 也清出索引，破坏 includeSuperseded。
  已修：reindexAll/dream 自检改为 `status IN ('active','superseded')`；从 `pre-prune-indexes` 备份恢复
  superseded 的 vec/sparse；重建 FTS 1137。store.test 同步。
- **r5-regression 指出的 High**：prune 后 `/memory restore` 只改 status，FTS/vector 缺失却 `embed_state=ok`。
  已修：
  - repo.restoreArchived 在事务里补 `upsertFts` 并把 `embed_state='pending'`；
  - repo.restoreAllArchived 恢复全部行时补 FTS + pending；
  - deps.restore 对单条 await indexRow 补向量；deps.restoreAll 启动后台 drainBackfill。
- `scripts/prune-inactive-indexes.mjs` 条件改为 `status NOT IN ('active','superseded')`。
- 4 条疑凭据线索已 archived，但仍未脱敏正文/备份（r5 发现）。

## 质量复审

- 53? active 1096: note 1069 / observation 27 / digest 0；archived 1045。
- 历史 77 hint 候选套当前过滤：
  77 → **46**（45 note + 1 非 legacy raw block），avg .416→**.870**，p@2 19.5%→**30.4%**，
  -1 12→**0**；去重后 38 个唯一 note id avg .763、p@2 26.3%。
- **没有新 hint**：92 会话 881 注入/49 hint，最后 01:34；14f9bee 后 0 注入。所有过滤效果仍是离线回放。
- 有效 hint 池 769（1069 − 300 heuristic 线索）：99.1% 仍 ≤12-06；历史评分只覆盖 262/1069 active note，
  511 条有效 note 从未被评过。
- 剩余 43.5% 候选为 0 分；继续按类型裁剪已到极限，下一应是 gate/排序校准/扩大标注/去重。
- `source_session`：1069 active note 仍全 NULL（新写入路径尚未有新 note 可验）。
- 装饰字段：claim_type 全 fact、confidence .8、hits 停更等未变。

## 待办

- r5-index 的索引回归报告待收。
- 分层抽样 511 条未评 note；gate 对宽泛请求空返回；note 去重；extraction prompt user-only；
  4 条 archived 凭据正文/备份脱敏；restore 后的真实检索测试。

## 第五轮整改完成（r6-verify 复核后）

- **restoreAllArchived 真实修复**：UPDATE 现在置 `embed_state='pending'`（r6 发现上一版遗漏），
  并逐条补 FTS；`deps.restore`/`restoreAll` 单条 await indexRow / 后台 drainBackfill。
- **superseded 索引完整**：reindexAll 只建 active+superseded；41 superseded FTS 全部、
  vec/sparse 重新回填后 41；`backfillPending` 纳入 superseded。
- **dream 向量自愈**：FTS 自检之外，检查 active+superseded 的 memory_vec 缺失，
  缺向量行改 pending 并触发 drainBackfill（sparse 缺失仍未单独检查）。
- **decay 索引清理**：expireByTau / GC quarantine 改状态后调用 dropInactiveIndexes，
  清 FTS/vec/sparse；r6 发现 3 条 expired 后产生，已 prune 修复。
- live 最终：active **1093**（note 1066 / obs 27 / digest 0），archived 1045，expired 130，
  superseded 41，deleted 3；FTS/vec/sparse = **1134**（active+superseded）；board 已重生成。
- **directInject 已实现并开启**：默认 false；当前 `~/.dsh/memory/config.json` 设 true。
  on_demand gate 后只直注 top1 note 的标题+300 字摘录，其余走 memory_search/inject。
  实验 15 问题三臂：帮助性 A 2.53 / B 3.13 / C 4.07；C vs B 配对 11/2/2；C vs A 14/0/1。
- 全部测试通过（r6 实测 52/52）；无新增自动化测试覆盖 directInject/restoreAll 等（剩余）。
- r6 仍指出：`on_demand` 不记 hits/retrieve_ok，directInject 展示内容也不算命中；
  默认 top-k 仍会含少量 superseded（rank 过滤）——后续可做通道层状态过滤。
