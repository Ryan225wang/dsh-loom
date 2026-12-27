// 读时重判 A/B：真插件路径 + 真 LLM 判官 + 199 题 × 3 次。
//
// 与 write-ab 的区别：这里走的是**插件自己的 pre-step**（含 rejudge 与注入组装），
// 所以测的才是产品行为。判官与 reader 都用同一个网关模型。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../../dist/dsh-loom/lib/index.js'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const KEY = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]
const REPS = Number(process.env.REPS ?? 3)
const CONC = Number(process.env.CONC ?? 6)

const SOFT_RULES = [
  'You answer questions about a long conversation using the memories provided.',
  'Rules:',
  '- Answer using the memories. Infer only what the memories directly support',
  '  (e.g. a date mentioned in one memory can answer a question about when something happened).',
  '- Only if NONE of the memories mention the topic at all, reply exactly: no information available',
  '- When the question asks what someone WOULD LIKELY do, prefer, feel, or be interested in',
  '  (words like likely, probably, might), you MAY combine the memories with general knowledge.',
  'Answer with a short phrase (at most 10 words). Do not explain.',
].join(' ')

async function chat(messages, maxTokens = 256) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 60000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, temperature: 0 }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim()
  } finally { clearTimeout(timer) }
}

// 假 llm：把插件的 stream 调用转成网关请求（判官缓存，避免同一题重复花钱）
const judgeCache = new Map()
let judgeCalls = 0
const llm = {
  async *stream({ system, messages }) {
    const user = String(messages?.[0]?.content?.[0]?.text ?? '')
    if (judgeCache.has(user)) { yield { type: 'text-delta', text: judgeCache.get(user) }; return }
    judgeCalls++
    const out = await chat([{ role: 'system', content: system }, { role: 'user', content: user }], 4000)
    judgeCache.set(user, out)
    yield { type: 'text-delta', text: out }
  },
}

function makeCtx() {
  const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []
  return {
    cmds,
    ctx: {
      logger: { info() {}, warn() {} },
      tools: { register: (d) => (tools.set(d.name, d), () => {}) },
      commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
      on: (n, f) => (hooks.set(n, f), () => {}),
      effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
      get: (k) => (k === 'llm' ? llm : undefined),
    },
    tools, hooks, dis,
  }
}

const data = JSON.parse(fs.readFileSync('data/locomo10.json', 'utf8'))
const conv = data.find((s) => s.sample_id === 'conv-26')
const preds = JSON.parse(fs.readFileSync('preds.w-SES2.json', 'utf8')).filter((p) => p.sample_id === 'conv-26')
console.log(`conv-26 题数 ${preds.length}，会话 ${Object.keys(conv.conversation).length}`)

let REJUDGE_ON = false

async function seed(home) {
  process.env.DSH_HOME = home
  const { ctx, tools, hooks, dis, cmds } = makeCtx()
  // 建库阶段要写 30+ 条，临时把会话配额抬高（生产默认 20 是防刷库的）
  const EMB = process.env.EMB === '1'
  apply(ctx, {
    enabled: true,
    embedBackend: EMB ? 'dml' : 'off',
    embedModelPath: process.env.LOOM_MODEL_DIR || '',
    autoInject: true, sessionWriteCap: 500,
    injectMaxItems: 5,
    // 开臂必须真的打开重判并给出 provider/model，否则它静默跳过（第一次冒烟就是这么白跑的）
    rejudge: REJUDGE_ON,
    ...(REJUDGE_ON ? { rejudgeProvider: 'ab-fake', rejudgeModel: 'ab-model', rejudgeMax: 12 } : {}),
  })
  const remember = tools.get('memory_remember')
  let n = 0
  for (const k of Object.keys(conv.conversation)) {
    // 必须精确匹配 session_N：`session_N_date_time` 也是键，用 startsWith 会把日期字符串
    // 当会话迭代（逐字符），写进一堆垃圾记忆——上一轮 A/B 建库只有 2 条就是这么来的。
    if (!/^session_\d+$/.test(k)) continue
    const turns = conv.conversation[k] ?? []
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    let body = ''
    for (const t of turns) {
      const line = `${t.speaker ?? ''}: ${t.text ?? ''}\n`
      if (body.length + line.length > 1200) break
      body += line
    }
    if (!body.trim()) continue
    // SPLIT=1：把会话切成 ~400 字的片段（接近生产的 observation/块粒度），
    // 否则整段会话压成一条，注入只有 400 多字，绝对分被压到 0.26（生产是 0.56）。
    const parts = process.env.SPLIT === '1'
      ? (() => {
          const chunks = []
          let cur = ''
          for (const line of body.split('\n')) {
            if (cur.length + line.length > 400) { if (cur.trim()) chunks.push(cur.trim()); cur = '' }
            cur += line + '\n'
          }
          if (cur.trim()) chunks.push(cur.trim())
          return chunks
        })()
      : [body.trim()]
    for (let pi = 0; pi < parts.length; pi++) {
      await remember.execute({
        category: 'fact',
        title: `${k}${parts.length > 1 ? `#${pi + 1}` : ''} ${when}`.slice(0, 60),
        text: parts[pi],
        score: 0.6,
      })
      n++
    }
  }
  // ---- 文件层：生产的上下文主要来自「命中块 → 回取整段会话」，
  //      只写记忆行的话注入永远只有 400 多字（L2 行是短摘要），绝对分被压到 0.26。
  //      这里补写 doc/chunk，让 loadBlocks 有东西可读。
  {
    const { openDb } = await import('../../../dist/dsh-loom/lib/store/db.js')
    const { ensureDoc, appendSection, renderIndex } = await import('../../../dist/dsh-loom/lib/store/files.js')
    const { upsertChunkFts, upsertChunkVector } = await import('../../../dist/dsh-loom/lib/index/chunk.js')
    const { createEmbedder } = await import('../../../dist/dsh-loom/lib/embed/provider.js')
    const memDir = path.join(home, 'memory')
    const db = openDb(path.join(memDir, 'loom.db'))
    const emb = createEmbedder({ embedBackend: process.env.EMB === '1' ? 'cpu' : 'off', embedModelPath: process.env.LOOM_MODEL_DIR || '' })
    if (emb?.ready?.() === false) await emb.load?.()
    await emb.ready?.()
    let n = 0
    for (const k of Object.keys(conv.conversation)) {
      if (!/^session_\d+$/.test(k)) continue
      const turns = conv.conversation[k] ?? []
      let body = ''
      for (const t of turns) {
        const line = `${t.speaker ?? ''}: ${t.text ?? ''}\n`
        if (body.length + line.length > 1400) break
        body += line
      }
      if (!body.trim()) continue
      const day = /(\d{1,2}) (\w+) (\d{4})/.exec(String(conv.conversation[`${k}_date_time`] ?? ''))
      const when = day ? `${day[3]}-07-0${String(day[1]).padStart(2, '0')}`.slice(0, 10) : '2023-07-06'
      try {
        const doc = ensureDoc(db, memDir, { relPath: `sessions/${when}-${k}.md`, kind: 'session', title: `会话 ${k}`, sessionId: `seed-${k}`, now: Date.now() })
        const out = appendSection(db, memDir, doc.id, { title: `${k} 对话`, body: body.trim(), now: Date.now() })
        upsertChunkFts(db, { id: out.chunkId, title: `${k} 对话`, summary: null, body: body.trim() })
        if (emb?.ready?.()) {
          const v = await emb.embed([`${k} 对话\n${body.slice(0, 1200)}`])
          if (v?.[0]?.dense) upsertChunkVector(db, out.chunkId, v[0].dense)
        }
        n++
      } catch (err) { console.error('  [seed] 文件层写入失败:', err?.message?.slice(0, 60)) }
    }
    try { renderIndex(db, memDir) } catch {}
    db.close()
    console.error(`  [seed] 文件层文档 ${n} 个`)
  }

  // 等向量回填跑完：否则 dense 通道对种子数据无效，等于在测纯词法
  const cmd = cmds.get('memory')
  const deadline = Date.now() + 180_000
  let pending = -1
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000))
    const out = await cmd.handler('doctor').catch(() => '')
    const m = String(out).match(/待编码 \*\*(\d+)\*\*/)
    pending = m ? Number(m[1]) : -1
    if (pending === 0) break
  }
  console.error(`  [seed] 回填后 pending=${pending}`)
  try { console.error('  [seed] ' + String(await cmd.handler('doctor')).split('\n').slice(2, 3).join('')) } catch {}
  return { hooks, dis, seeded: n, pending }
}

async function arm(rejudgeOn) {
  REJUDGE_ON = rejudgeOn
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `loom-ab-${rejudgeOn ? 'on' : 'off'}-`))
  const { hooks, dis, seeded, pending } = await seed(home)
  if (pending !== 0) console.error(`  [warn] 回填未完成（pending=${pending}），本臂向量可能不完整`)
  const preStep = hooks.get('agent/pre-step')
  const rows = []
  let cursor = 0
  async function worker() {
    while (cursor < preds.length) {
      const i = cursor++
      const p = preds[i]
      const messages = [{ role: 'user', content: p.question }]
      const d = await preStep({ agent: { id: `ab-${rejudgeOn}-${i}` }, messages }, async () => ({ kind: 'enter', messages }))
      const last = (d?.messages ?? []).slice(-1)[0]
      const c = last?.content
      const injected = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((b) => b?.text ?? '').join('') : '')
      const f1s = []
      for (let r = 0; r < REPS; r++) {
        const ans = await chat([
          { role: 'system', content: SOFT_RULES },
          { role: 'user', content: `Memories:\n${injected.slice(0, 24000) || '(none)'}\n\nQuestion: ${p.question}\nAnswer:` },
        ])
        f1s.push({ prediction: ans })
      }
      rows.push({ question: p.question, answer: p.answer, category: p.category, reps: f1s.map((x) => x.prediction), injectedChars: injected.length })
      if (rows.length <= 3) console.error(`  [dbg] injected=${injected.length} 首行=${injected.split('\n').slice(0,2).join(' | ').slice(0,80)}`)
      if (rows.length % 25 === 0) console.error(`  [${rejudgeOn ? 'on' : 'off'}] ${rows.length}/${preds.length}`)
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker))
  for (const f of dis) { try { f() } catch {} }
  fs.rmSync(home, { recursive: true, force: true })
  return { rows, seeded }
}

const off = await arm(false)
const judgeOff = judgeCalls
const on = await arm(true)
const judgeOn = judgeCalls - judgeOff

// 三次重复取"按题平均"（与 reader.mjs 的口径一致）
const flat = (armData) => armData.rows.flatMap((r) => r.reps.map((pred) => ({
  question: r.question, answer: r.answer, category: r.category, prediction: pred,
})))
fs.writeFileSync('ab-rejudge-off.json', JSON.stringify(flat(off)))
fs.writeFileSync('ab-rejudge-on.json', JSON.stringify(flat(on)))
console.log(`\n判官调用：off ${judgeOff} 次 / on ${judgeOn} 次`)
console.log(`注入字符：off 均 ${Math.round(off.rows.reduce((a, r) => a + r.injectedChars, 0) / off.rows.length)} / on 均 ${Math.round(on.rows.reduce((a, r) => a + r.injectedChars, 0) / on.rows.length)}`)
console.log('已写 ab-rejudge-off.json / ab-rejudge-on.json')