// observation 抽取：确定性部件（拼输入 / 解析输出 / 生成行）
//
// 依据：LoCoMo 官方 `generative_agents/memory_utils.py`。
// 一次调用吃**一整个 session**，输出 {speaker: [[fact, dia_id], ...]}。
//
// 这里只放纯函数：LLM 调用由上层注入（便于测试与降级）。
// 关键口径：
//   - 正文只存 fact，**日期不进正文**（否则注入里会出现两次日期）
//   - 日期进 embedding 输入（见 embedTextOf），这是 LoCoMo 的 --use-date
//   - 每条必须带 evidence_dia，便于溯源与官方 recall 判分

/**
 * 抽取指令。
 *
 * 演进过程（都有实测）：
 *   1. 最早照抄 LoCoMo 官方 prompt —— 它实测产出 9.3 条/会话，但那是 max_tokens=500
 *      截断的产物；用现代模型跑同一个 prompt 会产出 47.7 条/会话，密度并没有被 prompt 控制住。
 *   2. 试图"限条数"（每会话 ≤10）—— 召回从 0.435 掉到 0.320，F1 0.256。方向错了：
 *      砍条数等于丢信息。
 *   3. 改成 mem0 风格的"上下文完整、按主题合并"——13.5 条/会话、平均 163 字。
 *      同一批 186 题上非对抗子集 F1 0.2446 → 0.4461（+20.1），且召回不变。
 *
 * 关键差别不在条数，而在**每条承载多少信息**：
 *   "attended a support group"（50 字） vs
 *   "Caroline attended an LGBTQ support group on 7 May 2023 and found the transgender
 *    stories inspiring; the group made her feel accepted"（163 字）
 * 后者能直接回答问题，前者不能。
 */
export const OBSERVATION_PROMPT = [
  'Extract OBSERVATIONS about each speaker from the CONVERSATION.',
  '',
  'Each observation must be:',
  '- Contextually rich, not atomic: capture the fact AND its surrounding context in one self-contained statement.',
  '  Bad: "User has a dog" | Good: "Caroline has a dog named Poppy and their morning walks are the highlight of her day"',
  '- 15-80 words, 1-2 sentences. When a speaker piles details onto one topic, MERGE them into one focused',
  '  observation instead of scattering fragments — but never drop a proper noun, date, number, or specific detail.',
  '- Self-contained: replace pronouns with names; never write "she/he/they" without saying who.',
  '- Temporally grounded: preserve exact dates and durations, and convert relative times ("yesterday", "last week",',
  '  "recently") into absolute dates using the date at the top of the conversation.',
  '- Tied to a dialogue id: every observation cites the [D<session>:<turn>] it came from.',
  '',
  'Extract every distinct topic the speakers talk about — career, relationships, plans, hobbies, opinions,',
  'health, purchases, trips, books and events. Do NOT extract greetings, filler, or vague acknowledgements,',
  'and avoid remarks about the conversation dynamics such as "speaker is supportive".',
  '',
  'Skip anything derivable from the codebase, repository, file paths, or git history, and do not restate transient tool output.',
  'Prefer durable preferences, corrections, decisions with reasons, external references, and dated facts about people.',
  'Do NOT extract progress narration or assistant activity reports ("the assistant reported / verified / finished ...", test counts, commit hashes, command output). Only keep what still matters next week.',
  'Write the observation in the same language the speaker used (Chinese speakers -> Chinese).',
  'When in doubt about a trivial exchange, do not extract it. When a statement contains a concrete specific',
  '(name, place, date, number, title), always extract it.',
  '',
  '',
  'Aggregate across turns: when several turns report facts about the same topic for the same',
  'speaker (a list of hobbies, a sequence of jobs, several symptoms of one illness, repeated',
  'visits to the same place), MERGE them into ONE observation and cite ALL those dialogue ids',
  'as a JSON array. Do not emit one observation per turn when they belong to the same theme.',
  '',
  'Output ONLY JSON: {"<speaker>": [["<fact>", ["<dialogue id>", "<dialogue id>", ...]], ...]}.',
  'Every observation cites at least one id, and cites every id whose content it merged.',
].join('\n')

/**
 * 拼一次抽取的输入（一个 session）。
 *
 * @param {{when?: string, turns: {diaId: string, speaker?: string, text: string}[]}} session
 * @returns {string} `CONVERSATION: <日期>` + 每轮 `[dia] speaker said, "..."`
 */
export function buildObservationInput(session) {
  const when = String(session?.when ?? '').trim()
  const turns = Array.isArray(session?.turns) ? session.turns : []
  const lines = []
  for (const t of turns) {
    if (!t?.diaId || !t?.text) continue
    const text = String(t.text).replace(/"/g, '\\"')
    lines.push(`[${t.diaId}] ${t.speaker ?? ''} said, "${text}"`)
  }
  if (!lines.length) return ''
  return `CONVERSATION: ${when}\n${lines.join('\n')}`
}

/**
 * 解析模型输出，容忍 ```json 围栏与前后废话。
 * @param {string} raw
 * @returns {{speaker: string, fact: string, dia: string}[]}
 */
export function parseObservations(raw) {
  const s = String(raw ?? '').replace(/^```(?:json)?/i, '').replace(/```\s*$/, '').trim()
  const m = s.match(/\{[\s\S]*\}/)
  if (!m) return []
  let json
  try { json = JSON.parse(m[0]) } catch { return [] }
  const out = []
  for (const [speaker, list] of Object.entries(json ?? {})) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!Array.isArray(item) || item.length < 2) continue
      const [fact, dia] = item
      if (typeof fact !== 'string') continue
      const text = fact.trim()
      if (!text) continue
      // dia 可以是字符串或数组（多来源）。统一存成逗号分隔，便于统计与落库。
      const dias = (Array.isArray(dia) ? dia : [dia])
        .map((x) => String(x ?? '').trim())
        .filter(Boolean)
      out.push({
        speaker: String(speaker).trim(),
        fact: text,
        dia: dias.join(','),
        diaCount: dias.length,
      })
    }
  }
  return out
}

/**
 * 调一次模型抽 observation。
 *
 * `callLlm` 由调用方注入（宿主是 `ctx.llm.stream`，测试里是假函数）——
 * 插件本身不持有 provider/model，也不做重试策略（那是宿主 adapter 的事）。
 *
 * @param {(system: string, user: string) => Promise<string>} callLlm
 * @param {{when?: string, turns: {diaId: string, speaker?: string, text: string}[]}} session
 * @returns {Promise<{ok: boolean, items: object[], reason?: string}>}
 */
export async function extractObservations(callLlm, session) {
  const input = buildObservationInput(session)
  if (!input) return { ok: false, items: [], reason: 'empty-session' }
  let raw
  try {
    raw = await callLlm(OBSERVATION_PROMPT, input)
  } catch (err) {
    return { ok: false, items: [], reason: `llm-failed: ${err?.message ?? err}` }
  }
  const items = parseObservations(raw)
  if (!items.length) return { ok: false, items: [], reason: 'unparsable' }
  return { ok: true, items }
}

/** 抽取用的行内文字：日期在前，正文在后（LoCoMo 的 --use-date 口径） */
export function embedTextOf(fact, when) {
  const w = String(when ?? '').trim()
  return w ? `${w}. ${fact}` : fact
}

/**
 * 解析结果 → 待写入行（不碰数据库，便于测试）。
 *
 * @param {{speaker: string, fact: string, dia: string}[]} items
 * @param {{when?: string, sessionId?: string, now?: number}} ctx
 */
export function observationRows(items, ctx = {}) {
  const when = String(ctx.when ?? '').trim()
  const rows = []
  for (const it of Array.isArray(items) ? items : []) {
    if (!it?.fact) continue
    // 多来源聚合是价值信号：合并了 N 轮的信息，信息密度更高。
    // 与"归并抬权"同一个道理（MERGE_BOOST），幅度更小，避免把分数推满。
    const diaCount = Number(it.diaCount ?? String(it.dia ?? '').split(',').filter(Boolean).length)
    const sources = Math.max(1, diaCount)
    rows.push({
      // 标题带说话人，注入时一眼能看出归属
      title: `${it.speaker || 'unknown'}: ${it.fact.slice(0, 60)}`,
      // 正文只有 fact——日期不在正文里，避免注入时重复
      text: it.fact,
      speaker: it.speaker || 'unknown',
      evidenceDia: it.dia || '',
      // 日期只进 embedding 输入
      embedText: embedTextOf(it.fact, when),
      sessionId: ctx.sessionId ?? null,
      createdAt: Number.isFinite(ctx.now) ? ctx.now : null,
      diaCount: sources,
    })
  }
  return rows
}
