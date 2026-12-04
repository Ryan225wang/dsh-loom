// M1 实验：中文分词方案对照（trigram vs 预切 bigram + unicode61）
// 目的：exact 通道在中文查询下的 recall 到底差多少。
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const MEMS = [
  ['m1', '缓存命中率和前缀稳定性决定 token 成本', '静态段必须文本恒定，否则 KV 缓存前缀失效。'],
  ['m2', '中文两字词在 trigram 下会失明', '例如“缓存”“审批”这类词搜不到。'],
  ['m3', '记忆插件的写入配额是二十条', '防止模型一轮塞进过多记忆。'],
  ['m4', '衰减只影响排序不删除数据', '过期记录仍然可查。'],
  ['m5', '压缩完成后要重新注入常驻层', '否则一次压缩就失忆。'],
  ['m6', '信任门拦截外部记忆库', '防止仓库自带的提示注入。'],
  ['m7', 'RRF 只看名次不看分数', '三路量纲不同也能融合。'],
  ['m8', '向量检索解决同义改写', '但解决不了精确符号匹配。'],
  ['m9', '知识图谱在第三方评测里没有自动胜出', 'Mem0 与 Zep 得分都低于纯长上下文。'],
  ['m10', '关键词扩展能提升召回', '写入时多生成几个关键词几乎零成本。'],
]

// 查询 → 期望命中的记忆
const QUERIES = [
  ['缓存', ['m1', 'm2']],            // 2 字
  ['审批', ['m2']],                  // 2 字，库里没有该词
  ['缓存命中率', ['m1']],             // 5 字
  ['写入配额', ['m3']],               // 4 字
  ['衰减', ['m4']],                   // 2 字
  ['压缩', ['m5']],                   // 2 字
  ['信任门', ['m6']],                 // 3 字
  ['名次', ['m7']],                   // 2 字
  ['同义改写', ['m8']],               // 4 字
  ['知识图谱', ['m9']],               // 4 字
  ['关键词', ['m10']],                // 3 字
]

const LATIN = /[A-Za-z][A-Za-z0-9_.-]*/g

function zhBigrams(text) {
  const out = []
  for (const w of text.match(LATIN) ?? []) out.push(w.toLowerCase())
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.push(run)
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2))
  }
  return out
}

function zhTrigrams(text) {
  const out = []
  for (const w of text.match(LATIN) ?? []) out.push(w.toLowerCase())
  for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 2 < run.length; i++) out.push(run.slice(i, i + 3))
  }
  return out
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-tok-'))

function build(kind) {
  const f = path.join(dir, `${kind}.db`)
  const db = new DatabaseSync(f)
  if (kind === 'trigram') {
    db.exec(`CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, title, body, tokenize='trigram')`)
  } else {
    db.exec(`CREATE VIRTUAL TABLE fts USING fts5(id UNINDEXED, title, body, tokenize='unicode61')`)
  }
  const ins = db.prepare('INSERT INTO fts(id, title, body) VALUES (?,?,?)')
  for (const [id, title, body] of MEMS) {
    if (kind === 'trigram') ins.run(id, title, body)
    else ins.run(id, [zhBigrams(title).join(' '), zhBigrams(body).join(' ')][0], zhBigrams(body).join(' '))
  }
  return db
}

function queryFor(kind, q) {
  if (kind === 'trigram') return zhTrigrams(q).map((t) => `"${t}"`).join(' OR ')
  return zhBigrams(q).map((t) => `"${t}"`).join(' OR ')
}

function evaluate(db, kind) {
  let hit = 0
  let total = 0
  const detail = []
  for (const [q, expect] of QUERIES) {
    const expr = queryFor(kind, q)
    let ids = []
    try {
      ids = db.prepare('SELECT id FROM fts WHERE fts MATCH ? ORDER BY rank LIMIT 5').all(expr).map((r) => r.id)
    } catch {
      ids = []
    }
    const ok = expect.some((e) => ids.includes(e))
    total += expect.length
    hit += expect.filter((e) => ids.includes(e)).length
    detail.push(`${ok ? '✓' : '✗'} ${q.padEnd(6)} 期望 ${expect.join(',')} 实得 ${ids.join(',') || '-'}`)
  }
  return { recall: hit / total, detail }
}

const out = {}
for (const kind of ['trigram', 'bigram']) {
  const db = build(kind)
  const r = evaluate(db, kind)
  const size = fs.statSync(path.join(dir, `${kind}.db`)).size
  out[kind] = { recall: +r.recall.toFixed(3), dbBytes: size }
  out[kind].detail = r.detail
  db.close()
}

console.log(JSON.stringify(out, null, 2))
fs.rmSync(dir, { recursive: true, force: true })