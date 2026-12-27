# 记忆展板按钮 + HTTP 路由（2026-12-21 22:48）

## Host 侧

- `src/lib/index.js`：通过可选服务 `webServer`（`ctx.get('webServer')`）注册：
  - `kind: 'exact'`, `path: '/dsh-loom-board'`, `auth: 'required'`
  - `resource` 每次请求读取 `~/.dsh/memory/MEMORY-BOARD.html` 并以 `text/html; charset=utf-8`,
    `cache-control: no-store` 返回；文件不存在时 404 提示。
  - 用 `ctx.effect(() => disposeRoute)` 注册回收。
- `scripts/build-memory-board.mjs` 现在同时写：
  - 仓库里的 `memory/MEMORY-BOARD.html`
  - 宿主路由读的 `~/.dsh/memory/MEMORY-BOARD.html`
  - 重新生成后刷新即可看到新快照。

## Client 侧

- `src/client.js` 的 Config 组件顶部加了「打开记忆展板」按钮：
  `window.open('/dsh-loom-board', '_blank', 'noopener')`
- 正常表单、只读（无 form）、unavailable 三个分支都显示这个按钮。
- 因为改的是 client.js，若页面还是旧模块，需要刷新一次 Web GUI（DSH HMR 仅在 dev:web 实时重建时热更新）。

## 验证

- `node test/run.mjs` → all suites passed
- src→dist 同步（lib + client.js），set_bundle 重载成功
- 用 PowerShell 直接请求 `http://127.0.0.1:51512/dsh-loom-board`：
  未带登录 cookie 时返回 **401**（路由存在且 auth required 生效；正常浏览器同源会带 cookie）
- 浏览器刷新后点「打开记忆展板」即可在新标签页看到实时读取的 `MEMORY-BOARD.html`
