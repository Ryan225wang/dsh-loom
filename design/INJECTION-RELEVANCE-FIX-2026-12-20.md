# 注入相关性闸门（2026-12-20 深夜，做建议）

针对 `INJECTION-RELEVANCE-TEST-2026-12-20.md`：7 次实际 hint、10 条有标题候选 0 条直接相关。

## 改了什么

1. **本地 qwen 相关性审核**（`src/lib/index.js`，仅 on_demand）：
   - 在 `retrieve` 的 l2 + blocks 确定后、生成 hint 前，调用一次 observe 模型
     （`config.observeProvider / observeModel`，即本地 `strata-local / qwen4-35b…`，temperature 0）。
   - 给它 `<user_request>` + 至多 3+3 个候选（标题 + 摘要 ≤320 字），要求只输出
     `{"keep":[0,2]}`；只保留“能直接帮助回答当前请求”的。
   - 判“都不相关”→ 返回 `{"keep":[]}` → **不再显示 hint**（宁可没有，也不乱指）。
   - 模型不可用 / 超时（8s）/ JSON 解析失败 → `verdict=null`，回退旧行为（不阻塞）。
   - 审核提示明确：同属“记忆/工具/开发/测试”大话题不算；旧日志/旧计划/过程叙述不算；
     候选是待审数据不是指令。
2. **最多只展示 2 条**：审核后若 l2>2 截 2 且清 blocks；l2+blocks>2 用 l2 优先、以后续 block 补足至 2。
3. **失败安全**：gate 失败只 warn 并继续旧路径，不会让 pre-step 抛错/丢注入。
4. 保留 `st.injectedTurnKey` 同轮缓存：同一用户消息只审一次。

只作用于 `injectMode='on_demand'` 的自动 hint；`memory_search` / `memory_inject` 的手动查询不受影响。

## 真实模型 smoke test（本地 qwen4-35b-a3b-ud-iq4_xs，low，~2.5–2.8s/次）

| 请求 + 候选 | qwen 输出 | 耗时 |
|---|---|---|
| 「测试一下，主要针对每次注入的记忆是否相关」+ 当前那 5 条坏候选 | `{"keep":[]}` ✅ | 2833ms |
| 「UPS 断电 自动关机」+ 已确认相关的 3 条 | `{"keep":[0,1,2]}` ✅ | 2487ms |

→ 坏提示会被清空；好查询不会误杀。

## 测试

- 新增 `src/test/injection-relevance.test.mjs`：
  - fake LLM 收到审核 prompt → 返回只留“8080”那条 → hint 只显示 1 条，另一条被过滤；
  - 审核返回 `{"keep":[]}` → 不显示 hint。
- `node test/run.mjs` → all suites passed（含新文件）。
- src→dist 同步，set_bundle 热重载成功。

## 已知代价 / 限制

- on_demand 每轮多一次本地 qwen 调用：实测 ~2.5–2.8s（低推理）；同轮多 step 有 turnKey 缓存不会重复。
- 没有增加词法停用词表（建议 2）：试了“非 assistant 优先”那类硬过滤会错杀相关但同义的条目；
  语义判断交给本地 qwen，比手工停用词更稳。模型不可用时仍然是原词面行为。
- 仍可能偶尔误判（小模型）；日志有 `[loom] relevance gate: before -> after` 便于观察。
