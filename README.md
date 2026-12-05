# dsh-loom

**DeepSeek Harness 的跨会话记忆插件** —— 记住事实、更新知识、串起过程、提醒你「这条结论的前提已经变了」。

`v1.1.0` · schema v18 · 42 个测试套件全绿 · MIT · [English](README.en.md)

---

## 这是什么

DSH 原生只有**上下文压缩**（compaction）——解决「这一轮塞不塞得下」，不解决「上次那件事后来怎么样了」。

dsh-loom 补的是后者：一个**本地、可追溯、会随事实变化更新**的记忆库。

- 全部数据在本地 `~/.dsh/memory/loom.db`（单文件 SQLite）与 append-only 会话文件，**不联网**
- 每条记忆都能指回原文行号
- 冲突不覆盖、结论不静默失效

---

## 核心能力

| 能力 | 它做什么 | 对应工具 |
|---|---|---|
| **跨会话事实** | 显式记忆 + 会话增量抽取，带价值评分与生命周期 | `memory_remember` / `memory_search` |
| **知识更新** | 冲突不覆盖：旧条 `superseded` + `valid_to`，新条接管，历史可回溯 | 自动（写入时判定） |
| **过程线索** | 把一件事的来龙去脉抽成线索：目标 / 起止 / 3-8 个节点 / 结论 / 待办 | `memory_threads` |
| **项目全景** | 线索按 `part_of` 归到项目下，回答「我有几摊事、各自到哪一步」 | `memory_projects` |
| **推理失效** | 结论 → 前提的 `derived_from` 边；前提被取代时，结论自动标【需复核】 | 自动（注入时提示） |
| **可追溯** | 每条记忆带来源会话与行号；注入的原文段来自 append-only 文件 | `memory_read` / `memory_outline` / `memory_open` |
| **可恢复的回收** | GC 触线先隔离（`archived`），不硬删；随时可查、可恢复 | `/memory archived` · `/memory restore` |

### 它实际怎么用

四个真实场景（内容用的是本项目自身的开发史，不含任何个人信息）：

```
问：实体通道有用吗？
答：负结果——实体锚定通道 −2.7，等上下文下再测仍是 −1.4，覆盖完全相同。

问：实体通道那条结论还成立吗？
答：⚠ 需复核——它依赖的前提「实体在语料里有区分度」已被
    「实体消解实测零增益」取代（2026-12-04）

问：讲一下检索单元是怎么演进的
答：12-02 三通道 + RRF（块为单元）
    12-03 会话扩展：命中块回取整段会话，非对抗 +7.2
    12-04 跨轮聚合：多轮同主题合并，非对抗 +6.1
    12-04 线索 / 项目 / 推理链：点 → 线 → 网

问：我还有哪些事没做完
答：3 个进行中（检索评测优化、跨轮聚合、记忆方案设计），
    1 个卡住（多会话计数 41.4%），另有 11 条线索挂在待办里。
```



> 最后那条不是检索出来的——是**线索（thread）**按时间串起来再合成的。

---

## 部署

### 前置条件

| 项 | 要求 |
|---|---|
| DSH | `>= 0.2.2-rc.1 < 0.2.3-0`（见 `package.json` 的 `dsh.engines`） |
| 系统 | Windows / macOS / Linux（插件用 Node 内置 `node:sqlite`，需要 DSH 自带运行时） |
| 磁盘 | 空白库约 1 MB；每千条记忆约 5 MB |
| 网络 | **不需要**（除非你想下载 embedding 模型） |

硬依赖只有两个：`@deepseek-ai/schemastery`、`sqlite-vec`。
`@huggingface/transformers`、`onnxruntime-node`、`sqlite-vec-windows-x64` 都是 **optional**——
缺任何一个插件仍能启动，只损失对应能力（详见「降级行为」）。

---

### 方式 A：让 agent 自己装（推荐）

把下面这段**原样**交给你的 DSH agent，它会自己完成安装与验证：

```text
请把 dsh-loom 记忆插件装进当前 profile，步骤如下：

1. 确认插件目录存在：<仓库路径>/dist/dsh-loom
   （目录里应有 package.json、cordis.patch.yml、lib/index.js）

2. 用 plugin_manager 工具安装（link 安装，不走 npm）：
   plugin_manager({ "action": "install_bundle", "target": "link:<仓库绝对路径>/dist/dsh-loom" })

3. 如果返回未启用或 changed=false，再执行：
   plugin_manager({ "action": "set_bundle", "target": "dsh-loom", "enabled": true })
   若 set_bundle 报 changed:false，说明没真正重载，改为：
   plugin_manager({ "action": "remove_bundle", "target": "dsh-loom" })
   然后重做第 2 步。

4. 验证安装：
   - plugin_manager({ "action": "list_plugins" }) 里应出现 dsh-loom（entry id: loom-memory）
   - 你的工具列表里应多出 memory_search / memory_remember / memory_threads /
     memory_projects / memory_read / memory_update / memory_forget /
     memory_outline / memory_open 共 9 个工具

5. 冒烟测试（必须真的调用，不要只看工具是否存在）：
   memory_remember({ "category": "fact", "title": "部署冒烟", "text": "dsh-loom 已安装并可写入。" })
   memory_search({ "query": "部署冒烟", "limit": 3 })
   两条都应成功，第二条应能找回刚写的那条。

6. 报告结果：装到了哪个 profile、工具是否齐全、冒烟是否通过、库文件路径
   （默认 ~/.dsh/memory/loom.db）。失败就把原始错误贴出来，不要猜。
```

要点（给 agent 的三条纪律）：

1. **不要用 `set_bundle` 代替重装**——它返回 `changed:false` 时并没有真正重载插件。
2. **必须做冒烟写入 + 检索**，只检查工具清单不算装好。
3. **插件需要重载才生效**：装完后当前会话的工具列表可能还没刷新，重启 DSH 或新开会话。

---

### 方式 B：人在 GUI 里装

1. 打开 DSH → **设置（Settings）** → **插件（Plugins）**
2. 点 **安装 / Install bundle**，选择本地目录：`<仓库路径>/dist/dsh-loom`
   （若界面要求填 spec，填 `link:<仓库绝对路径>/dist/dsh-loom`）
3. 安装后在列表里确认 **dsh-loom** 处于启用状态
4. **重启 DSH**（或用 `Ctrl+R` 重载窗口），让工具列表刷新
5. 在对话里说：「用 memory_remember 记一条测试记忆，再用 memory_search 找它」

> 该插件自带设置页（React 客户端），安装后可在 **设置 → 插件 → dsh-loom** 里改配置。
> 如果设置表单没渲染出来（DSH 早期版本对 bundle 安装的插件有 `form` 缺失的已知问题），
> 用命令 `/memory config` 查看/修改，或直接改 `~/.dsh/profiles/<profile>/` 下的插件配置。

---

### 方式 C：从源码构建后再装

```bash
git clone https://github.com/GH_OWNER/dsh-loom.git
cd dsh-loom

# 安装依赖（注意：绝不要用 --omit=optional，否则向量通道会静默失效）
npm install            # 或 pnpm install

# 源码在 src/，可安装产物在 dist/dsh-loom/
# 若你改了 src/lib/**，同步到 dist：
cp -r src/lib/* dist/dsh-loom/lib/
cp src/lib/core.js dist/dsh-loom/lib/core.js   # 视改动范围而定

# 跑测试（39 个套件）
cd src && node test/run.mjs
```

然后用方式 A 或 B 安装 `dist/dsh-loom`。

---

### 首次运行会发生什么

1. 建目录 `~/.dsh/memory/`
2. 建库 `loom.db`（SQLite，schema v14，自动迁移）
3. 建 `sessions/YYYY-MM-DD-<sid>.md`（append-only 会话原文，**唯一真相**）
4. 若配了 embedding 后端且模型存在 → 建向量索引；否则**自动降级为纯词法检索**

### 可选：启用向量检索（BGE-M3）

```bash
# 把 aapot/bge-m3-onnx 的导出放到这个目录（需 model.onnx + model.onnx.data）
~/.dsh/memory/models/bge-m3/
```

或改配置 `embedModelPath`（指向模型目录），或设环境变量 `LOOM_MODEL_DIR`。
后端用 `embedBackend: 'dml'`（DirectML，Windows GPU）或 `'cpu'`。

---

## 配置

12 个键，默认值如下（在插件设置页或 `/memory config` 查看）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `autoInject` | `true` | 每轮自动注入【记忆】 |
| `injectMaxItems` | `3` | 注入条数上限 |
| `embedBackend` | `cpu` | `off` / `cpu` / `dml`（实测本机 cpu 比 dml 快 2.2 倍） |
| `embedModelPath` | `''` | 模型目录，空则用默认 `~/.dsh/memory/models/bge-m3` |
| `sessionWriteCap` | `20` | 单会话写入上限 |
| `observeOnCompaction` | `false` | 压缩时是否自动抽取 observation |
| `observeProvider` | `''` | 抽取用 provider（**必须显式给，插件不猜路由**） |
| `observeModel` | `''` | 抽取用 model |

**建议组合**

```jsonc
// 只想最省资源：纯词法 + 不自动抽取
{ "embedBackend": "off", "observeOnCompaction": false }

// 想要完整能力：向量 + 压缩时自动抽取
{ "embedBackend": "dml", "observeOnCompaction": true,
  "observeProvider": "<你的 provider>", "observeModel": "<你的 model>" }
```

> `observeProvider` / `observeModel` 留空时，插件**不会**自动抽取——它不猜模型路由。

---

## 使用

### 9 个工具

| 工具 | 何时调用 |
|---|---|
| **`memory_search`** | 用户提到过去的事、上次的决定、既有偏好；需要历史依据时 |
| **`memory_remember`** | 需要长期记住：稳定偏好、事实、决策、踩过的坑 |
| **`memory_threads`** | 「讲一下 XX 的过程 / 当初为什么这么定」——取一件事的完整脉络 |
| **`memory_projects`** | 「我有几摊事 / 各自到哪一步 / 哪些还没做完」 |
| `memory_read` | 看某条记忆的全文、边与历史版本 |
| `memory_update` | 用户纠正了某条已存记忆 |
| `memory_forget` | 用户要求忘记，或记忆已失效 |
| `memory_outline` / `memory_open` | 按行浏览会话原文（`memory_open` 需要 `from`/`to` 行号） |

### 命令

```
/memory                # 概览
/memory stats          # 统计
/memory search <q>     # 检索
/memory capture        # 手动触发一次会话增量抽取
/memory config         # 看/改配置
/memory export|import  # 导出/导入
/memory pin|forget <id>
/memory trust
/memory doctor           # 体检：向量通道是否工作、多少条待编码
/memory archived [n]     # 列出隔离区（GC 回收前的暂存区）
/memory restore <id>     # 恢复一条被隔离的记忆
/memory restore --all    # 恢复全部
/memory help
```

### 典型用法

```text
你：记住：部署前必须先跑 migrate，否则 schema 版本对不上
（agent 调 memory_remember，category=fact）

几天后
你：部署要注意什么
（agent 调 memory_search，命中那条）

你：讲一下上次迁移踩的坑
（agent 调 memory_threads，拿到线索后按时间复述）
```

---

## 评测

> 所有分数都来自本仓库 `eval/bench/` 里的脚本，**同一 reader、同一判分**。
> reader 是客户端网关的 `deepseek-v4.1-flash`，**与公开榜单不可比**（读者档位不同 → 天花板不同）。

### LoCoMo（1986 题，官方 F1 脚本）

| 臂 | F1 | **非对抗 F1** | 上下文/题 |
|---|---:|---:|---:|
| **dsh-loom（会话扩展）** | **0.6104** | **0.5603** | 4,080 tok |
| full-context（天花板） | 0.5800 | 0.6074 | 24,576 tok |
| 双单元 3 块 + 5 事实（旧最好） | 0.5682 | 0.4959 | 1,495 tok |

- **非对抗达到天花板的 92%，上下文只用 17%**
- 总分高于天花板是**拒答策略**带来的，不是能力；对外只引用非对抗那一列

### LongMemEval S 档（118 题，每题目录约 498KB）

| 臂 | overall |
|---|---:|
| **dsh-loom** | **65.25%** |
| full-context | 78.81% |

分题型：abstention **100%** · single-session-assistant **100%** · knowledge-update 82.4% ·
temporal 70.0% · single-user 60.0% · multi-session 41.4% · preference 14.3%

### 真实工程记忆（12 条功能用例）

**12/12**：

| 能力 | 结果 |
|---|---|
| 单条事实（路由器 IP / 公网 IP / 踩坑） | 4/4 |
| 知识更新（DDNS 已上线、旧结论被取代） | 2/2 |
| 过程线索（讲出家庭服务器搭建时间线） | 3/3 |
| 项目全景（我有几摊事） | 2/2 |
| 推理失效（前提变了 → 结论带【需复核】） | 1/1 |

### 判分口径的两个提醒

1. **token-F1 会低估真实水平**：用 LLM 判官复核「两边都答错」的 219 题，
   **52% 其实语义正确**（时序 64%、单跳 62%）。真实水平比 F1 高 5~7pp。
2. **测量有噪声地板**：同一输入 ×3 次有 **23% 判定翻转**；
   n=199 时能分辨的最小差异 ≈ **4.5pp**，n=1986 ≈ 1.5pp。
   所有小样本结论必须 3 次重复并报极差。

### 成本

| 项 | 值 |
|---|---:|
| 一次完整 LoCoMo 评测（1986 题） | ~20 分钟 / **~740 万 tokens** |
| `memory_search` 延迟（p50） | **113 ms** |
| `memory_threads`（热） | **101 ms**（冷启动首次约 45s，已加后台预热） |
| `memory_projects` | **4 ms** |

---

## 数据与隐私

| 项 | 位置 |
|---|---|
| 记忆库 | `~/.dsh/memory/loom.db` |
| 会话原文 | `~/.dsh/memory/sessions/*.md`（append-only） |
| 索引页 | `~/.dsh/memory/MEMORY.md`（派生，可重建） |
| 模型（可选） | `~/.dsh/memory/models/bge-m3/` |

- **全程本地**，不上传任何内容
- 敏感内容在写入前拦截（密钥 / 私钥 / 身份证 / 卡号 Luhn 校验）
- 被 GC 回收的记忆先进**隔离区**（`archived`），正文与 id 都不改；`/memory restore` 可恢复
- GC 每次动作都写审计（`audit(event='gc')`），并先落 JSONL 备份
- 想彻底清空：删除整个 `~/.dsh/memory/` 目录（先 `/memory export` 备份）

---

## 卸载

```
plugin_manager({ "action": "remove_bundle", "target": "dsh-loom" })
```

或 GUI：设置 → 插件 → dsh-loom → 卸载。数据目录不会自动删除。

---

## 降级行为（缺依赖时会怎样）

| 缺失 | 后果 |
|---|---|
| `sqlite-vec` 或 native 扩展 | 向量通道关闭，**自动退回词法检索**；功能可用，召回下降 |
| `@huggingface/transformers` / `onnxruntime-node` | 无法本地算 embedding，同上 |
| BGE-M3 模型文件 | 同上（启动时会说明） |
| 抽取用 provider/model 未配 | 自动抽取关闭，只保留显式 `memory_remember` |

**已知坑**：用 `npm install --omit=optional` 会让向量通道**静默失效**——务必用 `--omit=dev`。

---

## 已知限制

1. **多会话计数弱**（LME 41.4%）：给全量历史反而更差（7%），说明是「数不清」而非「看不到」
2. **偏好类弱**（LME 14.3%，仅 7 题）：benchmark 期望「复述偏好」，我们给的是「具体推荐」
3. **实体通道默认关闭**：A/B 实测 −2.7（负收益）；写入侧关联保留备用
4. **DSH 早期版本**：bundle 安装的插件在设置页可能取不到 `form`，用 `/memory config` 兜底

---

## 目录结构

```
src/lib/            插件源码
  store/            SQLite（schema v18，17 次迁移）· fields.js 是**唯一字段声明**
  index/            exact(FTS5 bigram) / dense / sparse / entity / chunk
  retrieve/         query · fuse(RRF) · expand · rank · admit · MMR
  lifecycle/        write 七步 · segment · strength · decay · threads · projects · derivation
  assemble/         预算阶梯 + 纯渲染
  surface/          9 个工具 + /memory 命令
src/offline/        只被离线脚本使用的抽取器（不打进 dist）
src/test/           42 个测试套件
dist/dsh-loom/      可安装产物
scripts/            运维脚本（回填 / 线索抽取 / 项目分组 / 延迟基准 / API 推送）
eval/bench/         评测装置与全部实验报告（77 份）
design/             设计文档
FINAL-SUMMARY.md    完整总结报告（成绩 / 有效 / 无效 / 精简路线）
DASHBOARD-DESIGN.html  项目展板
```

---

## 路线

**1.1 = 精简阶段第一轮完成。**

- 删掉"写了没接"的部分：3 个空配置、3 个空常量、1 张空表、4 处手写字段白名单 → 1 处声明
- 实体通道默认关闭（实测负收益）
- GC 改为**先隔离再删**，并补上 `/memory archived` / `/memory restore`
- 文件层脱离模型依赖：不配模型也会在对话进行中落盘原文与 chunk

已知遗留见 `design/SIMPLIFY-AUDIT.md` 与 `design/GC-QUARANTINE-AND-L0.md` 末尾的"仍然存在"。

---

## 许可

MIT