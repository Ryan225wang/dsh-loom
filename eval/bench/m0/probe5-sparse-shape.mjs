// M0 probe 5: 核实 sparse_vecs 形状并正确聚合 + 解码词元
import { InferenceSession } from 'onnxruntime-node'
import { AutoTokenizer, env } from '@huggingface/transformers'

env.remoteHost = 'https://hf-mirror.com'
const DIR = './models/bge-m3-sparse'
const tok = await AutoTokenizer.from_pretrained('Xenova/bge-m3')
const session = await InferenceSession.create(`${DIR}/model.onnx`, { graphOptimizationLevel: 'all' })

const TEXTS = [
  '缓存命中率和前缀稳定性是 token 成本的关键',
  '我们用 KV cache 来减少重复计费',
  '这个报错 ERR_4471 上次是怎么解决的',
]

const out = { outputs: session.outputNames }

async function run(text) {
  const enc = await tok(text)
  const r = await session.run({ input_ids: enc.input_ids, attention_mask: enc.attention_mask })
  const sp = r.sparse_vecs
  const dims = sp.dims
  const data = sp.data
  // 可能的形状：[1,V] 或 [1,S,V]
  const V = dims[dims.length - 1]
  const S = dims.length === 3 ? dims[1] : 1
  const agg = new Float32Array(V)
  for (let s = 0; s < S; s++) {
    for (let v = 0; v < V; v++) {
      const x = data[s * V + v]
      if (x > agg[v]) agg[v] = x            // 沿 token 维取 max（SPLADE 标准做法）
    }
  }
  const nz = []
  for (let v = 0; v < V; v++) if (agg[v] > 1e-6) nz.push([v, agg[v]])
  nz.sort((a, b) => b[1] - a[1])
  const decoded = nz.slice(0, 8).map(([id, w]) => `${tok.decode([id])}(${w.toFixed(3)})`)
  return { dims, S, V, nonZero: nz.length, top: decoded }
}

for (const t of TEXTS) {
  out[t.slice(0, 12)] = await run(t)
}
console.log(JSON.stringify(out, null, 2))