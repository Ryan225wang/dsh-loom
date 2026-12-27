// 测试专用嵌入后端：不依赖任何模型文件，用一张极小的双语同义表把"语义接近"编码成向量。
//
// 为什么需要它：M2 的三通道要能验证"词法完全不重合、但语义相近"的召回，
// 而真实 BGE-M3 需要 2.2 GB 权重。stub 让这条链在 CI 里可测。
//
// 严禁用于生产：它只认识下面 CONCEPTS 里的几个概念，其余文本靠字符 3-gram 兜底。

import { zhTokens } from '../core.js'

const DIM = 1024

const CONCEPTS = [
  { key: 'cache', en: ['cache'], zh: ['缓存', '缓存区'] },
  { key: 'eviction', en: ['evict', 'eviction', 'lru'], zh: ['淘汰', '剔除', '替换'] },
  { key: 'policy', en: ['policy', 'strategy'], zh: ['策略', '规则'] },
  { key: 'database', en: ['database', 'db'], zh: ['数据库', '连接池'] },
  { key: 'budget', en: ['budget', 'token'], zh: ['预算', '配额', '开销'] },
  { key: 'memory', en: ['memory', 'remember'], zh: ['记忆', '记得'] },
  { key: 'compress', en: ['compress', 'compact'], zh: ['压缩', '精简'] },
]

/** 稳定的 FNV-1a → 维度下标。 */
function slot(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h % DIM
}

function denseOf(text) {
  const t = String(text).toLowerCase()
  const v = new Float32Array(DIM)
  for (const c of CONCEPTS) {
    const hit = c.en.some((w) => t.includes(w)) || c.zh.some((w) => text.includes(w))
    if (hit) v[slot(c.key)] = 1
  }
  // 兜底：字符 3-gram 让完全没命中概念的文本也有可比的向量
  if (v.every((x) => x === 0)) {
    const flat = String(text).replace(/\s+/g, '')
    for (let i = 0; i + 2 < flat.length; i++) v[slot(flat.slice(i, i + 3))] = 1
  }
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n) || 1
  for (let i = 0; i < DIM; i++) v[i] /= n
  return v
}

function sparseOf(text) {
  const out = []
  for (const tok of zhTokens(text)) {
    const id = slot(`t:${tok}`)
    out.push([id, 1])
  }
  return out.slice(0, 64)
}

export function createStubEmbedder() {
  let state = 'idle'
  return {
    id: 'stub',
    dim: DIM,
    ready: () => state === 'ready',
    async load() { state = 'ready' },
    async embed(texts) {
      if (state !== 'ready') await this.load()
      return texts.map((t) => ({ dense: denseOf(t), sparse: sparseOf(t) }))
    },
    release() { state = 'idle' },
  }
}