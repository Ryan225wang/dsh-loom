# 注入质量修复 + 跟进评审（2026-12-21 00:xx）

针对 `INJECTION-QUALITY-REVIEW-2026-12-20-2.md` 的 P0/P1。

## 已改

### P0：session 文件名不再被 `session-` 前缀吃光
- `src/lib/lifecycle/segment.js`：先 `replace(/^session-/, '')` 再取 uuid 前 8 位。
  `session-41271f77…` → `sessions/2026-12-20-41271f77.md`，`session-71ee…` → `…-71ee2cf0.md`。
- 回归：`segment.test.mjs` 第 8 段（两个 session- 前缀的 id 必须不同文件 + 不产生 `-session-.md`）。
- 历史数据：52 个 `*-session-*.md` doc 的 `session_id` 置 NULL（不可归属，备份
  `backups/loom-20261221-pre-session-id-fix.db*`）。脚本 `scripts/fix-shared-session-docs-20261221.mjs`。

### P0 的取舍：不是把 52 个旧共享 doc 全弃掉
- 全排除会丢 **641 / 731 chunks（88%）** 的原文层（都来自这些 legacy session doc）——
  这会让「相关原文」通道基本报废。
- 实际改成只跳**最近 3 天的 legacy shared doc**（可能含当前会话自己的内容；当前 12-18..20
  共 55 chunks = 7.5%）。更老的 12-06 等共享 doc 仍可召回。
- 另加：block 标题 `<goal_round>` / `<system-reminder>` 一律不注入；
  block 的 `path L起-止` 也交给 gate 做参考。
- 结果验证（`memory_inject` 同 query）：
  - 返回 top3 l2（旧 digest / 注入上限 / 线索：记忆模型调优）
  - **有** `【相关原文】sessions/2026-12-06-session-.md`（老的，仍保留）
  - **没有** 12-20 的 `<goal_round>` block，也没有最近 3 天的共享 block。
→ 已知最明显的 self-injection 样例没了，旧召回未全灭。

### P1：gate prompt + block 元数据
- RELEVANCE_GATE_SYSTEM 新增：
  - system reminder / goal_round / 时间环境说明 / 本次会话日志 / 助手上一轮自己的回复推理 → 不保留
  - “评审/测试/改进/继续”这类宽泛请求不能只看主题词
- 给 block 的候选带 `meta: path Lx-y (date)`；gate 输出里能看到来源。
- 测试：`injection-relevance.test.mjs` 新增共享 legacy doc 的 `<goal_round>` block 不进注入。

## 验证

- `node test/run.mjs` → all suites passed（含新 segment + shared block 回归）
- src→dist 同步，set_bundle 热重载成功
- `embed_state` ok 2231；`memory_vec` 2274；embedding 仍开着
- 52 个 legacy prefix doc 的 session_id 已是 NULL

## 继续评审发现的剩余问题

1. **3 天窗口是近似**：超长会话（跨 >3 天）时，更早的 legacy shared doc 可能重新进入
   原文召回，仍可能带出本会话自己更早的普通内容（goal_round/system reminder 已被过滤）。
   彻底解需要把 legacy 共享 doc 按会话拆开，或按会话起始时间判断；当前没做。
2. **session_id=NULL 的 52 个 doc 无法再按会话归属**：任何基于 doc.session_id 的逻辑
   （如自会话排除）对它们都不可靠；只能靠路径+日期窗口。
3. **gate 仍可能误判**：本地小模型可能把“关于注入质量的旧讨论”当相关（旧 12-06 block
   实际被召回也有点这个味道）；对“评审/测试”这类词敏感。
4. embedding 让语义召回更宽，但宽泛请求的 top 仍然很多“同主题”而不是“直接答案”；
   是否该只对特定意图展示 hint，仍需要评估。
5. 本轮没拿到重新加载后的下一条真实用户 turn 的新 hint（当前消息的 hint 是修复前生成的），
   实际线上验证用的是 `memory_inject` 同检索路径；下一轮真实消息可再核。
