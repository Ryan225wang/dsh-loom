# 真实环境回归 + sparse 关闭（2026-12-06 晚）

## 一、sparse 通道：关掉了，并且测过

### 插件真实路径消融（conv-26，152 道非对抗题）

| 臂 | recall@5 | 官方 F1 |
|---|---:|---:|
| 开 sparse | 42.8% | 0.0777 |
| **关 sparse** | **42.8%** | 0.0706 |

- recall **完全相同**
- F1 差 0.71pp，n=152 的噪声地板约 6pp → **测不出差异**

> 注意：不能用 `write-ab.mjs` 测 sparse。它只做稠密余弦，压根不调稀疏通道——
> 拿它跑会得到"假 Δ=0"（和当年 `ENTITY=1` 开关失效同一个坑）。
> 本次用的是 `ab-sparse-full.mjs`（插件 `agent/pre-step` 真实路径 + reader + 官方 F1）。

**结论**：默认关闭（`K.SPARSE_CHANNEL=false`），`LOOM_SPARSE=1` 可临时开。
表与代码先保留（省 6.5MB 的空间收益等确认后再删）。

## 二、真实环境跑了四类动作

| 动作 | 结果 |
|---|---|
| `memory_threads` | ✅ 正常，走"复用库内向量"的新路径 |
| `memory_projects` | ✅ 正常，重建的 `part_of` 边生效（openGauss部署 / 4 条线索） |
| `memory_search` | ✅ 正常，返回相关条目 |
| 写→读→改→删 | ✅ 四个动作全通；`memory_history` 写入 1 条；软删除 `status=deleted` |

## 三、抓到两个真 bug

### BUG-1（严重）：对话原文的来源写错了，导致 L0 与抽取长期缺料

**现象**：今天（12-06）**一个会话文件都没写**，`doc=2 / chunk=9` 停滞，
而 `session_cursor` 里当前会话的 `last_l0_n` 还停在 5（12-04 的值）。

**根因**：`st.transcript` 靠 `agent/pre-step` 的 `payload.messages` 累积。
但按宿主契约，`messages` 只是"**进入这一步的消息**"（多数时候就是最新那条 user 消息），
**助手回复永远拿不到** → transcript 一直停在 1~2 条 →
`turns.length - last_l0_n >= 4` 永远不成立 → L0 不落盘，`captureDelta` 也没料可抽。

**修复**：改由 `session/event` 的 `user/message` / `assistant/message` 累积
（这是宿主自己记录的权威对话流），并跳过 `source.kind === 'dsh-loom:memory'` 的注入消息，
避免自我强化。pre-step 里保留一次 `rememberTranscript` 作为兜底。

**验证**（`scripts/verify-l0-from-events.mjs`，模拟"每步只给最新 user 消息"的真实宿主）：

```
修复后：doc=1 · chunk=11 · cursor.last_l0_n=16     ✓
```

### BUG-2（中等）：`lessonCache` 从未声明，语义教训匹配一直抛错

之前调 `minCos` 阈值完全没效果，追下去发现 `lessonCache is not defined`，
异常被外层 `catch {}` 吞掉 → 教训实际一直走"词法兜底"，于是任何问题都能匹配（100%）。

修完 + 阈值标定 0.53 后：**域内 75% / 域外 0%**（原 100% / 40%）。

## 四、还要注意的一点

插件重装（remove + install）之后，**已存在的会话可能不再触发 `agent/pre-step`**
（实测：重装后探针文件始终没生成、注入记录停在重装前的时刻）。
所以重装插件后**要开新会话**才能完全生效——这解释了历史上几次"改了没反应"。

## 五、遗留

| 项 | 状态 |
|---|---|
| `sparse_term` 表 6.5MB | 已不写新数据？——否，写路径仍在，需确认再删 |
| `memory_history` 历史 | 只能等以后 supersede 自然写入 |
| `derived_from` 边 | 无法重建（需重新声明前提） |
| 重装后老会话不触发钩子 | 宿主行为，只能在文档里写清 |