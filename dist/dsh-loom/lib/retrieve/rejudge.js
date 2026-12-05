// 读时重判：对候选批量问两个问题——要不要用、是否已过时。
//
// 为什么值得做：写入时的 supersede 只判"写入那一刻"；
// 而一条记录是否过时、是否与当前问题相关，取决于**现在问的是什么**。
//
// 成本纪律：一次调用判全部候选（不是每条一次），默认最多 12 条、4 秒超时、
// 失败静默回落——判分永远不能把检索拖垮。
//
// 候选一律用 **id 引用**（c0/c1…），不用数组下标：
// Mnemon 的源码注释明确记录过，位置引用会显著削弱判定的区分度。

/** 构造一次批量判定请求（纯函数，可单测）。 */
export function buildJudgePrompt(query, candidates, opts = {}) {
  const maxItems = Math.max(1, Math.min(opts.max ?? 12, candidates.length))
  const items = candidates.slice(0, maxItems).map((c, i) => ({
    id: `c${i}`,
    text: String(c.text ?? c.title ?? '').slice(0, opts.itemChars ?? 300),
  }))
  const system = [
    'You judge whether memories should be used to answer a question.',
    'For each item answer two questions:',
    '  n: does it give a fact, constraint, plan, status, preference or procedure that the question asks about, depends on, or clearly continues?',
    '  s: is it no longer current because something later changes, cancels or completes it? Old, similar, or mentioned again does NOT count as changed.',
    'Rules:',
    '- Judge every item independently.',
    '- Answer with JSON only: {"c0":{"n":0.0,"s":0.0},"c1":{...}} where n and s are probabilities in [0,1].',
    '- Use the item id exactly as given; never refer to items by position.',
  ].join('\n')
  const user = `Question: ${String(query ?? '').slice(0, 400)}\n\nItems:\n${items.map((it) => `- id=${it.id}: ${it.text.replace(/\s+/g, ' ')}`).join('\n')}`
  return { system, user, ids: items.map((it) => it.id), count: items.length }
}

/** 解析模型返回的 JSON（纯函数）。解析不出来的条目按"不判"处理（null）。 */
export function parseJudgeResponse(text, count) {
  const out = Array.from({ length: count }, () => null)
  if (!text) return out
  let raw = String(text)
  // 容忍 ```json 围栏与前后废话
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) raw = fence[1]
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return out
  let parsed
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return out
  }
  if (!parsed || typeof parsed !== 'object') return out
  for (let i = 0; i < count; i++) {
    const v = parsed[`c${i}`]
    if (!v || typeof v !== 'object') continue
    const n = Number(v.n)
    const s = Number(v.s)
    out[i] = {
      needed: Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : null,
      superseded: Number.isFinite(s) ? Math.min(1, Math.max(0, s)) : null,
    }
  }
  return out
}

/**
 * 把判定结果并回候选（纯函数）。
 *
 * ★ 字段约定来自 rank()：候选是 `{ id, rank, base, final, row }`
 *   · `base`   —— 相关性基数，admit() 用它判"够不够格"
 *   · `final`  —— 加权后的排序分，mmr() 用 lambda * final 选最终条目
 *   所以重判必须**同时改这两个**，否则判定是 inert 的（只改一个不存在的字段名，
 *   排序与选择都看不到变化——这是 QA 抓到的 BUG-2）。
 *
 * delta = wNeeded·P(needed) − wSuperseded·P(superseded)，两个字段同加同减，各自 clamp。
 */
export function applyJudgements(candidates, judgements, opts = {}) {
  const wN = Number(opts.wNeeded ?? 0.45)
  const wS = Number(opts.wSuperseded ?? 0.35)
  if (!Array.isArray(candidates) || !candidates.length) return candidates ?? []
  if (!Array.isArray(judgements) || !judgements.length) return candidates
  const clamp01 = (v) => Math.max(0, Math.min(1, v))
  return candidates.map((c, i) => {
    const j = judgements[i]
    if (!j || (j.needed == null && j.superseded == null)) return { ...c, rejudged: null }
    const delta = (j.needed == null ? 0 : wN * j.needed) - (j.superseded == null ? 0 : wS * j.superseded)
    const base = Number.isFinite(Number(c.base)) ? Number(c.base) : Number(c.score ?? 0)
    const final = Number.isFinite(Number(c.final)) ? Number(c.final) : base
    return {
      ...c,
      base: clamp01(base + delta),
      final: clamp01(final + delta),
      // 兼容旧调用方：score 与 final 同步，避免两套字段各说各话
      score: clamp01(final + delta),
      rejudged: { needed: j.needed, superseded: j.superseded },
      rejudgeDelta: Number(delta.toFixed(4)),
    }
  })
}
