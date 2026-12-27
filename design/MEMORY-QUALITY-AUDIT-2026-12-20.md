# 记忆质量专项评审（2026-12-20 22:30 快照）

只读评审：SQL 统计 + 随机抽样 + 3 条 `memory_search` 实调。没有改代码/数据。

## 0. 结论（一句话）

**结构健康了（偏好误判清掉、digest 脱敏、精确同名重复 0），但内容质量的最大短板已变成
observation 层：85.5% 是 assistant 自述、80% 纯英文；另有 399 条 note score=NULL、
4 条旧 digest 8KB、24 条新 chunk 没摘要、以及检索 top1 偶发跑偏。**

## 1. 体量与分布（active 2230）

| 维度 | 数字 |
|---|---|
| 总行 | 2274（active 2230 · superseded 41 · deleted 3） |
| kind | note 1197 · observation 1027 · digest 6 |
| category | fact 1701 · lesson 295 · topic 164 · user 64 · null 6 |
| 平均长度 | note 284 · observation 280 · digest 5869（max 8192） |
| score | NULL **399**（全是 note：fact 305 / topic 94，18% active）；0.3–0.5:175 · 0.6:1048 · 0.7–0.9:593 · 1.0:14 |
| hits>0 | 254 / 2230（11.4%）；max 13 |
| directive=1 | **0**（清理后偏好块为空）；pinned 0 |
| evidence_dia | observation 1027/1027 都有；note/digest 本来没有（按设计） |
| keywords_explicit 空 | observation 1027/1027、note 729/1197（显式关键词大多没有） |
| 边 | part_of 344 · related 486 · supersedes 13 · contradicts 0 |
| 文档/chunk | doc 95 · chunk 717 · **summary 空 24**（全部来自 `sessions/2026-12-20-session-.md`） |

同 category+title 的精确重复：0 组（Dream 清过 13 组后没再出现）。

## 2. 随机抽查

- **12 条随机 active observation：12 条都是 assistant 为主语**（"The assistant ..."/"助手..."）。
  例：「assistant proposed D2 next steps」「The assistant began by reading docs」「assistant found ...」。
  其中约一半是过程/计划/一次性的动作（"began by reading"、"proposed next steps"），
  只有少数是值得留的技术结论（sparse_vecs 的 shape、x-auth-jwt 5 分钟 token）。
  → **observation 目前基本是"助手的施工日志"，不是用户画像/可复用知识。**
- speaker 分布：assistant 878（85.5%）· user 130 · user-alias 16 · 其他 3。
- 语言：observation 纯中文仅 **25**；纯英文 **821**；中英混合 181 →
  **97.6% 含英文、80% 纯英文**。对中文用户/中文查询天然不利，也让自动去重失效。
  （12-20 的 prompt 已加"按说话者语言写"，只影响新条目。）
- 8 条随机 note：大多质量不错（教训/约定具体、有引用路径）；但 `线索：` 类长文（345 条）和
  `项目：`（107 条）中不少 **score=NULL**，属"手写台账"靠内容而非分值。
- 5 条随机 topic：是"项目→线索"的目录卡（"包含 N 条线索"），可用但信息很少；
  其中多条 score=NULL。
- 未发现 `[object Object]` 之类的占位垃圾（"placeholder" 命中的 27 条都是正文正常讨论 undefined/NaN）。

## 3. 检索实调（memory_search，无 embedding）

| 查询 | top1 | 评价 |
|---|---|---|
| `dsh-loom engines 0.3.0-rc.4 兼容` | 命中的 `20261218T1442-a1b6bcac`（复活笔记） | ✅ 对；第 2 条泛相关，第 3 条 assistant 法律检索（无关） |
| `Home Assistant 本地模型 Strata 切换` | 命中的 `20261219T1334-b14962f9` | ✅ 对；**第 2 条是同一件事的 observation 重复**；第 3 条无关 |
| `UPS 断电 自动关机` | **`20261204T1421-ca7ba5a1`（dsh-im provider，完全不含任一查询词）** | ❌ **top1 跑偏**；真正的 UPS digest 排第 2 |
| `UPS 自动关机 脚本`（同一意图换词） | UPS digest | ✅ 对 |

→ 词法检索对措辞敏感（少一个字"脚本" top1 就变）；top1 偶尔是**完全不含查询词**的条目
（可能来自 FTS trigram/图扩展），值得单独查 `buildQuery/retrieve`。
→ top2 常是 note 的 observation 复述：**语义重复会占掉结果位。**

## 4. 其他质量问题

1. **偏好块为空**：清理 6 条误标后 `directive=1` 全库 0；64 条 `category='user'` 的旧条目
   都是 directive=0（很多其实是"用户偏好：…"备注）。如果想保留真正的偏好常驻，需要显式标
   `directive=true`（或人工审核 64 条）。
2. **旧 digest**：6 条中 2 条已清洗（1223 字），其余 4 条 12-03～12-06 仍 **8192 字**。
3. **chunk 摘要回退**：12-20 会话新增 24 个 chunk，summary 空；`summarizePendingSections` 只在
   captureDelta 时跑，今天没有 capture 触发，所以又积回来了。
4. **旧凭据残留**：除已清的两条 digest 外，旧数据仍有 memory.text 3 / keywords_derived 1 /
   chunk.title 2 / chunk.summary 1 / entity.name 1 命中那个明文密码，session 原文也有。
5. **提示可操作性下降**：本轮 `【记忆】` 只显示「有 2 条可能相关（未展开） —— 需要时用 memory_search 查询」——
   没有标题/id。原因：on_demand hint 的标题只从 `l2` 取，**只命中 blocks 时 l2 为空 → 名字为空**。
   建议 hint 也从 blocks 取 `path + 行号` 或把块对应的标题补上。

## 5. 建议优先级

- **P0（安全）**：全库清理旧明文凭据（含 chunk/entity/keyword/旧 memory；session 原文要单独决定）。
- **P1（内容）**：
  - observation：给 assistant 自述降权/归档，或调整 channel 只用 user 发言；批量重刷 12-20 后的
    prompt 只对新数据生效，旧 878 条仍在。
  - 清 24 条空 summary（再跑一次 summarize 即可）+ 4 条旧 digest。
  - 解 399 条 note 的 score=NULL（回填 heuristicScore 或标记为 thread/project 不参与评分）。
- **P2（检索）**：查 "UPS 断电 自动关机" → top1 无关的 FTS 路径；以及 hint 没标题。
- 已知未动：语义重复、重启游标、on_demand 后 hits 不再计（评估 hits 不能当使用率）。
