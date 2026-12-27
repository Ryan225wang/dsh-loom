// M0 probe 7: CPU vs DirectML 对比
import { InferenceSession } from 'onnxruntime-node'
import { AutoTokenizer, env } from '@huggingface/transformers'
env.remoteHost = 'https://hf-mirror.com'

const DIR = './models/bge-m3-sparse'
const tok = await AutoTokenizer.from_pretrained('Xenova/bge-m3')
const TEXT = '缓存命中率和前缀稳定性是 token 成本的关键，我们用 KV cache 减少重复计费。'

async function bench(eps, label) {
  let s
  try {
    s = await InferenceSession.create(`${DIR}/model.onnx`, { graphOptimizationLevel: 'all', executionProviders: eps })
  } catch (e) {
    return { label, ok: false, err: e.message.slice(0, 140) }
  }
  const enc = await tok(TEXT)
  const feed = { input_ids: enc.input_ids, attention_mask: enc.attention_mask }
  await s.run(feed)                       // warmup
  const t = []
  for (let i = 0; i < 15; i++) {
    const s0 = performance.now(); await s.run(feed); t.push(performance.now() - s0)
  }
  t.sort((a, b) => a - b)
  return { label, ok: true, p50: +t[7].toFixed(1), p95: +t[Math.floor(15 * 0.95)].toFixed(1) }
}

const results = []
results.push(await bench(['cpu'], 'cpu'))
results.push(await bench(['dml'], 'dml'))
results.push(await bench(['cuda'], 'cuda'))
console.log(JSON.stringify(results, null, 2))