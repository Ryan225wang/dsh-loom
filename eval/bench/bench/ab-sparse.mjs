// sparse 通道消融（纯检索、零 LLM）：LoCoMo conv-26 逐题召回@5，开/关稀疏通道对比。
//
// 建库：把每个对话轮存成一条记忆，title = `<session>#<dia_id>`，
//       这样召回时只要注入里出现该 dia_id 字符串，就算命中证据。
// 口径：recall@5 = 证据轮里至少一个出现在注入上下文中。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../../../dist/dsh-loom/lib/index.js'

const DATA = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
const conv = DATA.find((c) => c.sample_id === 'conv-26')
const QAS = (conv.qa ?? []).filter((x) => Number(x.category) !== 5)
console.log(`conv-26 非对抗题 ${QAS.length}`)

async function build() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-sp-'))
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
        category: 'fact',
        title: `${key}#${dia}`.slice(0, 60),
        text: `${turn.speaker ?? ''}: ${turn.text ?? ''}`,
        score: 0.6,
      })
      n++
    }
  }
  // 等回填
  const cmd = null
  const deadline = Date.now() + 240_000
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000))
    const db = (await import('node:sqlite')).DatabaseSync
      ? new (await import('node:sqlite')).DatabaseSync(path.join(home, 'memory', 'loom.db'))
      : null
    if (db) {
      const pending = db.prepare("SELECT count(*) c FROM memory WHERE embed_state='pending'").get().c
      db.close()
      if (Number(pending) === 0) break
    }
  }
  console.log(`建库完成：${n} 轮`)
  return { tools, hooks, dis, home }
}

async function arm(label, noSparse) {
  if (noSparse) process.env.LOOM_NO_SPARSE = '1'
  else delete process.env.LOOM_NO_SPARSE
  const { hooks, dis, home } = await build()
  const preStep = hooks.get('agent/pre-step')
  let hit = 0, total = 0
  const misses = []
  for (const qa of QAS) {
    const evidence = (qa.evidence ?? []).map(String)
    if (!evidence.length) continue
    const question = String(qa.question ?? '')
    const msgs = [{ role: 'user', content: [{ type: 'text', text: question }] }]
    const d = await preStep({ agent: { id: `sp-${total}` }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
    const last = (d?.messages ?? []).slice(-1)[0]
    const text = Array.isArray(last?.content) ? last.content.map((b) => b?.text ?? '').join('') : ''
    total++
    // 证据 dia_id 形如 D1:3；注入里以 title 形式出现 `${session}#D1:3`
    const ok = evidence.some((e) => text.includes(`#${e}`) || text.includes(`${e}]`))
    if (ok) hit++
    else if (misses.length < 3) misses.push(question.slice(0, 50))
  }
  for (const f of dis) { try { f() } catch {} }
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
  console.log(`${label}: recall@5 ${hit}/${total} = ${(100 * hit / total).toFixed(1)}%`)
  return { hit, total }
}

const withSparse = await arm('开 sparse', false)
const noSparse = await arm('关 sparse', true)
const d = (100 * (withSparse.hit / withSparse.total - noSparse.hit / noSparse.total)).toFixed(1)
console.log(`\nΔ = ${d}pp（若 |Δ| < 2pp，说明稀疏通道对召回贡献可忽略）`)