// 两段式（块定位 → 回取）的进一步推进。
//
// 已知：SES2（块定位 → 回取整段会话）用 4080 tok 拿到非对抗 0.5680，
// 而"直接把会话当检索单位"用 3936 tok 只有 0.4745 —— 同样 token 差 9.4pp。
// 说明"怎么选"比"选多少"值钱。
//
// 这次比较三种"回取"方式（同预算 ~4000 tok）：
//   S1 = SES2：命中块 → 整段会话（现状基线）
//   S2 = 命中块 → 该块在会话中的**前后 ±N 块**（连续窗口，更精准）
//   S3 = S2 + 按"命中块数"给会话排序（同一会话多个命中 = 更强证据）
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const SAMPLE = process.env.SAMPLE ?? 'conv-26'
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const KOUT = Number(process.env.KOUT ?? 8)
const BUDGET = Number(process.env.BUDGET ?? 4000) * 3.2   // token → 字符
const NEIGH = Number(process.env.NEIGH ?? 2)              // ±N 块
const CPT = 3.2

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const conv = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .find((c) => c.sample_id === SAMPLE)

// ---- 切块：连续消息 ~512 tok，记录所属会话与块内序号 ----
const blocks = []
const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
const sessionBlocks = new Map()   // sessIdx -> [blockIdx...]
keys.forEach((k, si) => {
  const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
  const turns = conv.conversation[k].filter((t) => t?.text)
  let cur = [], curTok = 0
  const flush = () => {
    if (!cur.length) return
    const bi = blocks.length
    blocks.push({
      sess: si, key: k, when,
      text: `${when ? `[${when}] ` : ''}${k}\n${cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n')}`,
      dias: cur.map((t) => t.dia_id).filter(Boolean),
    })
    if (!sessionBlocks.has(si)) sessionBlocks.set(si, [])
    sessionBlocks.get(si).push(bi)
    cur = []; curTok = 0
  }
  for (const t of turns) {
    const tk = Math.ceil(String(t.text).length / CPT) + 3
    if (curTok + tk > BLOCK_TOKENS && cur.length) flush()
    cur.push(t); curTok += tk
  }
  flush()
})
console.log(`${SAMPLE}: ${keys.length} 会话 / ${blocks.length} 块`)

const vecs = []
for (let i = 0; i < blocks.length; i += 32) {
  const out = await embedder.embed(blocks.slice(i, i + 32).map((b) => b.text))
  for (const v of out) vecs.push(Float32Array.from(v.dense))
}
const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }

/** 整段会话（S1）：从会话开头起，截断到 cap。 */
function wholeSession(si, cap) {
  const idxs = sessionBlocks.get(si) ?? []
  let out = ''
  for (const bi of idxs) {
    if (out.length + blocks[bi].text.length > cap) break
    out += `${blocks[bi].text}\n\n`
  }
  return out.trim()
}

/** 连续窗口（S2/S3）：以命中块为中心，向两侧扩 ±NEIGH 块。 */
function windowAround(hitBlocks, cap) {
  const sel = new Set()
  for (const bi of hitBlocks) {
    const si = blocks[bi].sess
    const idxs = sessionBlocks.get(si) ?? []
    const pos = idxs.indexOf(bi)
    for (let d = -NEIGH; d <= NEIGH; d++) {
      const j = pos + d
      if (j >= 0 && j < idxs.length) sel.add(idxs[j])
    }
  }
  const ordered = [...sel].sort((a, b) => a - b)
  let out = ''
  for (const bi of ordered) {
    if (out.length + blocks[bi].text.length > cap) break
    out += `${blocks[bi].text}\n\n`
  }
  return out.trim()
}

const MAXSESS = Number(process.env.MAXSESS ?? 4)
const arms = { S1: [], S2: [], S3: [], S4: [] }
const hit = { S1: 0, S2: 0, S3: 0, S4: 0 }
const qa = conv.qa

for (const q of qa) {
  const [qq] = await embedder.embed([q.question])
  const qv = Float32Array.from(qq.dense)
  const ranked = blocks.map((_, i) => ({ i, s: cos(qv, vecs[i]) })).sort((a, b) => b.s - a.s)
  const topBlocks = ranked.slice(0, KOUT).map((x) => x.i)

  // S1：命中块 → 会话（按最高块分排序），取整段
  const sessOrder = []
  for (const bi of topBlocks) {
    const si = blocks[bi].sess
    if (!sessOrder.includes(si)) sessOrder.push(si)
  }
  const s1ctx = sessOrder.slice(0, 3).map((si) => wholeSession(si, BUDGET / 3)).join('\n\n').slice(0, BUDGET)

  // S4：SES2 语义 —— 会话按命中顺序排列，**顺序消耗预算**（不预先三等分）
  const s4parts = []
  let s4used = 0
  for (const si of sessOrder.slice(0, MAXSESS)) {
    const cap = Math.max(1500, BUDGET - s4used)
    const txt = wholeSession(si, cap)
    if (!txt) continue
    s4parts.push(txt); s4used += txt.length
    if (s4used >= BUDGET) break
  }
  const s4ctx = s4parts.join('\n\n').slice(0, BUDGET)

  // S2：命中块 → 连续窗口
  const s2ctx = windowAround(topBlocks, BUDGET)

  // S3：同 S2，但按"命中块数"给会话排序后再拼窗口
  const perSess = new Map()
  for (const bi of topBlocks) perSess.set(blocks[bi].sess, (perSess.get(blocks[bi].sess) ?? 0) + 1)
  const s3Order = [...perSess.entries()].sort((a, b) => b[1] - a[1]).map(([si]) => si)
  const s3parts = []
  let used = 0
  for (const si of s3Order) {
    const cap = Math.max(1200, (BUDGET - used) / Math.max(1, s3Order.length - s3parts.length))
    const hitsIn = topBlocks.filter((bi) => blocks[bi].sess === si)
    const txt = windowAround(hitsIn, cap)
    if (!txt) continue
    s3parts.push(txt); used += txt.length
    if (used >= BUDGET) break
  }
  const s3ctx = s3parts.join('\n\n').slice(0, BUDGET)

  const ev = new Set(q.evidence ?? [])
  for (const [arm, ctx] of [['S1', s1ctx], ['S2', s2ctx], ['S3', s3ctx], ['S4', s4ctx]]) {
    const dias = blocks.filter((b) => ctx.includes(b.text.slice(0, 40))).flatMap((b) => b.dias)
    if (dias.some((d) => ev.has(d))) hit[arm]++
    arms[arm].push({
      question: q.question,
      answer: q.answer ?? q.adversarial_answer ?? '',
      category: Number(q.category),
      evidence: q.evidence ?? [],
      sample_id: SAMPLE,
      prediction_context: dias.length ? dias : ['D0:0'],
      context_texts: [ctx],
    })
  }
}

for (const arm of ['S1', 'S2', 'S3', 'S4']) {
  fs.writeFileSync(path.join(import.meta.dirname, `preds.xs-${arm}.json`), JSON.stringify(arms[arm]))
  const avg = arms[arm].reduce((a, p) => a + p.context_texts[0].length, 0) / qa.length
  console.log(`${arm}: 覆盖=${(hit[arm] / qa.length).toFixed(4)} | 平均 ${(avg / CPT).toFixed(0)} tok`)
}
embedder.release()