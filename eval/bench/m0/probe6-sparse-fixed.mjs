// M0 probe 6: 正确构造 sparse（input_ids 散射 + 同 id 聚合），并试 DirectML
import { InferenceSession, Tensor } from 'onnxruntime-node'
import { AutoTokenizer, env } from '@huggingface/transformers'

env.remoteHost = 'https://hf-mirror.com'
const DIR = './models/bge-m3-sparse'
const tok = await AutoTokenizer.from_pretrained('Xenova/bge-m3')

async function tryCreate(eps) {
  try {
    const s = await InferenceSession.create(`${DIR}/model.onnx`, {
      graphOptimizationLevel: 'all',
      executionProviders: eps,
    })
    return { s, ep: eps.join(',') }
  } catch (e) {
    return { s: null, err: e.message.slice(0, 120) }
  }
}

let { s: session, ep } = await tryCreate(['dml'])
if (!session) {
  const r = await tryCreate(['cpu'])
  session = r.s; ep = r.s ? 'cpu' : null
  if (!r.s) { console.error('CREATE_FAIL', r.err); process.exit(2) }
}

const TEXTS = [
  '缓存命中率和前缀稳定性是 token 成本的关键',
  '这个报错 ERR_4471 上次是怎么解决的',
  '我们用 KV cache 来减少重复计费',
]

async function encode(text) {
  const enc = await tok(text)
  const ids = Array.from(enc.input_ids.data, Number)
  const r = await session.run({ input_ids: enc.input_ids, attention_mask: enc.attention_mask })
  // sparse_vecs: [1, S, 1] → 每个位置的权重
  const w = r.sparse_vecs.data
  const agg = new Map()
  for (let i = 0; i < ids.length; i++) {
    const v = Math.max(0, w[i])
    if (v <= 1e-6) continue
    const id = ids[i]
    agg.set(id, (agg.get(id) ?? 0) + v)   // 同 id 累加
  }
  const sorted = [...agg.entries()].sort((a, b) => b[1] - a[1])
  return {
    dense: r.dense_vecs.dims,
    cells: ids.length,
    sparseLen: sorted.length,
    top: sorted.slice(0, 8).map(([id, v]) => `${tok.decode([id])}=${v.toFixed(3)}`),
  }
}

const out = { ep, sample: await encode(TEXTS[0]), samples: {} }
for (const t of TEXTS) out.samples[t.slice(0, 10)] = await encode(t)

const T = 20
const times = []
for (let i = 0; i < T; i++) {
  const s0 = performance.now()
  await encode(TEXTS[i % TEXTS.length])
  times.push(performance.now() - s0)
}
times.sort((a, b) => a - b)
out.latency = { p50: +times[T >> 1].toFixed(1), p95: +times[Math.floor(T * 0.95)].toFixed(1) }
out.rssMB = +(process.memoryUsage().rss / 1048576).toFixed(0)
console.log(JSON.stringify(out, null, 2))