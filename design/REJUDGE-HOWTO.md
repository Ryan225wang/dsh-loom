# 怎么开读时重判

> 2026-12-05 · 对应代码 `src/lib/retrieve/rejudge.js` + `src/lib/index.js` 的 `rejudgeCandidates`

---

## 一、它做什么

每次检索出候选后，**再调一次模型**，对前 N 条批量问两个问题：

```
n: 这条信息，下一条回复该不该用？（是否与当前问题相关）
s: 这条是否已被后续消息显式改变/取消/完成？（是否已过时）
```

拿到每条的两个概率后调整排序：

```
delta = 0.45 × P(需要) − 0.35 × P(已过时)
base  += delta     ← admit() 用这个判"够不够格"
final += delta     ← mmr() 用这个选最终注入条目
```

一次调用判全部候选（不是每条一次），所以是**一轮多一次调用**，不是每轮每候一次。

---

## 二、开关在哪

**先决条件**：DSH 的 `llm` 服务可用，且你知道一个**便宜快**的 provider + model。

### 方式 1：命令（最可靠，推荐）

```
/memory config set rejudge=true
/memory config set rejudgeProvider=qwen-token-plan-cn
/memory config set rejudgeModel=deepseek-v4.1-flash
/memory config set rejudgeMax=12
```

改完**重启插件**（或重开会话）生效。
写进 `~/.dsh/memory/config.json`，所以是持久化的。
查看当前值：`/memory config`。

> provider 的名字必须是 DSH 里真实存在的路由。不知道叫什么就先 `memory_search` 一次，
> 或问 agent："当前 llm 服务里有哪些 provider"。

### 方式 2：设置页

设置 → 插件 → dsh-loom → 读时重判（`rejudge` 是热更字段，改完即生效）。
**注意**：bundle 安装的插件在部分 DSH 版本上设置页拿不到表单，这时用方式 1。

### 方式 3：直接写文件

```json
// ~/.dsh/memory/config.json
{ "rejudge": true, "rejudgeProvider": "…", "rejudgeModel": "…", "rejudgeMax": 12 }
```

---

## 三、四个参数

| 键 | 默认 | 说明 |
|---|---|---|
| `rejudge` | `false` | 总开关 |
| `rejudgeProvider` | `''` | 留空则回退 `observeProvider` |
| `rejudgeModel` | `''` | 留空则回退 `observeModel` |
| `rejudgeMax` | `12` | 单次判多少条候选（上限 32） |

超时写死在 `K.REJUDGE_TIMEOUT_MS = 4000`；**失败一律静默回落**到原排序，不会让检索挂掉。

---

## 四、成本

| 项 | 值 |
|---|---|
| 调用次数 | **每轮 1 次**（与候选条数无关） |
| 输入 | 问题（≤400 字）+ 12 条候选（每条 ≤300 字）≈ **800~1500 tok** |
| 输出 | 一个 JSON，约 100~200 tok |
| 延迟 | 一次模型往返；超时就放弃（4s） |

---

## 五、什么时候值得开

| 场景 | 建议 |
|---|---|
| 库里事实多、模型常引用**过时**的旧值 | **开**（`s` 这一路就是干这个的） |
| 多跳/需要拼多条证据 | 可以试，但没数据支持 |
| 以单跳事实问答为主 | 收益小，白花一次调用 |
| 对延迟敏感（交互式补全） | **别开**，一次模型往返就是几百毫秒起 |

---

## 六、怎么验证它到底有没有用（重要）

**默认关闭意味着它至今零数据。** 要判断，只能 A/B：

```
① 关闭状态跑 199 题 × 3 次 → 记非对抗 F1
② 打开状态跑 199 题 × 3 次 → 记非对抗 F1
③ 看差异是否 > 4.5pp（n=199 的噪声地板），否则只能报"未测出差异"
```

用本仓库的装置：

```bash
cd memory/eval/bench/bench
# 关闭（基线）
CONFIGS=SES2 SES_BUDGET=6000 KOUT=5 node --experimental-sqlite write-ab.mjs
CTX_CHARS=24000 MODE=soft node reader.mjs preds.w-SES2.json
python score-official.py preds.w-SES2.reader-*.json
# 打开：把 config.json 里的 rejudge 设 true 后重复上面三步
```

⚠️ `write-ab.mjs` 走的是脚本内的检索实现，**不经过插件的 pre-step**，
所以它有它自己的开关；要测插件真实行为，得用 `scripts/verify-rejudge.mjs` 那种
"真插件 + 假 llm"的方式，或者跑真实会话。

---

## 七、已验证的事实（不是设想）

`scripts/verify-rejudge.mjs`（真插件、假 llm，可控判定）：

```
=== 关闭重判 ===   甲方案 / 乙方案 / 丙方案
=== 打开重判 ===   己方案 / 甲方案 / 乙方案     ← 假判官指定的那条被顶上来
重判调用次数：关闭 0 次，打开 1 次
✓ 关闭时不调模型
✓ 打开后会调模型
✓ 注入内容确实变了
✓ 模型失败时注入仍然正常（降级到原排序）
```

**没有验证过的**：它在真实语料上是否提高答题准确率——这需要上面第六节那个 A/B。