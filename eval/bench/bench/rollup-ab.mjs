// 实验 2：实体-槽位时间线 rollup（聚合的加强版）。
//
// 与实验 1 的区别：
//   实验 1 = 把多轮同主题的碎片合成一条 observation（一次聚合）
//   实验 2 = 再把同一主体、同一槽位（工作/爱好/健康/地点…）的所有 observation
//            压成**一条带时间线的 rollup**，并且**替换**原始观察进索引（不是追加）
//
// 为什么必须替换：我们实测过 46 条/会话会把 recall@5 从 0.530 压到 0.406。
// 聚合如果只增不减，必然被稀释反噬——聚合必须同时是压缩。
//
// 判据（先定死）：cat1 +0.05 / cat2 +0.02 / cat4 ≥ −0.01 / 单元数 ≤0.8×
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const CONC = Number(process.env.CONC ?? 3)
const KOUT = Number(process.env.KOUT ?? 5)
// 分块归纳：一次喂太多会让推理爆掉（实测 24k 字符 → reasoning 吃满 4000 token、content 为空）。
const CHUNK = Number(process.env.CHUNK ?? 25)
const CPT = 3.2

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const obsFile = process.env.OBS ?? 'obs-agg.json'
const data = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, obsFile), 'utf8'))
const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

// 按 speaker 汇总所有 observation
const bySpeaker = new Map()
for (const s of data.observations ?? []) {
  for (const o of s.observations ?? []) {
    const who = String(o.speaker ?? '').trim()
    if (!who) continue
    if (!bySpeaker.has(who)) bySpeaker.set(who, [])
    bySpeaker.get(who).push({ fact: o.fact, dia: o.dia, when: s.when })
  }
}
console.log(`${SAMPLE}: ${[...bySpeaker.values()].reduce((a, b) => a + b.length, 0)} 条观察，${bySpeaker.size} 个主体`)

const SYSTEM = [
  'You build a slot table for one person from their conversation observations.',
  '',
  'Output JSON: {"slots":[{"slot":"...","values":[{"value":"...","valid_from":"YYYY-MM-DD 或 \\"\\"","dia_ids":["..."]}],"rollup_text":"..."}]}',
  '',
  'Rules:',
  '- slot = a short, stable attribute name (jobs, hobbies, health, residence, pets, relationships, goals, ...).',
  '- Merge all observations about the same slot into ONE slot with a value list ordered by time.',
  '- rollup_text: ONE sentence that compresses the slot, e.g.',
  '  "Jobs: engineer at A since 2021-03; senior engineer at B since 2023-06".',
  '- Never drop a concrete detail: names, numbers, dates, places. Merge, do not summarize away.',
  '- Every value must carry the dia_ids it came from. Never invent a dia_id.',
  '- If observations conflict, keep both values with their dates; do not overwrite.',
  '- Aim for 5-9 slots total. Too few slots means you over-merged.',
].join('\n')

async function rollupSpeaker(who, rows) {
  const lines = rows.map((r) => `[${r.dia}] (${r.when ?? ''}) ${r.fact}`).join('\n')
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: SYSTEM },
          { role: 'user', content: `Speaker: ${who}\nObservations:\n${lines.slice(0, 12000)}` },
        ],
        // 必须给够：这个网关先产 reasoning_content，1600 会被推理吃光、content 返回空
        // （本项目第五次踩这个坑：finish_reason=length 且 text_tokens=0）。
        max_tokens: 8000, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    // content 为空时回落到 reasoning（模型可能只把 JSON 写进推理）
    const text = String(m.content || m.reasoning_content || '')
    const mm = text.match(/\{[\s\S]*\}/)
    if (!mm) throw new Error('no JSON')
    const parsed = JSON.parse(mm[0])
    return (parsed.slots ?? []).filter((s) => s?.rollup_text)
  } finally { clearTimeout(timer) }
}

const slots = []
const mergeSlots = (acc, got) => {
  for (const s of got) {
    const name = String(s.slot ?? '').trim().toLowerCase()
    if (!name) continue
    const hit = acc.find((x) => String(x.slot ?? '').trim().toLowerCase() === name)
    if (!hit) { acc.push({ ...s }); continue }
    // 同槽位合并：文本拼接、values 合并、dia 取并集
    hit.rollup_text = `${hit.rollup_text}；${s.rollup_text}`
    hit.values = [...(hit.values ?? []), ...(s.values ?? [])]
  }
  return acc
}
let done = 0
for (const [who, rows] of bySpeaker) {
  const acc = []
  const chunks = []
  for (let i = 0; i < rows.length; i += CHUNK) chunks.push(rows.slice(i, i + CHUNK))
  for (const chunk of chunks) {
    let got = [], lastErr = ''
    for (let a = 0; a < 3; a++) {
      try { got = await rollupSpeaker(who, chunk); lastErr = ''; break } catch (e) { lastErr = String(e.message).slice(0, 120); await new Promise((r) => setTimeout(r, 700)) }
    }
    if (!got.length) console.error(`    ✗ ${who} 块(${chunk.length}条): ${lastErr || '0 槽位'}`)
    mergeSlots(acc, got)
  }
  for (const s of acc) slots.push({ who, ...s })
  done++
  console.log(`  ${done}/${bySpeaker.size} ${who}: ${rows.length} 条 → ${acc.length} 个槽位`)
}

const baseUnits = [...bySpeaker.values()].reduce((a, b) => a + b.length, 0)
console.log(`\n压缩比：${baseUnits} 条观察 → ${slots.length} 个槽位（${(slots.length / baseUnits).toFixed(2)}×）`)

// 组装检索单元：槽位 rollup（替换观察）
const units = slots.map((s) => ({
  text: `${s.who}｜${s.slot}: ${s.rollup_text}`,
  diaIds: [...new Set((s.values ?? []).flatMap((v) => v.dia_ids ?? []))],
  slot: s.slot,
  who: s.who,
}))

const vecs = []
for (let i = 0; i < units.length; i += 32) {
  const slice = units.slice(i, i + 32)
  const out = await embedder.embed(slice.map((u) => u.text))
  for (const v of out) vecs.push(Float32Array.from(v.dense))
}

const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const preds = []
let hit = 0
for (const q of conv.qa) {
  const [qq] = await embedder.embed([q.question])
  const qv = Float32Array.from(qq.dense)
  const picked = vecs.map((v, i) => ({ i, s: cos(qv, v) })).sort((a, b) => b.s - a.s).slice(0, KOUT)
  const dias = picked.flatMap((x) => units[x.i].diaIds)
  const ev = new Set(q.evidence ?? [])
  if (dias.some((d) => ev.has(d))) hit++
  preds.push({
    question: q.question,
    answer: q.answer ?? q.adversarial_answer ?? '',
    category: Number(q.category),
    evidence: q.evidence ?? [],
    sample_id: SAMPLE,
    prediction_context: dias.length ? dias : ['D0:0'],
    context_texts: picked.map((x) => units[x.i].text),
  })
}

console.log(`rollup: n=${conv.qa.length} recall@${KOUT}=${(hit / conv.qa.length).toFixed(4)}`)
fs.writeFileSync(path.join(import.meta.dirname, 'preds.rollup.json'), JSON.stringify(preds))
fs.writeFileSync(path.join(import.meta.dirname, 'rollup-slots.json'), JSON.stringify(slots, null, 1))
embedder.release()