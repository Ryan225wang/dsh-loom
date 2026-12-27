# 注入记忆质量：修复 + 多轮复评（2026-12-20 晚）

目标：先修上轮审计留下的问题，再围绕「每次注入的记忆质量」做几轮修复-复评。
本轮涉及 live DB 的改动（有备份 `backups/loom-20261220-pre-injection-quality.db*`）。

## Round 1 — 先查真实检索质量

实调 `memory_search`（no embedding）：

- `UPS 断电 自动关机` → **top1 是无关的 dsh-im provider note**，真 UPS digest 只排第 2；
  改成 `UPS 自动关机 脚本` 才正确。
- `Home Assistant 本地模型 Strata 切换` → top1 对，**top2 是同一件事的 observation**；
- `dsh-loom engines 0.3.0-rc.4 兼容` → top1 对。

**根因找到了：memory_fts 与 memory 表不同步**——

```
memory 2274 行，memory_fts 只有 2110 行 → active 里有 162 条根本没进 FTS
（154 tool note + 8 manual note，153 条是 12-04 的）
```

→ `repo.reindexAll(db)` 重建：2110 → **2274 行**，缺失 0。
复测：`UPS 断电 自动关机` top1 回到 UPS digest，top2 Win32_Battery 笔记、top3 线索；
同一个查询的结果从「错 1 条」变成「前 3 全相关」。

**加自愈**：`runDream` 每轮先比较 memory 与 memory_fts 行数，不一致就 reindexAll 并写进 report.fts。

## Round 2 — 数据卫生（都是真实缺口）

| 项 | 修前 | 修后 |
|---|---|---|
| active 空 score | **399**（note fact/topic） | **0**（heuristicScore 回填；0.3:60/0.4:71/0.5:421/0.6:1054/0.7:109/0.8:240/0.9:261/1:14） |
| digest 长度 | 4 条 8192 + 2 条 1223 | **6 条全 1223** |
| chunk summary 空 | **24**（12-20 新增） | **0**（本地 qwen 补） |
| directive=1 | 0 | 0 |
| 旧密码 SQL 命中 | memory 2/3 + history 2 + chunk title 2 + chunk summary 1 + entity 1 + keywords 1 | **0 全清** |
| detectSensitive 命中 | 1 条 memory（GitHub PAT ghp_...）+ 1 chunk | **memory/chunk/entity 0**（用 redactSensitive 打码） |

- 旧密码同时有 `【已脱敏】` 与小写无叹号 `admin/[REDACTED]` 两种写法——第一次只换了前者，
  rescan 后补了大小写不敏感的替换；同一 secret 值出现多次已按值全换。
- 另一个旧 GitHub PAT 被 detectSensitive 发现并打码（旧 observation，也是真凭据）。
- 注意：**session 原文 L0 与 chunk.body 仍从原文读**，源文件没改（append-only 唯一真相）。
- `chunk.summary` 会随新会话再长出来 → 在 pre-step L0 flush 成功后加了
  `summarizePendingSections(4)` 后台补（不再只靠 captureDelta）。
- 上一轮 `repo.insertHistory` 已改为 redactSensitive；这次 updateMemory 清洗旧行产生的新历史也已打码。

## Round 3 — 注入提示质量

- 本轮 `【记忆】` 只显示「有 1 条可能相关（未展开） —— 需要时用 memory_search 查询」，
  **没有标题/ID**（只命中 blocks 时 l2 为空 → names 为空）。
- 修：hint 现在从 l2 取前 3 个 `标题 [id]`，不足时从 blocks 取 `标题（path L起-止）`；
  并提示同时可用 `memory_inject`。
- 仍有（下轮）：on_demand 下被 hint 的候选仍被加进 `st.seen`（没有真正展开也算"看过"），
  后续轮可能不再提示它们；以及 top2 的 observation 语义重复。

## Round 4 — 复评结果与遗留

- 49 个测试套件全绿；新增/变更代码：hint、dream fts 自愈、L0 后自动补摘要；src→dist→热重载成功。
- `memory_search` 3 个已知查询复测：UPS 修复；另两个 top1 仍正确（HA 的 top2 仍重复）。
- 遗留（没在本轮动）：
  - 878 条 assistant-speaker observation / 80% 纯英文 —— prompt 只影响新数据；
  - observation vs note 语义重复没有自动合并；
  - 重启后 last_capture_n vs 新 turnTotal 的游标边界（旧问题）；
  - on_demand hint 候选被 seen 掉的策略值得改；
  - 旧凭据的源文件（sessions/*.md）本身仍含。

## Round 5 — observation 过滤实验（已回退）

试着"降权/优先非 assistant"两处：
1) `rank()` 的 value ×0.7（assistant observation）；2) `retrieve().picked` 与 `memory_search`
   在存在非 assistant 候选时只从它们里挑。

结果（实调 HA 查询）：
- 改动前：`Home Assistant 本地模型 Strata 切换` = ①HA 本地模型 note（对）②同一件事的 obs（重复但相关）
  ③dsh-loom 复活 note ④小米网关 note；
- 改动后：① note（对）②dsh-loom 复活（无关）③小米网关（无关）④home-glass 布局（无关）。
  **强过滤把相关但 repeated 的 observation 拿掉后，补上的是更不相关的 note → 质量更差。**

→ 两处改动全部 `git checkout` 回退（当前运行 df171e6 的版本），不改排序。
结论：不能按 speaker 一刀切过滤；语义重复要靠语义相似/来源关联去重（或模型 judge），
不是简单"非 assistant 优先"。observation 存量质量仍是已知遗留。
