# 注入问题排查（来自你 22:43 那轮测试会话）

## 一、你看到的现象

测试会话 `session-901434e6`（22:43）里：

| # | 用户消息 | 注入 | 大小 |
|---|---|---|---:|
| 1 | 我的记忆插件的记忆模型是什么样的 | 【记忆】+（偏好）+（教训）+【相关原文】 | **8138 字** |
| 2 | `Time sampled while preparing turn 1...` | 只有（偏好） | 378 字 |
| 3 | 你对这轮注入记忆的评价 | 同上结构 | 4443 字 |
| 4 | `Time sampled while preparing turn 2...` | 只有（偏好） | 378 字 |

## 二、根因：宿主注入的「伪用户消息」被当成了对话

DSH 会把几类内容以 **user 角色**插入会话，它们有各自的 `source.kind`：

| source.kind | 内容 | 举例 |
|---|---|---|
| `user` | 真实用户消息 | ✅ 只有 2 条 |
| `runtime-context` | 会话环境说明 | `<system-reminder> Current working directory...` |
| `skill-catalog` | 技能清单 | `<system-reminder> A skill is a reusable...` |
| `time-context` | 时间采样 | `Time sampled while preparing turn 1, step 1...` |
| `dsh-loom:memory` | 我们自己的注入 | `【记忆】...` |

我们的 transcript 采集**只排除了最后一种**，于是前三类被当作用户发言：

1. 写进 L0 原文层 → 出现了大量 `## Time sampled while preparing...` 这种垃圾段（原文层 1440 块里有相当比例是它）
2. 检索命中它们 → 你看到的 8138 字注入里，【相关原文】命中的正是
   `sessions/2026-12-03-session--12.md L547-547`，内容就是一行 `## Time sampled...`
3. **每步 message 都变** → 「同轮只注入一次」的缓存键每步都不同 → 每步都重新检索、重新注入（就是你看到 #1/#2/#3/#4 四次注入的原因）

## 三、已修（含数据清理）

| 修复 | 做法 | 效果 |
|---|---|---|
| 只认真实对话 | 白名单：user 只认 `source.kind='user'`、assistant 只认 `'model'`；另加文本前缀兜底 | 伪消息不再进 transcript |
| 缓存键修正 | 轮内缓存取「最后一条**真实**用户消息」 | 同一轮只注入一次（已实测 3 步 → 1 次） |
| 原文层重建 | `--reset` 清掉 106 份文档 / 1441 块后按过滤重写 | **1440 → 667 块**，垃圾标题 0 条 |
| 观察清理 | 软删 2 条从时间戳抽出来的观察 | |

## 四、顺带修的三处注入质量问题

### ① 偏好无条件常驻（373 字/轮）

问「记忆模型是什么」时，注入的 3 条偏好是「华为云资料分两套」「doc.hcs 的 JSON 坑」「三通道验证（英文半句残留）」——全无关。

修：按「偏好正文 vs 当前问题」的余弦过滤，低于 `PREF_MIN_COS=0.45` 不注入。
效果：该问题的注入从 8138 → **7757 字**，偏好块消失。

### ② 原文块会把「当前会话」注入回来

修：`loadBlocks()` 排除 `doc.session_id === 当前会话`。

### ③ 教训块门槛太松

已加「必须与问题有词面交集」。但实测发现：`Docker Hub 直连被墙`、`删除 Xiaomi Home 集成` 这两个**不是教训**——
它们是 **l2 事实层**的高权重笔记（`importance` 高），被排序排进了前几名。

## 五、仍然存在的真问题（没修）

**l2 事实层的精度不够。** 问「记忆插件的记忆模型」，返回的前几条是：

```
· 项目：记忆插件设计        ← 相关
· Docker Hub 直连被墙        ← 无关（importance 高）
· 删除 Xiaomi Home 集成      ← 无关（importance 高）
```

原因：`rank()` 的分数里 `importance` 占比大，而这几条笔记的 importance 是 0.9。
这是**排序权重**问题，不是接线问题——要么降低 importance 权重、要么加一个"语义相关性下限"。

我没有直接改，因为这会牵动 LoCoMo 的分数（现在 0.3846），需要一次对照实验才能定。要我做吗？

## 六、验证方式

```bash
node scripts/inspect-session-injections.mjs <session-id>   # 看某会话的注入明细
node scripts/verify-per-turn-injection.mjs                 # 同轮只注入一次
node scripts/repro-injection.mjs                           # 用真实问题复现注入
```