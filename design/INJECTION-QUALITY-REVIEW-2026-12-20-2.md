# 注入记忆质量复评（2026-12-20 16:00，embedding + 相关性闸门上线后）

只读评审，未改代码/数据。

## 结论

**闸门有效果**（上线后 4 条用户消息，3 条不再出现 hint；当前 1 次只给 2 条），
**但仍有一个明显的质量漏洞：本轮 hint 的第 2 条是「本次会话自己的内容」**。

当前 `【记忆】`：
1. `记忆注入硬上限 2 块 / 900 字符（实测 K=5→8 反而降分）` — **弱相关/可参考**（是注入量参数，不是评审答案）
2. `<goal_round> Objective: "按 2026-12-20 记忆质量审计修复…"（sessions/2026-12-20-session-.md L634-679）` — **不相关，而且是本次会话自身文本** ❌

→ 2 条里 1 条不相关、1 条仅主题相关。

## A. 闸门上线后的实际注入（从会话持久化解出）

当前会话持久化：17,322 个 zstd frame / 32,428 events / 206 用户消息。
on_demand hint 共 9 次：修复前 7 次，闸门后 2 次（含本轮）。

闸门部署（约 15:53）后的 4 个用户请求：

| seq | 用户请求 | loom 注入 |
|---|---|---|
| 32245 | 本地模型可以做embedding吗 | **无 dsh-loom injection** |
| 32280 | 重新打卡会影响qwen4吗 | **无** |
| 32309 | 打开embedding 模型，用cpu，同时开启插件相关配置 | **无** |
| 32416 | 再对注入记忆质量进行一下评审 | 2 条（上表） |

- 之前（闸门上线前）7 次 hint、10 条有标题候选：0 条直接相关（见上一份报告）。
- 现在 3/4 个宽泛请求完全不提示；本轮从闸门前的 5 条降到 2 条。
- 但当前这 2 条里有 1 条是 **self-injection**，不是外部记忆。

> 说明：前 3 条「无注入」是 loom 没有产生注入消息；可能来自 gate `keep=[]` 或无候选。
> 从本轮仍有 2 条看，至少闸门在跑；没有日志直接证明那 3 次是 gate 清空还是无候选。

## B. 新发现的真 bug：session 文件名把 `session-` 前缀截掉了 → 不同会话共用一天一个文件

`src/lib/lifecycle/segment.js`：
```js
const sid = String(opts.sessionId ?? 'unknown').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8) || 'unknown'
const rel = fileIndex === 1 ? `sessions/${d}-${sid}.md` : ...
```
当前 DSH 的 session id 形如 `session-41271f77-…`。前 8 个字符永远是 **`session-`**，
于是同一天所有 session 都写进 `sessions/YYYY-MM-DD-session-.md`。

证据（live DB）：
- `sessions/2026-12-20-session-.md` 的 `doc.session_id` 是 `session-71ee2cf0…`（另一个会话）
- 当前会话 `session-41271f77…` 的 12-20 对话也在同一个文件里（里面能读到本次会话的
  `INJECTION-QUALITY-ROUNDS` 文本、`<goal_round>`、system reminder 等内容）
- 以 `-session-` 命名的 doc 共 **52 个**（含 `-2`…分卷；仅无分卷的 16 个 / 14 个不同 session_id）；
  12-20 那个文件里有 37 个 chunk
- 本轮 hint 的 block 指向该文件 L634-679，内容正是本会话的 goal_round/系统 reminder

**后果**：
1. `loadBlocks(chunkHits, activeSessionId)` 只按 `doc.session_id === activeSessionId` 排除
   “本会话自己”。共享文件的 session_id 是第一个写入者的（12-20 是 71ee），
   所以 41271 的当前会话 block **排不掉** → 我们看到了 self-injection。
2. 同一天多个会话的 L0 混在一个 doc 里，`session_id` 字段不能代表内容归属；
   会话扩展/按会话隔离都失真。
3. 自己的上下文（含 goal_round/system reminder/上一轮自己的推理）被当“记忆”注入，
   会形成回音室（self-feedback）。

**修法（建议）**：
- `sid` 生成先去掉 `session-`：`sessionId.replace(/^session-/, '')` 再取 8 位；
  或直接取 uuid 8 位 + 足够区分度（可加长度/哈希）。
- 处理历史：已有 `*-session-.md`（16 个）不能简单按 doc.session_id 归属；
  至少把 `doc.session_id` 标记为不可靠/清空，并让“本会话 block 排除”对这些共享文件
  退化到安全策略（如：排除今日 session 文件，或按 content 来源无法确认就不注入）。
- 回归测试：用两个 `session-<uuid>` id 做两轮 `writeSessionLayer`，断言生成两个不同的 relPath，
  且第二个 session 的 blocks 不会进第一个的 `picked`。

## C. 闸门本身的表现与不足

- 已把 5 条坏候选压到 2 条，并在 3 个宽泛请求上完全无 hint —— 方向有效。
- 但 **本地 qwen 把 `<goal_round> Objective…` block 判了 keep**：
  它看到“注入记忆质量/审计修复”这些词，就认为和当前“评审注入记忆质量”相关。
  → 闸门 prompt 还需要明确：
  - 候选若为 system reminder / goal_round / 当前会话日志 / 上一轮自身的回复 → 一律不保留；
  - 或者把 block 的 `path` + 行号交给审核模型，明确“这是本会话文件”。
- 本轮可见：闸门后 hint 最多 2 条，且目前只有 1 条边缘相关；比上线前的 0/10 好，但还不算好。

## D. embedding 开启后的观察

- `embed_state` ok 2231 / pending 0；`memory_vec` 2274 行；CPU 回填完成。
- `memory_search` 当前查询 `再对注入记忆质量进行一下评审` top5：
  旧 digest、注入上限 note、记忆模型调优线索、LoCoMo 调优结论、HA 密码不入库 note ——
  语义上比纯词法时更贴“记忆质量”主题，但仍是宽泛候选，不能直接回答“评审”请求。
- 向量解决的是“语义召回”，不能解决“是否该注入”；后者仍靠 gate。下一步可评估
  embedding 对 top1 的准确率是否真的提升（目前只做了 smoke）。

## E. 建议优先级

1. **P0**：修 `session-` 文件名截断 → 恢复按 session 隔离；历史共享 doc 加安全处理。
2. **P1**：gate prompt 增加“system reminder/goal_round/当前会话日志一律拒”；
   block 给 gate 带 path/行号元数据。
3. **P2**：评估 embedding 后 top1/top5 的实际相关性提升；gate 的误杀/漏杀统计。
