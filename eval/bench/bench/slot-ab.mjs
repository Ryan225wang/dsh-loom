// 实验 2b：slot 只当**索引键**，正文仍是原文（不压缩）。
//
// 实验 2 失败是因为把 159 条观察压成了 7 个主题摘要（0.04×）。
// 但"结构有没有用"这个问题没被回答——这里把它单独测：
//   单元 = 原始 observation（不改、不压、不并）
//   结构 = 每条 observation 带一个 slot（工作/爱好/健康…）
//   打分 = 正文相似度 + λ × slot 相似度
//
// 两臂同跑：base（只正文）vs slot（正文+slot 加权）。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const KOUT = Number(process.env.KOUT ?? 5)
const LAMBDA = Number(process.env.LAMBDA ?? 0.25)
const CHUNK = Number(process.env.CHUNK ?? 20)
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
    items.push({ speaker: String(o.speaker ?? '').trim(), fact: o.fact, dia: o.dia, when: s.when })
  }
}
console.log(`${SAMPLE}: ${items.length} 条观察`)

const SLOTS = ['identity', 'work', 'education', 'health', 'hobbies', 'relationships', 'residence', 'travel', 'pets', 'goals', 'events']

/** 给每条观察打一个 slot（不生成摘要，只分类）。 */
async function labelChunk(rows) {
  const list = rows.map((r, i) => `${i}. ${r.fact}`).join('\n')
  const sys = `Classify each observation into exactly one slot. Slots: ${SLOTS.join(', ')}.\nOutput JSON only: {"labels":[0,3,1,...]} with one integer per observation, same order and length.`
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 90000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: sys }, { role: 'user', content: list }],
        // 这个网关先产 reasoning，预算给足（否则 content 为空）
        max_tokens: 6000, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    const text = String(m.content || m.reasoning_content || '')
    const mm = text.match(/\{[\s\S]*\}/)
    if (!mm) throw new Error('no JSON')
    const labels = JSON.parse(mm[0]).labels
    if (!Array.isArray(labels) || labels.length !== rows.length) throw new Error(`len ${labels?.length}`)
    return labels.map((x) => SLOTS[Number(x)] ?? 'events')
  } finally { clearTimeout(timer) }
}

let labeled = 0
for (let i = 0; i < items.length; i += CHUNK) {
  const chunk = items.slice(i, i + CHUNK)
  let labels = null
  for (let a = 0; a < 3; a++) {
    try { labels = await labelChunk(chunk); break } catch { await new Promise((r) => setTimeout(r, 600)) }
  }
  chunk.forEach((it, j) => { it.slot = labels?.[j] ?? 'events' })
  labeled += chunk.length
  if ((i / CHUNK) % 3 === 0) console.error(`  labeled ${labeled}/${items.length}`)
}

const dist = {}
for (const it of items) dist[it.slot] = (dist[it.slot] ?? 0) + 1
console.log('slot 分布:', JSON.stringify(dist))

// 向量：正文 + slot 描述
const docVecs = [], slotVecs = []
const slotText = (s) => `Topic: ${s}. Facts about the speaker's ${s}.`
for (let i = 0; i < items.length; i += 32) {
  const slice = items.slice(i, i + 32)
  const [v1, v2] = await Promise.all([
    embedder.embed(slice.map((x) => x.fact)),
    embedder.embed(slice.map((x) => slotText(x.slot))),
  ])
  for (const v of v1) docVecs.push(Float32Array.from(v.dense))
  for (const v of v2) slotVecs.push(Float32Array.from(v.dense))
}

const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const arms = { base: [], slot: [] }
const stat = { base: { n: 0, hit: 0 }, slot: { n: 0, hit: 0 } }

for (const q of conv.qa) {
  const [qq] = await embedder.embed([q.question])
  const qv = Float32Array.from(qq.dense)
  const scored = items.map((_, i) => {
    const sb = cos(qv, docVecs[i])
    const ss = cos(qv, slotVecs[i])
    return { i, base: sb, slot: sb + LAMBDA * ss }
  })
  const ev = new Set(q.evidence ?? [])
  for (const arm of ['base', 'slot']) {
    const picked = [...scored].sort((a, b) => b[arm] - a[arm]).slice(0, KOUT)
    const dias = picked.map((x) => items[x.i].dia).filter(Boolean)
    stat[arm].n++
    if (dias.some((d) => ev.has(String(d).split(',')[0]))) stat[arm].hit++
    arms[arm].push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      sample_id: SAMPLE,
      prediction_context: dias.length ? dias : ['D0:0'],
      context_texts: picked.map((x) => items[x.i].fact),
    })
  }
}

for (const arm of ['base', 'slot']) {
  fs.writeFileSync(path.join(import.meta.dirname, `preds.slot-${arm}.json`), JSON.stringify(arms[arm]))
  console.log(`${arm}: recall@${KOUT} = ${(stat[arm].hit / stat[arm].n).toFixed(4)}`)
}
fs.writeFileSync(path.join(import.meta.dirname, 'slot-ab.json'), JSON.stringify({ stat, dist, lambda: LAMBDA }, null, 2))
embedder.release()