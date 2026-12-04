// 机制 A 验证：512-token 完整消息块作为检索单元（不抽取、不改写）。
//
// 为什么是这个实验：
//   full-context（24.5k token）非对抗 F1 = 0.6074，我们最好的记忆管线 = 0.4488。
//   差的 16 分不是"找错了"，是"给的信息不全"——抽取把指代、时间、多事实都削掉了。
//   文献里 SAG-Mem 用纯词法 + 512-token 完整块，在同 reader 下 83.99 vs full-context 83.43。
//
// 单元定义（关键）：
//   同一 session 内**连续完整消息**，按 ~512 token 软预算切分，不重叠；
//   块头带会话日期（temporal 题的唯一时间锚点）；
//   正文保留说话人与原话，不改写。
//
// 一次建库，输出多个 K 的预测（K=3/5/8），避免重复编码。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const KS = (process.env.KS ?? '3,5,8').split(',').map(Number)
const BLOCK_TOKENS = Number(process.env.BLOCK_TOKENS ?? 512)
const CHARS_PER_TOKEN = 3.2

const { makeEvalDb } = await import('./eval-guard.mjs')
const { openDb } = await import(`${SRC}/store/db.js`)
const repo = await import(`${SRC}/store/repo.js`)
const { makeRow, K } = await import(`${SRC}/core.js`)
const { buildQuery } = await import(`${SRC}/retrieve/query.js`)
const { searchStrong, searchWeak } = await import(`${SRC}/index/exact.js`)
const { searchVectors, upsertVector } = await import(`${SRC}/index/dense.js`)
const { searchSparse, upsertSparse } = await import(`${SRC}/index/sparse.js`)
const { rrf } = await import(`${SRC}/retrieve/fuse.js`)
const { rank, mmr, pruneWeakSparse } = await import(`${SRC}/retrieve/rank.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

const convs = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, 'data/locomo10.json'), 'utf8'))
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

/** 把一个会话切成 ~BLOCK_TOKENS 的连续块，不拆分单条消息（除非单条就超长）。 */
function blocksOf(conv) {
  const out = []
  const keys = Object.keys(conv.conversation).filter((k) => /^session_\d+$/.test(k))
  keys.sort((a, b) => Number(a.split('_')[1]) - Number(b.split('_')[1]))
  for (const k of keys) {
    const when = String(conv.conversation[`${k}_date_time`] ?? '').trim()
    const turns = conv.conversation[k].filter((t) => t?.text)
    let cur = []
    let curTok = 0
    const flush = () => {
      if (!cur.length) return
      const body = cur.map((t) => `${t.speaker ?? ''}: ${t.text}`).join('\n')
      out.push({
        session: k,
        when,
        diaIds: cur.map((t) => t.dia_id).filter(Boolean),
        text: `${when ? `[${when}] ` : ''}${k}\n${body}`,
      })
      cur = []
      curTok = 0
    }
    for (const t of turns) {
      const tk = Math.ceil(String(t.text).length / CHARS_PER_TOKEN) + 3
      if (curTok + tk > BLOCK_TOKENS && cur.length) flush()
      cur.push(t)
      curTok += tk
    }
    flush()
  }
  return out
}

const { dir, file } = makeEvalDb('loom-blocks')
const db = openDb(file)

const perConv = []
let totalBlocks = 0
for (const conv of convs) {
  const blocks = blocksOf(conv)
  totalBlocks += blocks.length
  const ids = []
  for (const b of blocks) {
    const row = makeRow({ category: 'fact', title: `${b.session} ${b.when}`.trim(), text: b.text }, { scope: 'global' })
    repo.insertMemory(db, row)
    ids.push(row.id)
  }
  perConv.push({ conv, blocks, ids })
}
console.log(`切成 ${totalBlocks} 个块（每块 ~${BLOCK_TOKENS} token），编码中…`)

const all = db.prepare('SELECT id, title, text FROM memory').all()
for (let i = 0; i < all.length; i += 32) {
  const slice = all.slice(i, i + 32)
  const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
  for (let j = 0; j < slice.length; j++) {
    upsertVector(db, slice[j].id, vecs[j].dense)
    if (vecs[j].sparse?.length) upsertSparse(db, slice[j].id, vecs[j].sparse)
  }
}

async function retrieve(question, k = 8) {
  const q = buildQuery([{ role: 'user', content: question }])
  const channels = [{
    name: 'exact',
    hits: [...searchStrong(db, q.ftsQuery, 10), ...searchWeak(db, q.ftsQuery, 10)].map((h, i) => ({ id: h.id, rank: i + 1 })),
  }]
  try {
    const [e] = await embedder.embed([q.text])
    channels.push({ name: 'dense', hits: searchVectors(db, e.dense, 100).map((h, i) => ({ id: h.id, rank: i + 1 })) })
    if (e.sparse?.length) {
      const kept = pruneWeakSparse(
        searchSparse(db, e.sparse, 50, { withScore: true }).filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR),
      )
      if (kept.length) channels.push({ name: 'sparse', hits: kept.map((h, i) => ({ id: h.id, rank: i + 1 })) })
    }
  } catch {}
  const fused = rrf(channels.filter((c) => c.hits.length))
  const ranked = rank({ db, candidates: fused, scope: 'global', includeSuperseded: false, seen: new Set(), now: Date.now() })
  return mmr(ranked, k)
}

const outs = Object.fromEntries(KS.map((k) => [k, []]))
const hitStat = Object.fromEntries(KS.map((k) => [k, { n: 0, hit: 0, tokens: 0 }]))

for (const { conv, blocks, ids } of perConv) {
  const idToBlock = new Map(ids.map((id, i) => [id, blocks[i]]))
  for (const qa of conv.qa) {
    const picked = await retrieve(qa.question, Math.max(...KS))
    const ev = new Set(qa.evidence ?? [])
    for (const k of KS) {
      const sel = picked.slice(0, k).map((c) => idToBlock.get(c.row.id)).filter(Boolean)
      const tokens = sel.reduce((a, b) => a + Math.ceil(b.text.length / CHARS_PER_TOKEN), 0)
      const dias = sel.flatMap((b) => b.diaIds)
      hitStat[k].n++
      hitStat[k].tokens += tokens
      if (dias.some((d) => ev.has(d))) hitStat[k].hit++
      outs[k].push({
        question: qa.question,
        answer: qa.answer ?? qa.adversarial_answer ?? '',
        category: Number(qa.category),
        evidence: qa.evidence ?? [],
        sample_id: conv.sample_id,
        prediction_context: dias,
        context_texts: sel.map((b) => b.text),
      })
    }
  }
}

for (const k of KS) {
  fs.writeFileSync(path.join(import.meta.dirname, `preds.blocks-k${k}.json`), JSON.stringify(outs[k]))
  const s = hitStat[k]
  console.log(`K=${k}: ${s.n} 题 | 平均 ${Math.round(s.tokens / s.n)} token/题 | 证据命中 ${(s.hit / s.n).toFixed(3)}`)
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
embedder.release()