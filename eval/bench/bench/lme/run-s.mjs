// LongMemEval S 档：把每个 haystack 建成临时记忆库，用我们的检索取 top-k，再作答。
//
// 关键取舍：**不做 LLM 抽取**。500 个 haystack × 40–60 session = 3 万次抽取调用，成本不可接受。
// 所以这一档只用"块"单元（机制 A 验证过的形态）：连续消息按 ~512 token 切块、带日期、不改写。
//
// 同时产出 full-context 基线（同一个 reader，把整个 haystack 塞进去），两臂同一批题可比。
//
// 用法：
//   N=120 node run-s.mjs            # 分层抽样 120 题（先看信号）
//   MODE=fullctx N=120 node run-s.mjs
import fs from 'node:fs'
import { startRun } from '../usage.mjs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const MODE = process.env.MODE ?? 'retrieve'     // retrieve | fullctx
const N = Number(process.env.N ?? 0)
const KBLOCK = Number(process.env.KBLOCK ?? 5)
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const CONC = Number(process.env.CONC ?? 4)
const CPT = 3.2
const TAG = process.env.TAG ? '-' + process.env.TAG : ''
// 时间优先：更新类问题（"现在是多少""最近怎么样"）的答案在**更晚的会话**里。
// 给块打分加一个随会话序递增的偏置，λ 控制强度。
const RECENCY = Number(process.env.RECENCY ?? 0)
// 条件化时间检索：只在问题含"现在/最近/最新"这类线索时，强制把**最新会话**放进上下文。
// 依据：KU 题里 33% 带这类线索；笼统的新旧偏置已实测无效（±1.4pp）。
const LATEST = process.env.LATEST === '1'
const RECENCY_CUE = /\b(now|currently|current|latest|most recent|recently|these days|at the moment|anymore|new)\b/i

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { K } = await import(`${SRC}/core.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

const RULES = [
  'You answer questions about a user, using their past conversation history.',
  'Rules:',
  '- Answer using the history. Infer only what it directly supports',
  '  (e.g. a date given in one place can answer when something happened).',
  '- If the question asks about the CURRENT state and the history shows a change,',
  '  answer with the latest value and say what it changed from.',
  '- Only if the history does not mention the topic at all, reply exactly: no information available',
  '- Answer in one short sentence. Do not explain.',
].join(' ')

const data = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, process.env.DATA ?? 's-subset.json'), 'utf8'))

function sample(list, n) {
  if (!n || n >= list.length) return list
  const by = new Map()
  for (const r of list) {
    const k = String(r.question_id).endsWith('_abs') ? 'abs' : r.question_type
    if (!by.has(k)) by.set(k, [])
    by.get(k).push(r)
  }
  const out = []
  for (const [, l] of by) out.push(...l.slice(0, Math.max(1, Math.round((n * l.length) / list.length))))
  return out.slice(0, n)
}

/** haystack → 块（带日期，连续消息，不重叠）。 */
function blocksOf(rec) {
  const sessions = rec.haystack_sessions ?? []
  const dates = rec.haystack_dates ?? []
  const out = []
  for (let s = 0; s < sessions.length; s++) {
    const when = String(dates[s] ?? '').trim()
    const msgs = sessions[s] ?? []
    let cur = [], curTok = 0
    const flush = () => {
      if (!cur.length) return
      out.push({
        sessIdx: s,
        text: `${when ? `[${when}] ` : ''}session${s + 1}\n${cur.map((m) => `${m.role ?? '?'}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`).join('\n')}`,
      })
      cur = []; curTok = 0
    }
    for (const m of msgs) {
      const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')
      const tk = Math.ceil(txt.length / CPT) + 3
      if (curTok + tk > BLOCK_TOKENS && cur.length) flush()
      cur.push(m); curTok += tk
    }
    flush()
  }
  return out
}

function fullContext(rec) {
  const sessions = rec.haystack_sessions ?? []
  const dates = rec.haystack_dates ?? []
  return sessions.map((msgs, s) => {
    const head = `=== Session${dates[s] ? ` (${dates[s]})` : ''} ===`
    const body = (msgs ?? []).map((m) => `${m.role ?? '?'}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}`).join('\n')
    return `${head}\n${body}`
  }).join('\n\n')
}

const embedder = MODE === 'retrieve'
  ? createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
  : null
if (embedder) await embedder.load()

const recs = sample(data, N)
console.log(`S 档 MODE=${MODE}：${recs.length} 题，K=${KBLOCK} 块`)

async function answerFor(rec) {
  if (MODE === 'fullctx') return { context: fullContext(rec), picked: [] }

  // 纯内存检索：不为每题建 sqlite 库。
  // 原因：每题建库 + 加载 vec 扩展会让进程在第 6 题左右静默崩溃（已复现两次），
  // 而 S 档每题本来就独立，用不上数据库的持久化能力。
  const blocks = blocksOf(rec)
  const qwordsPre = new Set(String(rec.question).toLowerCase().match(/[a-z]{3,}/g) ?? [])

  // 词法预筛：先用问题词在块里的覆盖率挑出候选，只对候选做向量计算。
  // 不做这一步的话每题要嵌入 ~300 块，118 题要跑一个多小时（实测被 300s 超时杀掉）。
  const lexScore = (text) => {
    const seen = new Set()
    let hit = 0
    for (const w of String(text).toLowerCase().match(/[a-z]{3,}/g) ?? []) {
      if (seen.has(w)) continue
      seen.add(w)
      if (qwordsPre.has(w)) hit++
    }
    return qwordsPre.size ? hit / qwordsPre.size : 0
  }
  const PRE = Number(process.env.PRE ?? 60)
  const cand = blocks.map((b, i) => ({ i, lex: lexScore(b.text) }))
    .sort((a, b) => b.lex - a.lex)
    .slice(0, PRE)

  const vecs = new Map()
  for (let i = 0; i < cand.length; i += 32) {
    const slice = cand.slice(i, i + 32)
    const out = await embedder.embed(slice.map((x) => blocks[x.i].text))
    for (let j = 0; j < slice.length; j++) vecs.set(slice[j].i, Float32Array.from(out[j].dense))
  }
  const [q] = await embedder.embed([rec.question])
  const qv = Float32Array.from(q.dense)
  const qwords = new Set(String(rec.question).toLowerCase().match(/[a-z]{3,}/g) ?? [])

  const maxSess = Math.max(1, (rec.haystack_sessions ?? []).length - 1)
  const scored = cand.map(({ i, lex }) => {
    const b = blocks[i]
    let s = 0
    const v = vecs.get(i)
    if (v) for (let k = 0; k < qv.length; k++) s += qv[k] * v[k]
    // 会话越靠后，偏置越大（0..RECENCY）
    const recencyBias = RECENCY * ((blocks[i].sessIdx ?? 0) / maxSess)
    return { i, score: s + 0.5 * lex + recencyBias }
  }).sort((a, b) => b.score - a.score)

  const picked = scored.slice(0, KBLOCK).map((x) => x.i).sort((a, b) => a - b)
  if (process.env.EXPAND === 'session') {
    // 会话扩展：命中块 → 它所在的整个会话（截断到预算）。
    // LoCoMo 上这一步把非对抗从 0.4959 提到 0.5680；S 档每个 haystack 有几十个会话，
    // 用块当注入单位覆盖率太低（5 块 / 200+ 块 ≈ 2.5%）。
    const BUDGET = Number(process.env.SES_BUDGET ?? 12000) * 3.2
    const seen = new Set()
    const parts = []
    let used = 0
    for (const i of picked) {
      const si = blocks[i]?.sessIdx
      if (si == null || seen.has(si)) continue
      seen.add(si)
      const msgs = (rec.haystack_sessions ?? [])[si] ?? []
      const when = String((rec.haystack_dates ?? [])[si] ?? '').trim()
      let body = `${when ? `[${when}] ` : ''}session${si + 1}\n`
      for (const m of msgs) {
        const line = `${m.role ?? '?'}: ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}\n`
        if (used + body.length + line.length > BUDGET) break
        body += line
      }
      used += body.length
      parts.push(body)
      if (used >= BUDGET) break
    }
    if (parts.length) return { context: parts.join('\n\n'), picked, blocks: blocks.length }
  }
  return { context: picked.map((i) => blocks[i].text).join('\n\n'), picked, blocks: blocks.length }
}

async function ask(rec, context) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 120000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: RULES },
          { role: 'user', content: `History:\n${context}\n\nCurrent date: ${rec.question_date ?? ''}\nQuestion: ${rec.question}\nAnswer:` },
        ],
        max_tokens: 400, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const msg = j.choices?.[0]?.message ?? {}
    return String(msg.content || msg.reasoning_content || '').trim()
  } finally { clearTimeout(timer) }
}

const results = new Array(recs.length).fill(null)
let done = 0

async function worker(offset) {
  for (let i = offset; i < recs.length; i += CONC) {
    const rec = recs[i]
    try {
      const { context, blocks } = await answerFor(rec)
      let text = null
      for (let a = 0; a < 2; a++) {
        try { text = await ask(rec, context); break } catch { await new Promise((r) => setTimeout(r, 1000)) }
      }
      // 覆盖率：证据轮的前 40 字符是否真的出现在注入上下文里（子串匹配，不依赖 dia 映射）
      const norm = (x) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, 40)
      const ctxNorm = String(context ?? '').replace(/\s+/g, ' ')
      const evTexts = (rec.evidence ?? []).map((dia) => {
        for (const sess of rec.haystack_sessions ?? []) {
          for (const m of sess ?? []) {
            if (m?.dia_id === dia) return norm(typeof m.content === 'string' ? m.content : JSON.stringify(m.content))
          }
        }
        return ''
      }).filter(Boolean)
      const evidenceInContext = evTexts.some((t) => t.length > 12 && ctxNorm.includes(t))

      const lines = String(text ?? '').split('\n').map((s) => s.trim()).filter(Boolean)
      results[i] = {
        evidenceInContext,
        question_id: rec.question_id,
        question_type: rec.question_type,
        question: rec.question,
        answer: rec.answer,
        is_abs: String(rec.question_id).endsWith('_abs'),
        prediction: (lines[lines.length - 1] ?? 'no information available').slice(0, 240),
        blocks,
      }
    } catch (e) {
      results[i] = { question_id: rec.question_id, prediction: '', error: String(e.message).slice(0, 80) }
    }
    done++
    if (done % 20 === 0) console.error(`  ${done}/${recs.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, recs.length) }, (_, i) => worker(i)))

const out = results.filter(Boolean)
const file = path.join(import.meta.dirname, `preds.s-${MODE}${TAG}.json`)
fs.writeFileSync(file, JSON.stringify(out))
console.log(JSON.stringify({ mode: MODE, n: out.length, out: path.basename(file) }, null, 2))
if (embedder) embedder.release()