# M4 治理与收尾报告（v0.1 完成）

> 日期：2026-12-02 · 范围：治理层、stats 真数据、M2.1 backlog 6 条、全量回归
> 结论：**通过**。19 个套件全绿，三臂对照复跑仍为 **+0.444（PASS）**。

---

## 1. 交付

| 方向 | 内容 |
|---|---|
| 信任门 | `.origin` 三态（trusted / untrusted / foreign）；空库自动认领，非空且来源不明则暂停注入；`/memory trust` 恢复 |
| 敏感拒写 | 私钥 / `sk-` `ghp_` `AKIA` / Bearer / `password=` / 身份证 / 卡号（Luhn）；命中直接拒绝并给出可读理由 |
| 审计 | 写入 / 删除 / 拒绝 / 信任 落 `audit` 表；v1 老库容错 |
| stats | 从"恒为 0"改成真数据：active / digests / superseded / expired / deleted / hits / sizeMB / trust |
| backlog | qa 在 M2 提的 6 条全部修复，每条都有"修复前会红"的证据 |

---

## 2. 6 条 backlog 的修复与判据

| # | 问题 | 修法 | 证据 |
|---|---|---|---|
| 1 | `admit()` 的 θ 实质失效（任何通道 rank-1 都过线） | 改成**相对分离判据**：`top1.base ≥ θ_abs` 且（候选 <4 或 `top1 ≥ 1.25 × median`）；用 `base` 而非 `final`，否则被重要度/新鲜度淹没 | 单通道 1–5 名 top1/median = 1.033 < 1.25 → **拒**；三通道 = 2.71 → 放行 |
| 2 | 稀疏阈值非尺度不变 | 绝对 0.3 → 相对比例 0.3；M4 又补回绝对下限 0.35（见 §3） | 查询权重 1.0 vs 0.1：旧 4 条 vs 0 条，新两侧都是 6 条且集合一致 |
| 3 | 200 条冲突 → 4522 字（预算 1400） | `fitConflicts`：放不下先留汇总行，再按入参顺序补明细 | 200 条冲突 → 1386 字；3000 组 fuzz 最大 `len/cap = 1.000` |
| 4 | 有 L2 候选却退化成 29 字指路行 | 三段"先量再加"，任何一档能放 ≥1 条就用；优先级 L1 正文 > L2 > 冲突 > 指路行 | 旧 29 字 → 新 1385 字且 L1/L2 都在 |
| 5 | `normalizeText` 切断代理对 | 按 code point 截断，宁可少 1 个单元也不切断 | `'a'*8191 + 😀` → 旧末位孤立高代理，新长度 8191 且以 `a` 结尾 |
| 6 | 软删后 `remember` 被判 noop | hash 命中但非 active → **复活**（清 valid_to、补 history），返回 `revived` | 旧 `noop/deleted` → 新 `revived/active`，再写一次回 `noop` |

`fix` 用 `git archive 5ee06df` 跑同一条测试：**修复前 0/6 通过，修复后 6/6 通过**。

---

## 3. 一次真实的回归（值得记下来）

修完 #2 后，三臂对照立刻退化：

| 版本 | C 臂语义类 | C 臂误注入 |
|---|---:|---:|
| M2 验收时 | 1.000 | **1/8** |
| 只换成相对比例判据 | 1.000 | **6/8** |
| 加回绝对下限 0.35 | 1.000 | **1/8** |

原因：**纯相对判据对"均匀弱命中"没有免疫力**——一组彼此接近的噪声分，按最高分归一化后全部 ≥0.3，于是整批放行。绝对阈值挡得住这种，但挡不住尺度缩放。

结论：**两层都要**。这个失败模式只有端到端评测能发现，单元测试全绿也照样发生。

---

## 4. 全量验证

```
cd memory/src && node test/run.mjs
19 suites passed
```

| 里程碑 | 套件 |
|---|---|
| M1 | integration / pipeline / plugin-smoke / search / store |
| M2 | channels / embed / fuse / m2-e2e / vec-repair |
| M3 | decay / digest / m3-e2e / port |
| M4 | gov / m4-e2e / fix-backlog |
| 全程守门 | qa-core / qa-m2 |

三臂对照（BGE-M3 + DirectML，18 记忆 / 24 查询）：

```
B 纯词法   语义 0.556  误注入 1/8  p50 0.4ms
C 三通道   语义 1.000  误注入 1/8  p50 80.9ms
Δ = +0.444 → PASS
```

---

## 5. 仍然没做的（v0.2 候选）

| 项 | 说明 |
|---|---|
| 作用域物理隔离 | `scope` 仍恒为 `'global'`；项目库（`.dsh-memory/`）尚未实现，`/memory trust` 目前只作用于全局库 |
| `injectMaxChars` / `sessionWriteCap` / `gcMaxItems` 三个配置项 | 代码里走常量，配置改了不生效 |
| 注入 token 计量 | `stats.injectedTokens` 恒为 0（应由宿主 tokenMeter 提供） |
| `budget.js` 的 snippet 截断 | 仍按 UTF-16 切，边界可能留孤立代理（只影响渲染，不落库） |
| 轮末自动抽取 | 一直是显式非目标；若要做，需同时加回 candidate 状态与审批门 |

---

## 6. v0.1 一句话总结

**能用的东西已经在了**：跨会话记忆、三通道检索、压缩摘要在零额外 LLM 调用下落库、token 预算注入、可审计与可拒绝、可导入导出。

**不能声称的东西**：它在真实 DSH 会话里的注入还没验过（`synthMessage` 用克隆的最后一条 user 消息构造，字段形状未与运行时对齐）；这是 v0.1 唯一没闭环的验收点。