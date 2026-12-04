# 材料索引（2026-12-04 整理）

> 77 份文档 · 按"该读 / 可忽略"分类 · 避免重复阅读

---

## 一、最先读的三份

| 文档 | 作用 |
|---|---|
| **[../FINAL-SUMMARY.md](../FINAL-SUMMARY.md)** | 完整总结报告：成绩 / 有效 / 无效 / 性能基线 / 精简路线 |
| **[../DASHBOARD-DESIGN.html](../DASHBOARD-DESIGN.html)** | 展板：模型全图 + 36 项复盘 + 已证伪清单 + 成本 + 精简路线 |
| **REPORT-TUNING-SUMMARY.md** | 实验台账（含 3b 成本维度：每千 token 得分） |

---

## 二、按主题

### 设计与模型
| 文档 | 内容 |
|---|---|
| `../../design/CURRENT.md` | 方案入口（当前状态） |
| `../../design/MEMORY-MODEL.md` | 四层结构 + 六步写入 |
| `../../design/ARCHITECTURE.md` | 分层与依赖 |
| `../../design/THREAD-MEMORY.md` | 线索设计（认知依据 + 最小形态） |
| `../../design/GAP-ANALYSIS.md` | 离天花板的差距（146 题逐题 + 成熟方案写入侧） |

### 记忆单元
| 文档 | 结论 |
|---|---|
| `REPORT-OBS-FULL.md` | observation 全量 +14.9（有效，已上线） |
| `REPORT-AGG.md` | 跨轮聚合 +6.1（有效，已上线） |
| `REPORT-OBS-RETRO.md` | 98.4% 单轮 → schema 锁死的复盘 |
| `REPORT-ROLLUP.md` / `REPORT-ROLLUP-B.md` | 槽位 rollup 两次失败（0.04× / 净 −4.1） |
| `REPORT-XMERGE.md` | 跨会话相似度合并 −0.5 |
| `REPORT-SLOT.md` / `REPORT-CLUSTER.md` | slot / 聚类结构无效 |

### 边界与预算
| 文档 | 结论 |
|---|---|
| `REPORT-WRITE.md` | 写入方案调优：切块已饱和，会话扩展是新赢家 |
| `REPORT-XSTAGE.md` | 窗口化失败、预算分配、4 会话拐点（后被推翻） |
| **`REPORT-REVERT.md`** | **会话数硬上限 4 是 15 分回退（重要教训）** |

### 检索
| 文档 | 结论 |
|---|---|
| `REPORT-VECTOR.md` | grep vs dense 分工（dense 多跳 4.7×） |
| `REPORT-GREP.md` | 一个文件 + grep 的基线（318 tok 拿 0.39） |
| `REPORT-NOISE.md` | 噪声来自"断"不是"多"；三明治 +7.7 |
| `REPORT-MISS.md` | 40% 都漏，其中 66% 答案不在原文里 |
| `REPORT-ENTITY.md` | 实体消解无增益（覆盖完全相同） |

### 读者（reader）
| 文档 | 结论 |
|---|---|
| **`REPORT-READER-NOISE.md`** | **噪声地板：23% 判定翻转、n=199 最小可分辨 4.5pp** |
| `REPORT-DERIVE.md` | "需要推导" 68 题：18% 格式 / 43% 拒答 / 40% 真错 |
| `REPORT-TERSE.md` | 只给值 −7.4pp（时序 −28.5） |
| `REPORT-BOTHWRONG.md` | 52% 的"都错"是 F1 判错；真短板在多跳/开放域 |

### 评测与成本
| 文档 | 内容 |
|---|---|
| `REPORT-FINAL-EVAL.md` | 双 benchmark 终评（LoCoMo / LME）+ 实用价值判断 |
| `REPORT-LOCOMO-1204.md` | 检索指标复跑（recall@5 0.543） |
| `REPORT-COST.md` | 成本口径：耗时 / token / 上下文 / 每千 token 得分 |
| `lme/REPORT-LME-S.md` | S 档 118 题（28% → 66.1%） |
| `lme/REPORT-KU.md` | 知识更新专题（严格口径 ≈ 官方） |
| `lme/REPORT-WEAK-CATS.md` | 多会话与偏好两项弱项诊断 |

### 复盘与方法论
| 文档 | 内容 |
|---|---|
| `../../design/RETRO-SCORE-MERGE.md` | 评分与归并：都没被真正执行 |
| `../../design/AGGREGATION-CONTEXTUAL.md` | 跨轮聚合与 Contextual Retrieval 调研 |

---

## 三、可以忽略（已被取代或早期草案）

`REPORT-UNION.md` `REPORT-UNION-2.md` `REPORT-PROGRESSIVE-EVAL.md` `REPORT-CUE.md`
`REPORT-FORMAT.md` `REPORT-MULTIHOP.md` `REPORT-FULL-RUN.md` `REPORT-OFFICIAL-SCORE.md`
`REPORT-RESEARCH-ROUND2.md` `REPORT-RETRIEVAL-TUNING.md` `REPORT-READER-E2E.md`
`01-SRS.md` ~ `05-TEST.md`（早期设计草案）`REVIEW-2.md` `REVIEW-2026-12-02.md`
`PLAN.md` `IMPROVEMENT-PLAN.md` `METHODOLOGY.md`

> 这些文档的结论已被后面的实验覆盖；保留只为追溯。

---

## 四、数据与脚本

| 位置 | 内容 |
|---|---|
| `data/locomo10.json` | LoCoMo 原始数据（10 会话 / 1986 题） |
| `lme/s.json`（gitignored, 265MB） | LongMemEval 全量 |
| `lme/s-subset.json` | S 档 118 题分层抽样 |
| `runs/*.json` | 每次运行的耗时 / token / 上下文计量 |
| `../../scripts/` | 所有实验脚本（见 FINAL-SUMMARY §7） |