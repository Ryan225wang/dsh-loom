// 线索单元（thread）：把"一件事的来龙去脉"抽成一条记忆。
//
// 为什么不是图：我们今天测过四种结构形态（粒度/标签/分组/包装），全部无效；
// 唯一稳定有效的是"改单元里装的信息"（observation +14.9、跨轮聚合 +6.1）。
// 所以线索先只做**单元**，不做图、不加边、不动检索。
//
// 与 observation 的区别：
//   observation = 点（某轮说了什么）
//   thread      = 线（这件事从哪来、卡在哪、最后怎么样）
import { K } from '../lib/core.js'

/** 抽取 prompt：要求给目标、起止、关键节点、当前状态。 */
export const THREAD_PROMPT = [
  'You read a slice of a conversation between a user and an assistant.',
  'Identify the concrete pieces of work ("threads") the USER is pursuing in this slice.',
  'A thread is one goal-driven piece of work: setting up a home server, fixing a network problem,',
  'writing a report, designing a rack, etc. Do NOT treat isolated questions as threads.',
  '',
  'For each thread output:',
  '- title: short noun phrase, the name of the thing being done (<= 20 chars)',
  '- goal: one sentence, what the user wanted to achieve',
  '- status: "ongoing" | "done" | "blocked" | "abandoned"',
  '- t_start / t_end: YYYY-MM-DD (empty string if unknown)',
  '- nodes: 3-8 key steps, in order. Each node:',
  '    kind: "request" | "decision" | "blocker" | "pivot" | "result"',
  '    gist: one short sentence, what happened at this step',
  '- outcome: one sentence, what the current state is',
  '- open_questions: array of unresolved items (may be empty)',
  '',
  'Rules:',
  '- Only include threads that are actually pursued in THIS slice.',
  '- Prefer few threads (1-4) over many fragments.',
  '- Never invent facts. If a field is unknown, use an empty string / empty array.',
  'Output ONLY JSON: {"threads":[{"title":"","goal":"","status":"","t_start":"","t_end":"","nodes":[{"kind":"","gist":""}],"outcome":"","open_questions":[]}]}',
].join('\n')

/** 渲染成一条可读、可检索的记忆正文。 */
export function renderThread(t) {
  const nodes = Array.isArray(t?.nodes) ? t.nodes : []
  const lines = [
    `目标：${t?.goal || '（未记录）'}`,
    `状态：${t?.status || 'ongoing'}`,
    t?.t_start || t?.t_end ? `时间：${t?.t_start || '?'} → ${t?.t_end || '?'}` : '',
    '',
    '经过：',
    ...nodes.map((n, i) => `${i + 1}. [${n?.kind ?? 'step'}] ${String(n?.gist ?? '').trim()}`),
    '',
    `结论：${t?.outcome || '（未记录）'}`,
    Array.isArray(t?.open_questions) && t.open_questions.length
      ? `待办：${t.open_questions.join('；')}`
      : '',
  ]
  return lines.filter((x) => x !== '').join('\n').trim()
}

/** 解析模型输出（容忍围栏与废话）。 */
export function parseThreads(reply) {
  const text = String(reply ?? '')
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return []
  let json
  try { json = JSON.parse(m[0]) } catch { return [] }
  const list = Array.isArray(json?.threads) ? json.threads : []
  const out = []
  for (const t of list) {
    const title = String(t?.title ?? '').trim().slice(0, K.MAX_TITLE)
    const goal = String(t?.goal ?? '').trim()
    if (!title || !goal) continue
    const nodes = (Array.isArray(t?.nodes) ? t.nodes : [])
      .map((n) => ({
        kind: String(n?.kind ?? 'step').trim().slice(0, 16),
        gist: String(n?.gist ?? '').trim().slice(0, 200),
      }))
      .filter((n) => n.gist)
      .slice(0, 8)
    if (nodes.length < 2) continue   // 少于两步不成"线"
    out.push({
      title,
      goal,
      status: ['ongoing', 'done', 'blocked', 'abandoned'].includes(t?.status) ? t.status : 'ongoing',
      t_start: String(t?.t_start ?? '').trim().slice(0, 10),
      t_end: String(t?.t_end ?? '').trim().slice(0, 10),
      nodes,
      outcome: String(t?.outcome ?? '').trim().slice(0, 400),
      open_questions: (Array.isArray(t?.open_questions) ? t.open_questions : [])
        .map((s) => String(s).trim().slice(0, 120)).filter(Boolean).slice(0, 6),
    })
  }
  return out
}

/**
 * 线索 → 记忆行。
 * 用 category='fact' 而不是新建 category：memory 表的 CHECK 是四值枚举，
 * 加第五值要重建表（v14），当前为了一个单元不值得冒这个险。
 * 线索靠 title 前缀「线索：」与 keywords 里的 'thread' 识别。
 */
export function threadRow(t, ctx = {}) {
  const when = t?.t_end || t?.t_start || String(ctx.when ?? '').slice(0, 10)
  return {
    title: `线索：${t.title}`,
    text: renderThread(t),
    category: 'fact',
    keywords: ['thread', '线索', t.status, ...(t.open_questions ?? []).slice(0, 2)],
    importance: 0.75,
    // 标题带状态，注入时一眼看出这件事到哪一步了
    summary: `[${t.status}] ${t.goal}`.slice(0, 160),
    when,
    sessionId: ctx.sessionId ?? null,
  }
}