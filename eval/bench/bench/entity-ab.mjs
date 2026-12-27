// 实体消解（A）：把"这个人出现在哪些会话"变成选择依据，而不是新增检索通道。
//
// 为什么不走通道：实体通道我们实测 −2.7，Mem0 自家的 graph 变体也多跳 −4.3。
// 走"会话选择"的理由：我们输给天花板的 146 题里，18% 是选错、
// 36% 是证据在上下文里但读不出来 —— 后者靠更多同主题上下文往往能救。
//
// 两臂（同一批题、同一 reader）：
//   base   按块相似度取 top-K 会话
//   entity base + 问题里出现的人物所在会话（按出现次数排序，受预算约束）
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const SESS_BUDGET = Number(process.env.SES_BUDGET ?? 12000) * 3.2
const MAXSESS = Number(process.env.MAXSESS ?? 4)
const BASE_SESS = Number(process.env.BASE_SESS ?? 2)   // base 臂取几个会话（等上下文对照用）
const CPT = 3.2

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

// ---- 实体索引：谁出现在哪个会话（名字 + 代词归属）----
const sessions = []
const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
const names = new Set()
for (const k of keys) {
  const turns = conv.conversation[k].filter((t) => t?.text)
  const words = new Set()
  for (const t of turns) {
    // 说话人一定是参与者
    if (t.speaker) { names.add(String(t.speaker)); words.add(String(t.speaker)) }
    const text = String(t.text)
    // 只收"句中大写词"：句首大写是普通英文句法，会把 Hey/Good/What 全收进来
    for (const m of text.matchAll(/(?<![.!?]\s)(?<![.!?])\b([A-Z][a-z]{2,})\b/g)) {
      names.add(m[1]); words.add(m[1])
    }
  }
  sessions.push({ key: k, when: String(conv.conversation[`${k}_date_time`] ?? '').trim(), turns, words })
}
// 说话人本身就是参与者；其余大写词里只保留在多个会话出现过的（过滤掉句首普通词）
const freq = new Map()
for (const s of sessions) for (const w of s.words) freq.set(w, (freq.get(w) ?? 0) + 1)
// 只保留"问题里真出现过"的名字：实体层的唯一用途就是匹配问题，
// 不参与匹配的候选（Hey/Wow/The/Thanks 这类句首词）收进来只会污染。
const qText = conv.qa.map((q) => String(q.question).toLowerCase()).join(' ')
const STOP_NAMES = new Set(['the', 'that', 'this', 'there', 'they', 'then', 'these', 'those', 'what', 'when', 'where', 'which', 'who', 'how', 'hey', 'wow', 'thanks', 'good', 'great', 'nice', 'yeah', 'yes', 'okay', 'well', 'just', 'like', 'also', 'and', 'but', 'for', 'with', 'you', 'your', 'can', 'could', 'would', 'should', 'have', 'has', 'was', 'were', 'are', 'not', 'all', 'any', 'some', 'one', 'two'])
const raw = [...names]
  .filter((n) => (freq.get(n) ?? 0) >= 3)
  .filter((n) => n.length > 2 && !STOP_NAMES.has(n.toLowerCase()) && qText.includes(n.toLowerCase()))

// 别名归并：短名是长名前缀（且够长）→ 视为同一实体的别名（Mel → Melanie）
const participants = []
const aliases = new Map()   // canonical → Set(别名)
for (const n of raw.sort((a, b) => b.length - a.length)) {
  const parent = participants.find((p) => p.toLowerCase().startsWith(n.toLowerCase()) || n.toLowerCase().startsWith(p.toLowerCase()))
  if (parent) {
    aliases.get(parent).add(n)
    continue
  }
  participants.push(n)
  aliases.set(n, new Set([n]))
}
console.log(`${SAMPLE}: ${sessions.length} 个会话 | 实体 ${participants.length}: ` +
  participants.map((p) => (aliases.get(p).size > 1 ? `${p}(${[...aliases.get(p)].join('/')})` : p)).join(', '))

// ---- 切块（用于相似度排序）----
const blocks = []
for (let si = 0; si < sessions.length; si++) {
  const s = sessions[si]
  let cur = [], curTok = 0
  const flush = () => {
    if (!cur.length) return
    blocks.push({
      sess: si,
      text: `${s.when ? `[${s.when}] ` : ''}${s.key}\n${cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n')}`,
    })
    cur = []; curTok = 0
  }
  for (const t of s.turns) {
    const tk = Math.ceil(String(t.text).length / CPT) + 3
    if (curTok + tk > BLOCK_TOKENS && cur.length) flush()
    cur.push(t); curTok += tk
  }
  flush()
}
const vecs = []
for (let i = 0; i < blocks.length; i += 32) {
  const out = await embedder.embed(blocks.slice(i, i + 32).map((b) => b.text))
  for (const v of out) vecs.push(Float32Array.from(v.dense))
}
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

function renderSession(si, cap) {
  const s = sessions[si]
  let body = `${s.when ? `[${s.when}] ` : ''}${s.key}\n`
  for (const t of s.turns) {
    const line = `${t.speaker ?? '?'}: ${t.text}\n`
    if (body.length + line.length > cap) break
    body += line
  }
  return body
}

const preds = { base: [], entity: [] }
let hit = { base: 0, entity: 0 }
const qa = conv.qa

for (const q of qa) {
  const [qq] = await embedder.embed([q.question])
  const qv = Float32Array.from(qq.dense)
  const scored = blocks.map((b, i) => ({ i, s: cos(qv, vecs[i]) })).sort((a, b) => b.s - a.s)
  const baseSess = []
  for (const x of scored) {
    if (baseSess.length >= BASE_SESS) break
    const si = blocks[x.i].sess
    if (!baseSess.includes(si)) baseSess.push(si)
  }

  // 实体臂：问题里提到的人 → 他/她出现的会话，按"问题实体命中数"排序
  const qLower = String(q.question).toLowerCase()
  // 问题里出现任一别名，都算提到了这个实体
  const mentioned = participants.filter((p) =>
    [...aliases.get(p)].some((a) => qLower.includes(a.toLowerCase())),
  )
  const entitySess = [...baseSess]
  if (mentioned.length) {
    const cand = sessions
      .map((s, si) => ({
        si,
        // 会话里出现该实体的任一别名都算
        n: mentioned.filter((m) => [...aliases.get(m)].some((a) => s.words.has(a))).length,
      }))
      .filter((x) => x.n > 0 && !entitySess.includes(x.si))
      .sort((a, b) => b.n - a.n)
    for (const x of cand) {
      if (entitySess.length >= MAXSESS) break
      entitySess.push(x.si)
    }
  }

  const ev = new Set(q.evidence ?? [])
  for (const [arm, sessList] of [['base', baseSess], ['entity', entitySess]]) {
    const ctx = sessList.map((si) => renderSession(si, Math.max(1200, SESS_BUDGET / sessList.length))).join('\n\n')
    const dias = sessList.flatMap((si) => sessions[si].turns.map((t) => t.dia_id).filter(Boolean))
    if (dias.some((d) => ev.has(d))) hit[arm]++
    preds[arm].push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      sample_id: SAMPLE,
      prediction_context: dias.length ? dias : ['D0:0'],
      context_texts: [ctx.slice(0, SESS_BUDGET)],
    })
  }
}

for (const arm of ['base', 'entity']) {
  fs.writeFileSync(path.join(import.meta.dirname, `preds.ent-${arm}.json`), JSON.stringify(preds[arm]))
  console.log(`${arm}: n=${qa.length} 证据覆盖=${(hit[arm] / qa.length).toFixed(4)} | 平均会话数=${(preds[arm].reduce((a, p) => a + p.prediction_context.length, 0) / qa.length).toFixed(0)} dia`)
}
embedder.release()