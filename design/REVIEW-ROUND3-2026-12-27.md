# 第三轮评审（性能 + UI）2026-12-27

3 个子代理（性能验证、回归评审、UI/live slots）评审 HEAD `54fb61c`（含 `d7052c1`）。

## 验证确认的性能改动

- `probe`→`indexRow` 嵌入复用：stub 下 create/supersede/merge-longer 的 embed 调用 **2→1**；
  merge-shorter 正确 fallback 2；noop 0；真实 BGE-M3 六次 create 总耗时中位 **151.92→79.69ms（-47.5%）**；
  dense 逐位一致、sparse 正常。测试包含 concurrency/缓存文本条件。
- `renderIndex` 单窗口查询：SQL 次数 104→2；300 次交替计时 p50 **3.892→2.590ms**；
  live + curated + 25 随机库 fuzz 输出逐字节一致。
- chunk 标题批量 IN：24/24 live 查询过滤结果 ID 相同；20 命中 **0.162→0.043ms**。
- `captureDelta` 单飞锁：并发两次 capture 旧 2 LLM/2 obs → 新 1 LLM/1 obs，第二 `busy`；
  错误释放；不同 session 可并发。
- **FTS cap 24 实测有召回风险**（长句 top-5 集合 0/10 相同、仅尾词目标三通道全漏）→
  本轮已 **回退 cap**（保留 strongHits 复用）；chunk 批查异常也改成“不过滤”回退。
- 仍存：`capture_all`/`maybeObserve` 未纳入单飞锁；`probe` 仍 200ms 预算（超时回退 2 次）；
  renderIndex 窗口查询随 chunk 总量 O(C log C)。

## UI live 确认与后续修复

- live `plugins.bundle.config` occupants 已无 dsh-loom；`plugins.row.config` 仍 active
  `dsh-loom#loom-memory` → 假只读表单消失；行页 form 的 namespace/patchId 是 `loom-memory`。
- live schema `x-cordis.volatile` 只有 `enabled` / `rejudge`；client 已只显示这两项。
- hooks 顺序、同窗口 `location.assign('/dsh-loom-board')`、bundle registration 删除均核对。
- 第三轮后补：
  - `config-overlay.js` 不再让 `config.json` 的 `enabled`/`rejudge` 覆盖 DSH GUI 值；
  - `index.js` 增加 `liveRaw('rejudge')` 实时读取 getter（rejudge 可热更）；
  - enabled 仍需重载插件才生效（DSH volatile 不重跑 apply）；客户端 hint 已改为“需重载插件/重启 DSH”。
  - `on_demand` hint 过滤本会话 source 与 `digest`（回放 14 个 digest 0 个直接相关、11 个 -1）。
- 需刷新 DSH 页面后实际点击验证；无 CUA 批准，未实际 UI 点击。
