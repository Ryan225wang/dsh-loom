# dsh-loom

**DeepSeek Harness（DSH）的本地跨会话记忆插件** —— 记住事实、更新知识、串起过程、提醒你「这条结论的前提已经变了」。

`v1.2.0` · schema v20 · 54 个测试套件 · MIT · [English](README.en.md) · [技术文档](docs/TECHNICAL.md)

---

## 这是什么

DSH 的上下文压缩解决「这一轮塞不塞得下」，不解决「上次那件事后来怎么样了」。dsh-loom 补的是后者：一个本地、可追溯、随事实变化更新的记忆层。

- 数据在本地 `~/.dsh/memory/loom.db`（SQLite）和 append-only 会话文件
- 每条记忆可指回原文行号
- 冲突不覆盖：旧条 `superseded` + `valid_to`，新条接管
- 自动注入只放少量高相关记忆；默认 `on_demand` 先给 hint，可选 `directInject` 直接给 top1 摘录

不会做：通用知识库问答、强制规则执行（这类请用 AGENTS.md / skills）、跨设备云同步。

---

## 核心能力

| 能力 | 做什么 |
|---|---|
| 跨会话事实 / 偏好 / 教训 | `memory_remember` 写入；稳定偏好单独成层 |
| 知识更新 | 冲突 / 取代保留 `memory_history` 与 `supersedes` 链，不静默覆盖 |
| 过程线索 | 会话抽取 `observation` → 线索（goal / 开始结束 / 节点 / 结论 / 待办） |
| 项目全景 | 线索通过 `part_of` 归到项目，回答「有几摊事、到哪一步」 |
| 推理失效提示 | `derived_from` 边；前提被取代时结论标【需复核】 |
| 三通道检索 | FTS5 + BGE-M3 向量 + 稀疏通道（默认关）；RRF 融合 + rank / MMR |
| 上下文感知自动注入 | 取最近对话；follow-up 时用本地模型改写 query；改写失败用上一轮 query 兜底 |
| 直注 / hint 两模式 | `on_demand` 下默认 hint；`directInject` 可直注 top1 标题+300 字摘录 |
| 可治理回收 | GC 先隔离、可恢复；`/memory archived` / `restore`；恢复补齐 FTS/向量/pending |

### 典型场景

```text
问：实体通道有用吗？
答：负结果——实体锚定通道为负收益，上下文相同下仍无增益，覆盖完全相同。

问：实体通道那条结论还成立吗？
答：⚠ 需复核——它依赖的前提「实体在语料里有区分度」已被
    「实体消解实测零增益」取代。

问：我还有哪些事没做完
答：从线索与 part_of 项目聚合出的进行中 / 阻塞 / 待办列表。
```

---

## 部署

### 前置条件

| 项 | 要求 |
|---|---|
| DSH | `>= 0.3.0-rc.1 < 0.4.0-0`（见 `package.json` 的 `dsh.engines`） |
| 系统 | Windows / macOS / Linux；使用 Node 内置 `node:sqlite` |
| 磁盘 | 空白库约 1 MB；每千条记忆约 5 MB；BGE-M3 约 2.27 GB |
| 网络 | 平时不需要；下载 embedding 模型时需要 |

硬依赖只有 `@deepseek-ai/schemastery` 和 `sqlite-vec`。
`@huggingface/transformers`、`onnxruntime-node`、`sqlite-vec-windows-x64` 是 optional；缺任意一个仍可启动，但对应向量能力会降级（详见 [src/docs/INSTALL.md](src/docs/INSTALL.md)）。

### 方式 A：让 agent 自己装（推荐）

把本仓库路径和 `dist/dsh-loom` 交给 DSH agent，让 agent：

1. 用 `plugin_manager` 安装 `dist/dsh-loom`（本地 link 安装，不走 npm）；
2. **不要加 `--omit=optional`**；
3. 用 `memory_remember` + `memory_search` 做一次真实写入/检索冒烟（只检查工具列表不算安装成功）。

### 方式 B：从源码构建后再装

```bash
git clone https://github.com/Ryan225wang/dsh-loom.git
cd dsh-loom

# 绝不使用 --omit=optional，否则向量通道会静默失效
npm install

# 源码在 src/，可安装产物在 dist/dsh-loom/
# 如需修改：改 src/lib/** 后同步到 dist/dsh-loom/lib/**
# 跑测试（54 个套件）
cd src && node --experimental-sqlite test/run.mjs
```

然后用 DSH 的 plugin_manager 安装 `dist/dsh-loom`（bundle 安装）。安装/重载后需要新会话或重启 DSH 才刷新工具；当前会话的 disable→enable 重载窗口可能造成短暂的 `unknown tool "memory_search"`，请避开正在跑的 turn。

### 可选：启用向量检索（BGE-M3）

把 `aapot/bge-m3-onnx` 导出放到 `~/.dsh/memory/models/bge-m3/`（需 `model.onnx` + `model.onnx.data`），或设置 `embedModelPath` / `LOOM_MODEL_DIR`。

`embedBackend` 默认 `cpu`（本机实测 CPU 比 DML 快约 2.2 倍）；支持 `off` / `cpu` / `dml`。没有模型/依赖时自动退回词法检索。

---

## 配置

常用键（`src/lib/config.js` 的 `DEFAULTS`；可写 `~/.dsh/memory/config.json` 覆盖层）：

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `autoInject` | `true` | 每轮自动注入【记忆】 |
| `injectMode` | `auto` | `auto` 直接展开；`on_demand` 先 gate 再 hint / 直注 |
| `directInject` | `false` | on_demand 下 gate 后直注 top1 标题 + 300 字摘录（需重载）；当前本地 live 配置为 true |
| `injectMaxItems` | `3` | 注入条数上限 |
| `embedBackend` | `cpu` | `off` / `cpu` / `dml` |
| `embedModelPath` | `''` | 模型目录 |
| `observeOnCompaction` | `false` | 压缩时自动 observation（需显式 provider/model） |
| `observeProvider` / `observeModel` | `''` | 抽取 / 上下文 query 改写 / gate 使用的模型；插件不猜路由 |
| `observeReasoningEffort` | `''` | `off/low/medium/high/xhigh` |
| `sessionWriteCap` | `20` | 单会话写入上限 |
| `rejudge` 等 | `false` | 读时重判实验特性 |

> `directInject`、`observe*`、`embed*` 等非热更字段改了需要重载插件。`injectMode` / `enabled` 等以宿主 GUI 为准。

环境开关：
- `LOOM_CONTEXT_REWRITE=0`：关闭自动注入的上下文 query 改写/兜底；
- `LOOM_SPARSE=1`：打开稀疏通道（默认关）；
- `LOOM_TRACE=1`：调试 trace。

---

## 使用

### 12 个工具

`memory_remember` · `memory_capture` · `memory_capture_all` · `memory_update` · `memory_search` · `memory_inject` · `memory_threads` · `memory_projects` · `memory_read` · `memory_outline` · `memory_open` · `memory_forget`

| 工具 | 何时调用 |
|---|---|
| **`memory_search`** | 找过去事实/决定/偏好；**不自动读当前对话**，需要把上下文关键词写进 query |
| **`memory_inject`** | 展开【记忆】提示，或按 query 再走一遍检索并返回【记忆】块 |
| **`memory_remember`** | 长期有效的偏好、事实、决策、踩坑 |
| **`memory_capture` / `memory_capture_all`** | 手动增量抽取当前/全部会话（可 force） |
| **`memory_threads`** | 「讲一下 XX 的过程 / 当初为什么这么定」 |
| **`memory_projects`** | 「我有几摊事、到哪一步、哪些没做完」 |
| `memory_read` | 看某条记忆全文、边与历史 |
| `memory_update` | 纠正 / 更新记忆 |
| `memory_forget` | 忘记（默认软删 archived；可 hard） |
| `memory_outline` / `memory_open` | 按行浏览会话原文（open 需要 from/to） |

### 自动注入如何结合上下文

在 `agent/pre-step` 中：

1. 取最近 2 条真实对话消息构建 query；
2. 当前消息像短 follow-up（≤40 字或含“它/这个/继续/刚才…”等）时，将前最多 4 条上下文（保留最近的 1600 字）交给 observe 模型改写为独立 query；
3. **改写失败**时，用本 session 上一轮检索过的 `lastQueryText` + 当前消息兜底；
4. 改写/兜底 query 没召回时回退原 query；
5. gate 后按 `injectMode` / `directInject` 注入；原文块硬上限约 2 块 / 900 字，**不要随意提高注入量**（K=5→8 实测降分）。

> `memory_search` / `memory_inject` 工具只接受显式 query，不会自动读取当前上下文。

### 命令

```
/memory                 # 概览
/memory stats
/memory search <q>
/memory capture / capture --all
/memory config [set key=value]
/memory export|import
/memory pin|forget <id>
/memory trust / doctor
/memory conflicts [scan]
/memory dream           # 重复归并 → 冲突扫描 → 补摘要 → 索引自检/重建
/memory summarize [n]
/memory archived [n] / restore <id> / restore --all
/memory help
```

---

## 评测与质量

- 评测装置与报告：`eval/bench/`；设计/评审记录：`design/`。
- 近期实验（[EXPERIMENT-DIRECT-INJECTION-2026-12-27.md](design/EXPERIMENT-DIRECT-INJECTION-2026-12-27.md)）：
  15 个真实问题，no-memory / hint-only / direct 三臂，本地 qwen temp 0 盲评：
  帮助性 **2.53 / 3.13 / 4.07**；direct vs hint 配对 **11/2/2**，换序一致 14/15；事实覆盖 20.6% / 50% / 89.4%。
  局限：静态 HTTP 无工具、n=15、同家族 judge、历史 2 分标签有噪声。
- 历史质量评审（[MEMORY-QUALITY-EVALUATION-2026-12-27.md](design/MEMORY-QUALITY-EVALUATION-2026-12-27.md)）：
  自动注入 883 条 / 51 条 hint、626 条空注入；过滤后离线 p@2 30.4% —— gate / 排序仍有提升空间。
- 测试不绿/分数下降时先看 `design/REVIEW-ROUND6-2026-12-27.md` 与 `/memory doctor`。

---

## 数据与隐私

- 一切在本地 `~/.dsh/memory/`：`loom.db`、`sessions/`、`MEMORY-BOARD.html`、`backups/`、`models/`。
- `.gitignore` 已排除会话原文、`.zstd`、凭据、`MEMORY-BOARD.html`、`scripts/*-result.json` 等实际数据。
- `redactSensitive` 只能处理模式化凭据；**不要提交真实数据库、备份、会话或展板**。发布/分享前审计 tracked 文件和历史；本仓库对外发布使用不含私有历史的干净快照。
- 卸载插件不删除 `~/.dsh/memory/`；需要彻底清除请手动删除该目录。

---

## 目录结构

```
src/lib/            插件源码
  store/            SQLite schema v20、repo、fields、files
  index/            exact(FTS5) · dense(vec0) · sparse · entity · chunk
  retrieve/         query · fuse(RRF) · expand · rank · rejudge
  lifecycle/        write · dedupe · digest · decay · threads · projects · derivation · port
  assemble/         预算 + 纯渲染
  embed/            off/cpu/dml · onnx-bge · fallback
  surface/          12 个工具 + /memory 命令
src/test/           54 个测试套件
src/offline/        离线抽取器（不打进 dist）
dist/dsh-loom/      可安装产物（lib/client/package.json）
docs/               TECHNICAL.md（完整技术文档）
design/             设计、评审、实验记录
eval/bench/         评测装置与报告
scripts/            运维脚本（回填、线索、备份、prune 等）
```

---

## 已知限制

- `activeSessionId` 仍是全局变量，工具路径的 `source_session` 在并发 agent 下可能串（pre-step L0 / self-echo 已用局部 sid 修复）；
- 约 511 条有效 note 未全量人工评分；历史评分有选择偏差；
- gate 对宽泛请求仍偏松，未做真实 A/B；
- `restore --all` 后台回填向量需要时间（60s 约 150/1045），无完成等待；`embedBackend=off` 时保持 pending；
- sparse 部分缺失不自动重补（避免循环）；drainBackfill 失败行只多试一轮；
- 旧 `~/.dsh/memory/backups/` 可能含有敏感原文，需自行清理/轮换；
- 语义去重是一次性批量维护，不是持续自动去重。

---

## 开发

- 无构建步骤、无 TypeScript；Node 用内置 `node:sqlite`（需要 `--experimental-sqlite`）。
- 改 `src/lib/**` 后同步到 `dist/dsh-loom/lib/**`；改 `src/client.js` 后复制到 `dist/dsh-loom/client.js`。
- 跑全量测试：`cd src && node --experimental-sqlite test/run.mjs`
- 发布前检查：`src/lib` 与 `dist/dsh-loom/lib` 逐文件 hash 一致；敏感数据审计；只发布干净的快照历史（不要把含旧 board / raw sessions 的本地历史推到 GitHub）。

---

## 许可

MIT
