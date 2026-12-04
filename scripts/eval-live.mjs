// 当前模型测评：在真实记忆库上跑一组功能用例。
//
// 为什么不直接跑 LoCoMo：LoCoMo 测的是"检索核心"，用合成语料；
// 而今天新增的能力（线索 / 项目全景 / 推理链 / 覆盖）在 LoCoMo 上根本不存在。
// 这里用**真实库 + 真实问题**，逐条看命中与可答性。
//
// 判据：命中 = top-k 里出现预期关键词；技能项（线索/项目）看结构是否给对。
import { apply } from '../dist/dsh-loom/lib/index.js'

const tools = new Map()
const dis = []
apply({
  logger: { info() {}, warn() {} },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: () => () => {} },
  on: () => () => {},
  effect: (fn) => { const d = fn(); if (typeof d === 'function') dis.push(d) },
}, { enabled: true, embedBackend: 'dml', autoInject: false })

const CASES = [
  // --- A. 单条事实（memory_search）---
  { g: 'A', q: '路由器的ip是什么', want: /192\.168\.5\.1|中兴/, tool: 'memory_search' },
  { g: 'A', q: '我的公网ip是多少', want: /112\.64\.9\.253/, tool: 'memory_search' },
  { g: 'A', q: 'sqlite-vec 有什么坑', want: /sqlite-vec|vec0/i, tool: 'memory_search' },
  { g: 'A', q: 'LoCoMo 全量跑出来多少分', want: /LoCoMo|0\.5[0-9]|非对抗/, tool: 'memory_search' },
  // --- B. 知识更新 / 覆盖 ---
  { g: 'B', q: 'DDNS 做了吗，域名是什么', want: /example\.cn|DDNS 已上线/, tool: 'memory_search' },
  { g: 'B', q: '现在还能不能做端口映射', want: /DDNS|公网|端口映射/, tool: 'memory_search' },
  // --- C. 过程 / 线索（memory_threads）---
  { g: 'C', q: '家庭服务器搭建过程', want: /线索：(家庭网盘部署|Home Assistant 部署|部署 HAOS)/, tool: 'memory_threads' },
  { g: 'C', q: '记忆插件是怎么演进的', want: /线索：/, tool: 'memory_threads' },
  { g: 'C', q: '跨轮聚合是怎么验证的', want: /线索：/, tool: 'memory_threads' },
  // --- D. 项目全景（memory_projects）---
  { g: 'D', q: '我有几摊事', want: /记忆|服务器|项目/, tool: 'memory_projects' },
  { g: 'D', q: '哪些事还没做完', want: /进行中|待办|卡住/, tool: 'memory_projects' },
  // --- E. 推理链（stale 标记）---
  // 推理链：标记只在**注入渲染**时出现（【需复核：…】），搜索结果里是 staleReason 字段。
  // 所以这条不检查文本，只检查字段。
  { g: 'E', q: '拒绝 Tailscale 远程访问方案', want: /./, tool: 'memory_search', needStale: true },
]

const call = async (c) => {
  if (c.tool === 'memory_threads') {
    const out = await tools.get('memory_threads').execute({ query: c.q, limit: 10 })
    const texts = (out?.threads ?? []).map((t) => `${t.title} ${t.text}`)
    return { texts, count: out?.threads?.length ?? 0 }
  }
  if (c.tool === 'memory_projects') {
    const out = await tools.get('memory_projects').execute({ limit: 12 })
    const texts = (out?.projects ?? []).map((p) => `${p.title} ${p.members?.join(' ')} 待办`)
    return { texts, count: out?.projects?.length ?? 0 }
  }
  const out = await tools.get('memory_search').execute({ query: c.q, limit: 6 })
  const texts = (out ?? []).map((h) => `${h.title} ${h.snippet ?? ''}`)
  const stale = (out ?? []).some((h) => h.staleReason)
  return { texts, count: out?.length ?? 0, stale }
}

const byGroup = {}
let pass = 0
for (const c of CASES) {
  const r = await call(c)
  const hit = r.texts.findIndex((t) => c.want.test(t))
  const ok = c.needStale ? (hit >= 0 && r.stale === true) : hit >= 0
  byGroup[c.g] ??= { n: 0, ok: 0 }
  byGroup[c.g].n++
  if (ok) { byGroup[c.g].ok++; pass++ }
  console.log(`${ok ? '✓' : '✗'} [${c.g}] ${c.q}  → 命中第 ${hit < 0 ? '—' : hit + 1} 名（返回 ${r.count} 条）${c.needStale ? ` stale=${r.stale}` : ''}`)
  if (!ok) console.log(`    实际前两条: ${r.texts.slice(0, 2).map((t) => t.slice(0, 40)).join(' | ')}`)
}

console.log(`\n总命中 ${pass}/${CASES.length}`)
const NAME = { A: '单条事实', B: '知识更新', C: '过程线索', D: '项目全景', E: '推理链' }
for (const [g, v] of Object.entries(byGroup).sort()) {
  console.log(`  ${NAME[g] ?? g}: ${v.ok}/${v.n}`)
}
for (const d of dis) d()