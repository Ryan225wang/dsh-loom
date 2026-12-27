// 当前各检索路径的延迟与开销基线（精简的对照起点）。
import { apply } from '../dist/dsh-loom/lib/index.js'

const tools = new Map()
const dis = []
const t0 = Date.now()
apply({
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: () => () => {},
  effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
}, { enabled: true, embedBackend: 'dml', autoInject: false })
const bootMs = Date.now() - t0

const QS = [
  '路由器的ip是什么', '我的公网ip是什么', 'DDNS 做好了吗', '归并为什么从来没触发',
  '跨轮聚合的效果', 'sqlite-vec 向量通道', '自建服务器搭建过程', '我有几摊事',
  '记忆插件的评测结论', '会话扩展的依据', '上下文前缀为什么无效', 'LoCoMo 分数',
]

async function bench(name, fn) {
  const lat = []
  for (const q of QS) {
    const t = Date.now()
    try { await fn(q) } catch { /* 记一次失败 */ }
    lat.push(Date.now() - t)
  }
  lat.sort((a, b) => a - b)
  const p = (x) => lat[Math.min(lat.length - 1, Math.floor(x * lat.length))]
  return { name, n: lat.length, p50: p(0.5), p95: p(0.95), avg: Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) }
}

// 预热一次（embedder 加载 + 索引缓存）
await tools.get('memory_search').execute({ query: '预热', limit: 1 })

const rows = []
rows.push(await bench('memory_search', (q) => tools.get('memory_search').execute({ query: q, limit: 5 })))
rows.push(await bench('memory_threads', (q) => tools.get('memory_threads').execute({ query: q, limit: 8 })))
rows.push(await bench('memory_projects', () => tools.get('memory_projects').execute({ limit: 12 })))

console.log(`启动（插件 apply）: ${bootMs} ms\n`)
console.log('路径              n    p50     p95     avg')
for (const r of rows) {
  console.log(`${r.name.padEnd(16)} ${String(r.n).padStart(3)}  ${String(r.p50).padStart(5)}ms ${String(r.p95).padStart(5)}ms ${String(r.avg).padStart(5)}ms`)
}

// 一次 search 的返回规模
const out = await tools.get('memory_search').execute({ query: '自建服务器搭建过程', limit: 5 })
console.log(`\nsearch 返回 ${out?.length ?? 0} 条，总字符 ${JSON.stringify(out).length}`)
for (const d of dis) d()