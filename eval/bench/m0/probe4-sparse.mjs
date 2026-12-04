// M0 probe 4: 从 aapot/bge-m3-onnx 导出中取 dense + sparse
import { InferenceSession, Tensor } from 'onnxruntime-node'
import { AutoTokenizer, env } from '@huggingface/transformers'
import { copyFileSync, existsSync } from 'node:fs'

env.remoteHost = 'https://hf-mirror.com'

const DIR = './models/bge-m3-sparse'
if (!existsSync(`${DIR}/model.onnx`)) copyFileSync('./graphs/aapot_bge-m3-onnx.onnx', `${DIR}/model.onnx`)

const tok = await AutoTokenizer.from_pretrained('Xenova/bge-m3')

const t0 = Date.now()
const session = await InferenceSession.create(`${DIR}/model.onnx`, {
  graphOptimizationLevel: 'all',
  // executionProviders 省略 = CPU；CUDA 需 onnxruntime-node-gpu
})
const loadMs = Date.now() - t0

const outputs = session.outputNames
const inputs = session.inputNames

async function encode(text) {
  const enc = await tok(text)
  const ids = enc.input_ids.dims ? enc.input_ids : new Tensor('int64', BigInt64Array.from(enc.input_ids.data), [1, enc.input_ids.data.length])
  const feed = { input_ids: ids }
  if (inputs.includes('attention_mask') && enc.attention_mask) feed.attention_mask = enc.attention_mask
  const r = await session.run(feed)
  const dense = Array.from(r.dense_vecs?.data ?? r.sentence_embedding?.data ?? [])
  const sp = r.sparse_vecs ? Array.from(r.sparse_vecs.data) : null
  let sparse = null
  if (sp) {
    const nz = []
    for (let i = 0; i < sp.length; i++) if (sp[i] > 1e-6) nz.push([i, sp[i]])
    nz.sort((a, b) => b[1] - a[1])
    sparse = { nonZero: nz.length, top5: nz.slice(0, 5) }
  }
  return { denseDim: dense.length, dense0: dense.slice(0, 3), sparse }
}

const TEXT = '缓存命中率和前缀稳定性是 token 成本的关键'
const out = { inputs, outputs, loadMs }
out.sample = await encode(TEXT)

// 延迟
const T = 10
const times = []
for (let i = 0; i < T; i++) {
  const s = performance.now()
  await encode(TEXT)
  times.push(performance.now() - s)
}
times.sort((a, b) => a - b)
out.latency = { p50: +times[Math.floor(T / 2)].toFixed(1), p95: +times[Math.floor(T * 0.95)].toFixed(1) }
out.rssMB = +(process.memoryUsage().rss / 1048576).toFixed(0)

console.log(JSON.stringify(out, null, 2))