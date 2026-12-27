# DSH 0.3.0-rc.4 的官方实验性 bundle（opt-in）

> 2026-12-18 查 · 来源：`plugin_manager list_bundles` + app.asar 里各 bundle 的 README.zh.md 的 description
> **此刻启用的 5 个**（都在 `~/.dsh/profiles/desktop/package.json` 的 `dsh.profile.bundles`）：
> `dsh-experimental-session-search`、`dsh-timeline`、`dsh-session-auto-resume`、
> `dsh-experimental-liveshare`、`dsh-client-ui-connectors`（后四个由 `plugin_manager set_bundle` 启用，
> 均返回 `application: applied`）。其余都是默认关闭。
> 启用方式：插件 → 添加插件 → 输入下面任一全名 → 安装 → 立即启用；或直接 `plugin_manager set_bundle`。

## 会话 / 上下文

| bundle | 作用 |
|---|---|
| `@deepseek-ai/dsh-experimental-session-search` | **本轮已启用**。给模型 5 个只读工具（session_search / session_event_search / session_trace / session_event_trace / session_event_read），搜「当前工作区」的历史会话。FTS5，`:memory:` 索引。 |
| `@deepseek-ai/dsh-experimental-session-titles-bundle` | 在收到新的用户提示时刷新会话标题（默认只在首条刷新）。 |
| `@deepseek-ai/dsh-session-auto-resume` | 继续被 Host 重启中断的会话：正常重启继续，反复崩溃先询问。 |
| `@deepseek-ai/dsh-timeline` | 用「任务树 + 实时进度 + 定时报告」替换 Todo（长任务用）。 |
| `@deepseek-ai/dsh-experimental-inspector-profile` | 可选 Web profile 层：原始 Session 日志、Chat 节点检查、实时 Slot 树。 |

## 执行 / 工具

| bundle | 作用 |
|---|---|
| `@deepseek-ai/dsh-experimental-terminal-bundle` | 让智能体在侧栏可见的终端里跑长时间命令。 |
| `@deepseek-ai/dsh-experimental-tool-worktree` | 让模型「进入本地 Git worktree（不存在就新建）」的模型工具。 |
| `@deepseek-ai/dsh-experimental-ralph-bundle` | Ralph loop：用新智能体执行用户明确要求的循环工作。 |
| `@deepseek-ai/dsh-client-ui-exec-host` | 新建会话时选择「执行主机」——工具调用在那台主机上跑。 |
| `@deepseek-ai/dsh-experimental-liveshare` | 通过独立的 Liveshare 中继分享会话（查看者控制 + 受限执行）。 |

## 安全

| bundle | 作用 |
|---|---|
| `@deepseek-ai/dsh-experimental-auto-review` | Auto 权限下，工具以 Full access 执行前用当前 agent 的模型逐调用审查。 |

## 输入 / 输出

| bundle | 作用 |
|---|---|
| `@deepseek-ai/dsh-experimental-voice-input-bundle` | 语音输入（DeepSeek 云端识别 / 可选本地 SenseVoice）。 |
| `@deepseek-ai/dsh-read-aloud-bundle` | 朗读助手回复（DeepSeek 云端语音合成）。 |
| `@deepseek-ai/dsh-experimental-cot-translation-bundle` | 把已展示的思考内容做机器翻译。 |
| `@deepseek-ai/dsh-office-frame-forwarding-bundle` | Desktop 上的实验性原生 Office 只读预览。 |

## 生态 / 集成

| bundle | 作用 |
|---|---|
| `@deepseek-ai/dsh-experimental-plugin-market-bundle` | 自定义插件索引的 Discover 标签页。 |
| `@deepseek-ai/dsh-experimental-forge-bundle` | 变更请求面板（Git 仓库的 Session）+ worktree。 |
| `@deepseek-ai/dsh-experimental-badge-skill-bundle` | 让 Agent 给文档 / PR 加「powered by dsh」徽章。 |
| `@deepseek-ai/dsh-client-ui-connectors` | 插件页「连接器」标签：官方连接器 + 自定义 MCP 服务器管理。 |
| `@deepseek-ai/dsh-subagent-claude-code` | 官方子智能体桥（Claude Code）——**availability: missing**，要另外安装。 |
| `@deepseek-ai/dsh-subagent-codex` | 官方子智能体桥（Codex）——**availability: missing**，要另外安装。 |

## 备注

- 「official: true」的 bundle 共 21 个；上面就是全部官方 opt-in 的实验向清单。
- 其中 `dsh-experimental-*` 命名的有 13 个，另有 read-aloud / office-frame-forwarding /
  session-auto-resume / timeline 等在文档里也写作「实验性」。
- 每个 bundle 在清单里都带 description，可直接用全名在插件页搜到。
- 社区还有大量第三方记忆/插件（不在本表）；本表只列 DSH 官方自带的。
