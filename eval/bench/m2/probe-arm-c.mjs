// 诊断：C 臂为什么和 B 臂一样。直接看 dense/sparse 通道的产出与距离分布。
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-probe-'))
const MODEL = process.env.LOOM_MODEL_DIR

const { openDb, vecEnabled } = await import('../../../src/lib/store/db.js')
const repo = await import('../../../src/lib/store/repo.js')
const { createEmbedder } = await import('../../../src/lib/embed/provider.js')
const { upsertVector, searchVectors } = await import('../../../src/lib/index/dense.js')
const { searchSparse, upsertSparse } = await import('../../../src/lib/index/sparse.js')
const { makeRow } = await import('../../../src/lib/core.js')
const { MEMORIES, QUERIES } = await import('./fixture.mjs')

const dbDir = path.join(process.env.DSH_HOME, 'memory'); fs.mkdirSync(dbDir, { recursive: true });
const db = openDb(path.join(dbDir, 'loom.db'))
console.log('vecEnabled =', vecEnabled(db))

const emb = createEmbedder({ embedBackend: 'dml', embedModelPath: MODEL })
console.log('embedder =', emb?.id ?? null)
const t0 = Date.now()
await emb.load()
console.log('load ms =', Date.now() - t0, 'ready =', emb.ready(), 'provider =', emb.activeProvider)

// 写入语料 + 向量
const rows = MEMORIES.map((m) => makeRow(m, { scope: 'global' }))
for (const r of rows) repo.insertMemory(db, r)
const vecs = await emb.embed(rows.map((r) => `${r.title}\n${r.text}`))
console.log('embed ok, dim =', vecs[0].dense.length, 'sparse len =', vecs[0].sparse?.length)
for (let i = 0; i < rows.length; i++) {
  const ok = upsertVector(db, rows[i].id, vecs[i].dense)
  if (vecs[i].sparse?.length) upsertSparse(db, rows[i].id, vecs[i].sparse)
  if (!ok) console.log('  upsertVector 失败:', rows[i].title)
}
console.log('memory_vec rows =', db.prepare('select count(*) n from memory_vec').get().n)
console.log('sparse_term rows =', db.prepare('select count(*) n from sparse_term').get().n)

// 跨语言查询：打印 top5 距离
const cross = QUERIES.filter((q) => q.cat === 'crosslingual')
for (const item of cross) {
  const [qe] = await emb.embed([item.q])
  const all = db.prepare(`SELECT memory_id AS id, distance FROM memory_vec
                          WHERE embedding MATCH ? AND k = 5 ORDER BY distance`)
    .all(JSON.stringify(Array.from(qe.dense)))
  const named = all.map((h) => ({
    t: rows.find((r) => r.id === h.id)?.title,
    d: +h.distance.toFixed(3),
  }))
  const denseOk = searchVectors(db, qe.dense, 5)
  const sparseHits = qe.sparse?.length ? searchSparse(db, qe.sparse, 5) : []
  console.log(`\nQ: ${item.q}`)
  console.log('  top5(含超阈值):', named.map((x) => `${x.d} ${x.t}`).join(' | '))
  console.log('  dense 通过阈值:', denseOk.length, ' sparse 通过阈值:', sparseHits.length)
  console.log('  expect =', item.expect.join(','), ' 期望标题 =', rows.filter((r) => item.expect.includes(MEMORIES.find((m) => m.title === r.title)?.id)).map((r) => r.title).join(' | '))
}
db.close()