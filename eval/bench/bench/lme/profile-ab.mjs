// user profile 层验证：把散落多处的偏好聚合成一份画像，注入时优先给画像。
//
// 为什么做：LongMemEval preference 类我们 42.9% vs full-context 71.4%（差 28.5），
// 是所有题型里最大缺口。这类题问的是"我可能喜欢什么"，需要跨会话聚合，
// 而不是"找出说过这句话的那一段"——检索再准也给不出画像。
//
// 两臂同跑（同一批题、同一 reader）：
//   base   会话扩展（当前最优）
//   prof   = base + 画像块
//
// 画像构建是**与问题无关**的：从固定抽样的若干 session 里抽用户属性，
// 这样才符合"画像持续存在"的产品语义，而不是针对问题现编。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const KBLOCK = Number(process.env.KBLOCK ?? 8)
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const SESS_BUDGET = Number(process.env.SES_BUDGET ?? 12000)
const PROFILE_SESSIONS = Number(process.env.PROFILE_SESSIONS ?? 12)
const CONC = Number(process.env.CONC ?? 3)
const N = Number(process.env.N ?? 0)
const CPT = 3.2

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const data = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'pref-subset.json'), 'utf8'))
const recs = N ? data.slice(0, N) : data
console.log(`preference 题 ${recs.length} 道；画像从 ${PROFILE_SESSIONS} 个 session 抽取`)

const RULES = [
  'You answer questions about a user, using their past conversation history and a profile of them.',
  'Rules:',
  '- Use the profile for preferences, habits, tools and goals; use the history for specifics.',
  '- Answer in one short sentence.',
].join(' ')

async function callChat(system, user, maxTokens = 500) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 120000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        max_tokens: maxTokens, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim()
  } finally { clearTimeout(timer) }
}

function renderSession(rec, idx, cap = 2200) {
  const msgs = (rec.haystack_sessions ?? [])[idx] ?? []
  const when = String((rec.haystack_dates ?? [])[idx] ?? '').trim()
  let body = `${when ? `[${when}] ` : ''}session${idx + 1}\n`
  for (const m of msgs) {
    const line = `${m.role ?? '?'}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}\n`
    if (body.length + line.length > cap) break
    body += line
  }
  return body
}

/** 与问题无关的画像：固定取前 N 个 session（不依赖检索结果，避免"针对问题现编"）。 */
async function buildProfile(rec) {
  const n = Math.min(PROFILE_SESSIONS, (rec.haystack_sessions ?? []).length)
  const ctx = Array.from({ length: n }, (_, i) => renderSession(rec, i, 1400)).join('\n\n').slice(0, 24000)
  const out = await callChat(
    'You maintain a user profile. Output at most 12 bullet points about the user (identity, work, tools, habits, preferences, goals). Each bullet: "field: value". Only include what the history supports. No preamble.',
    `History excerpts:\n${ctx}`,
    700,
  )
  return out.split('\n').map((s) => s.replace(/^\s*[-*]\s*/, '').trim()).filter((s) => s.length > 4 && s.includes(':')).slice(0, 12)
}

const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
function blocksOf(rec) {
  const out = []
  const sessions = rec.haystack_sessions ?? []
  const dates = rec.haystack_dates ?? []
  for (let s = 0; s < sessions.length; s++) {
    const when = String(dates[s] ?? '').trim()
    let cur = [], curTok = 0
    const flush = () => {
      if (!cur.length) return
      out.push({ sessIdx: s, text: `${when ? `[${when}] ` : ''}session${s + 1}\n${cur.map((m) => `${m.role ?? '?'}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`).join('\n')}` })
      cur = []; curTok = 0
    }
    for (const m of sessions[s] ?? []) {
      const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      const tk = Math.ceil(txt.length / CPT) + 3
      if (curTok + tk > BLOCK_TOKENS && cur.length) flush()
      cur.push(m); curTok += tk
    }
    flush()
  }
  return out
}

async function answerBoth(rec) {
  const blocks = blocksOf(rec)
  const qwords = new Set(String(rec.question).toLowerCase().match(/[a-z]{3,}/g) ?? [])
  const lexScore = (text) => {
    const seen = new Set(); let hit = 0
    for (const w of String(text).toLowerCase().match(/[a-z]{3,}/g) ?? []) {
      if (seen.has(w)) continue
      seen.add(w); if (qwords.has(w)) hit++
    }
    return qwords.size ? hit / qwords.size : 0
  }
  const cand = blocks.map((b, i) => ({ i, lex: lexScore(b.text) })).sort((a, b) => b.lex - a.lex).slice(0, 60)
  const vecs = new Map()
  for (let i = 0; i < cand.length; i += 32) {
    const slice = cand.slice(i, i + 32)
    const out = await embedder.embed(slice.map((x) => blocks[x.i].text))
    for (let j = 0; j < slice.length; j++) vecs.set(slice[j].i, Float32Array.from(out[j].dense))
  }
  const [q] = await embedder.embed([rec.question])
  const qv = Float32Array.from(q.dense)
  const scored = cand.map(({ i, lex }) => {
    const v = vecs.get(i)
    let s = 0
    if (v) for (let k = 0; k < qv.length; k++) s += qv[k] * v[k]
    return { i, s: s + 0.4 * lex }
  }).sort((a, b) => b.s - a.s)

  // 会话扩展
  const picked = scored.slice(0, KBLOCK).map((x) => x.i)
  const seen = new Set(); const parts = []; let used = 0
  const BUDGET = SESS_BUDGET * CPT
  for (const i of picked) {
    const si = blocks[i]?.sessIdx
    if (si == null || seen.has(si)) continue
    seen.add(si)
    const body = renderSession(rec, si, Math.max(1200, BUDGET - used))
    used += body.length
    parts.push(body)
    if (used >= BUDGET) break
  }
  const sessionCtx = parts.join('\n\n')

  // 画像（与问题无关）
  let profile = []
  try { profile = await buildProfile(rec) } catch { profile = [] }
  const profileText = profile.length ? `User profile:\n${profile.map((p) => `- ${p}`).join('\n')}` : ''

  // 检索式画像：把画像条目当检索单元，按与问题的相似度取 top-3。
  // 动机：整块注入的边界是"这个用户"，而问题只关心其中一个属性。
  let profTop = []
  if (profile.length) {
    try {
      const pv = await embedder.embed(profile.map((f) => f))
      const scored = profile.map((f, i) => ({ f, s: cos(qv, Float32Array.from(pv[i].dense)) }))
        .sort((a, b) => b.s - a.s)
      profTop = scored.slice(0, Number(process.env.PROFILE_TOPK ?? 3)).map((x) => x.f)
    } catch { profTop = profile.slice(0, 3) }
  }

  const ask = async (withProfile) => {
    let pf = ''
    if (withProfile === true) pf = profileText
    else if (withProfile === 'top') pf = profTop.length ? `User profile (relevant):\n${profTop.map((p) => `- ${p}`).join('\n')}` : ''
    const user = `${pf ? `${pf}\n\n` : ''}History:\n${sessionCtx}\n\nQuestion: ${rec.question}\nAnswer:`
    const text = await callChat(RULES, user, 400)
    const lines = text.split('\n').map((s) => s.trim()).filter(Boolean)
    return (lines[lines.length - 1] ?? '').slice(0, 240)
  }

  return {
    base: await ask(false),
    prof: await ask(true),
    profk: await ask('top'),
    fields: profile.length,
    picked: profTop.length,
  }
}

const out = new Array(recs.length).fill(null)
let done = 0
async function worker(offset) {
  for (let i = offset; i < recs.length; i += CONC) {
    const rec = recs[i]
    try {
      const { base, prof, profk, fields, picked } = await answerBoth(rec)
      out[i] = {
        question_id: rec.question_id,
        question_type: rec.question_type,
        question: rec.question,
        answer: rec.answer,
        is_abs: false,
        fields,
        pred_base: base,
        pred_prof: prof,
        pred_profk: profk,
        picked,
      }
    } catch (e) { out[i] = { question_id: rec.question_id, error: String(e.message).slice(0, 80) } }
    done++
    if (done % 5 === 0) console.error(`  ${done}/${recs.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, recs.length) }, (_, i) => worker(i)))

const clean = out.filter(Boolean)
fs.writeFileSync(path.join(import.meta.dirname, 'preds.profile.json'), JSON.stringify(clean))
// 拆成两份给 judge 用（judge 读 prediction 字段）
for (const arm of ['base', 'prof', 'profk']) {
  fs.writeFileSync(
    path.join(import.meta.dirname, `preds.pref-${arm}.json`),
    JSON.stringify(clean.map((r) => ({ question_id: r.question_id, question_type: r.question_type, question: r.question, answer: r.answer, is_abs: false, prediction: r[`pred_${arm}`] ?? 'no information available' }))),
  )
}
console.log(JSON.stringify({
  n: clean.length,
  avgFields: +(clean.reduce((a, b) => a + (b.fields ?? 0), 0) / clean.length).toFixed(1),
}, null, 2))
embedder.release()