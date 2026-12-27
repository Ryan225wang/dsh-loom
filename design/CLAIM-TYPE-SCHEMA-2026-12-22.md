# 记忆框架建议落地（2026-12-22）

按上一轮调研的 action list，先落可验证的数据模型部分：

## 已做

### claim_type（schema v20）

- `memory.claim_type TEXT NOT NULL DEFAULT 'fact'`；迁移 19→20，live DB 已迁（user_version=20）。
- 取值：`fact`（事实） / `belief`（信念） / `opinion`（观点） / `procedure`（可复用流程）。
- `core.CLAIM_TYPES`；`makeRow` 校验/默认；`fields.MEMORY_FIELDS` 加入（别名 `claimType`，fallback fact）；
  `write.js mergePatch` 支持更新。
- 已有 2303 行全部默认 `fact`。

### confidence / validity / stale 的暴露

- `confidence` 字段本来就有（默认 0.8）但工具以前不能传；
  `memory_remember` / `memory_update` 现在接受 `confidence`（0..1）。
- `memory_remember` 也接受 `claimType` / `derivedFrom`。
- `derivedFrom` 本来就在 `write.js` 支持（建 derived_from 边）；`valid_from/valid_to`、
  `stale_reason`、`propagateStale`、注入时 `【需复核：…】` 渲染也都已存在——
  缺的是 tool 参数入口，这次补上。

## 本轮没有新做（诚实清单）

- **fast judge**：当前仍是 BGE cosine 预过滤 + qwen relevance gate；没有新增独立小模型 scorer。
- **Utilisation 指标**：已有 `hits` / `retrieve_ok` 计数，但没有“注入后是否真正影响回答”的评测。
- claim_type 目前只是可写/可读的元数据，尚未接入排序/注入权重（先有数据，再有策略）。
- 旧 2303 行没有细分 belief/opinion/procedure，全是 fact。

## 验证

- `node test/run.mjs` → all suites passed（qa-fields 期望列 40→41 同步）
- live：user_version=20；claim_type 列存在；2303 行全部 fact
- src→dist 同步、set_bundle 热重载成功
