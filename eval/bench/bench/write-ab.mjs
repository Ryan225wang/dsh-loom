// 写入方案调优：块的切法与块头信息。
//
// 已有结论：块单元比事实单元更能补覆盖（+4.7 非对抗），但块本身从没调过。
// 这个实验只换"怎么切块 / 块头带什么"，检索与注入完全一致。
//
// 变体：
//   B256 / B512 / B1024   块大小（token）
//   HDR                   块头加一行抽取式主题（取块内信息量最大的一句），其余同 512
//
// 一次建库，多配置并行评估（同一进程内），输出各配置的 preds 与命中率。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const CPT = 3.2
const KOUT = Number(process.env.KOUT ?? 5)
const NQ = Number(process.env.NQ ?? 400)
const SAMPLES = (process.env.SAMPLES ?? 'conv-26,conv-30,conv-41').split(',')
const CONFIGS = (process.env.CONFIGS ?? 'B256,B512,B1024,HDR').split(',')

const { createEmbedder } = await import(`${SRC}/embed/provider.js`)
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .filter((c) => SAMPLES.includes(c.sample_id))

/** 块头：一行抽取式主题 —— 取块内最长的那句（长句通常承载信息）。 */
function topicLine(turns) {
  let best = ''
  for (const t of turns) {
    const s = String(t.text ?? '')
    if (s.length > best.length && s.length < 400) best = s
  }
  return best.replace(/\s+/g, ' ').slice(0, 80)
}

function blocksOf(conv, blockTokens, withHeader, overlapTurns = 0) {
  const out = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    const turns = conv.conversation[k].filter((t) => t?.text)
    let cur = [], curTok = 0
    const flush = () => {
      if (!cur.length) return
      const head = when ? `[${when}] ` : ''
      const body = cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n')
      out.push({
        sessionKey: k,
        diaIds: cur.map((t) => t.dia_id).filter(Boolean),
        text: withHeader
          ? `${head}${k}｜主题：${topicLine(cur)}\n${body}`
          : `${head}${k}\n${body}`,
      })
      cur = []; curTok = 0
    }
    for (let ti = 0; ti < turns.length; ti++) {
      const t = turns[ti]
      const tk = Math.ceil(String(t.text).length / CPT) + 3
      if (curTok + tk > blockTokens && cur.length) {
        // 块间重叠：把尾部若干轮带到下一块开头，避免桥接事实被切断
        const carry = overlapTurns > 0 ? cur.slice(-overlapTurns) : []
        flush()
        if (carry.length) {
          cur = [...carry]
          curTok = carry.reduce((a, x) => a + Math.ceil(String(x.text).length / CPT) + 3, 0)
        }
      }
      cur.push(t); curTok += tk
    }
    flush()
  }
  return out
}

/**
 * 语义切块：相邻轮向量相似度低于阈值就切（话题切换），
 * 同时受 maxTokens 上限与 minTokens 下限约束。
 * 依据：SeCom 同预算下 segment 71.57 > turn 65.58；固定长度会把话题切两半。
 */
async function semiblocksOf(conv, maxTokens, thr) {
  const out = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    const turns = conv.conversation[k].filter((t) => t?.text)
    const vecs = []
    for (let i = 0; i < turns.length; i += 32) {
      const slice = turns.slice(i, i + 32)
      const r = await embedder.embed(slice.map((t) => String(t.text)))
      for (const v of r) vecs.push(Float32Array.from(v.dense))
    }
    let cur = [], curTok = 0
    const flush = () => {
      if (!cur.length) return
      out.push({
        diaIds: cur.map((t) => t.dia_id).filter(Boolean),
        text: `${when ? `[${when}] ` : ''}${k}\n${cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n')}`,
      })
      cur = []; curTok = 0
    }
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]
      const tk = Math.ceil(String(t.text).length / CPT) + 3
      const prev = vecs[i - 1], now = vecs[i]
      const shift = i > 0 && prev && now ? cos(prev, now) < thr : false
      if ((curTok + tk > maxTokens || (shift && curTok > 120)) && cur.length) flush()
      cur.push(t); curTok += tk
    }
    flush()
  }
  return out
}

const cos = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const lexOf = (q, text) => {
  const qw = new Set(String(q).toLowerCase().match(/[a-z]{3,}/g) ?? [])
  if (!qw.size) return 0
  const seen = new Set(); let hit = 0
  for (const w of String(text).toLowerCase().match(/[a-z]{3,}/g) ?? []) {
    if (seen.has(w)) continue
    seen.add(w); if (qw.has(w)) hit++
  }
  return hit / qw.size
}

const results = {}

for (const cfg of CONFIGS) {
  const blockTokens = cfg === 'B256' ? 256 : cfg === 'B1024' ? 1024 : 512
  const withHeader = cfg === 'HDR'
  const overlapTurns = cfg === 'OVL1' ? 1 : cfg === 'OVL2' ? 2 : 0
  const preds = []
  const stat = { n: 0, hit: 0, tokens: 0 }

  for (const conv of convs) {
    const isSes = cfg.startsWith('SES')
    const blocks = cfg.startsWith('SEMI')
      ? await semiblocksOf(conv, blockTokens, cfg === 'SEMI70' ? 0.70 : 0.55)
      : blocksOf(conv, blockTokens, withHeader, overlapTurns)
    // 编码
    const vecs = []
    for (let i = 0; i < blocks.length; i += 32) {
      const slice = blocks.slice(i, i + 32)
      const out = await embedder.embed(slice.map((b) => b.text))
      for (const v of out) vecs.push(Float32Array.from(v.dense))
    }
    // 该会话的题
    for (const qa of conv.qa) {
      if (stat.n >= NQ) break
      const [q] = await embedder.embed([qa.question])
      const qv = Float32Array.from(q.dense)
      const scored = blocks.map((b, i) => ({ i, s: cos(qv, vecs[i]) + 0.4 * lexOf(qa.question, b.text) }))
        .sort((a, b) => b.s - a.s)
      const picked = scored.slice(0, KOUT).map((x) => x.i).sort((a, b) => a - b)
      let sel = picked.map((i) => blocks[i])
      if (isSes) {
        // 命中块 → 回取它所在的整个会话（截断到预算）。
        // 动机：full-context 赢我们 11 分，赢在"完整性"而不是"检索更准"。
        // 预算按 token 算，转成字符（CPT≈3.2）
        const BUDGET = Number(process.env.SES_BUDGET ?? 6000) * CPT
        // 产品现在取 4 个会话（今天实测 2→4 有增益、6 饱和）。这里同步过来做全量确认。
        const MAXSESS = Number(process.env.SES_MAXSESS ?? 99)
        const seenSess = new Set()
        const sessions = []
        let used = 0
        for (const i of picked) {
          const sk = blocks[i].sessionKey
          if (!sk || seenSess.has(sk)) continue
          seenSess.add(sk)
          const turns = conv.conversation[sk].filter((t) => t?.text)
          const when = String(conv.conversation[`${sk}_date_time`] ?? '').trim()
          let body = `${when ? `[${when}] ` : ''}${sk}\n`
          const dias = []
          for (const t of turns) {
            const line = `${t.speaker ?? ''}: ${t.text}\n`
            if (used + body.length + line.length > BUDGET) break
            body += line
            if (t.dia_id) dias.push(t.dia_id)
          }
          used += body.length
          sessions.push({ diaIds: dias, text: body })
          if (sessions.length >= MAXSESS || used >= BUDGET) break
        }
        if (sessions.length) sel = sessions
      }
      const ev = new Set(qa.evidence ?? [])
      const dias = sel.flatMap((b) => b.diaIds)
      stat.n++
      if (dias.some((d) => ev.has(d))) stat.hit++
      stat.tokens += sel.reduce((a, b) => a + Math.ceil(b.text.length / CPT), 0)
      preds.push({
        question: qa.question,
        answer: qa.answer ?? qa.adversarial_answer ?? '',
        category: Number(qa.category),
        evidence: qa.evidence ?? [],
        sample_id: conv.sample_id,
        prediction_context: dias.length ? dias : ['D0:0'],
        context_texts: sel.map((b) => b.text),
      })
    }
    if (stat.n >= NQ) break
  }

  fs.writeFileSync(path.join(import.meta.dirname, `preds.w-${cfg}.json`), JSON.stringify(preds))
  results[cfg] = {
    blocks: `${cfg}`,
    n: stat.n,
    recall5: +(stat.hit / stat.n).toFixed(3),
    avgTokens: Math.round(stat.tokens / stat.n),
  }
  console.log(cfg.padEnd(6), 'n=', stat.n, '| 命中@5', results[cfg].recall5, '| 平均', results[cfg].avgTokens, 'token')
}

embedder.release()
fs.writeFileSync(path.join(import.meta.dirname, 'write-ab.json'), JSON.stringify(results, null, 2))