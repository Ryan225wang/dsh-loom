# 01 需求规格说明书（SRS）

> 版本 v1.1 · 2026-12-02
> 上游：[PLAN](PLAN.md) §2 决策清单 · 下游：[ARCH](02-ARCH.md) / [TEST](05-TEST.md)

---

## 1. 范围

为 DeepSeek Harness 提供跨会话记忆能力的插件（暂定名 `dsh-loom`）。本轮交付 v0.1。

**读者**：验收方（判断做没做到）、实现者（判断做什么）。

---

## 2. 术语

| 术语 | 定义 |
|---|---|
| note | 陈述性记忆单元（`kind=note`），含 category ∈ user/fact/lesson/topic |
| digest | 压缩摘要记忆单元（`kind=digest`），来自 `CompactionResult` |
| 三通道 | dense（向量）+ sparse（倒排）+ exact（全文） |
| L1 / L2 | 常驻注入层 / 检索注入层 |
| 臂 | 评测配置：A 无记忆、B 纯词法、C 三通道 |

---

## 3. 功能需求

| ID | 需求 | 优先级 | 验收要点 |
|---|---|---|---|
| FR-01 | 跨会话记忆：新会话能自动获得上之前的记忆 | P0 | 会话 A 写入，会话 B 首轮可见 |
| FR-02 | 写入：显式工具写入记忆，支持 type/category/keywords/importance | P0 | 写入后立即可检索 |
| FR-03 | 写入幂等：重复内容不产生新记录 | P0 | 同内容写两次，库里 1 条 |
| FR-04 | 更新：可修改既有记忆，**id 不变、边不断** | P0 | update 后 id 相同，边数不变 |
| FR-05a | 版本链：被取代的旧版可查（`includeSuperseded`） | P0 | 能回答"改过几次" |
| FR-05b | 编辑历史：被 update 修改的旧文本可查（`memory_read(withHistory)`） | P1 | 能回答"上一版写的什么" |
| FR-06 | 删除：删除记忆并**级联删除**其全部边与索引 | P0 | 删除后检索不再返回，无悬空边 |
| FR-07 | 检索：自然语言查询返回相关记忆（含 id/标题/摘要/分数） | P0 | 自建集 Recall@5 ≥0.80 |
| FR-08 | 三通道召回与融合 | P0 | 三通道均有命中；RRF 生效 |
| FR-09 | 边扩展：命中项沿 `refines`/`contradicts` 拉邻居 | P0 | 命中旧版时能带回新版；边非空 |
| FR-10 | **边生成**：取代时自动建 `refines`；相似时建 `related` | P0 | 库内有 `refines` 边 |
| FR-11 | 拒答：低相关时不注入任何记忆 | P0 | 拒答集误注入 ≤10% |
| FR-12 | 首轮注入 L1 常驻层 | P0 | 新会话第一条消息前可见 |
| FR-13 | 条件自动注入 L2 | P0 | 强信号注入、弱信号不注入 |
| FR-14 | 预算控制：注入不超配额 | P0 | P95 ≤900 token |
| FR-15 | 动态预算：按上下文压力降级注入 | P1 | 高压时只注 L1 |
| FR-16 | 压缩摘要：压缩后生成 digest 并入库 | P0 | 长会话后 digest 可检索 |
| FR-17 | 压缩后重注入 L1 + 本会话 note，**不注入新 digest** | P0 | 压缩后不失忆，窗口未被抵消 |
| FR-18 | 衰减：按 category 的 τ 降权并过期 | P1 | 过期项不出现在注入中 |
| FR-19 | GC：超限量时按序清理并**先备份** | P1 | 删除有日志与备份 |
| FR-20 | 治理-信任门：非本机记忆库默认不注入 | P0 | 恶意库不生效 |
| FR-21 | 治理-敏感拒写：密钥/证件形态拒写并给出理由 | P0 | 测试用例通过 |
| FR-22 | 治理-作用域隔离：global 与 project 物理分离 | P0 | 项目记忆不进 global |
| FR-23 | 命令：`/memory` 浏览/搜索/忘记/钉住/统计/导入导出 | P1 | 六子命令可用 |
| FR-24 | 可观测：每次注入记录候选、分数、落选原因 | P1 | 可导出 trace |
| FR-25 | 降级：模型不可用时退纯词法且仍可检索正文 | P0 | 关闭向量后 Recall 不明显崩塌 |

---

## 4. 非功能需求

| ID | 需求 | 指标 |
|---|---|---|
| NFR-01 | 检索延迟 | 端到端增量 P95 ≤50 ms |
| NFR-02 | 注入体积 | P95 ≤900 token |
| NFR-03 | 显存/内存 | 常驻 ≤2 GB（含 2.27 GB fp32 权重映射，M0 实测 RSS≈1.5 GB） |
| NFR-04 | 冷启动 | 懒加载，首轮不阻塞（>200 ms 即放弃本轮注入） |
| NFR-05 | 可靠性 | 任一子系统异常**不阻塞对话**（fail-open） |
| NFR-06 | 数据安全 | 敏感内容不落库；路径 600 权限 |
| NFR-07 | 可维护 | 单模块 ≤500 行；schema 有迁移脚本 |
| NFR-08 | 可移植 | Windows 11 + Node ≥22 可运行；无 Python 依赖 |
| NFR-09 | 可复现 | 评测可一键重跑，结果落盘 |
| NFR-10 | 体积 | 插件包（不含模型）≤5 MB；模型单独下载 |

---

## 5. 验收标准（六项硬线）

| # | 指标 | 阈值 | 判分方式 |
|---|---|---:|---|
| A1 | 自建集 Recall@5（总体） | ≥0.80 | `eval/run.ts` |
| A2 | 精确符号类 Recall@5 | ≥0.95 | 20 条子集 |
| A3 | 拒答集误注入率 | ≤10% | 50 条子集 |
| A4 | 注入 token P95 | ≤900 | trace 统计 |
| A5 | 检索延迟增量 P95 | ≤50 ms | trace 统计 |
| A6 | **C 臂相对 B 臂，语义类提升** | ≥15 点 | 三臂对照 |

> A6 不达标 → 结论是"向量不值得"，应在 v0.2 砍掉 GPU 依赖，而非继续调参。

---

## 6. 追溯矩阵

| 需求 | 设计模块 | 测试用例 |
|---|---|---|
| FR-01/12 | `surface/hooks` `assemble/render` | T-101, T-102 |
| FR-02/03 | `lifecycle/write` `store/repo` | T-201, T-202 |
| FR-04/05a/05b | `lifecycle/write` `store/repo` | T-203, T-204, T-203b |
| FR-06 | `store/repo` | T-205, T-206 |
| FR-07/08 | `retrieve/*` | T-301, T-302 |
| FR-09/10 | `retrieve/expand` `lifecycle/dedupe` | T-303, T-207 |
| FR-11 | `retrieve/rank` | T-304 |
| FR-13/15 | `assemble/budget` | T-401, T-402 |
| FR-14 | `assemble/budget` | T-403 |
| FR-16/17 | `lifecycle/digest` | T-501, T-502 |
| FR-18/19 | `lifecycle/decay` `store/gc` | T-503, T-504 |
| FR-20 | `governance/trust` | T-601 |
| FR-21 | `governance/redact` | T-602 |
| FR-22 | `store/db` | T-603 |
| FR-23/24 | `surface/commands` `governance/audit` | T-701, T-702 |
| FR-25 | `embed/fallback` | T-801 |

---

## 7. 假设与依赖

| # | 假设 | 不成立时 |
|---|---|---|
| A-1 | DSH 的 `CompactionResult.summary` 可读 | digest 退化为"仅存区间与 token 数，无文本" |
| A-2 | `pre-step` 可替换进入本步的消息 | 改用 system prompt 注入（牺牲缓存） |
| A-3 | 本机可访问 hf-mirror / ModelScope | 预置模型分发 |
| A-4 | GPU 可用 | 纯词法降级（FR-25） |
| A-5 | SQLite 支持 `loadExtension` | 换 `better-sqlite3` |