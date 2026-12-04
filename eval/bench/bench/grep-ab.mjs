// 极简基线：把所有记忆存成**一个文件**，检索就用 grep 式的关键词匹配。
//
// 这不是 strawman，而是"最小可行产品"的诚实版本：
//   · 一条记忆 = 文件里的一行（对话轮）
//   · 检索 = 问题里的词在行里出现了几个（grep -c 的语义）
//   · 注入 = 命中最多的前 k 行，原文照给
// 没有向量、没有 RRF、没有评分、没有版本、没有单元边界。
//
// 目的：给"文件 + grep"一个可证伪的分数，用来对照我们后面加的所有复杂度。
import fs from 'node:fs'
import path from 'node:path'

const CPT = 3.2
const KS = (process.env.KS ?? '10,20').split(',').map(Number)
const SAMPLES = (process.env.SAMPLES ?? 'conv-26,conv-30,conv-41,conv-42,conv-43,conv-44,conv-47,conv-48,conv-49,conv-50').split(',')
const NQ = Number(process.env.NQ ?? 0)

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
  .filter((c) => SAMPLES.includes(c.sample_id))

const STOP = new Set(['the', 'and', 'for', 'that', 'this', 'with', 'have', 'was', 'were', 'you', 'your',
  'but', 'not', 'are', 'they', 'she', 'her', 'his', 'him', 'she', 'their', 'them', 'from', 'about',
  'did', 'does', 'has', 'had', 'what', 'when', 'where', 'which', 'who', 'how', 'why', 'would', 'could'])

/** 问题 → 检索词（去停用词，长度≥3） */
function termsOf(q) {
  return [...new Set(String(q).toLowerCase().match(/[a-z]{3,}/g) ?? [])].filter((w) => !STOP.has(w))
}

/** 一个会话 = 一个文件：一行一条对话轮，带 dia 编号，和 sed -n 的输出一样朴素。 */
function linesOf(conv) {
  const out = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    for (const t of conv.conversation[k]) {
      if (!t?.text) continue
      out.push({
        sess: k,
        dia: t.dia_id,
        text: `${when ? `[${when}] ` : ''}${t.speaker ?? ''}: ${t.text}`,
      })
    }
  }
  return out
}

const arms = Object.fromEntries(KS.map((k) => [k, []]))
const stat = Object.fromEntries(KS.map((k) => [k, { n: 0, hit: 0, tokens: 0 }]))
let seen = 0

for (const conv of convs) {
  const lines = linesOf(conv)
  // 预索引：每行的词集合（等价于 grep 的倒排）
  const lineWords = lines.map((l) => new Set(String(l.text).toLowerCase().match(/[a-z]{3,}/g) ?? []))
  for (const qa of conv.qa) {
    if (NQ && seen >= NQ) break
    seen++
    const terms = termsOf(qa.question)
    // grep 语义：命中词数（同分按文件顺序，和 grep -n 一样）
    const scored = lines.map((l, i) => {
      let hit = 0
      for (const w of terms) if (lineWords[i].has(w)) hit++
      return { i, hit }
    }).filter((x) => x.hit > 0).sort((a, b) => b.hit - a.hit || a.i - b.i)

    const ev = new Set(qa.evidence ?? [])
    // 去重臂：同会话最多保留 cap 条（k 大时最常见的问题是 10 条里 8 条来自同一会话）
    const CAP = Number(process.env.DEDUP_CAP ?? 2)
    if (process.env.DEDUP === '1') {
      const perSess = new Map()
      const picked = []
      for (const x of scored) {
        const sess = lines[x.i].sess
        const c = perSess.get(sess) ?? 0
        if (c >= CAP) continue
        perSess.set(sess, c + 1)
        picked.push(x.i)
        if (picked.length >= Math.max(...KS)) break
      }
      picked.sort((a, b) => a - b)
      for (const k of KS) {
        const sel = picked.slice(0, k).map((i) => lines[i])
        stat[k].n++
        if (sel.some((l) => ev.has(l.dia))) stat[k].hit++
        stat[k].tokens += sel.reduce((a, l) => a + Math.ceil(l.text.length / CPT), 0)
        arms[k].push({
          question: qa.question,
          answer: qa.answer ?? qa.adversarial_answer ?? '',
          category: Number(qa.category),
          evidence: qa.evidence ?? [],
          sample_id: conv.sample_id,
          prediction_context: sel.map((l) => l.dia).filter(Boolean).length
            ? sel.map((l) => l.dia).filter(Boolean) : ['D0:0'],
          context_texts: sel.map((l) => l.text),
        })
      }
      continue
    }

    for (const k of KS) {
      const picked = scored.slice(0, k).map((x) => x.i).sort((a, b) => a - b)
      const sel = picked.map((i) => lines[i])
      stat[k].n++
      if (sel.some((l) => ev.has(l.dia))) stat[k].hit++
      stat[k].tokens += sel.reduce((a, l) => a + Math.ceil(l.text.length / CPT), 0)
      arms[k].push({
        question: qa.question,
        answer: qa.answer ?? qa.adversarial_answer ?? '',
        category: Number(qa.category),
        evidence: qa.evidence ?? [],
        sample_id: conv.sample_id,
        prediction_context: sel.map((l) => l.dia).filter(Boolean).length
          ? sel.map((l) => l.dia).filter(Boolean) : ['D0:0'],
        context_texts: sel.map((l) => l.text),
      })
    }
  }
  if (NQ && seen >= NQ) break
}

for (const k of KS) {
  fs.writeFileSync(path.join(import.meta.dirname, process.env.DEDUP === '1' ? `preds.dedup-k${k}.json` : `preds.grep-k${k}.json`), JSON.stringify(arms[k]))
  const s = stat[k]
  console.log(`grep K=${k}: ${s.n} 题 | 命中@k ${(s.hit / s.n).toFixed(3)} | 平均 ${Math.round(s.tokens / s.n)} token`)
}