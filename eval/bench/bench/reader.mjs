// 用阿里云 token-plan 网关做 reader：把检索到的记忆拼进 prompt，让模型作答。
//
// 关键设计：
//  - 明确允许拒答（"no information available"），否则官方 cat5 规则结构上必得 0；
//  - temperature=0，prompt 固定，保证可复现；
//  - concurrency 可调，避免打爆限流。
//
// 用法：
//   node reader.mjs preds.B.json                 # 全量
//   N=400 node reader.mjs preds.B.json           # 抽样（分层，按类目等比例）
//   PROBE=1 node reader.mjs                      # 只打 3 条探针，看延迟与输出

import fs from 'node:fs'
import { startRun } from './usage.mjs'
import os from 'node:os'
import path from 'node:path'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const N = Number(process.env.N ?? 0)
const CONC = Number(process.env.CONC ?? 8)
const TOPK = Number(process.env.TOPK ?? 5)
const TIMEOUT = Number(process.env.TIMEOUT ?? 60000)
// 每条注入内容的截断上限。默认 300 是给 50 字的短事实用的；
// 512-token 的完整块约 1600 字，用默认值会被截成渣（实测 F1 直接掉到 0.33）。
const CTX_CHARS = Number(process.env.CTX_CHARS ?? 300)
const TAG = process.env.TAG ? '-' + process.env.TAG : ''

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

// P0-2：prompt 分层。
// 旧版只有一句 "using only the provided memories" + 无条件拒答——
// 结果开放域类 78% 直接输出 no information available（实测 F1 9.4），
// 而开放域问的是 "would X likely..."，本来就需要证据 + 常识推断。
const SYSTEM = [
  'You answer questions about a long conversation using the memories provided.',
  'Rules:',
  '- If the question asks for a factual detail (who / what / when / where / which / how many),',
  '  answer using ONLY the memories, with exact words from them whenever possible.',
  '  If the detail is not there, reply exactly: no information available',
  '- Only when the question asks what someone WOULD LIKELY do, prefer, feel, or be interested in',
  '  (words like likely, probably, might), you MAY combine the memories with general knowledge.',
  'Answer with a short phrase (at most 10 words). Do not explain.',
].join(' ')

// 软拒答：把"细节不在就拒答"换成"整条话题都没提到才拒答"。
// 起因：deepseek-v4-pro 严格照做前者，拒答率 74%（flash 48%），时序类 F1 直接崩到 0.061。
const SOFT_RULES = [
  'You answer questions about a long conversation using the memories provided.',
  'Rules:',
  '- Answer using the memories. Infer only what the memories directly support',
  '  (e.g. a date mentioned in one memory can answer a question about when something happened).',
  '- Only if NONE of the memories mention the topic at all, reply exactly: no information available',
  '- Only when the question asks what someone WOULD LIKELY do, prefer, feel, or be interested in',
  '  (words like likely, probably, might), you MAY combine the memories with general knowledge.',
  'Answer with a short phrase (at most 10 words). Do not explain.',
].join(' ')

function prompt(rec) {
  const mems = (rec.context_texts ?? []).slice(0, TOPK)
    .map((t, i) => `[${i + 1}] ${String(t).replace(/\s+/g, ' ').slice(0, CTX_CHARS)}`)
    .join('\n')
  return `Memories:\n${mems || '(none)'}\n\nQuestion: ${rec.question}\nAnswer:`
}

async function ask(rec, signal) {
  const body = {
    model: MODEL,
    messages: [
      { role: 'system', content: process.env.MODE === 'soft' ? SOFT_RULES : SYSTEM },
      { role: 'user', content: prompt(rec) },
    ],
    max_tokens: 256,
    temperature: 0,
  }
  const _t0 = Date.now()
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${(await r.text()).slice(0, 120)}`)
  const j = await r.json()
  const msg = j.choices?.[0]?.message ?? {}
  let answer = (msg.content ?? '').trim()
  if (!answer) answer = 'no information available'   // 只有推理没有正文时按拒答处理
  const _ctx = (rec.context_texts ?? []).join('\n').length
  return {
    answer,
    usage: j.usage ?? null,
    ms: Date.now() - _t0,
    ctxChars: _ctx,
    promptChars: String(prompt(rec) ?? '').length,
  }
}

/** 分层抽样：按 category 等比例抽，保证每类都有。 */
function sample(recs, n) {
  if (!n || n >= recs.length) return recs
  const byCat = new Map()
  for (const r of recs) {
    if (!byCat.has(r.category)) byCat.set(r.category, [])
    byCat.get(r.category).push(r)
  }
  const out = []
  for (const [, list] of byCat) {
    const take = Math.max(1, Math.round((n * list.length) / recs.length))
    out.push(...list.slice(0, take))
  }
  return out.slice(0, n)
}

if (process.env.PROBE) {
  const recs = JSON.parse(fs.readFileSync(process.argv[2] ?? 'preds.B.json', 'utf8')).slice(0, 3)
  for (const rec of recs) {
    const t0 = Date.now()
    const { answer, usage } = await ask(rec)
    console.log(`Q: ${rec.question}`)
    console.log(`A: ${answer}   (${Date.now() - t0} ms, tokens=${usage?.total_tokens})`)
    console.log(`gold: ${rec.answer}\n`)
  }
  process.exit(0)
}

const file = process.argv[2]
if (!file) { console.error('用法: node reader.mjs <preds.json>'); process.exit(2) }
const all = JSON.parse(fs.readFileSync(file, 'utf8'))
const recs = sample(all, N)

let done = 0, failed = 0
const t0 = Date.now()
const out = new Array(recs.length)
const run = startRun(`reader-${process.env.MODE ?? 'strict'}`, { file, n: recs.length, conc: CONC })

async function worker(idx) {
  for (let i = idx; i < recs.length; i += CONC) {
    const rec = recs[i]
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), TIMEOUT)
    try {
      const { answer, usage, ms, ctxChars, promptChars } = await ask(rec, ac.signal)
      run.record(usage, { model: MODEL, ms })
      run.context(ctxChars, promptChars)
      run.tick()
      out[i] = { ...rec, prediction: answer }
      done++
    } catch (e) {
      out[i] = { ...rec, prediction: 'no information available', error: String(e.message).slice(0, 120) }
      run.record(null, { failed: true })
      failed++
    } finally {
      clearTimeout(timer)
    }
    if ((done + failed) % 50 === 0) {
      const rate = ((done + failed) / ((Date.now() - t0) / 1000)).toFixed(1)
      console.error(`  ${done + failed}/${recs.length}  ${rate}/s  failed=${failed}`)
    }
  }
}

await Promise.all(Array.from({ length: Math.min(CONC, recs.length) }, (_, i) => worker(i)))

const outFile = file.replace(/\.json$/, `.reader-${MODEL}${TAG}.json`)
fs.writeFileSync(outFile, JSON.stringify(out.filter(Boolean)))
const usage = await run.finish({ model: MODEL, failed, outFile, n: out.filter(Boolean).length })
console.log(JSON.stringify({
  model: MODEL, n: out.filter(Boolean).length, failed,
  sec: +((Date.now() - t0) / 1000).toFixed(1), outFile,
  tokens: usage.totalTokens,
  tokensPerQuestion: usage.avgTokensPerItem,
}, null, 2))