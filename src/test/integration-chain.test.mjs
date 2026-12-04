// 端到端整合：一次真实链路必须同时产出
//   记忆行（note）+ 观察（observation）+ L0 文件 + 行锚定 chunk + 节摘要
//   + 实体关联 + 行数索引页（MEMORY.md）
//
// 为什么要有这个用例：四层是分别实现的，任何一层接线漏了都只会在真机上表现为
// "某个东西一直是 0"。单测各自绿，链路照样断。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-chain-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { DatabaseSync } = await import('node:sqlite')

// 注意：实体抽取只认"标识符型"词（sqlite-vec / ERR_MODULE_NOT_FOUND / BGE-M3），
// 纯小写普通词（migrate / schema）故意不抽——宁可少抽，不可抽错。
const REPLY = '{"user":[["sqlite-vec 的原生包是 optionalDependency，省略它会让向量通道静默关闭","c1"],["嗯嗯","c2"]]}'
const tools = new Map()
const hooks = new Map()
const disposers = []

apply(
  {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: () => () => {} },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    get: (name) =>
      name === 'llm'
        ? {
            stream: async function* () {
              yield { type: 'text-delta', index: 0, text: REPLY }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        : undefined,
  },
  {
    enabled: true,
    embedBackend: 'off',
    autoInject: false,
    observeProvider: 'fake',
    observeModel: 'fake-model',
  },
)

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] })
const messages = [
  msg('user', '部署脚本要不要先跑 migrate'),
  msg('assistant', '要，schema 版本对不上会拒启'),
  msg('user', '那 sqlite-vec 的原生包也没装怎么办'),
  msg('assistant', '用 npm install --omit=dev，别省略 optional 依赖'),
]

// 一次真实的 pre-step（填写 transcript）
await hooks.get('agent/pre-step')(
  { agent: { id: 'chain-sess' }, messages, turn: 1, step: 1 },
  async () => ({ kind: 'enter', messages }),
)

// 一次真实写入（会先跑增量捕获）
const res = await tools.get('memory_remember').execute({
  category: 'fact',
  title: 'sqlite-vec 原生包缺失会让向量通道静默关闭',
  text: 'sqlite-vec 的平台包是 optionalDependency，npm install --omit=optional 会跳过它，于是 vecEnabled=false。',
  score: 0.88,
})
assert.ok(res.id, '写入本身必须成功')
assert.equal(res.captured?.written, 1, `捕获应写入 1 条观察，实际 ${JSON.stringify(res.captured)}`)

await new Promise((r) => setTimeout(r, 400))

const db = new DatabaseSync(path.join(home, 'memory', 'loom.db'), { readOnly: true })
const q = (sql, ...a) => db.prepare(sql).get(...a)
const all = (sql, ...a) => db.prepare(sql).all(...a)

// ① 记忆行：note（显式写入）+ observation（捕获产出）
const kinds = all('SELECT kind, count(*) c FROM memory GROUP BY kind')
const byKind = Object.fromEntries(kinds.map((r) => [r.kind, Number(r.c)]))
assert.ok(byKind.note >= 1, `应有 note，实际 ${JSON.stringify(byKind)}`)
assert.ok(byKind.observation >= 1, `应有 observation，实际 ${JSON.stringify(byKind)}`)

// ② 观察必须带事件日期（正文与 embed_text 同一日期）
const obs = q("SELECT text, embed_text, evidence_dia, score, score_source FROM memory WHERE kind='observation'")
assert.match(String(obs.text), /^\d{4}-\d{2}-\d{2}: /, '观察正文必须以事件日期开头')
assert.match(String(obs.embed_text), /^\d{4}-\d{2}-\d{2}[.:] /, 'embedding 输入必须同样带日期')
assert.equal(String(obs.text).slice(0, 10), String(obs.embed_text).slice(0, 10), '两处日期必须一致')
assert.ok(obs.evidence_dia, '观察必须保留来源对话轮')
assert.equal(obs.score_source, 'heuristic', '观察的分数来源应是启发式')
assert.ok(Number(obs.score) > 0, '观察必须有分数')

// ③ L0 文件 + 行锚定 chunk（并且能按行号读回原文）
const doc = q("SELECT id, path, line_count FROM doc WHERE kind='session'")
assert.ok(doc, '必须创建会话文件')
const abs = path.join(home, 'memory', doc.path)
assert.ok(fs.existsSync(abs), `文件必须落盘：${abs}`)
const chunks = all('SELECT start_line, end_line, title, summary FROM chunk WHERE doc_id = ? ORDER BY ordinal', doc.id)
assert.ok(chunks.length >= 1, '文件必须有行锚定的 chunk')
const lines = fs.readFileSync(abs, 'utf8').split('\n')
// 每个 chunk 的行号都必须正好落在自己的正文上（逐节校验，不是只看第一节）
for (const c of chunks) {
  const seg = lines.slice(Number(c.start_line) - 1, Number(c.end_line)).join('\n')
  assert.ok(seg.trim().length > 0, `节 ${c.start_line}–${c.end_line} 不得为空`)
  assert.ok(/\*\*(用户|AI)\*\*/.test(seg), `节内容必须是对话正文，实际：${seg.slice(0, 40)}`)
}
// 全部节合起来必须完整还原原始对话
const whole = chunks.map((c) => lines.slice(Number(c.start_line) - 1, Number(c.end_line)).join('\n')).join('\n')
assert.ok(whole.includes('sqlite-vec'), '原始对话里的标识符必须能按行号读回')
assert.ok(whole.includes('部署脚本要不要先跑 migrate'), '第一条用户消息必须在文件里')
assert.ok(chunks[0].title, '节必须有抽取式标题')
assert.ok(chunks[0].summary, '节必须有 LLM 摘要（索引键）')

// ③b chunk 必须进索引（否则文件层只写不读，检索永远返回不到它）
{
  const ftsRows = db.prepare('SELECT count(*) c FROM chunk_fts').get().c
  assert.ok(Number(ftsRows) >= 1, `chunk 必须进 FTS，实际 ${ftsRows}`)
  // 用原文里的词去搜，必须能命中这个 chunk
  const hit = db.prepare(
    `SELECT rowid AS id FROM chunk_fts WHERE chunk_fts MATCH ? LIMIT 1`,
  ).get('"sqlite-vec"')
  assert.ok(hit && Number(hit.id) > 0, 'chunk_fts 必须能用原文关键词命中')
  // 命中的 chunk 要能映射回文件与行号（这才是"按需展开"的前提）
  const chunk = db.prepare('SELECT doc_id, start_line, end_line FROM chunk WHERE id = ?').get(Number(hit.id))
  assert.ok(chunk && chunk.doc_id, 'chunk 必须能映射回 doc')
  assert.ok(Number(chunk.start_line) >= 1 && Number(chunk.end_line) >= Number(chunk.start_line), '行号区间必须合法')
}

// ③c 原文块必须能进注入（机制 A）：检索命中 chunk 时，注入里要出现【相关原文】
{
  const { buildQuery } = await import('../lib/retrieve/query.js')
  const q = buildQuery([{ role: 'user', content: 'sqlite-vec 原生包没装怎么办' }])
  const { searchChunksFts } = await import('../lib/index/chunk.js')
  const hits = searchChunksFts(db, q.ftsQuery, 5)
  assert.ok(hits.length > 0, 'chunk_fts 必须能被这次查询命中')
  // 命中后按行号读回正文：这是注入里【相关原文】的来源
  const row = db.prepare(
    'SELECT c.id, c.start_line, c.end_line, d.path FROM chunk c JOIN doc d ON d.id = c.doc_id WHERE c.id = ?',
  ).get(Number(hits[0].id))
  const lines = fs.readFileSync(path.join(home, 'memory', row.path), 'utf8').split('\n')
  const body = lines.slice(Number(row.start_line) - 1, Number(row.end_line)).join('\n')
  assert.ok(body.includes('sqlite-vec'), '按行号读回的块必须包含原文关键词')
}

// ④ 实体关联
const ents = q('SELECT count(*) c FROM entity').c
const links = q('SELECT count(*) c FROM memory_entity').c
assert.ok(Number(ents) > 0, '必须抽出实体')
assert.ok(Number(links) > 0, '必须建立记忆↔实体关联')

// ⑤ 索引页（派生文件）
const indexPath = path.join(home, 'memory', 'MEMORY.md')
assert.ok(fs.existsSync(indexPath), '必须渲染 MEMORY.md')
const md = fs.readFileSync(indexPath, 'utf8')
assert.ok(md.includes('记忆索引'), '索引页要有标题')
assert.ok(md.includes(doc.path), '索引页要列出会话文件路径')

// ⑥ 索引页不得改动正文（渲染是派生的）
const before = fs.readFileSync(abs, 'utf8')
const { renderIndex } = await import('../lib/store/files.js')
const dbw = new DatabaseSync(path.join(home, 'memory', 'loom.db'))
renderIndex(dbw, path.join(home, 'memory'))
dbw.close()
assert.equal(fs.readFileSync(abs, 'utf8'), before, '重渲染索引页绝不能改动 append-only 正文')

// ⑦ 压缩事件：digest 必须带分数（否则一堆 8KB checkpoint 会长期占检索位）
{
  const db2 = new DatabaseSync(path.join(home, 'memory', 'loom.db'))
  const before = Number(db2.prepare("SELECT count(*) c FROM memory WHERE kind='digest'").get().c)
  const summary = '本次会话讨论了记忆插件的分层结构与调优结论，结论是摊平检索优于逐层下钻。' + '细节略。'.repeat(30)
  await hooks.get('session/event')({
    type: 'compaction/summary',
    seq: 900,
    data: {
      summary: [{ type: 'text', text: summary }],
      shadowedSeqs: [1, 2, 3],
      shadowedTokenCount: 1200,
    },
  })
  await new Promise((r) => setTimeout(r, 300))
  const row = db2.prepare("SELECT score, score_source, length(text) len FROM memory WHERE kind='digest' ORDER BY created_at DESC").get()
  const after = Number(db2.prepare("SELECT count(*) c FROM memory WHERE kind='digest'").get().c)
  db2.close()
  if (after > before) {
    assert.ok(row.score !== null && Number(row.score) > 0, `digest 必须有分数，实际 ${row.score}`)
    assert.equal(row.score_source, 'heuristic', 'digest 的分来自启发式')
  }
}

db.close()
for (const d of disposers) d()
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('integration-chain.test OK')