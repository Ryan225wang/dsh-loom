# 记忆质量修复（2026-12-20 晚）

对应 `MEMORY-QUALITY-REVIEW-2026-12-20.md` 的 4 个问题。代码 + 线上库都改了。

## 1. 偏好误判（最明显的坏味道）

`core.js` 的 `looksLikePreference()`：

- `kind === 'digest'` → 直接 false（压缩检查点不是偏好）
- `speaker === 'assistant'` 或 title 以 `assistant:` 开头 → false（转述的偏好不是偏好本身）
- 强偏好句式（`我喜欢…`、`用户希望…`、`以后都…`）→ true（长文也认）
- `kind === 'observation'` 且不含强句式 → **false**（观察是转述，不能因为出现"必须/不要"就常驻）
- 非 observation 的正文 **>300 字** → false（长文里的"必须"是任务规则）
- 剩下的短文本保留原 QA 契约的宽正则（`不要|必须|务必|一律|默认用…`）

线上数据：6 条 active `directive=1` 重新判定后均 false → 全部改回 `directive=0`
（含 12-18/19 的 2 digest + 1 note，以及 12-06 的 3 条 observation）。
**现在 active directive=1 = 0** → 【偏好】块暂时为空（没有再被 digest 占满）。

## 2. maybeObserve 绕过评分闸门

- 抽出 `acceptedObservations(items)`：`heuristicScore` + 同源加权 + `< K.SCORE_THRESHOLD(0.30) 丢`；
  `captureDelta()` 与 `maybeObserve()` 共用。
- `maybeObserve` 抽完（无论接受几条）调 `noteCaptureCursor(sessionId, turns.length)` 推进
  `session_cursor.last_capture_n`，减少 captureDelta 再抽同一段 transcript 的重复。
- 线上：30 条 `score IS NULL` 的 active observation 补上 heuristicScore（不只最近的 5 条，全库清零）。

## 3. digest 脱敏 / 限长 / 去临时状态

- `governance/redact.js` 新增 `redactSensitive(text)`：循环 `detectSensitive`，把检测到的**明文值在全文所有出现**
  替换成 `【已脱敏：<kind>】`（必须按值全部换：原 digest 3 处同密码，单点替换只换掉 1 处）。
  （显式 `memory_remember` 仍用 `rejectReason` 直接拒写；observation/digest 自动路径用打码。）
- `lifecycle/digest.js` 的 `buildDigest`：
  1. `redactSensitive(text)`；
  2. `stripTransientSections` 删掉标题含「待回答 / 当前问题 / 当前任务」的小节；
  3. `capDigestText` 限 **1200 字**（尾部带 `…[digest 截断：原文 N 字]`）。
- `writeObservations` 的 title/text 也过 `redactSensitive`（observation 自动路径也防凭据）。
- 线上两条近期 digest：4420 → 1223 字、6188 → 1223 字；`detectSensitive` 不再命中，密码子串已无。
  （**还有 4 条 12-03~12-06 的旧 digest 是 8192 字，这次没动**——不在"近期"样本里，留着待处理。）

## 4. observation prompt：少记过程叙述

`lifecycle/observe.js` 的 `OBSERVATION_PROMPT` 追加：

- `Do NOT extract progress narration or assistant activity reports ("the assistant reported / verified / finished ...", test counts, commit hashes, command output). Only keep what still matters next week.`
- `Write the observation in the same language the speaker used (Chinese speakers -> Chinese).`

（这也顺带缓解中英混杂导致词面去重失效。）

## 验证

- 新增 `src/test/quality-fixes.test.mjs`：digest/assistant/observation/长文偏好守卫；redact 多处同值；digest 清洗后
  无密码、无「待回答」小节、≤1300 字。全套 **49 套件** all suites passed。
- 线上清洗脚本 `scripts/repair-quality-20261220.mjs`（可重复运行，带 `--dry`）：38 处 changes
  → 6 directive 降级 + 2 digest 重写 + 30 个 NULL score 回填。
- 清洗前备份：`~/.dsh/memory/backups/loom-20261220-pre-quality-fix.db`。
- src → dist 已同步，`set_bundle` 热重载成功，`listConfigs` 仍见 `include:loom-memory`。

## 仍未做

- 4 条旧 digest 8192 字（可下一步一起洗）
- **重复 observation/note 语义去重**（Jaccard 低，中英混杂；目前靠 prompt + cursor 减少，未做自动合并）
- 5 条 18:22 的 NULL-score observation 只是补了分，并没有因为"低价值"被删；它们是 0.44–0.56，仍 active。
