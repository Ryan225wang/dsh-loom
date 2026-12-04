# 评测成本统计：耗时 + token + 上下文

> 2026-12-04 · 起因：所有历史结论只报分数、不报成本与上下文用量。
> 现在三个维度都有了：**效果 / 耗时 / token / 上下文**。

---

## 1. 计量模块

`eval/bench/bench/usage.mjs`

```js
const run = startRun('reader-soft', { file, n })
run.record(usage, { model, ms })   // token：每次 chat/completions
run.context(ctxChars, promptChars) // 上下文：这次注入有多长
run.tick()                          // 按题推进
await run.finish({ n })             // 落盘 runs/<ts>-<name>.json
```

新增字段：`avgContextChars / avgContextTokens / maxContextChars / avgPromptChars`
（token 估算按 3.5 字符/token，中英混排经验值）。

**另一个零成本工具**：`measure-context.mjs` —— 只量 `context_texts`，不调模型，
可以给任何一组历史预测文件补算上下文成本。

---

## 2. 各臂的上下文成本（实测，不花 token）

| 臂 | n | 平均上下文 | 峰值 | 总量 |
|---|---:|---:|---:|---:|
| grep k=5 | 1986 | **290 tok** | 472 | 0.58M |
| observation（conv-26） | 197 | **376 tok** | 530 | 0.07M |
| 对话轮基线 | 197 | 452 tok | 744 | 0.09M |
| 双单元 3块+5事实 | 1986 | 1,495 tok | 1,741 | 2.97M |
| **会话扩展（SES2）** | 1986 | **4,080 tok** | 5,487 | **8.10M** |
| full-context | 1986 | ~24,576 tok | — | ~48.8M |

**会话扩展的上下文是 observation 的 10.8 倍、grep 的 14 倍。**

---

## 3. 效果 / 成本对照（这才是决策依据）

| 臂 | 非对抗 F1 | 平均上下文 | **每千 token 得分** |
|---|---:|---:|---:|
| grep k=5 | 0.3929 | 290 | **1.35** |
| observation | 0.4488 | 376 | 1.19 |
| 双单元 | 0.4959 | 1,495 | 0.33 |
| 会话扩展 | **0.5680** | 4,080 | 0.14 |
| full-context | 0.6074 | ~24,576 | 0.025 |

**两种读法都成立，但回答的是不同问题：**

- 要**绝对最高分** → 会话扩展（0.5680），代价是上下文 ×10.8
- 要**每 token 性价比** → grep k=5（1.35/千 token），但只能拿 0.39

这条账以前算不出来，因为没量上下文。

---

## 4. 一次完整评测的账单

| 阶段 | 耗时 | token |
|---|---:|---:|
| LoCoMo 检索（两臂 1986 题） | 848s | 0（成本在 embedding） |
| reader（197 题） | **17s** | **113,614**（每题 577） |
| reader（推算 1986 题） | ~3 min | ~115 万 |
| judge（8 题冒烟） | 13.1s | 15,463（每题 215） |
| judge（197 题 5 票，推算） | ~2 min | ~21 万 |
| **一次全量评测合计** | **~20 min** | **~135 万 tokens** |

---

## 5. 立刻可用的判断标准

有了这三个维度，"要不要跑一次全量"终于能算：

```
一次全量 ≈ 20 分钟 / 135 万 tokens
→ 预期提升 < 1pp 的改动，不值得跑全量，先在小样本上验
→ 预期提升大但上下文翻倍的改动，要同时报告"每千 token 得分"
```

**今天好几个 0/负结果（上下文前缀 −20.6、加大预算 −19.5）当初如果先算成本，
有一部分根本不会去测。**

---

## 6. 历史账单补不回来

今天之前的所有报告都没记 token 与上下文，只能给部分耗时：

| 实验 | 耗时 | token | 上下文 |
|---|---:|---|---|
| observation 全量抽取（272 会话） | ~2h | 未记录 | — |
| 线索抽取（13 会话 → 358 条） | ~25 min | 未记录 | — |
| 跨轮聚合抽取 | ~5 min | 未记录 | — |

---

## 7. 复现

```bash
cd memory/eval/bench/bench
# 上下文成本（零成本，不调模型）
node measure-context.mjs preds.obs-subset.json preds.w-SES2.json
# 完整计量（时间+token+上下文）
CTX_CHARS=1500 MODE=soft TAG=cost node reader.mjs preds.obs-subset.json
ls runs/
```