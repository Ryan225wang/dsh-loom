// M2 三臂对照：A 无记忆 / B 纯词法 / C 三通道
//
// 用法：
//   node --experimental-sqlite run.mjs                 # 默认：B 与 C（C 用 dml）
//   LOOM_MODEL_DIR=... node --experimental-sqlite run.mjs
//   ARMS=B,C BACKEND=cpu node --experimental-sqlite run.mjs
//
// 判据（PLAN A6）：C 相对 B 在语义类（paraphrase + crosslingual）提升 ≥ 15 点。

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { pathToFileURL } from 'node:url'
import { MEMORIES, QUERIES, CATS } from './fixture.mjs'

const SRC = path.resolve(import.meta.dirname, '../../../src/lib/index.js')
const ARMS = (process.env.ARMS ?? 'B,C').split(',').map((s) => s.trim().toUpperCase())
const BACKEND = process.env.BACKEND ?? 'dml'
const MODEL_DIR = process.env.LOOM_MODEL_DIR ?? ''

const ARM_CFG = {
  A: { enabled: false },
  B: { enabled: true, embedBackend: 'off', autoInject: false },
  C: { enabled: true, embedBackend: BACKEND, autoInject: false },
}

function ctxFixture() {
  const tools = new Map()
  const disposers = []
  const ctx = {
    logger: { info() {}, warn: (m) => console.error('  [warn]', m) },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  }
  return { ctx, tools, disposers }
}

async function runArm(arm) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `loom-arm-${arm}-`))
  process.env.DSH_HOME = home
  if (MODEL_DIR) process.env.LOOM_MODEL_DIR = MODEL_DIR

  const { apply } = await import(`${pathToFileURL(SRC).href}?arm=${arm}`)   // 每臂独立模块实例，避免状态串味
  const { ctx, tools, disposers } = ctxFixture()
  apply(ctx, ARM_CFG[arm])

  const call = (name, args) => {
    const t = tools.get(name)
    if (!t) return Promise.resolve(null)
    return t.handler(args)
  }

  // 写入语料（臂 A 不写）
  if (arm !== 'A') {
    for (const m of MEMORIES) {
      const r = await call('memory_remember', { category: m.category, title: m.title, text: m.text })
      if (!r?.id) throw new Error(`写入失败: ${m.id}`)
    }
  }

  // 查询
  const rows = []
  for (const item of QUERIES) {
    const t0 = performance.now()
    const hits = (await call('memory_search', { query: item.q, limit: 5 })) ?? []
    const ms = performance.now() - t0
    const ids = hits.map((h) => h.id)
    const memIdOf = (rowId) => MEMORIES.find((m) => m.title && m.id === rowId)?.id
    // 结果里的 id 是 memory 行 id，需要映射回语料 id：用标题匹配
    const hitCorpusIds = hits.map((h) => MEMORIES.find((m) => m.title === h.title)?.id).filter(Boolean)
    rows.push({
      q: item.q,
      cat: item.cat,
      expect: item.expect,
      got: hitCorpusIds,
      ms: +ms.toFixed(1),
      injected: hits.length,
    })
  }

  for (const d of disposers) d()          // 关库，否则 Windows 删不掉临时目录
  try { fs.rmSync(home, { recursive: true, force: true }) } catch {}

  // 打分
  const perCat = {}
  for (const c of CATS) perCat[c] = { n: 0, hit: 0, misinject: 0 }
  for (const r of rows) {
    const bucket = perCat[r.cat]
    bucket.n++
    if (r.cat === 'abstain') {
      if (r.injected > 0) bucket.misinject++
      continue
    }
    if (r.got.some((id) => r.expect.includes(id))) bucket.hit++
  }

  const recall = (c) => (perCat[c].n ? perCat[c].hit / perCat[c].n : 0)
  const semantic = (perCat.paraphrase.n + perCat.crosslingual.n) > 0
    ? (perCat.paraphrase.hit + perCat.crosslingual.hit) / (perCat.paraphrase.n + perCat.crosslingual.n)
    : 0
  const lat = rows.map((r) => r.ms).sort((a, b) => a - b)
  const p50 = lat[Math.floor(lat.length * 0.5)] ?? 0
  const p95 = lat[Math.floor(lat.length * 0.95)] ?? lat.at(-1) ?? 0
  const misinjectRate = perCat.abstain.n ? perCat.abstain.misinject / perCat.abstain.n : 0

  return { arm, perCat, semantic: +semantic.toFixed(3), misinjectRate: +misinjectRate.toFixed(3), p50, p95, rows }
}

const results = []
for (const arm of ARMS) {
  console.error(`\n=== 臂 ${arm} ===`)
  const r = await runArm(arm)
  results.push(r)
  console.error(`  semantic=${r.semantic}  misinject=${r.misinjectRate}  p50=${r.p50}ms p95=${r.p95}ms`)
  for (const c of CATS) {
    const b = r.perCat[c]
    console.error(`  ${c.padEnd(13)} ${c === 'abstain' ? `误注入 ${b.misinject}/${b.n}` : `命中 ${b.hit}/${b.n}`}`)
  }
}

// 汇总
const by = Object.fromEntries(results.map((r) => [r.arm, r]))
const delta = by.C && by.B ? +(by.C.semantic - by.B.semantic).toFixed(3) : null

const out = {
  ts: new Date().toISOString(),
  backend: BACKEND,
  modelDir: MODEL_DIR || '(default)',
  summary: results.map(({ rows, ...r }) => r),
  deltaSemantic: delta,
  verdict: delta === null ? 'incomplete' : delta >= 0.15 ? 'PASS: 向量通道值得保留' : 'FAIL: 向量收益不足 15 点，建议砍掉',
  rows: results.map((r) => ({ arm: r.arm, rows: r.rows })),
}
const outFile = path.join(import.meta.dirname, `run-${Date.now()}.json`)
fs.writeFileSync(outFile, JSON.stringify(out, null, 2))

console.log(JSON.stringify({ summary: out.summary, deltaSemantic: delta, verdict: out.verdict, file: outFile }, null, 2))