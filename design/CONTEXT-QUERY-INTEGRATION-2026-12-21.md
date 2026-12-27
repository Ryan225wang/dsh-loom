# 接入上下文 query 改写 + qwen relevance gate（2026-12-21）

## 改动（`src/lib/index.js`）

1. **buildQuery 只用真实 dialogue**
   - 原先传 `messages` 原始数组（可能混 runtime/time/skill 伪消息）；
   - 现在 `dialogueMsgs = messages.filter(isDialogueMessage)` 再 `buildQuery(dialogueMsgs.map(...))`。
2. **上下文 query 改写 helper**
   - `CONTEXT_QUERY_SYSTEM`：让本地 observe 模型（qwen4-35b, low, temp 0）看
     `<context>`（最近 4 条真实 dialogue，每条 ≤400 字）+ `<current>`，只输出
     `{"query":"..."}` 的 standalone query。
   - `looksLikeContextFollowUp(text)`：`length <= 40` 或含
     `它/她/他/这个/那个/这些/那些/这里/那里/上面/前面/刚才/刚刚/继续/接着/然后/最后/还有/同样/也是`
     才触发——不是每轮都跑。
   - 仅在 `injectMode === 'on_demand'`、`observeProvider/model` 已配、
     `LOOM_CONTEXT_REWRITE !== '0'` 时启用。
   - 8s 超时；模型失败/非法 JSON → null → 保持原 q。
   - 成功则用改写后的 query（`buildQuery([{role:'user',content:rw}])`）替换本次检索 q。
   - **不融合**原 query 结果（实验显示 fusion 会带回原 query 噪声）。
   - 若改写 query 检索 `!admitted || !picked.length` → 用 `qOriginal` 再检索一次，仍不 admitted 就用原结果。
3. **qwen relevance gate 保持并接在改写之后**
   - 闸门用 `q.text`（此时为改写后的 standalone query）审 l2 + blocks；
   - 空 keep → 不显示 hint；最多展示 2 条；8s 超时/失败回退旧行为。
4. 原 query 的 turnKey 同轮缓存不变（同一用户消息只改写+gate 各一次）。

## 测试

- 新增 `src/test/context-query.test.mjs`：
  - fake qwen：改写读取上下文 → `{"query":"Home Assistant 语音模型切换 Strata 本地大模型"}`；
  - gate 收到改写后的检索候选 → keep 0；
  - 验证 `hint` 只包含改写命中那条；且 rewrite prompt 里真的有上一轮用户消息；
  - 设 `LOOM_CONTEXT_REWRITE=0` 后不调改写，旧 query 检索不到目标。
- `node test/run.mjs` → **all suites passed**
- src→dist 同步 + set_bundle 热重载成功。

## 重要修正 / 预期

上一版实验把 base 设成“只当前消息”，得到 2/6→5/6 的大提升；但生产 pre-step
本来就传最近 2 条 dialogue（上一轮助手 + 当前用户）。补上 base2 后：

| run | target top1 | top5 | MRR |
|---|---:|---:|---:|
| base（只当前） | 2/6 | 3/6 | 0.389 |
| **base2（生产 last2 口径）** | **5/6** | 5/6 | 0.833 |
| ctx（改写） | 5/6 | 6/6 | 0.867 |

- 对生产现状：**top1 无提升、top5 +1 target、MRR +0.034。**
- 按“答案在 top1”语义看 base2 也是 6/6（UPS top1 是等价待办）。
- 所以这次接入的**可验证增益有限**；真实收益要等日志复测。
- 额外成本：follow-up 时 +1 次 qwen（首轮 avg 1.68s；下限 1.3s 上限 2.4s）。
  之后仍要 gate（~2.5s）；同轮多 step 有缓存。
- 已更新 `design/CONTEXT-QUERY-EXPERIMENT-2026-12-21.md` 的修正说明与结果 JSON。
