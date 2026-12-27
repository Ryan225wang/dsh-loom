// 会话文件的切分规划：把一段对话增量切成「文件 → 节」。
//
// 设计目标（按优先级）：
//   1. 单人可读 —— 打开文件能顺着读，不用在几千行里跳
//   2. 单节可答 —— 一节围绕一个话题，够短以致能整节展开（≤ ~1200 tokens）
//   3. 行锚定稳定 —— 切分只影响"新写入的节"，绝不重排已写出的行
//
// 为什么按"用户发言"切节，而不是按固定轮数或 tool 边界：
//   用户发言是天然的话题边界（一次提问 + AI 的回答 = 一节）。固定轮数会在话题中间切断，
//   切在 assistant 会让"问"和"答"分家。tool 边界更好，但当前 transcript 只保留
//   user/assistant 正文、没有工具调用事件——等它记了 tool-call 再升级。
//
// 三个上限，任一触发就换文件：
//   maxTurnsPerSection  一节最多几轮（默认 12）
//   maxSectionsPerFile  一个文件最多几节（默认 60）
//   maxLinesPerFile     一个文件最多几行（默认 1500）
// 超限时滚动到 `-2`、`-3`，而不是把老内容搬走——搬走会让已有行号失效，行锚定就废了。

export const SEGMENT_DEFAULTS = Object.freeze({
  maxTurnsPerSection: 12,
  maxSectionsPerFile: 60,
  maxLinesPerFile: 1500,
})

function dayOf(turn) {
  const at = Number(turn?.at)
  if (!Number.isFinite(at) || at <= 0) return new Date().toISOString().slice(0, 10)
  return new Date(at).toISOString().slice(0, 10)
}

/** 一轮渲染成 markdown 行。 */
export function renderTurn(turn) {
  const who = turn?.speaker === 'user' ? '用户' : 'AI'
  const text = String(turn?.text ?? '').replace(/\r\n/g, '\n').trim()
  return `**${who}**：${text}`
}

/** 一节标题：取首条用户发言的首句；没有就退回首条内容。 */
export function sectionTitle(turns, max = 60) {
  const first = turns.find((t) => t?.speaker === 'user') ?? turns[0] ?? {}
  const s = String(first.text ?? '').replace(/\s+/g, ' ').trim()
  const m = s.match(/^.*?[。！？.!?]/)
  const picked = (m ? m[0] : s).trim()
  if (!picked) return '(空)'
  return picked.length > max ? picked.slice(0, max) : picked
}

/**
 * 把对话增量规划成「文件 → 节」。
 *
 * @param {{speaker:string,text:string,at?:number}[]} turns
 * @param {object} [opts] sessionId / maxTurnsPerSection / maxSectionsPerFile / maxLinesPerFile / startFileAt
 */
export function planSessionFiles(turns, opts = {}) {
  const list = Array.isArray(turns) ? turns.filter((t) => t && String(t.text ?? '').trim()) : []
  const maxTurns = Number(opts.maxTurnsPerSection) > 0 ? Number(opts.maxTurnsPerSection) : SEGMENT_DEFAULTS.maxTurnsPerSection
  const maxSections = Number(opts.maxSectionsPerFile) > 0 ? Number(opts.maxSectionsPerFile) : SEGMENT_DEFAULTS.maxSectionsPerFile
  const maxLines = Number(opts.maxLinesPerFile) > 0 ? Number(opts.maxLinesPerFile) : SEGMENT_DEFAULTS.maxLinesPerFile
  // DSH 现在的 session id 是 `session-<uuid>`：直接 slice(0,8) 会永远得到 `session-`，
  // 同一天所有会话都写进 `YYYY-MM-DD-session-.md`（串会话 + 自注入排除失效，2026-12-20 实测）。
  // 先去掉 `session-` 前缀，再取 uuid 的前 8 位；仍兼容旧的无前缀 id。
  const sid = String(opts.sessionId ?? 'unknown')
    .replace(/^session-/, '')
    .replace(/[^A-Za-z0-9_-]/g, '')
    .slice(0, 8) || 'unknown'

  const files = []
  if (!list.length) return { files }

  let fileIndex = Number(opts.startFileAt) > 0 ? Number(opts.startFileAt) : 1
  let cur = null

  const openFile = (d) => {
    const rel = fileIndex === 1
      ? `sessions/${d}-${sid}.md`
      : `sessions/${d}-${sid}-${fileIndex}.md`
    const f = { relPath: rel, day: d, index: fileIndex, sections: [], lines: 0 }
    files.push(f)
    return f
  }

  // 切节：用户发言开新节；一节满 maxTurns 强制切
  const sections = []
  let curSec = null
  for (const t of list) {
    const startsNew = !curSec || (t.speaker === 'user' && curSec.startedWithUser && curSec.turns.length > 0)
    if (startsNew) {
      curSec = { turns: [], startedWithUser: t.speaker === 'user' }
      sections.push(curSec)
    }
    curSec.turns.push(t)
    if (curSec.turns.length >= maxTurns) curSec = null
  }

  for (const sec of sections) {
    const body = sec.turns.map(renderTurn).join('\n\n')
    const lineCount = body.split('\n').length
    const needNewFile = !cur
      || cur.sections.length >= maxSections
      || (cur.lines + lineCount + 4) > maxLines
    if (needNewFile) {
      if (cur) fileIndex += 1
      const d = sec.turns[0] ? dayOf(sec.turns[0]) : dayOf(list[0])
      cur = openFile(d)
    }
    cur.sections.push({ title: sectionTitle(sec.turns), body, turns: sec.turns.length })
    cur.lines += lineCount + 4    // 空行 + ## 标题 + 空行 + 尾换行
  }

  return {
    files: files.map((f) => ({ relPath: f.relPath, day: f.day, index: f.index, sections: f.sections })),
  }
}
