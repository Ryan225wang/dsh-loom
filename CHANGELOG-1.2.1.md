# dsh-loom 1.2.1

日期：2026-12-27

## 兼容性

- 支持 **DSH 0.4.0-rc.1**（同时保留 0.3 支持）：
  `engines.dsh` 从 `>=0.3.0-rc.1 <0.4.0-0` 放宽为
  **`^0.3.0-rc.1 || ^0.4.0-rc.1`**。
- 检查了安装版 DSH 的 0.4 升级指南：
  - `v0.4.0-alpha.1`：Cordis 关联服务键 `:`、`ctx.on` 选项对象、workspace 模型、forge、子代理等；
  - `v0.4.0-alpha.2`：`ctx.agents` 创建 Agent、timer 服务键、`agent/request` 相关调整等；
  - `v0.4.0-alpha.3`：`MessageSourceMap` 类型声明迁至 `@deepseek-ai/dsh-llm/types`（仅 TypeScript 类型检查）。
  dsh-loom 是纯 JavaScript，使用 `ctx.on`（无布尔 prepend 参数）、`ctx.tools.register`、
  `ctx.commands.register`、`ctx.get('llm'|'settings'|'webServer')`；不受上述 TypeScript/Agent 工厂迁移影响。
- 在真实 DSH `0.4.0-rc.1` 下重新启用后，`dsh-loom` 不再报 `incompatible-version`，
  工具 `memory_search` 可正常调用。

## 验证

- `cd src && node --experimental-sqlite test/run.mjs`：54/54 通过。
- `src/lib` 与 `dist/dsh-loom/lib` 逐文件 hash 一致。
- 运行环境版本：`@deepseek-ai/dsh` / Runtime = `0.4.0-rc.1`。
