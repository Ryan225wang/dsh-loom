// 补推理链数据：找"结论性"记忆，让模型从候选里挑出它依赖的前提，建 derived_from 边。
//
// 为什么要单独一个批量任务：抽取时模型看不到别的记忆的 id，没法直接给出前提；
// 而"这条结论依赖哪条前提"恰恰需要看到候选清单才好判断。
//
// 安全设计：
//   · 只在候选里选，选不出就 none —— 不自由发挥
//   · 置信度低于阈值不建边
//   · 宁缺毋滥：漏边只是维持现状，误边会让无关结论被标 stale
//
// 用法：node --experimental-sqlite link-derivations.mjs [--dry] [--limit 60]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CONC = Number(process.env.CONC ?? 2)
const TOPCAND = Number(process.env.TOPCAND ?? 6)
const MINCONF = Number(process.env.MINCONF ?? 0.6)
const LIMIT = Number(process.env.LIMIT ?? 80)
const DRY = process.argv.includes('--dry')

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { openDb } = await import(`${SRC}/store/db.js`)
const { linkDerivation } = await import(`${SRC}/lifecycle/derivation.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

const db = openDb(process.env.HOME + '/.dsh/memory/loom.db')
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

// 结论性记忆：带推断/限制语气的，才有"前提"可言
const ALL = db.prepare("SELECT id, title, text FROM memory WHERE status = 'active'").all()
const CONCLUSIVE = /因此|所以|只能|不可行|不能|必须|结论|导致|取决于|意味着|说明|据此|the only|therefore|only possible/i
const targets = ALL.filter((r) => CONCLUSIVE.test(r.text) && !String(r.title).startsWith('线索：')).slice(0, LIMIT)
console.log(`候选结论 ${targets.length} 条（总记忆 ${ALL.length}）`)

const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const vecOf = new Map()
for (let i = 0; i < ALL.length; i += 32) {
  const slice = ALL.slice(i, i + 32)
  const out = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
  for (let j = 0; j < slice.length; j++) if (out[j]?.dense) vecOf.set(slice[j].id, Float32Array.from(out[j].dense))
}

const SYSTEM = [
  'You are given one CONCLUSION and a list of CANDIDATE premises.',
  'Decide which candidates the conclusion actually depends on: if a candidate turned out to be false,',
  'the conclusion would need to be re-evaluated.',
  '',
  'Rules:',
  '- Choose ONLY from the candidates, by id. Never invent ids.',
  '- If the conclusion is a standalone fact (not derived from anything), return {"premises":[]}.',
  '- Prefer 0 or 1 premise. Only use 2 when the conclusion genuinely needs both.',
  '- confidence: 0-1, how sure you are that this dependency is real.',
  'Output ONLY JSON: {"premises":["<id>"],"confidence":0.0,"why":"<=20 chars"}',
].join('\n')

async function call(system, user, maxTokens = 16000) {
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

let edges = 0, none = 0, lowconf = 0, done = 0
async function worker(off) {
  for (let i = off; i < targets.length; i += CONC) {
    const t = targets[i]
    const tv = vecOf.get(t.id)
    if (!tv) { done++; continue }
    const cands = ALL
      .filter((r) => r.id !== t.id && vecOf.has(r.id))
      .map((r) => ({ r, s: cos(tv, vecOf.get(r.id)) }))
      .sort((a, b) => b.s - a.s)
      .slice(0, TOPCAND)
    const list = cands.map((c, k) => `[${k + 1}] id=${c.r.id}\n    ${c.r.title}\n    ${String(c.r.text).slice(0, 160)}`).join('\n')
    const user = `CONCLUSION:\n  ${t.title}\n  ${String(t.text).slice(0, 400)}\n\nCANDIDATES:\n${list}`
    let out = null
    for (let a = 0; a < 3; a++) {
      try {
        const raw = await call(SYSTEM, user)
        const m = raw.match(/\{[\s\S]*\}/)
        if (m) { out = JSON.parse(m[0]); break }
      } catch { await new Promise((r) => setTimeout(r, 600)) }
    }
    done++
    if (!out) continue
    const conf = Number(out.confidence ?? 0)
    const ids = (Array.isArray(out.premises) ? out.premises : []).filter((id) => cands.some((c) => c.r.id === id))
    if (!ids.length) { none++; continue }
    if (conf < MINCONF) { lowconf++; continue }
    if (DRY) {
      console.log(`\n[${conf}] ${t.title.slice(0, 40)}`)
      for (const id of ids) console.log(`   ↳ 依赖: ${ALL.find((r) => r.id === id)?.title.slice(0, 46)}  (${out.why ?? ''})`)
    } else {
      edges += linkDerivation(db, t.id, ids)
      console.log(`+ ${t.title.slice(0, 34)}  ←  ${ids.length} 条前提 (${conf})`)
    }
    if (done % 10 === 0) console.error(`  进度 ${done}/${targets.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, targets.length) }, (_, i) => worker(i)))

console.log(`\n完成 ${done} 条；建边 ${edges}；无前提 ${none}；置信度不足 ${lowconf}`)
const total = db.prepare("SELECT count(*) c FROM edge WHERE relation='derived_from'").get().c
console.log(`库里 derived_from 边: ${total}`)
embedder.release()
db.close()