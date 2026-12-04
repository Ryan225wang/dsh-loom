# 注入验证 + 遗忘有效性

> 日期：2026-12-02 · 两个独立问题：① 注入在真实运行时能不能站住 ② 垃圾记忆会不会被遗忘功能清掉

---

## ① 注入验证

### 做了什么

**先看真实插件怎么做。** 本机 profile 里 `dsh-ops` 的 `registerStepTailProvider` 正好是同类需求（把插件内容作为 user 消息追加进本步），它的实现是权威范式：

```js
const createUserMessage = await loadUserMessage()   // 来自 @deepseek-ai/dsh-llm
messages = entries.map(e => createUserMessage({
  source: { kind: 'dsh-ops:step-tail', contributor, revision, turn, step },
  content: [{ type: 'text', text: `[Plugin context ...; not a user instruction]\n${text}` }],
}))
return { ...decision, messages: [...decision.messages, ...messages] }   // 追加到尾部
```

三条关键事实：
1. 宿主提供 **`createUserMessage({source, content})`** 工厂（`@deepseek-ai/dsh-llm`），由它补 id/role；
2. `source.kind` 用**插件自有命名空间**，而不是伪装成 `{kind:'user'}`；
3. 注入消息**追加到批次尾部**，不是插到最新 user 消息之前。

### 据此改了什么

原来的 `synthMessage` 是"克隆最后一条 user 消息 + `id: undefined`"，属于自己拼一个"看起来像"的对象。已改为：

```js
const make = await hostCreateUserMessage()        // 优先宿主工厂
if (make) return make({ source: { kind: 'dsh-loom:memory' }, content })
return { role: 'user', content, source }          // 测试环境无宿主包时的 fallback
```

并改成**尾部追加**（之前的设计是插在前面，与已发布插件的做法相反）。

### 验证到什么程度

`test/injection.test.mjs`（进套件）锁住了契约：

| 断言 | 结论 |
|---|---|
| 原用户消息原样保留 | ✅ 不改写用户输入 |
| 注入消息 `role==='user'`、`content` 是数组 | ✅ 形状正确 |
| 注入文本以 `【记忆】` 开头 | ✅ |
| `source.kind === 'dsh-loom:memory'` | ✅ 归属明确，不伪装成用户所说 |
| 不含"最近/上次/今天"等相对时间 | ✅ 缓存友好 + 纯函数 |
| 新会话首次注入逐字节一致 | ✅ 确定性 |

### 仍然没做到的

**没有在真实 DSH 会话里跑过一次。** 原因具体：

- 本机只有 Electron 应用（`DeepSeek Harness.exe`），没有独立 `dsh` CLI，无法脚本化起一个会话；
- 启动真实会话会消耗用户账户额度，且需要驱动 GUI，风险高于收益；
- 宿主包 `@deepseek-ai/dsh-llm` 在 `app.asar` 内，测试环境无法 import，所以**宿主工厂那条分支在本地只验证了 fallback 路径**。

诚实结论：**形状与归属 semantics 已对齐已发布插件并有用例锁定，但"真的被宿主接受"这件事仍未证明**。要闭环，只能把插件装进 profile 跑一次真实对话。

---

## ② 垃圾记忆会不会被遗忘功能清掉

### 结论（修改前）

**不会，而且比"不清"更糟：用过的和没用过的同命运。**

实验（`eval/bench/m4/forgetting.mjs`，100 条 noise + 10 条 hot + 2 条 pinned，模拟时间推进）：

```
修改前：一律 3τ
  天       7   14   30   60   90  135  180  270  365
  垃圾   100  100  100  100  100  100  100  100    0
  热      10   10   10   10   10   10   10   10    0
  钉住     2    2    2    2    2    2    2    2    2
```

- 垃圾记忆（hits=0）**在 270 天内一条都不会掉**（fact 的 3τ=270 天）；
- 热记忆（hits=7）在**同一时刻**被清掉——说明 **`hits` 在过期判定里完全没有参与**；
- 唯一活得久的是 pinned，但那是靠 `category='user'` 的长 τ（3τ=1095 天）侥幸，不是靠 `pinned` 字段。

也就是说："遗忘"当时只是一个**按创建时间的定时清理**，与"有没有用"无关。

### 修法

`expireByTau` 拆两条路径（`K.COLD_TAU_FACTOR = 1`）：

| 类别 | 判据 | 回收时间 |
|---|---|---|
| 冷记忆 | `hits = 0 AND pinned = 0` | **1τ** |
| 热 / 钉住 | 其余 | 3τ（原行为） |

### 修后

```
修改后：冷记忆 1τ / 热记忆 3τ
  天       7   14   30   60   90  135  180  270  365
  垃圾   100  100  100  100  100    0    0    0    0
  热      10   10   10   10   10   10   10   10    0
  钉住     2    2    2    2    2    2    2    2    2
```

垃圾的记忆半衰期从 **270 天压到 90 天**，热记忆与钉住完全不受影响。

`coldFactor` 保留为参数：传 `K.THREE_TAU` 可精确复现修改前行为，用于对照与回滚。

### 固化为回归

`test/forgetting.test.mjs`（进套件）锁定 4 条：
1. 冷记忆整 1τ 未过期（严格小于）、超 1τ 过期且写了 `valid_to`
2. 热记忆与钉住在 1τ 后保留、热记忆 3τ 后过期
3. `coldFactor=3` 复现旧行为
4. `sweep`（而不是只有单测直接调 `expireByTau`）会把这套策略跑起来

---

## 验证

```
cd memory/src && node test/run.mjs
21 suites passed
```

新增两个套件：`injection`（注入契约）、`forgetting`（遗忘策略）。

---

## 遗留

| 项 | 说明 |
|---|---|
| 真机会话验证 | 见 ①「仍然没做到的」；这是唯一没闭环的点 |
| GC 与遗忘的分工 | 遗忘管"时间"，GC 管"容量"；容量默认 5000 条 / 20 MB，个人库通常永远不触发，所以噪声只能靠时间维度回收——现在 1τ 已经能兜住 |
| 冷记忆的判定 | 只看 `hits=0`。若某条重要记忆长期未被召回，它也会按 1τ 回收；缓解办法是 `/memory pin` 或调大 `COLD_TAU_FACTOR` |