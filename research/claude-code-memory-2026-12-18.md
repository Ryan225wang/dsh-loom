# Claude Code 的记忆系统（2026-12-18 核对）

> 一手来源（全部 2026-12-18 实际抓取成功）：
> - https://code.claude.com/docs/en/memory.md ——《How Claude remembers your project》（文档更新日期显示 2026-12-10）
> - https://code.claude.com/docs/en/context-window.md ——《Explore the context window》
> - https://code.claude.com/docs/en/sub-agents.md ——《Create custom subagents》（persistent memory 一节）
> - docs 站搜索接口 `code.claude.com/docs/.well-known/search`（查 "dream" 只命中 subagent memory，没有 AutoDream）
>
> 本机没有安装 Claude Code（无 `~/.claude`、无 `claude` CLI），所以是**文档级研究**，不是实机观察。

## 0. 一句话

Claude Code 把「记忆」拆成两条正交的线：

| | CLAUDE.md / rules | Auto memory |
|---|---|---|
| 谁写 | **你**（人） | **Claude 自己** |
| 内容 | 指令与规则 | 学到的东西：偏好、纠正、项目背景 |
| 作用域 | 组织 / 用户 / 项目 / 本地 | 按 git 仓库，worktree 共享 |
| 怎么进上下文 | 每个会话 | auto memory 开着的会话，加载 `MEMORY.md` 的前 **200 行或 25 KB**（先到为准） |
| 适合 | 代码规范、流程、架构 | 「代码里推不出来」的偏好与背景 |

官方原话：两者都只是「context」，**不是强制配置**——要阻止某个动作请用 PreToolUse hook。

## 1. 全景：六种东西

| 机制 | 位置 | 谁写 | 加载时机 |
|---|---|---|---|
| Managed policy CLAUDE.md | macOS `/Library/Application Support/ClaudeCode/CLAUDE.md`；Linux `/etc/claude-code/CLAUDE.md`；Windows `C:\Program Files\ClaudeCode\CLAUDE.md` | 组织 IT | 每会话（最广的 scope，最先） |
| User CLAUDE.md | `~/.claude/CLAUDE.md`（或 `CLAUDE_CONFIG_DIR` 下的 CLAUDE.md） | 你 | 每会话 |
| Project CLAUDE.md | `./CLAUDE.md` 或 `./.claude/CLAUDE.md` | 团队（进 git） | 每会话 |
| Local CLAUDE.md | `./CLAUDE.local.md` | 你（gitignore） | 每会话，同一目录里排在 CLAUDE.md 之后 |
| `.claude/rules/*.md` | 项目或用户 rules 目录（递归找 `.md`） | 你 | 无 `paths:` → 启动时；有 `paths:` → 命中文件时才读 |
| Auto memory | `~/.claude/projects/<project>/memory/` | Claude | 启动时只读 `MEMORY.md` 的前 200 行 / 25 KB；主题文件按需 |
| Subagent memory | `~/.claude/agent-memory/<name>/` 等三处 | 子代理 | 用 frontmatter 的 `memory:` 字段开启 |

## 2. CLAUDE.md 的细节

### 2.1 加载顺序与拼接规则

- 四层 scope 从广到窄（managed → user → project → local）依次加载，**全部拼在一起，不是覆盖**。同目录下 `CLAUDE.local.md` 排在 `CLAUDE.md` 之后。
- 从当前工作目录**向上**找 `CLAUDE.md` / `CLAUDE.local.md`（不查文件系统根）；离你启动位置越近的越后读。
- 当前目录下的**子目录** `CLAUDE.md` 不在启动时加载：Claude 第一次读 / 写 / 编辑那个子目录里的其它文件时，才把那层的 `CLAUDE.md` 读进来（`cat`/`head` 这类被算作读的 Bash 命令也触发）。
- 加载顺序还有一个 `--add-dir` 开关：默认不加载额外目录的 CLAUDE.md，设
  `CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1` 才加载。
- `claudeMdExcludes` 可以排除某些 CLAUDE.md（monorepo 里别组的文件）。

### 2.2 导入、规则与 AGENTS.md

- `@path/to/import` 语法把文件**展开进**引入它的 CLAUDE.md：相对路径相对该文件；递归最多 **4 跳**；Markdown 代码块/行内代码里的 `@` 不算导入；含空格路径要 `\ ` 转义；Windows 要用正斜杠。
- 项目级记忆文件里**指向工作目录之外**的 import 属外部 import：第一次交互式会话会弹批准框；拒绝后一直禁用。用户级的 `~/.claude/CLAUDE.md` 属你自己的文件，import 直接信任。
- `.claude/rules/*.md` 递归发现全部 `.md`；**不写 `paths:`** 的 rule 启动时加载（与 `.claude/CLAUDE.md` 同优先级）；写了 `paths:` 的 glob 则在 Claude 读、写、编辑匹配文件时加载。rule 的 frontmatter 只有 `paths:` 一个字段被读，其它忽略。
- `AGENTS.md`：如果 cwd 及上级目录里**没有** `CLAUDE.md` / `CLAUDE.local.md`，就改读 `AGENTS.md`；也可以用设置里「Project instructions」选 `claude-md-and-agents-md` 让两者都读。需要 v2.1.277+（某些环境要 v2.1.281+）。
- `<!-- 注释 -->` 形式的**块级** HTML 注释在注入前会被剥掉（代码块里的不动）。

### 2.3 体量与传递方式

- 建议单个 CLAUDE.md < 200 行；**> 4 MiB 直接跳过**；200K 上下文时单个文件 40,000 字符起开始警示；imports 不减少上下文成本（一起加载）。
- **注入形态**：CLAUDE.md 的内容是作为 **system prompt 之后的一条 user 消息** 送进去的，不是 system prompt 本身。所以官方说：它是指令不是强制配置，不保证严格遵守。
- `@path` 的长文件被读进来后，位置是「读它的那条消息」的上下文里；**compact 时会被一起摘要掉**（见 §4）。

### 2.4 周边工具

- `/init`：分析代码库生成 CLAUDE.md（已有则建议改进不覆盖）。
- `/memory`：列出 CLAUDE.md/CLAUDE.local.md 与其它记忆文件位置（包括「还不存在」的 user/project 入口）；可打开它们编辑（不存在则先创建）；也是 auto memory 的开关与「Open auto-memory folder」入口。
- `/doctor prompt-audit`：让 Claude 审计过时/矛盾、引用不存在文件的指令，先出报告再改。
- `/context all`：看哪些 CLAUDE.md / auto memory 实际加载了（未加载的不会出现在 Memory files 里）。
- `InstructionsLoaded` hook：记录哪个文件何时为什么加载。

## 3. Auto memory（Claude 自己写的「笔记」）

### 3.1 写什么

Claude **自己决定**哪些值得记（看它是否值得未来对话再用）；官方明确说**不是每个会话都写**：

- 会写：`user`（你的角色、专长、工作偏好）、`feedback`（你给的纠正、你确认的方法）、`project`（进行中的工作、deadline、代码/git 推不出的决策）、`reference`（外部信息在哪，如 issue tracker、dashboard）。
- 不写：能从代码库推出来的（架构、文件路径、调试修复），以及 CLAUDE.md 已经说过的东西。
- 类型写在记忆文件 frontmatter 的 **`type`** 字段里。
- 当记忆文件以 YAML frontmatter 开头时，Claude Code 会把写入时间记到 **`modified`** 字段（ISO 8601）——给人和 Claude 自己一个「这条有多新」的信号。
- 你在界面里看到 "Saved 2 memories" / "Recalled 2 memories" 时，就是它在读写 auto memory。

### 3.2 存在哪

```
~/.claude/projects/<project>/memory/
├── MEMORY.md           # 索引：一行一条，会话启动时加载
├── user_role.md        # 一个主题一个文件
├── feedback_testing.md
└── ...
```

- `<project>` 由 **git 仓库**推导：同一个 repo 的所有 worktree / 子目录**共享**一份 auto memory。不是 git 仓库时用项目根。
- `autoMemoryDirectory` 设置项（**任意设置作用域**：user/project/local/policy/`--settings`）可改目录；必须是绝对路径或 `~/...`。
- 安全护栏：这个字段若写在项目 `.claude/settings.json` / `.claude/settings.local.json`，按 hooks 的 workspace trust 规则处理；当 `permissions.blockReadsOutsideWorkingDirectories` 开启时，**由仓库自带设置选择的目录**既不加载也不写入。
- 设 `CLAUDE_CODE_PROJECT_DIR_NAME`（配 `CLAUDE_CONFIG_DIR`）可让多个项目共用同一个 `<project>` 记忆目录（v2.1.234+）。
- `cleanupPeriodDays` 的老会话清理**不碰** auto memory 目录：`MEMORY.md` 与主题文件一直留到你或 Claude 改它删它。

### 3.3 怎么读（分级披露）

- **会话启动只加载 `MEMORY.md` 的前 200 行或 25 KB**（先到为准）；**主题文件不在启动时加载**，Claude 用普通文件工具（Read 等）按需读。
- `MEMORY.md` 是索引：一行一条。Claude 通过它知道详细内容存在哪几个文件里。
- **没有向量检索、没有 BM25、没有自动召回**。是否去读主题文件，由模型自己决定。

### 3.4 索引的「超限」治理

- 写完 `MEMORY.md` 后，Claude Code 会量它：**接近** 200 行 / 25 KB 时提醒 Claude 缩短（一行一条、细节移到主题文件、合并或删过期条目）。
- **超过**限制时：**写入仍然成功**，但会返回一个错误让 Claude 重写索引 —— 因为下次加载时超出的部分会被丢掉。
- 这个限制只适用于 `MEMORY.md`；CLAUDE.md > 4 MiB 才跳过。

### 3.5 开关

- 本地会话**默认开**；在非 Claude Tag 的 **self-hosted 环境**默认关。
- `/memory` 里的开关把 `autoMemoryEnabled` 写进 `~/.claude/settings.json`。它**关掉后不能在这些会话里重新打开**：background session、被另一个 Claude Code 会话拉起的会话（如 Bash 里跑 `claude`）。
- 单项目关：项目设置文件里 `{"autoMemoryEnabled": false}`；环境变量：`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`。
- `/memory` 可以浏览、打开、编辑、删除记忆文件（"Open auto-memory folder"）。

### 3.6 官方的「诚实声明」

- 记忆只是 context，**不是强制配置**。
- 有什么问题：`/memory` 看它到底存了什么；`/doctor prompt-audit` 做指令审计；
  `InstructionsLoaded` hook 做加载审计；`/context all` 看实际进入上下文的 Memory files。
- 官网上没找到 auto memory 的效果评测 / 准确率数字（未核实）。

## 4. 会话之间：压缩（compaction）后什么留下

Claude Code 每个会话都是**新的上下文窗口**；对话太长会 `/compact`（或自动 compact），把历史总结成结构化摘要。官方列出的「压缩后怎样」：

| 机制 | 压缩后 |
|---|---|
| System prompt / output style | 仍然生效 |
| **Project-root CLAUDE.md 与不带 paths 的 rules** | **从磁盘重新加载** |
| **Auto memory** | **从磁盘重新加载** |
| Skills 描述 | 重新加载（v2.1.304+） |
| Git status 快照 | 重新读 |
| plan 模式写的 plan | 从磁盘重新加载 |
| **带 `paths:` 的 rule、子目录嵌套 CLAUDE.md** | 只在命中触发文件时重新加载（否则被摘要掉） |
| 被读/改过的文件 | v2.1.345+ 给最近改的至多 5 个路径，让 Claude 可以再读 |
| 被调用的 skill 正文 | 加回，但有 per-skill 与总量上限，超了从最旧的丢 |
| 后台命令/后台子代理 | 继续跑，Claude Code 提醒还活着 |
| SessionStart hooks（match `compact`） | 重新执行，输出加入 compact 后的上下文 |

要点：**记忆文件在磁盘上 → 压缩后 reload；只有记忆在聊天记录里的东西（path-scoped rules、嵌套 CLAUDE.md）会被摘要掉。**
文档还提到：context window 的 `Before you type` 行里包含 CLAUDE.md、auto memory、MCP tool names、skill descriptions。

## 5. Subagent 的独立记忆

- 子代理在 `~/.claude/agents/...` 的 frontmatter 写 **`memory: user | project | local`** 即开启独立持久记忆：

| scope | 位置 |
|---|---|
| `user` | `~/.claude/agent-memory/<name-of-agent>/` |
| `project` | `.claude/agent-memory/<name-of-agent>/`（推荐，可随 git 分享） |
| `local` | `.claude/agent-memory-local/<name-of-agent>/` |

- 开启时：子代理 system prompt 里带读写这个目录的指令 + 该目录 `MEMORY.md` 的前 200 行或 25 KB（超了要它 curate）；并自动给它 `Read`/`Write`/`Edit`（它们不止在 memory 目录可用；可以 `disallowedTools` 去掉）。
- 它**属于 auto memory 的一部分**：`autoMemoryEnabled` 或 `CLAUDE_CODE_DISABLE_AUTO_MEMORY` 关掉时，`memory` 字段失效（没有 memory 指令，也没有那些工具权限）。
- 子代理默认拿不到父会话的对话历史（每个有自己的上下文窗口）。

## 6. 相关但不同的东西

- **Claude API 的 memory tool**（`memory_*` 客户端工具，在 `/memories` 目录上做 view / create / str_replace / insert / delete / rename 六个文件操作）：这是 Claude API 的能力，存储与执行由**调用方的应用**实现（客户端工具）。它和 Claude Code 的 auto memory 不是同一套实现（Claude Code 文档没有说它用这个 tool）。
  页面：https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool （本机访问被地区封锁，只读到搜索摘要，细节未逐条核对）。
- **AutoDream / memory consolidation**（社区传闻）：有博客和逆向出的 system prompt 称 Claude Code 有 flag-gated 的后台「做梦」整理 agent（去重、丢过期、把相对日期改绝对日期）。**官方文档搜不到 "dream"（只命中 subagent persistent memory），正式文档未收录，属未核实。**
- `CLAUDE.md` vs Skills：需要的时候才用的多步流程应该放 **skill**，不是一个劲往 CLAUDE.md 塞。

## 7. 设计取舍（对做记忆插件的启发）

**好的地方**

1. **人写的指令 与 模型自己学的记忆 彻底分开**（CLAUDE.md vs auto memory）；谁是权威、什么时候读、谁改的，都很清楚。
2. **索引 + 按需正文**（progressive disclosure）：每会话只付 `MEMORY.md` 的 200 行/25 KB，主题文件按需读。成本模型是确定的、可解释的。
3. **硬预算 + 超限报错**（write succeeds but returns an error to rewrite the index）——避免静默丢内容。
4. **按 git 仓库 scoping**：worktree 共享但跨 repo 不串；不是全局一锅烩。
5. **压缩后从磁盘 reload**：记忆是文件，不在聊天记录里，压缩不会冲掉。
6. **可审计可编辑**：`/memory`、`/context all`、`InstructionsLoaded` hook、`/doctor prompt-audit`。
7. **明确承认「context ≠ enforced config」**：要硬限制用 hook。
8. **subagent 独立作用域记忆**（user / project / local 三档）+ `optional`（`memory:` 没写就没有）。

**弱点 / 没做的**

- 没有任何语义或词法检索：只靠 `MEMORY.md` 索引 + 模型自己决定去 Read 哪个主题文件——**没有 ranking、没有相关性打分、没有自动召回**。
- 文档中没有描述衰减/淘汰：除了「超限提醒」和用户/Claude 手动删，没看到 TTL、GC 或打分机制（文档未提）。
- 冲突处理没有机制：官方只是提醒「合并或删过期条目」，靠 Claude 自己。
- auto memory 默认在本地用户目录 `~/.claude/projects/...`，不随 git 走；团队共享要写进 CLAUDE.md / rules 或进 git 的 `project` 级 subagent memory。
- 没有 benchmark 数字（官网）；效果靠用。

**对比 dsh-loom（我们）**

| | Claude Code | dsh-loom |
|---|---|---|
| 主记忆 | 文件（MEMORY.md 索引 + 主题文件） | SQLite memory 行 + L0 原文文件 + chunk（676） |
| 检索 | 无；索引 + 按需 Read | FTS5 词法（embedding 已关）+ RRF + rank + MMR |
| 注入 | 启动时自动加载（index） | 每轮 pre-step 自动注入（偏好/教训/l2/原文块，8k 字预算） |
| 写入 | 模型自主写笔记 | 显式记住 + 自动 observation 抽取（本地 qwen）+ compaction digest |
| 生命周期 | 超限提醒 + 手动清理 | status/valid_to、τ 衰减、GC 隔离可恢复、memory_history |
| 作用域 | 按 git 仓库 | 全局一个库（不分 workspace） |
| 可读性 | 纯 Markdown，随时编辑 | DB 为主，原文是文件 |

**可以抄的**：`MEMORY.md` 索引的硬预算 + 超限报错（我们此前有过静默截断/空注入）；「先拿索引、按需读正文」的分级；「能代码推出来的不记」；`modified` 时间戳；subagent 独立作用域。

## 8. 参考链接

- https://code.claude.com/docs/en/memory.md
- https://code.claude.com/docs/en/context-window.md
- https://code.claude.com/docs/en/sub-agents.md#enable-persistent-memory
- https://code.claude.com/docs/en/glossary#auto-memory
- （相关但未核实）https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool
- （社区传闻，未核实）https://github.com/Piebald-AI/claude-code-system-prompts → agent-prompt-dream-memory-consolidation.md
