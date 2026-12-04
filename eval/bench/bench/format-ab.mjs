// 注入格式对照：**同一份检索结果**，只换摆法。
//
// 为什么要做这个实验：
//   我们的召回已经 0.59，F1 只有 0.38；而把记忆单元从"对话轮"换成"上下文完整的事实"，
//   召回几乎不变、F1 却从 0.36 涨到 0.56。说明瓶颈在"证据怎么摆进 prompt"，不在检索。
//   文献里 LongMemEval 的 oracle 实验（检索完美）也显示：仅阅读策略不同就差 10 个绝对点。
//
// 四个变体（同一批 context_texts、同一 reader、temperature=0）：
//   F0 baseline   当前实现：[1] 文本 的纯列表
//   F1 json       结构化：{"memories":[{"id":1,"text":"..."}]}
//   F2 con        Chain-of-Note：逐条标注"是否相关/能回答什么"，再作答
//   F3 reverse    顺序反转（最不相关在前），检验位置效应
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const FORMAT = process.env.FORMAT ?? 'F0'
const CONC = Number(process.env.CONC ?? 16)
const TOPK = Number(process.env.TOPK ?? 5)
const TIMEOUT = Number(process.env.TIMEOUT ?? 60000)
const SRC = process.env.SRC ?? 'fix2.C.json'

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

// 作答规则四个变体完全一致——只换"证据怎么摆"，不换任务定义，
// 否则分不清是格式的作用还是指令的作用。
const RULES = [
  'You answer questions about a long conversation using the memories provided.',
  'Rules:',
  '- If the question asks for a factual detail (who / what / when / where / which / how many),',
  '  answer using ONLY the memories, with exact words from them whenever possible.',
  '  If the detail is not there, reply exactly: no information available',
  '- Only when the question asks what someone WOULD LIKELY do, prefer, feel, or be interested in',
  '  (words like likely, probably, might), you MAY combine the memories with general knowledge.',
  'Answer with a short phrase (at most 10 words). Do not explain.',
].join(' ')

const SYSTEMS = {
  F0: RULES,
  F1: RULES,
  // CoN：必须先写逐条笔记，再给最终答案。
  // 关键是把最终答案的标记写死成 FINAL: —— 否则模型会一直写笔记，
  // 抽取端只能拿到笔记，F2 会假性掉 10 分（第一版就是这么错的）。
  F2: `${RULES} Work in two steps. Step 1: for each memory write one line "Note[i]: <10 words or less: does it answer the question, yes or no>". Step 2: after all notes, write exactly one final line "FINAL: <your answer>". The FINAL line is the only thing that will be read.`,
  F3: RULES,
}

function body0(rec) {
  const mems = (rec.context_texts ?? []).slice(0, TOPK).map((t) => String(t).replace(/\s+/g, ' ').slice(0, 300))
  return mems
}

const FORMATTERS = {
  F0: (rec) => {
    const mems = body0(rec)
    return `Memories:\n${mems.map((t, i) => `[${i + 1}] ${t}`).join('\n') || '(none)'}\n\nQuestion: ${rec.question}\nAnswer:`
  },
  F1: (rec) => {
    const mems = body0(rec)
    const json = JSON.stringify({ memories: mems.map((t, i) => ({ id: i + 1, text: t })) })
    return `Memories (JSON):\n${json}\n\nQuestion: ${rec.question}\nAnswer:`
  },
  F2: (rec) => {
    const mems = body0(rec)
    return `Memories:\n${mems.map((t, i) => `[${i + 1}] ${t}`).join('\n') || '(none)'}\n\nQuestion: ${rec.question}\n\nNotes:`
  },
  F3: (rec) => {
    const mems = body0(rec).reverse()
    return `Memories:\n${mems.map((t, i) => `[${i + 1}] ${t}`).join('\n') || '(none)'}\n\nQuestion: ${rec.question}\nAnswer:`
  },
}

async function ask(rec) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST',
      signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEMS[FORMAT] },
          { role: 'user', content: FORMATTERS[FORMAT](rec) },
        ],
        max_tokens: FORMAT === 'F2' ? 700 : 320,
        temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    return (j.choices?.[0]?.message?.content ?? '').trim()
  } finally {
    clearTimeout(timer)
  }
}

/** 从 CoN 输出里取最终答案；没有 "Answer:" 就取最后一行。 */
function extract(text) {
  const raw = String(text ?? '')
  // CoN 抽 FINAL:；其次 Answer:；都没有才退回最后一行（并标记，便于统计）
  const fin = raw.match(/FINAL\s*[:：]\s*([^\n]+)/i)
  if (fin) return fin[1].trim()
  const ans = raw.match(/Answer\s*[:：]\s*([^\n]+)/i)
  if (ans) return ans[1].trim()
  const lines = raw.split('\n').map((s) => s.trim()).filter(Boolean)
  return lines.length ? lines[lines.length - 1] : ''
}

const recs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, SRC), 'utf8'))
console.log(`FORMAT=${FORMAT} 题数=${recs.length} 源=${SRC}`)

const out = []
let done = 0, failed = 0
const t0 = Date.now()

async function worker(offset) {
  for (let i = offset; i < recs.length; i += CONC) {
    const rec = recs[i]
    let text = null
    for (let attempt = 0; attempt < 3; attempt++) {
      try { text = await ask(rec); break } catch { await new Promise((r) => setTimeout(r, 800)) }
    }
    if (text === null) { failed++; continue }
    out.push({ ...rec, prediction: extract(text), raw: process.env.KEEP_RAW ? text : undefined })
    done++
    if ((done + failed) % 400 === 0) console.error(`  ${done + failed}/${recs.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, recs.length) }, (_, i) => worker(i)))

// 保序输出，便于与源文件对齐
const byQ = new Map(out.map((r) => [`${r.question}|${r.category}`, r]))
const ordered = recs.map((r) => byQ.get(`${r.question}|${r.category}`) ?? { ...r, prediction: 'no information available' })

fs.writeFileSync(
  path.join(import.meta.dirname, `preds.fmt-${FORMAT}.json`),
  JSON.stringify(ordered.map(({ raw, ...rest }) => rest)),
)
console.log(JSON.stringify({
  format: FORMAT, n: ordered.length, failed,
  sec: +((Date.now() - t0) / 1000).toFixed(0),
  out: `preds.fmt-${FORMAT}.json`,
}, null, 2))