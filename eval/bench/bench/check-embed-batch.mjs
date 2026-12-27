// 验证「批量编码」与「逐条编码」得到相同的向量（obs-ab-multi 为了速度把问题按 32 条批量编码）。
// 只读模型，不碰任何库。
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../../../src/lib')).href
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

const texts = [
  'When did Caroline go to the LGBTQ support group?',
  'What did Melanie do last weekend?',
  'How long has Dave been playing guitar?',
  'What is the name of the book Maria recommended?',
  'When is the wedding planned?',
]

const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

const singles = []
for (const t of texts) singles.push((await embedder.embed([t]))[0])
const batch = await embedder.embed(texts)

function maxDiff(a, b) {
  let m = 0
  for (let i = 0; i < a.length; i++) m = Math.max(m, Math.abs(a[i] - b[i]))
  return m
}

let worst = 0
for (let i = 0; i < texts.length; i++) worst = Math.max(worst, maxDiff(singles[i].dense, batch[i].dense))
const sparseSame = singles.every((s, i) => JSON.stringify(s.sparse) === JSON.stringify(batch[i].sparse))
console.log(JSON.stringify({
  texts: texts.length,
  maxDenseAbsDiff: worst,
  sparseIdentical: sparseSame,
  note: 'maxDenseAbsDiff < 1e-4 视为等价',
}, null, 2))
embedder.release()