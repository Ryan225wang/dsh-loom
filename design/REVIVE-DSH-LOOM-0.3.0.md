# dsh-loom 在 DSH 0.3.0-rc.4 上复活 · 观察抽取改走本地 qwen

2026-12-18

## 现象

DSH 从 0.2.2-rc.5 升到 0.3.0-rc.4 后（12-12 前后）dsh-loom 被禁用：
`list_bundles` → `dsh-loom 1.1.0 · enabled:false · installed:true · error:null`。
本会话没有 `memory_*` 工具、`listConfigs` 查不到它；最后一次 `dsh-loom:memory` 注入是
2026-12-08 17:44（CST）。

## 根因

`dist/dsh-loom/package.json` 把引擎兼容范围写在 **`dsh.engines.dsh`**：

```json
"dsh": { "engines": { "dsh": ">=0.2.2-rc.1 <0.2.3-0" } }
```

而 DSH 的插件兼容检查读的是**顶层** `engines.dsh`（对比 dsh-ops 报错里的
`requirements: { "engines.dsh": ">=0.2.2-rc.1 <0.2.3-0" }`）。所以 dsh-loom 的这段声明
对 0.3 不可见、也就没报 incompatible，只是被禁用。

## 修复

- `src/package.json` + `dist/dsh-loom/package.json`：
  删 `dsh.engines`，顶层加 `"engines": { "dsh": ">=0.3.0-rc.1 <0.4.0-0" }`
  （注：semver 的 pre-release 规则——`>=0.2.2-rc.1 <0.4.0-0` **不**匹配 0.3.0-rc.4，
  必须让比较器里有同 tuple 的预发布比较器，如 `>=0.3.0-rc.1`。）
- `plugin_manager set_bundle dsh-loom enabled=true` → `application: applied`。
  确认：`listConfigs` 出现 `include:loom-memory`，`listTools` 里 9 个 memory_* 回来了，
  `memory_search` 实际调用成功。

## 把「思考强度低、消耗 token 多」的活交给本地 qwen

本地 provider（`cordis.patch.yml` 的 `llm-pi-ai`）：

```
strata-local · http://127.0.0.1:8080/v1 · STRATA_API_KEY
model: qwen4-35b-a3b-ud-iq4_xs   (262144 ctx, reasoning efforts: off/low/medium/high/xhigh)
```

- 新增 dsh-loom 配置字段 **`observeReasoningEffort`**：
  `config.js`（DEFAULTS + schema，union `''|off|low|medium|high|xhigh`）、
  `config-overlay.js`（OVERLAY_KEYS + coerce 校验）、
  `index.js`（`callObserveModel` 与 `rejudgeCandidates` 的 `llm.stream` 里加
  `...(config.observeReasoningEffort ? { reasoningEffort: String(...) } : {})`）。
- `~/.dsh/memory/config.json`（线上，非仓库）：

```json
{
  "observeOnCompaction": true,
  "observeProvider": "strata-local",
  "observeModel": "qwen4-35b-a3b-ud-iq4_xs",
  "observeReasoningEffort": "low",
  "rejudgeProvider": "strata-local",
  "rejudgeModel": "qwen4-35b-a3b-ud-iq4_xs",
  "embedBackend": "off"
}
```

覆盖到的 dsh-loom LLM 调用：observation 抽取、chunk 节摘要（summarizePendingSections）、
rejudge（默认仍关闭，打开就走本地）。**主对话 / 其它 DSH 模型调用不动。**

## 验证

- 本地 HTTP 直测：`reasoning_effort: low` 生效（reasoning_tokens 13 → 4，耗时 839→385ms，答案仍对）。
- 用 dsh-loom 真实 apply + 假 llm 跑一次 capture：
  `captured stream opts → {"provider":"strata-local","model":"qwen4-35b-a3b-ud-iq4_xs","reasoningEffort":"low"}`。
- `live observe: strata-local / qwen4-35b-a3b-ud-iq4_xs / effort "low"`（overlay 合并后值）。
- 46 个测试套件全绿。
- 线上：重启插件后 `memory_search` 可调用（返回 3 条）。

## 遗留

- 676 个 chunk 的 summary 都还是空（`chunk.summary IS NULL`）。下回 captureDelta 会每次
  `summarizePendingSections(10)` 用本地 qwen 慢慢补；要一次补完可另跑脚本。
- 上次建议的「缩小原文块注入预算（因为 session-search 已开）」**没动**——那是另一个取舍，
  要先测。
