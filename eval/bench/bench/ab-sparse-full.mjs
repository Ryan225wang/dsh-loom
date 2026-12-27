// sparse 通道全评测（插件真实路径 + reader + 官方 F1）：LoCoMo conv-26。
//
// 为什么不用 write-ab：它只做稠密余弦，根本不调 sparse ——
// 拿它测 sparse 会得到"假 Δ=0"（和当年 ENTITY=1 开关失效同一个坑）。
//
// 建库：每个对话轮 → 一条记忆，title = `<session>#<dia_id>`，注入里出现该串即算召回。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../../dist/dsh-loom/lib/index.js'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = 'deepseek-v4.1-flash'
const KEY = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]
const SOFT = [
  'You answer questions about a long conversation using the memories provided.',
  'Rules:',
  '- Answer using the memories. Infer only what the memories directly support.',
  '- Only if NONE of the memories mention the topic at all, reply exactly: no information available',
  '- Answer with a short phrase (at most 10 words). Do not explain.',
].join(' ')

const DATA = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
const conv = DATA.find((c) => c.sample_id === 'conv-26')
const QAS = (conv.qa ?? []).filter((x) => Number(x.category) !== 5)
console.log(`conv-26 非对抗题 ${QAS.length}`)

async function chat(messages) {
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: 256, temperature: 0 }),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  const m = j.choices?.[0]?.message ?? {}
  return String(m.content || m.reasoning_content || '').trim()
}

async function run(arm, useSparse) {
  if (useSparse) process.env.LOOM_SPARSE = '1'
  else delete process.env.LOOM_SPARSE
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `loom-sp-${arm}-`))
  process.env.DSH_HOME = home
  const tools = new Map(); const hooks = new Map(); const dis = []
  apply({
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (n, f) => (hooks.set(n, f), () => {}),
    effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
    get: () => undefined,
  }, {
    enabled: true, embedBackend: 'cpu', embedModelPath: process.env.LOOM_MODEL_DIR,
    autoInject: true, injectMaxItems: 5, sessionWriteCap: 3000,
  })

  const remember = tools.get('memory_remember')
  let n = 0
  for (const key of Object.keys(conv.conversation)) {
    if (!/^session_\d+$/.test(key)) continue
    for (const turn of conv.conversation[key] ?? []) {
      const dia = String(turn.dia_id ?? '')
      if (!dia) continue
      await remember.execute({
        category: 'fact', title: `${key}#${dia}`.slice(0, 60),
        text: `${turn.speaker ?? ''}: ${turn.text ?? ''}`, score: 0.6,
      })
      n++
    }
  }
  // 等回填
  const { DatabaseSync } = await import('node:sqlite')
  const dbp = path.join(home, 'memory', 'loom.db')
  const deadline = Date.now() + 300_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000))
    const d = new DatabaseSync(dbp)
    const pending = Number(d.prepare("SELECT count(*) c FROM memory WHERE embed_state='pending'").get().c)
    d.close()
    if (pending === 0) break
  }
  console.log(`${arm}: 建库 ${n} 条`)

  const preStep = hooks.get('agent/pre-step')
  const preds = []
  let hit = 0, total = 0
  for (const qa of QAS) {
    const evidence = (qa.evidence ?? []).map(String)
    const q = String(qa.question ?? '')
    const msgs = [{ role: 'user', content: [{ type: 'text', text: q }] }]
    const d = await preStep({ agent: { id: `${arm}-${total}` }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
    const last = (d?.messages ?? []).slice(-1)[0]
    const ctx = Array.isArray(last?.content) ? last.content.map((b) => b?.text ?? '').join('') : ''
    total++
    if (evidence.length && evidence.some((e) => ctx.includes(`#${e}`))) hit++
    const pred = await chat([
      { role: 'system', content: SOFT },
      { role: 'user', content: `Memories:\n${ctx.slice(0, 24000) || '(none)'}\n\nQuestion: ${q}\nAnswer:` },
    ])
    preds.push({ question: q, answer: String(qa.answer ?? ''), category: Number(qa.category ?? 4), prediction: pred })
  }
  console.log(`${arm}: recall@5 ${hit}/${total} = ${(100 * hit / total).toFixed(1)}%`)
  fs.writeFileSync(`sparse-${arm}.json`, JSON.stringify(preds))
  for (const f of dis) { try { f() } catch {} }
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  return { hit, total }
}

const off = await run('off', false)
const on = await run('on', true)
console.log(`\nrecall@5: 关 ${(100 * off.hit / off.total).toFixed(1)}% · 开 ${(100 * on.hit / on.total).toFixed(1)}%`)
console.log('预测已写 sparse-off.json / sparse-on.json')