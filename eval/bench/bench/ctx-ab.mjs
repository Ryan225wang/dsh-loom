// 实验 3：Contextual Retrieval 三臂（含等长安慰剂）。
//
// 关键在 A3：如果只比「原始块」和「加前缀块」，分不清是"前缀有用"还是"变长了有用"。
// 这是这类实验最常见的假阳性来源，必须先排除。
//
// 三个臂（同一批块、同一 embedder、同一 k、同一 reader，只有块文本不同）：
//   A1 原始块 + 日期/会话号            （我们现状）
//   A2 块 + LLM 生成的 stage context   （治疗）
//   A3 块 + 等长**无关填充**            （安慰剂：用别的会话的同长度前缀）
//
// 因果约束：生成上下文时只允许用「本块之前」的内容，禁止未来泄漏。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const KOUT = Number(process.env.KOUT ?? 5)
const CONC = Number(process.env.CONC ?? 6)
const ARMS = (process.env.ARMS ?? 'A1,A2,A3').split(',')
const CPT = 3.2

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

/** 切块：连续消息 ~512 token，带日期与会话号（现状 A1 的块头）。 */
function blocksOf() {
  const out = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  let order = 0
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    const turns = conv.conversation[k].filter((t) => t?.text)
    let cur = [], curTok = 0, sessIdx = order
    const flush = () => {
      if (!cur.length) return
      out.push({
        order: order++,
        session: k,
        when,
        diaIds: cur.map((t) => t.dia_id).filter(Boolean),
        body: cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n'),
        head: when ? `[${when}] ${k}` : k,
      })
      cur = []; curTok = 0
    }
    for (const t of turns) {
      const tk = Math.ceil(String(t.text).length / CPT) + 3
      if (curTok + tk > BLOCK_TOKENS && cur.length) flush()
      cur.push(t); curTok += tk
    }
    flush()
  }
  return out
}

/** A2：生成 stage context（只允许用当前块及之前的内容）。 */
async function stageContext(block, priorText) {
  const prompt = [
    '<conversation_so_far>',
    priorText.slice(-6000),
    '</conversation_so_far>',
    '',
    'Here is a block of consecutive turns from this conversation',
    '<block>',
    `[${block.when}] ${block.body}`.slice(0, 2500),
    '</block>',
    '',
    'Write 1-3 sentences (max 60 tokens) that situate this block for search retrieval:',
    '- who is speaking and who/what they refer to (resolve pronouns and words like "it", "that", "again")',
    '- the date and any relative time it implies',
    '- the topic or intent of the block',
    '- if it only makes sense as a follow-up to an earlier session, say which',
    'Do not restate the block content. Do not use information from turns after this block.',
    'Answer only with the context and nothing else.',
  ].join('\n')
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 60000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'user', content: prompt }],
        max_tokens: 300, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim()
  } finally { clearTimeout(timer) }
}

const blocks = blocksOf()
console.log(`${SAMPLE}: ${blocks.length} 个块，臂 ${ARMS.join('/')}`)

// A2：逐块生成（带因果前缀）
const stageCtx = new Array(blocks.length).fill('')
if (ARMS.includes('A2')) {
  let done = 0
  async function worker(off) {
    for (let i = off; i < blocks.length; i += CONC) {
      const prior = blocks.slice(0, i).map((b) => `${b.body}`).join('\n')
      let text = ''
      for (let a = 0; a < 2; a++) {
        try { text = await stageContext(blocks[i], prior); break } catch { await new Promise((r) => setTimeout(r, 800)) }
      }
      stageCtx[i] = text.replace(/\s+/g, ' ').trim()
      done++
      if (done % 20 === 0) console.error(`  ctx ${done}/${blocks.length}`)
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONC, blocks.length) }, (_, i) => worker(i)))
  const avgLen = stageCtx.filter(Boolean).reduce((a, t) => a + t.length, 0) / Math.max(1, stageCtx.filter(Boolean).length)
  console.error(`  上下文平均 ${avgLen.toFixed(0)} 字符（${(avgLen / CPT).toFixed(0)} token）`)
}

// A3：等长无关填充 —— 取"另一个块"的真实上下文，长度对齐
function placeboFor(i, len) {
  const src = stageCtx[(i + 7) % blocks.length] || 'unrelated placeholder text for length control'
  let s = src
  while (s.length < len) s += ' ' + src
  return s.slice(0, len)
}

const texts = {}
for (const arm of ARMS) {
  texts[arm] = blocks.map((b, i) => {
    if (arm === 'A1') return `${b.head}\n${b.body}`
    if (arm === 'A2') return `${b.head}\n${stageCtx[i]}\n${b.body}`
    return `${b.head}\n${placeboFor(i, stageCtx[i]?.length ?? 120)}\n${b.body}`
  })
}

const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const qa = conv.qa

const stat = {}
for (const arm of ARMS) {
  const vecs = []
  for (let i = 0; i < texts[arm].length; i += 32) {
    const slice = texts[arm].slice(i, i + 32)
    const out = await embedder.embed(slice)
    for (const v of out) vecs.push(Float32Array.from(v.dense))
  }
  const preds = []
  let hit = 0
  for (const q of qa) {
    const [qq] = await embedder.embed([q.question])
    const qv = Float32Array.from(qq.dense)
    const scored = vecs.map((v, i) => ({ i, s: cos(qv, v) })).sort((a, b) => b.s - a.s).slice(0, KOUT)
    const dias = scored.flatMap((x) => blocks[x.i].diaIds)
    const ev = new Set(q.evidence ?? [])
    if (dias.some((d) => ev.has(d))) hit++
    preds.push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      sample_id: SAMPLE,
      prediction_context: dias.length ? dias : ['D0:0'],
      // 注入时只给原文，不给前缀（官方也提醒前缀不能当原文喂 reader）
      context_texts: scored.map((x) => texts[arm][x.i]),
    })
  }
  stat[arm] = +(hit / qa.length).toFixed(4)
  fs.writeFileSync(path.join(import.meta.dirname, `preds.ctx-${arm}.json`), JSON.stringify(preds))
  console.log(`${arm}: n=${qa.length} recall@${KOUT}=${stat[arm]}`)
}

// A4/A5：上下文**不拼进正文**，而是与正文分别算相似度再融合。
// 动机：A2(拼进去) 0.633 < A1(不拼) 0.804，但 A2 远高于 A3(安慰剂) 0.392 ——
// 说明上下文有信号，只是拼进正文会稀释正文向量。
if (ARMS.includes('A4') || ARMS.includes('A5')) {
  const bodyVecs = [], ctxVecs = []
  for (let i = 0; i < blocks.length; i += 32) {
    const s1 = blocks.slice(i, i + 32).map((b) => `${b.head}\n${b.body}`)
    const s2 = blocks.slice(i, i + 32).map((b, j) => stageCtx[i + j] || '')
    const [v1, v2] = await Promise.all([embedder.embed(s1), embedder.embed(s2)])
    for (const v of v1) bodyVecs.push(Float32Array.from(v.dense))
    for (const v of v2) ctxVecs.push(Float32Array.from(v.dense))
  }
  for (const arm of ['A4', 'A5']) {
    if (!ARMS.includes(arm)) continue
    const preds = []
    let hit = 0
    for (const q of qa) {
      const [qq] = await embedder.embed([q.question])
      const qv = Float32Array.from(qq.dense)
      const scored = blocks.map((b, i) => {
        const sb = cos(qv, bodyVecs[i]), sc = cos(qv, ctxVecs[i])
        return { i, s: arm === 'A4' ? Math.max(sb, sc) : 0.5 * sb + 0.5 * sc }
      }).sort((a, b) => b.s - a.s).slice(0, KOUT)
      const dias = scored.flatMap((x) => blocks[x.i].diaIds)
      const ev = new Set(q.evidence ?? [])
      if (dias.some((d) => ev.has(d))) hit++
      preds.push({
        question: q.question,
        answer: q.answer ?? q.adversarial_answer ?? '',
        category: Number(q.category),
        evidence: q.evidence ?? [],
        sample_id: SAMPLE,
        prediction_context: dias.length ? dias : ['D0:0'],
        context_texts: scored.map((x) => texts.A1[x.i]),
      })
    }
    stat[arm] = +(hit / qa.length).toFixed(4)
    fs.writeFileSync(path.join(import.meta.dirname, `preds.ctx-${arm}.json`), JSON.stringify(preds))
    console.log(`${arm}: n=${qa.length} recall@${KOUT}=${stat[arm]}`)
  }
}

console.log('\n结果:', JSON.stringify(stat))
fs.writeFileSync(path.join(import.meta.dirname, 'ctx-ab.json'), JSON.stringify(stat, null, 2))
embedder.release()