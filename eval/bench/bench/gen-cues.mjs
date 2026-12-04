// 为每个记忆块生成"预期查询"（编码特异性的工程化）。
//
// 认知依据（Tulving & Thomson 1973）：提取成功率取决于**线索是否在编码时被编码进痕迹**，
// 而不取决于线索与内容的语义相似度。
// 工程含义：读时的 query expansion（HyDE / 改写）有天花板——它恢复不了从未被编码的线索；
// 写时生成线索则没有这个上限。
//
// 这里只对"块"生成（facts 太多，先验证机制）。输出 {blockKey, questions[]}。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 8)
const NQ = Number(process.env.NQ ?? 5)
const TIMEOUT = Number(process.env.TIMEOUT ?? 60000)
const OUT = process.env.OUT ?? 'cues-blocks.json'

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))

const SYSTEM = [
  'You write the questions a future user might ask that this excerpt answers.',
  'Rules:',
  `- Exactly ${NQ} questions, one per line, no numbering, no bullet marks.`,
  '- Each must be answerable from the excerpt alone.',
  '- Vary the phrasing: some broad, some specific, some asking when/who/how many.',
  '- Prefer the words a person would actually use, not the excerpt’s wording.',
  '- No preamble, no explanation, questions only.',
].join(' ')

/** 与 blocks-ab.mjs 完全一致的切块（保证 key 能对上）。 */
const CPT = 3.2
const BLOCK_TOKENS = 512
function blocksOf(conv) {
  const out = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    const turns = conv.conversation[k].filter((t) => t?.text)
    let cur = [], curTok = 0
    const flush = () => {
      if (!cur.length) return
      const idx = out.length
      out.push({
        key: `${conv.sample_id}|${k}|${idx}`,
        text: `${when ? `[${when}] ` : ''}${k}\n${cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n')}`,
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

const blocks = convs.flatMap(blocksOf)
console.log(`为 ${blocks.length} 个块生成预期查询（每块 ${NQ} 条）…`)

// 断点续跑
let done = {}
if (fs.existsSync(path.join(import.meta.dirname, OUT))) {
  try {
    for (const r of JSON.parse(fs.readFileSync(path.join(import.meta.dirname, OUT), 'utf8'))) done[r.key] = r
    console.log(`  续跑：已完成 ${Object.keys(done).length}`)
  } catch {}
}

async function askSafe(text) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), TIMEOUT)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Excerpt:\n${text.slice(0, 3500)}` },
        ],
        max_tokens: 400, temperature: 0.3,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    return (j.choices?.[0]?.message?.content ?? '').trim()
  } finally { clearTimeout(timer) }
}

const todo = blocks.filter((b) => !done[b.key])
let ok = 0, failed = 0
const t0 = Date.now()

async function worker(offset) {
  for (let i = offset; i < todo.length; i += CONC) {
    const b = todo[i]
    let text = null
    for (let a = 0; a < 3; a++) {
      try { text = await askSafe(b.text); break } catch { await new Promise((r) => setTimeout(r, 1000)) }
    }
    if (text == null) { failed++; continue }
    const qs = text.split('\n')
      .map((s) => s.replace(/^\s*[-*\d.)]+\s*/, '').trim())
      // 放宽：有些好问题不带问号（"Tell me when X happened."），只要求够长且像问题
      .filter((s) => s.length > 8 && (/\?|？/.test(s) || /^(who|what|when|where|which|how|did|does|is|was|tell|list)\b/i.test(s)))
      .slice(0, NQ)
    if (!qs.length) { failed++; continue }
    done[b.key] = { key: b.key, questions: qs }
    ok++
    if ((ok + failed) % 100 === 0) console.error(`  ${ok + failed}/${todo.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, (_, i) => worker(i)))

const all = Object.values(done)
fs.writeFileSync(path.join(import.meta.dirname, OUT), JSON.stringify(all, null, 0))
console.log(JSON.stringify({
  blocks: blocks.length, generated: all.length, ok, failed,
  avgQuestions: +(all.reduce((a, b) => a + b.questions.length, 0) / Math.max(1, all.length)).toFixed(1),
  sec: +((Date.now() - t0) / 1000).toFixed(0), out: OUT,
}, null, 2))