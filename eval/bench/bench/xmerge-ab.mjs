// 跨会话聚合：把不同 session 里讲同一件事的 observation 合并成一条。
//
// 为什么做这个：实验 1 的聚合是**会话内**的（一次抽取只看一个 session），
// 而 LoCoMo 的 multi-hop 有 95.4% 是**跨会话**的——两半证据分居两个 session，
// 任何单会话内的合并都看不到对方。
//
// 与实验 2（槽位 rollup）的区别：那个压到 0.04× 全毁了；
// 这里只在"嵌入高度相似 + 来自不同会话"时才合并，压缩比受控（预期 0.8~0.9×）。
//
// 两臂同跑（同一批题、同一管线）：base（不合并）vs xmerge（跨会话合并）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const KOUT = Number(process.env.KOUT ?? 5)
const TH = Number(process.env.TH ?? 0.85)      // 合并阈值（cosine）
const MAXGROUP = Number(process.env.MAXGROUP ?? 4)   // 单组上限，防链式合并
const CONC = Number(process.env.CONC ?? 3)
const CPT = 3.2

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const obsData = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, process.env.OBS ?? 'obs-agg.json'), 'utf8'))
const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

const items = []
for (const s of obsData.observations ?? []) {
  for (const o of s.observations ?? []) {
    items.push({ fact: o.fact, dia: o.dia, when: s.when, session: s.session })
  }
}
console.log(`${SAMPLE}: ${items.length} 条观察，跨会话合并阈值 ${TH}`)

const vecs = []
for (let i = 0; i < items.length; i += 32) {
  const out = await embedder.embed(items.slice(i, i + 32).map((x) => x.fact))
  for (const v of out) vecs.push(Float32Array.from(v.dense))
}
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

// --- 并查集：只在"不同 session 且相似度 ≥ TH"时连边 ---
const parent = items.map((_, i) => i)
const find = (x) => (parent[x] === x ? x : (parent[x] = find(parent[x])))
const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb }

// 聚法：贪心 + 组内"与每个成员都够像"（complete-linkage），避免单链串成一大坨。
// 单链在 0.75 时把 126/159 串成 3 组，等于整体合并——那会重演实验 2 的过度压缩。
const groups = []
const used = new Set()
for (let i = 0; i < items.length; i++) {
  if (used.has(i)) continue
  const g = [i]
  for (let j = i + 1; j < items.length && g.length < MAXGROUP; j++) {
    if (used.has(j) || items[j].session === items[i].session) continue
    let ok = true
    for (const k of g) if (cos(vecs[k], vecs[j]) < TH) { ok = false; break }
    if (ok) g.push(j)
  }
  if (g.length >= 2) { g.forEach((x) => used.add(x)); groups.push(g) }
}
const multi = groups
console.log(`可合并组：${multi.length} 组，涉及 ${multi.reduce((a, g) => a + g.length, 0)} 条`)

// --- 对每组调一次模型做合并（保留全部细节与 dia）---
const SYSTEM = [
  'Merge these observations about the same person/topic into ONE observation.',
  'Rules:',
  '- Keep EVERY concrete detail: names, numbers, dates, places, quantities.',
  '- If they describe a change over time, state the transition explicitly (from X to Y, when).',
  '- 15-80 words, self-contained, absolute dates.',
  '- Never invent information. Never drop any dia id.',
  'Output JSON only: {"text":"<merged observation>"}',
].join('\n')

async function mergeGroup(rows) {
  const body = rows.map((r) => `[${r.dia}] (${r.when ?? ''}) ${r.fact}`).join('\n')
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: body }],
        // 这个网关先产 reasoning，预算必须给足（第六次注意同一个坑）
        max_tokens: 6000, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    const text = String(m.content || m.reasoning_content || '')
    const mm = text.match(/\{[\s\S]*\}/)
    if (!mm) throw new Error('no JSON')
    const out = JSON.parse(mm[0])
    const merged = String(out.text ?? '').trim()
    if (merged.length < 10) throw new Error('too short')
    return merged
  } finally { clearTimeout(timer) }
}

const units = items.map((it, i) => ({ ...it, merged: false }))
let done = 0
for (const g of multi) {
  const rows = g.map((i) => items[i])
  let text = null
  for (let a = 0; a < 3; a++) {
    try { text = await mergeGroup(rows); break } catch { await new Promise((r) => setTimeout(r, 700)) }
  }
  done++
  if (!text) { console.error(`  组 ${done} 失败，保留原样`); continue }
  const first = g[0]
  const dias = [...new Set(rows.flatMap((r) => String(r.dia ?? '').split(',').filter(Boolean)))].join(',')
  units[first] = { ...items[first], fact: text, dia: dias, merged: true }
  for (const i of g.slice(1)) units[i] = null
  if (done % 5 === 0) console.error(`  merged ${done}/${multi.length}`)
}

const live = units.filter(Boolean)
console.log(`压缩比：${items.length} → ${live.length}（${(live.length / items.length).toFixed(2)}×），合并成功 ${live.filter((u) => u.merged).length} 条`)

// --- 两臂检索（同一批题、同一管线：纯 dense）---
const armVecs = {}
for (const arm of ['base', 'xmerge']) {
  const src = arm === 'base' ? items : live
  const v = []
  for (let i = 0; i < src.length; i += 32) {
    const out = await embedder.embed(src.slice(i, i + 32).map((x) => x.fact))
    for (const o of out) v.push(Float32Array.from(o.dense))
  }
  armVecs[arm] = v
}

const arms = { base: [], xmerge: [] }
const stat = { base: { n: 0, hit: 0 }, xmerge: { n: 0, hit: 0 } }
for (const q of conv.qa) {
  const [qq] = await embedder.embed([q.question])
  const qv = Float32Array.from(qq.dense)
  const ev = new Set(q.evidence ?? [])
  for (const arm of ['base', 'xmerge']) {
    const src = arm === 'base' ? items : live
    const picked = armVecs[arm].map((v, i) => ({ i, s: cos(qv, v) })).sort((a, b) => b.s - a.s).slice(0, KOUT)
    const dias = picked.map((x) => src[x.i].dia).filter(Boolean)
    stat[arm].n++
    if (dias.some((d) => ev.has(String(d).split(',')[0]))) stat[arm].hit++
    arms[arm].push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      sample_id: SAMPLE,
      prediction_context: dias.length ? dias : ['D0:0'],
      context_texts: picked.map((x) => src[x.i].fact),
    })
  }
}
for (const arm of ['base', 'xmerge']) {
  fs.writeFileSync(path.join(import.meta.dirname, `preds.xm-${arm}.json`), JSON.stringify(arms[arm]))
  console.log(`${arm}: recall@${KOUT} = ${(stat[arm].hit / stat[arm].n).toFixed(4)}`)
}
fs.writeFileSync(path.join(import.meta.dirname, 'xmerge-ab.json'), JSON.stringify({ stat, units: live.length, input: items.length, th: TH }, null, 2))
embedder.release()