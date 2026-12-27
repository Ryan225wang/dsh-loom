# 第二轮评审与 UI 修复（2026-12-27 00:2x–00:3x）

4 个子代理第二轮：回归、安全/隐私、性能验证、UI/点击诊断。主代理核验并修复。

## UI（用户反馈“插件页面无法点击”）

- 根本原因：`plugins.bundle.config` 在 bundle 详情页由宿主以 `{view:'page'}` 渲染、**不传 form**；
  我们的 Config 组件进入 `!form` 分支 → 全部 input disabled 的假只读表单，看起来“页面点不动”。
  已 **删掉 bundle.config 注册**，只保留 `plugins.row.config`（行级“配置”页，宿主会传 form）。
- 表单只显示 Config schema 中真正 `.volatile()` 的字段：**enabled / rejudge**。
  旧表单列了 13 个非 volatile 字段（embedBackend/observeProvider/...），Host 会整批原子拒绝
  → 保存/恢复默认永远失败；现在 ALL 只有 2 个可热更字段。
- 修了 hooks 违规：summary 的提前 return 挪到 3 个 hooks 之后。
- 展板按钮保持 `window.location.assign('/dsh-loom-board')`：DSH Desktop 的 `window.open`
  是 deny，且相对 URL 解析成 dsh-app://app/... 不会开；同窗口由 protocol handler 注入 cookie。
- 展板加了返回链接；`plugins.bundle.config` 删除后包页不再显示假只读表单，入口在行配置页。

## 第二轮发现并修复

- **Critical**：`captureAllSessions` 的 SELECT 漏了 `last_capture_at`，`Number(undefined||0)=0`
  → 会取整个会话历史。已补 SELECT；时间阈值改为 `since>0 ? at>since : 全部`；`take>300`
  时跳过并返回 `too-large-needs-manual-review`。第三轮子代理临时集成验证：阈值落在 2/3 轮间只送
  c3/c4（consumed 2）。
- **High**：`last_capture_at` 被 L0 flush / 新 cursor 行写成 Date.now()，会污染 capture_all 阈值。
  已让 L0-only 分支与新行写 0 / 冲突不更新；仅 observation 捕获成功与 noteCaptureCursor 推进它。
  临时集成验证 pre-step L0 后 last_capture_at 不变。
- **Medium 回归**：上一轮删重复 encode 过头，merge/revive 不再强化。已恢复：merge 记 encode+retrieve_ok，
  revive 记 encode；create 仍只 1 条 encode（临时集成验证通过）。
- **Medium 回归**：redact 新正则过宽（`密码 email` / `user/profile-1` / `admin/dashboard-2` 误报）。
  已收紧：中文标签要求连接词（是/为/:：=/->）或引号；`user|admin|root/x` 只接受含特殊字符或常见弱口令，
  并排除路径 lookbehind；补双连接词（密码是：X）和 `gs_initdb -w '...'` 命令口令；card 跳过 JSON 小数。
  第三轮复验 4 项全过（误报词 clean、双连接词/gs 命中、打码后复检 null）。
- **High 安全**：live 还有 1 条 `gs_initdb -w '...'` 口令（旧 detector 漏）+ 1 条历史；已补规则后
  备份并脱敏（第二次）。另清 `memory.keywords_explicit` 1、`memory_history` 3、`chunk` title/summary 6。
  全 DB 文本字段再用 detect 扫描只剩 hash 误报（不是凭据）；memory 扫描 sensitive 0。
- **安全**：
  - 测试 fixture 曾写入真实口令 → 已替换成 FakePass123!；design/INJECTION-QUALITY 中的裸口令已替换。
  - **raw `sessions/` 103 个 tracked 文件已从 git untrack**（保留本地、加入 .gitignore）。
  - public origin/main 抓取后为旧版本且不含 sessions/board；这些提交仅本地。历史中的旧 board 和
    raw sessions 仍需 scrub，且真实口令应轮换（不要直接 push 当前本地历史）。
  - 备份在 `~/.dsh/memory/backups`（repo 外）；旧备份也含明文，轮换后清理。

## 性能验证

- PRAGMA 生效；lesson cache 读 memory_vec 使旧首 turn **19,193.9ms → 109.9ms（~175×）**，
  且 3 个 query top-k/cos 与重算一致；embedder.ready 守卫使首步旧 21.3s → 1.6s。
- 去重 encode：create 1 条；历史仍有 131 memory 重复 encode（存量，未清）。
- 仍需继续：probe/indexRow 两次 BGE 复用（~180–250ms/条）、gate/rewrite reasoningEffort off、
  captureDelta LLM 异步/锁、renderIndex N+1、FTS term 上限、query 截断。

## 验证

- `node test/run.mjs` → all suites passed（含更新后的 regressions）
- 第三轮回归子代理：4 项指定修复全过；`capture_all` 临时集成阈值 c3/c4 正确，L0 不倒推时间，
  merge/revive event 恢复。
- live：memory detect 0（redact 脚本）；embed ok 2141；directive 0；board 重新生成（2141 active、
  354 活跃边、embedPending 0）。
- **未做**：带 cookie 的实际 UI 点击/保存未用 CUA 验证（CUA 审批超时）；需刷新 DSH 页面后确认。
