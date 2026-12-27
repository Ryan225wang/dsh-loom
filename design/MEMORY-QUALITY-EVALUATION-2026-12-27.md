# 记忆注入质量测试与评分（2026-12-27）

对象：dsh-loom 实际所有 DSH 会话日志 + live DB（快照 01:35–01:42 CST）。
方法：只读解码 86 个 `session.v4.jsonl.zstd`（6 workspace，zstd 多 frame）；注入以
`user/message.source.kind='dsh-loom:memory'` 计；hint 以「有 N 条可能相关（未展开）」解析。
原始数据/脚本：`%TEMP%\injaudit-*`、`%TEMP%\loom-injection-audit\`（candidates-scored.json / REPORT.md）。
**未做反事实 A/B（同一请求 gate on/off）**；以下是真实日志的观测性评估。

## 1. 覆盖：记忆注入真的发生过的全貌

- 86 个会话、25 个有 dsh-loom 注入；总注入 **881 条**。
- **626 条（71.1%）是空注入**，全部在 gate 前；gate 后 35 条全部非空（34 hint + 1 记忆索引）。
- **hint 49 次**：88 个候选槽位，实际带标题/id 的 **77 个**（69 记忆 id 次 + 8 raw block 次），
  唯一 memory id **57**；**11 个槽位无标题/id**（4 条 hint 完全无 bits；2 条 N=5 被截成 3）。
- 非 hint 常驻块：偏好 32 次、教训 45 次、记忆索引 13 次、值历史 2 次、原文块 50 次。
- 首次 hint 12-19 13:21 CST；gate 行为完全切换（N≤2、带 block）在 12-21 00:00 CST；
  最后一条 hint 12-27 01:34 CST。
- 注入 881 条覆盖 17,777 个同 turn assistant step；hint 49 条覆盖 1,522 step（中位 22）。

## 2. 相关性评分

人工逐候选（2=直接相关/1=弱或部分/0=无关/-1=本会话回声或伪来源）。
所有 585 个**有 id 的 memory 候选**（每次出现计）：

| 阶段 | n | 平均分 | p@候选(2分) | 2/1/0/-1 |
|---|---:|---:|---:|---|
| A1 旧全量块（≤12-19 13:00） | 516 | 0.754 | 23.1% | 119/166/216/15 |
| A2 on_demand 无 gate | 13 | -0.154 | 0% | 0/0/11/2 |
| B gate 后 / prompt 修复前 | 18 | -0.056 | 0% | 0/2/13/3 |
| C2 ctx rewrite 后（12-21 01:00–12-22） | 10 | 1.000 | 50.0% | 5/2/1/2 |
| D 最新（12-22–12-27） | 28 | 0.857 | 35.7% | 10/8/6/4 |
| **合计** | **585** | **0.718** | **22.9%** | **134/178/247/26** |

- 剔除 -1 后总体 p@2 24.0%、平均 0.798；新式 hint p@2 25.9%；D 41.7%（n=12 条去 -1）。
- **C2/D 升高不能全归功 gate/ctx rewrite**：样本仅 10/28，且请求从“评审/测试/继续”变为
  具体运维问题（路由器/重启/DDNS）；A2+B 宽泛请求仍 **0/31 直接相关**。
- **按 kind**：note n=538 平均 0.816、p@2 24.9%；observation n=31 平均 **-0.355**、p@2 0%；
  digest n=14 平均 **-0.571**、p@2 0%；raw block n=67 平均 0.119、p@2 3.0%。
  **134 个 2 分候选全部来自 note。**
- **同会话来源**：sameSession 26 个全 -1；source_session 空 540/585（92.3%）→ provenance 基本缺失；
  source_session 有值且非本会话 19 个平均 0.368、p@2 0%。
- 宽泛请求（评审/测试/改进/继续）大量漏进无关的旧 note；例如写年度报告时拉出 HA/开发运维记忆。
- 旧 raw block 54/59 为 0 分，主要来自 `*-session-.md` 共享 legacy 文件；新式 hint 的 8 个 raw block
  也 0 个 2 分（2 个 1、5 个 0、1 个 -1）。

## 3. 是否真的“起到了作用”？（关键）

按 49 个 hint 的后续行为审计（同 turn 与整个会话）：

- **used-direct = 0 / 49**：没有任何 `memory_search` / `memory_inject` / `memory_read`
  的参数包含候选 id 或完整标题；从未 read 过候选 id。
- 49 条 hint 中 11 条同 turn 调用了 memory 工具（共 24 次），但参数都指向别的 query；
  38 条同 turn 完全没调用 memory 工具。
- 启发式 used-indirect 8 条；人工复核后只有 **2 条 hint / 4 个命名候选** 被真正逐字引用，
  且**两次都是用户要求“测试/评审注入记忆相关性/质量”的元评测回合**，不是用记忆解答普通任务。
  **普通任务的历史注入：没有可确认的被使用证据（≈0）。**
- 候选级：人工确认被引用 4/77 有名候选（5.2%），记忆 id 3/69（4.3%）。
- hint 后并不早停：gate 后 hint 后同 turn 最少 6 step、中位 24、平均 34.7；所以“不用”不是因为
  没有后续机会。

**结论：当前注入主要价值是“少注入/不再空注入”，但实际被模型用于任务的比例几乎为零。**
这不等于记忆无用：回放里确实有高质量 note（例如“增量捕获触发条件”回答了“目前保存触发条件是什么”；
“Clash 代理 127.0.0.1:7890”直接命中“浏览器打不开”；“viewport 950 click 点空”命中 UI 点击问题）——
**好 note 能被检索到且切题；问题是它们很少被用户请求命中，而 observation/digest/旧 obs 长期占位。**

## 4. 当前库的结构质量

（active 2141 at snapshot）
- note 1073（50.1%）、observation 1060（49.5%）、digest 8。
- observation 基本是旧批噪声：1001/1060 建 12-06，983 条同批 `20261206T2102-*`；
  speaker=assistant 约 83.6%；77% 纯英文；仅 12/1060 hits>0。
- digest 8 条全是 confidence .9，但候选评分 14 次：11 个 -1、3 个 1、0 个 2。
- claim_type **2141/2141 全是 fact**；confidence 常量 .8（digest .9）；检索/注入完全不读
  claim_type/confidence，二者是装饰字段。
- score 与相关性非单调：≥.85 平均 0.84 / p@2 25.3%，.70–.85 平均 .85 / 26.3%；
  <.5 反而平均 -0.58（旧 obs 等）。
- hits 在 on_demand 后停更（12-18 后无新 hit）；**当前 hits 不能当使用率**。
- 字面去重好：text 完全相同 0 组、title 完全相同 1 组；但语义近重复（≥.85）之前质量报告
  94 簇 206 行。
- 同会话自回声：审计按今日 source_session 查到 11 槽（9 obs +2 digest）；根会话 6 槽。
- 重复注入：585 候选/293 唯一 id；98 个 id 重复、共 390 次（66.7%）；hint 69 次候选/57 唯一 id。
- 偏好旧块：12-19..12-20 有 15 条「（偏好）」把一次性的“宿主机 UPS 断电”“当前待回答的问题”
  当常驻偏好；当前 directive=0 已清。

## 5. 我的评价

- **有进步的地方**：从 881 条注入里 71% 是空文本 → gate 后 35 条全非空；on_demand+gate 把候选
  从“每轮一大包”压成 hint；已有若干真正切题的 note 候选，证明 memory 内容层有价值。
- **但注入质量没有达到“能改善回答”**：0/49 直接调用；普通任务 0 确认引用；只有元评测回合读了。
  相关性得分 22.9% p@2、observation/digest 0 分、同会话 -1，说明**排序/选择层还弱，且源数据层
  被旧 observation 与 digest 拖累**。
- **改进不能夸大**：C2/D 提升样本小且请求类型不同；不能把 50%/35.7% 当作稳定质量。
- **高风险点**：hint 不显名（11 槽）、N=5 被截成 3、source_session 缺失 92% 使 provenance 无法审计。
- **修复方向（按优先级）**：
  1. 清/停用旧 observation（983 条 12-06 批）与 digest 候选；on_demand hint 只从高价值 note 中选；
  2. 排除同会话来源/legacy shared docs/无 source 的旧批；把 digest 默认移出 hint；
  3. 用这 585 条人工评分做回归集，替换“看标题差不多”的 gate；宽泛请求宁可空；
  4. 加日志/指标：每次 hint 记录 id、是否被 memory_read/inject、是否被引用；用真 `hits` 或事件统计；
  5. `claim_type`/confidence 真正接入权重或干脆不要展示（目前是装饰）。
- 我们在本轮代码里已 additionally：l2 过滤当前会话 source + on_demand 过滤 digest（尚未反映在上述
  已发生日志里）；FTS cap24 因召回风险已回退；UI 修复后需人工刷新验证。

## 6. 方法局限

- used-indirect 是关键词 + 人工复核，可能漏掉同义改写/隐含借鉴；used-direct 只按参数含 id/完整
  标题，不改写 query 的语义命中不计。
- 11 个未显名/截断槽位无法按 id 归属；同 turn 边界按下一个 `turn/end`。
- 快照时 root session 仍在写入（事件数变化），核心 881/49 计数稳定；DB 是 TEMP 只读副本，
  echo 按当前 source_session 判定，非注入当时 DB 版本。
- 没有 counterfactual：不知道没有注入时回答是否更差；所以“是否起作用”只能证明到“可观察的
  使用/引用”，不能证明因果。

## 7. 按本报告已落地的修改（2026-12-27 02:xx）

- **旧 observation 大扫除**：`scripts/quarantine-old-observations.mjs` 备份后把 12-06 的
  **1001 条 active observation 标 archived**（不删除；可 restore）。live active：2141 → **1140**
  （note 1073 / observation 59 / digest 8）。
- **on_demand hint 硬过滤**：只展示 `kind='note'`；同会话 source、digest、所有旧
  `sessions/YYYY-MM-DD-session-*.md` legacy raw block 都不进 hint。observation/digest 仍可用
  memory_search 主动查。
- **回放模拟**（用上面 77 个历史 hint 候选、应用相同过滤）：
  77 → **50** 个候选；平均分 **0.416 → 0.860**；p@2 **19.5% → 30.0%**；-1 **12 → 0**。
  这是离线模拟（在已发生日志上套新过滤），不是新 live 日志的实测。
- 这轮同时把 FTS cap 24 回退（长句召回风险），保留嵌入复用/renderIndex/chunk N+1 等已验收益。
- 仍建议：把旧 observation 的 archive 原因显示在记忆展板/审计中；新旧抽取 prompt 改为只留
  用户自述的耐久事实；用 585 条人工评分做私有回归集持续回放 gate/排序。

## 8. 第四轮复审（2026-12-27 02:2x）

### 追加数据清理

- 再归档 **32 条** observation（18 条 assistant + 1 条 s27 + 13 条 12-04/05 旧英文批；只留
  27 条 user observation）+ **8 条旧 digest**（全是过期的 compaction 检查点）+ **4 条**
  疑似仍含凭据的旧 heuristic 线索笔记。备份：
  `loom-2026-12-26T18-22-42-857Z-pre-extra-quarantine.db`。
- 当前 active：**1096**（note 1069 / observation 27 / digest 0）；累计 archived 1045。
- `deps.remember` 写新 note 时开始传 `activeSessionId`（原恒为 null；1073 notes 全无
  source_session，使 self-echo 过滤对 note 永远无效）。只在 create/supersede 落库；
  merge/noop 旧行不会自动获得 provenance。

### 第四轮 findings（r4-postfix / r4-notes / r4-extract）

- **无新 hint 可验证**：14f9bee 之后到 02:17 没有新的 dsh-loom 注入（89 会话仍 881 注入/49 hint，
  最后 01:34）；改变后的 live 效果尚未被观测。
- 归档后 archived 仍留在 `memory_fts`/`memory_vec`/`sparse_term` 里（1001/2312 约 43.3%），
  通道层先取 top-k 才由 rank 过滤；exact top-k 对 15 个 2 分请求里 11 个仍含 1–5 条 archived。
  这稀释有效候选，建议后续做物理清理/状态过滤。
- notes 1073→1069：99.3% 是 ≤12-06 的旧批；历史评分覆盖仅 262 条（24.4%），
  `heuristic` 线索 304 条（avg .532、537 字、0 hits） vs NULL 旧线索 41 条（p@2 38.3%）→
  不能按“线索：”标题一刀切。**hint 只隐藏 heuristic 线索**（保留 NULL 线索/search）。
- `category=user&score_source=sweep` 62 条在 534 次评分上低质；但只在当前 hint 的 50 个候选里
  模拟，去掉后 15→11 个 2 分、平均 .860→.811 → **本轮不自动过滤这类**，只留报告。
- 语义近重复 ≥.90 有 38 簇/77 行（可去 39 条）；≥.85 78 簇/167 行。去重前需处理 5 条
  有 active part_of 边的 loser；本轮未自动去重。
- `claim_type` 全 fact、confidence 全 .8/.9、directive/pinned 0、hits 12-18 后停更；
  仍是装饰字段/失效使用率。
- 4 条 heuristic 线索仍疑似明文凭据（detectSensitive 漏掉“账号 X/Y”等）→ 已一并 archive；
  原正则尚未补这些形态。

### 当前评价

窄目标达成（清掉最差的类型/旧批/自回声，离线 hint 候选 p@2 19.5→30.0%），**但 note 自身
仍只有 30% 直接相关**；下一步应清索引中的 archived、收紧 gate 对宽泛请求的空返回，并补
1111 条未评 notes 的分层抽样/真 live A/B；不能把“p@2 30%”当成最终质量。
