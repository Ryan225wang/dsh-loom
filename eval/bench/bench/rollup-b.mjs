// 状态 rollup（B）：把同一 (实体, 属性) 的事实合成一条"当前状态"，并改写而不是追加。
//
// 与之前失败的 rollup 的区别（这点很关键）：
//   失败的版本是**主题驱动**（hobbies/jobs 这种粗桶），压到 0.04× 就全毁了；
//   这里是**同一性驱动**：只有同一个实体的同一个属性才合并，属性外的事实一律不动。
//
// 三条操作（借鉴 Hindsight 的 repeats / changes / ends）：
//   repeats  新事实只是重复旧值      → 丢弃新的，旧值 +1 次佐证
//   changes  同一属性换了值          → 改写 rollup 为"当前值（自 某日起）"，旧值进历史
//   ends     属性被明确结束          → 改写为"截至某日"
//
// 不做什么：不跨属性合并、不做两跳推导（那是 reader 的事）。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const CONC = Number(process.env.CONC ?? 3)
const MAXSLOTS = Number(process.env.MAXSLOTS ?? 999)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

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

import os from 'node:os'

const obsData = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, process.env.OBS ?? 'obs-agg.json'), 'utf8'))
const items = []
for (const s of obsData.observations ?? []) {
  for (const o of s.observations ?? []) items.push({ speaker: String(o.speaker ?? '').trim(), fact: o.fact, dia: o.dia, when: s.when })
}
console.log(`${SAMPLE}: ${items.length} 条观察 → 先抽 (实体, 属性, 值)`)

// ---- 第一步：把观察拆成 (entity, attribute, value, valid_from) ----
const EXTRACT = [
  'Split each observation into atomic (entity, attribute, value) triples.',
  'Rules:',
  '- entity: the person or thing the statement is about (usually a name).',
  '- attribute: a SHORT stable slot name in English lowercase, e.g. "job", "pet", "hobby",',
  '  "residence", "health_condition", "relationship_status", "favorite_music", "vehicle".',
  '- value: the concrete value, keep numbers/units/dates verbatim.',
  '- valid_from: YYYY-MM-DD if the statement implies a date, else "".',
  '- One observation may yield 1-3 triples. Skip anything that is not a stable attribute',
  '  (e.g. "she said thanks") — output nothing for it.',
  'Output ONLY JSON: {"triples":[{"entity":"","attribute":"","value":"","valid_from":"","dia":""}]}',
].join('\n')

const triples = []
for (let i = 0; i < items.length; i += 20) {
  const chunk = items.slice(i, i + 20)
  const body = chunk.map((o) => `[${o.dia}] (${o.when ?? ''}) ${o.speaker}: ${o.fact}`).join('\n')
  let got = []
  for (let a = 0; a < 3; a++) {
    try {
      const raw = await call(EXTRACT, body)
      const m = raw.match(/\{[\s\S]*\}/)
      if (m) { got = JSON.parse(m[0]).triples ?? []; break }
    } catch { await new Promise((r) => setTimeout(r, 700)) }
  }
  for (const t of got) {
    if (!t?.entity || !t?.attribute || !t?.value) continue
    triples.push({
      entity: String(t.entity).trim(),
      attribute: String(t.attribute).trim().toLowerCase().slice(0, 40),
      value: String(t.value).trim().slice(0, 200),
      valid_from: String(t.valid_from ?? '').trim().slice(0, 10),
      dia: String(t.dia ?? '').trim(),
    })
  }
  console.error(`  三元组 ${triples.length}（已处理 ${Math.min(i + 20, items.length)}/${items.length}）`)
}
console.log(`抽出 ${triples.length} 个三元组`)

// ---- 第二步：按 (entity, attribute) 分组，每组让模型判 repeats/changes/ends 并写 rollup ----
const groups = new Map()
for (const t of triples) {
  const k = `${t.entity.toLowerCase()}|${t.attribute}`
  if (!groups.has(k)) groups.set(k, [])
  groups.get(k).push(t)
}
const slots = [...groups.entries()].filter(([, list]) => list.length >= 1).slice(0, MAXSLOTS)
{
  const dist = {}
  for (const [, list] of groups) dist[list.length] = (dist[list.length] ?? 0) + 1
  const multi = [...groups.values()].filter((l) => l.length >= 2).length
  console.log(`槽位规模分布: ${JSON.stringify(dist)}`)
  console.log(`多值槽位（≥2 条观察）: ${multi} / ${groups.size} = ${(100 * multi / groups.size).toFixed(0)}%  ← B 真正有活干的地方`)
}
console.log(`(实体,属性) 槽位 ${groups.size} 个，处理前 ${slots.length} 个`)

const ROLL = [
  'You maintain ONE slot: a single (entity, attribute) pair that may change over time.',
  'Given the observations in chronological order, produce the CURRENT state.',
  '',
  'Rules:',
  '- If later observations change the value, the rollup states the CURRENT value and when it started.',
  '- If the attribute explicitly ended, write it as ended with the date.',
  '- Repeats collapse into one value (do not list duplicates).',
  '- Preserve every concrete detail: numbers, units, dates, proper nouns.',
  '- Include earlier values ONLY as a short parenthetical history, e.g.',
  '  "job: engineer at A (2021-03 → 2023-06), senior engineer at B (2023-06 →)".',
  '- Never invent. If observations are too vague to state a current value, return the best-supported one.',
  'Output ONLY JSON: {"rollup":"","current_value":"","since":"","ended":false,"dropped":[]}',
].join('\n')

const rollups = []
async function worker(off) {
  for (let i = off; i < slots.length; i += CONC) {
    const [key, list] = slots[i]
    const [entity, attribute] = key.split('|')
    list.sort((a, b) => String(a.valid_from).localeCompare(String(b.valid_from)))
    const body = `entity: ${entity}\nattribute: ${attribute}\nobservations:\n` +
      list.map((t) => `- (${t.valid_from || '?'}) [${t.dia}] ${t.value}`).join('\n')
    let out = null
    for (let a = 0; a < 3; a++) {
      try {
        const raw = await call(ROLL, body)
        const m = raw.match(/\{[\s\S]*\}/)
        if (m) { out = JSON.parse(m[0]); break }
      } catch { await new Promise((r) => setTimeout(r, 700)) }
    }
    if (!out?.rollup) continue
    rollups.push({
      entity, attribute,
      text: `【${entity}】${attribute}: ${String(out.rollup).trim()}`,
      current: String(out.current_value ?? '').trim(),
      since: String(out.since ?? '').trim(),
      sources: list.length,
      dias: list.map((t) => t.dia).filter(Boolean),
    })
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, slots.length) }, (_, i) => worker(i)))

console.log(`\n产出 rollup ${rollups.length} 条（输入三元组 ${triples.length}，压缩比 ${(rollups.length / triples.length).toFixed(2)}×）`)
for (const r of rollups.slice(0, 8)) console.log(`  · ${r.text.slice(0, 100)}`)

fs.writeFileSync(path.join(import.meta.dirname, 'rollup-slots.json'), JSON.stringify(rollups, null, 1))

// ---- 第三步：两臂检索（rollup 作单元 vs 原始观察作单元），同 K、同预算 ----
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()
const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)
const KOUT = Number(process.env.KOUT ?? 5)

// hybrid：rollup 替代"属性类"事实，其余原始观察保留 —— 这是研究里唯一说得通的做法
// （Rollup 不该丢非属性内容；实验 2 的失败正是把一切都压成摘要）
const coveredDias = new Set(rollups.flatMap((r) => r.dias))
const leftover = items.filter((o) => !String(o.dia ?? '').split(',').some((d) => coveredDias.has(d)))
const units = {
  obs: items.map((o) => ({ text: o.fact, dias: String(o.dia ?? '').split(',') })),
  roll: rollups.map((r) => ({ text: r.text, dias: r.dias })),
  hybrid: [
    ...rollups.map((r) => ({ text: r.text, dias: r.dias })),
    ...leftover.map((o) => ({ text: o.fact, dias: String(o.dia ?? '').split(',') })),
  ],
}
const arms = { obs: [], roll: [], hybrid: [] }
const cov = { obs: 0, roll: 0, hybrid: 0 }
console.log(`hybrid 单元: rollup ${rollups.length} + 剩余原文 ${leftover.length} = ${units.hybrid.length}`)

for (const arm of ['obs', 'roll', 'hybrid']) {
  const vecs = []
  for (let i = 0; i < units[arm].length; i += 32) {
    const out = await embedder.embed(units[arm].slice(i, i + 32).map((u) => u.text))
    for (const v of out) vecs.push(Float32Array.from(v.dense))
  }
  const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
  for (const q of conv.qa) {
    const [qq] = await embedder.embed([q.question])
    const qv = Float32Array.from(qq.dense)
    const picked = vecs.map((v, i) => ({ i, s: cos(qv, v) })).sort((a, b) => b.s - a.s).slice(0, KOUT)
    const dias = picked.flatMap((x) => units[arm][x.i].dias)
    const ev = new Set(q.evidence ?? [])
    if (dias.some((d) => ev.has(d))) cov[arm]++
    arms[arm].push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      sample_id: SAMPLE,
      prediction_context: dias.length ? dias : ['D0:0'],
      context_texts: picked.map((x) => units[arm][x.i].text),
    })
  }
  fs.writeFileSync(path.join(import.meta.dirname, `preds.roll-${arm}.json`), JSON.stringify(arms[arm]))
  console.log(`${arm}: 单元 ${units[arm].length} | 覆盖 ${(cov[arm] / conv.qa.length).toFixed(4)}`)
}
embedder.release()