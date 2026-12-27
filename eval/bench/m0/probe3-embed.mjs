// M0 probe 3: BGE-M3 dense 编码延迟 / 内存 / 设备
import { pipeline, env } from '@huggingface/transformers'

const DEVICE = process.env.DEV ?? 'cpu'
const DTYPE = process.env.DT ?? 'q8'
const HOST = process.env.HOST ?? 'https://hf-mirror.com'

env.remoteHost = HOST
env.allowRemoteModels = true

const TEXTS = [
  'DSH 的 pre-step 是 waterfall 类型，可以替换进入本步的消息。',
  '记忆插件需要在压缩完成后重新注入常驻层，避免失忆。',
  '缓存命中率和前缀稳定性是 token 成本的关键。',
  'RRF 只看名次不看分数，所以不受三路量纲不同的影响。',
  '中文分词如果用 trigram，两字词会失明。',
  '向量检索解决同义改写和跨语言，但解决不了精确符号匹配。',
  '知识图谱在第三方评测里并没有自动胜出。',
  '写入配额可以防止模型一轮塞进二十条记忆。',
  '衰减只影响排序，不应该用来删除数据。',
  '信任门拦截非本机创建的记忆库，防止提示注入。',
]

const t0 = Date.now()
let pipe
try {
  pipe = await pipeline('feature-extraction', 'Xenova/bge-m3', { dtype: DTYPE, device: DEVICE })
} catch (e) {
  console.error('LOAD_FAIL', e.message)
  process.exit(2)
}
const loadMs = Date.now() - t0

// warmup
for (const t of TEXTS.slice(0, 2)) await pipe(t, { pooling: 'cls', normalize: true })

const times = []
let dim = 0
for (let round = 0; round < 3; round++) {
  for (const t of TEXTS) {
    const s = performance.now()
    const out = await pipe(t, { pooling: 'cls', normalize: true })
    times.push(performance.now() - s)
    dim = out.dims.at(-1)
  }
}

// 批量吞吐
const bs = performance.now()
await pipe(TEXTS, { pooling: 'cls', normalize: true })
const batchMs = performance.now() - bs

times.sort((a, b) => a - b)
const pct = (p) => times[Math.min(times.length - 1, Math.floor(times.length * p))]
const rss = process.memoryUsage().rss / 1024 / 1024

console.log(JSON.stringify({
  device: DEVICE, dtype: DTYPE, host: HOST,
  loadMs,
  dim,
  n: times.length,
  p50: +pct(0.5).toFixed(1),
  p95: +pct(0.95).toFixed(1),
  min: +times[0].toFixed(1),
  batch10Ms: +batchMs.toFixed(1),
  rssMB: +rss.toFixed(0),
}, null, 2))