// 归并阈值的标定：Jaccard 要多少才"既认得真重复、又不吞不同内容"。
//
// 标注集两条来源：
//   TRUE  —— 用真实记忆让模型改写一遍（同一条事实、不同措辞），人工可复核
//   FALSE —— 真实语料里的不同内容（LoCoMo 19 段会话两两组合 + 库里不同主题的事实）
// 指标：在给定 (cosine ≥ 0.985 且 jaccard ≥ T) 的判据下，TRUE 的召回与 FALSE 的误伤。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbedder } from '../src/lib/embed/provider.js'

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = 'deepseek-v4.1-flash'
const KEY = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]
const MODEL_DIR = process.env.LOOM_MODEL_DIR || new URL('../eval/bench/m0/models/bge-m3-sparse', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

// ---- 工具：与 write.js 同一套算法 -------------------------------------------
function grams(t) {
  const s = String(t ?? '').replace(/\s+/g, '').toLowerCase()
  const out = new Set()
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2))
  return out
}
function jaccard(a, b) {
  const A = grams(a), B = grams(b)
  if (!A.size || !B.size) return 0
  let hit = 0
  for (const g of A) if (B.has(g)) hit++
  return hit / (A.size + B.size - hit)
}
function cos(a, b) {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i] }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1)
}

async function chat(messages, maxTokens = 400) {
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages, max_tokens: maxTokens, temperature: 0.7 }),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  const m = j.choices?.[0]?.message ?? {}
  return String(m.content || m.reasoning_content || '').trim()
}

// ---- 语料 -------------------------------------------------------------------
const FACTS = [
  '家里路由器是中兴 BE5100 Pro，IPv4 走桥接，由光猫拨号。',
  '公网 IP 是 203.0.113.10，DDNS 已上线，域名解析到这台机器。',
  'NAS 上跑的是 Nextcloud，4C8G 内存，系统盘 200G，数据盘 5T。',
  'HAOS 部署在 508MB 的镜像上，实际监听 80 端口，地址 192.0.2.49。',
  '端到端排查顺序是：先确认 TCP 连通，再谈 SNI 与证书匹配。',
  '向量后端 DirectML 首次加载约 4 秒，CPU 约 2.5 秒。',
  '中文全文检索要做 bigram 切分，单字切分会查不到东西。',
  '写入记忆时列白名单必须三处同步，否则字段会被静默丢弃。',
  '会话日志是多帧 zstd，解压要按魔数切分，不能只解第一帧。',
  '推理模型的思考 token 也算进输出配额，正文会因此为空。',
  '去重键用 hash + 时间，单看 hash 会把更新过的内容当成旧条目。',
  '部署前的迁移只加列不重建表，避免 CHECK 约束导致整表拷贝。',
  '评分闸门 0.30，价值分只做 tiebreaker，不能喧宾夺主。',
  '线索按 part_of 归到项目下，回答"我有几摊事"才有据可依。',
  '教训要走强触发通道，等用户问到再给就晚了。',
  '偏好不进检索排序，单独常驻一小块，因为词法匹配不上。',
  '压缩摘要只能当索引键，不能当注入内容，否则掉 13 分。',
  '小样本结论不能外推，199 题的置信区间本身就宽。',
  '实验给出完全相同数字时，要先怀疑装置而不是假设成立。',
  '窗口化回取覆盖最高但分数最低，说明召回不是目标。',
]

const conv = JSON.parse(fs.readFileSync('eval/bench/bench/data/locomo10.json', 'utf8'))
  .find((s) => s.sample_id === 'conv-26').conversation
const SESSIONS = Object.keys(conv).filter((k) => /^session_\d+$/.test(k)).map((k) => {
  let body = ''
  for (const t of conv[k] ?? []) {
    const line = `${t.speaker ?? ''}: ${t.text ?? ''}\n`
    if (body.length + line.length > 1200) break
    body += line
  }
  return body.trim()
}).filter(Boolean)

console.log(`事实 ${FACTS.length} 条 · LoCoMo 会话 ${SESSIONS.length} 段`)

// ---- TRUE 对：让模型改写（同一事实、不同措辞）---------------------------------
console.log('\n生成改写样本（同一条事实、不同措辞）...')
const rewritten = []
for (const f of FACTS) {
  try {
    const out = await chat([
      { role: 'system', content: '把用户给的一句话换个说法重写一遍，保持**完全相同的事实**（数字、名字、结论都不能变），长度相近。只输出重写后的句子。' },
      { role: 'user', content: f },
    ])
    if (out) rewritten.push([f, out.replace(/\s+/g, ' ').trim()])
  } catch { /* 单条失败跳过 */ }
}
console.log(`得到 ${rewritten.length} 对改写`)

// ---- 向量 -------------------------------------------------------------------
const e = createEmbedder({ embedBackend: 'cpu', embedModelPath: MODEL_DIR })
if (e?.ready?.() === false && typeof e.load === 'function') await e.load()
await e.ready?.()
if (!e.ready?.()) { console.log('embedder 不可用，退出'); process.exit(1) }

const TEXTS = [...FACTS, ...rewritten.map((x) => x[1]), ...SESSIONS]
const VECS = new Map()
const vecs = await e.embed(TEXTS)
TEXTS.forEach((t, i) => { if (vecs[i]?.dense) VECS.set(t, vecs[i].dense) })

// ---- 评估 -------------------------------------------------------------------
const pairs = []
for (const [a, b] of rewritten) pairs.push({ label: 'TRUE', a, b })
// FALSE：LoCoMo 两两（抽 120 对）
let seed = 42
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
for (let i = 0; i < 120; i++) {
  const x = Math.floor(rnd() * SESSIONS.length)
  let y = Math.floor(rnd() * SESSIONS.length)
  if (y === x) y = (y + 1) % SESSIONS.length
  pairs.push({ label: 'FALSE', a: SESSIONS[x], b: SESSIONS[y] })
}
// FALSE：事实之间（不同主题）
for (let i = 0; i < 60; i++) {
  const x = Math.floor(rnd() * FACTS.length)
  let y = Math.floor(rnd() * FACTS.length)
  if (y === x) y = (y + 1) % FACTS.length
  pairs.push({ label: 'FALSE', a: FACTS[x], b: FACTS[y] })
}

for (const p of pairs) {
  const va = VECS.get(p.a), vb = VECS.get(p.b)
  p.cos = va && vb ? cos(va, vb) : 0
  p.jac = jaccard(p.a, p.b)
}

console.log(`\n配对 ${pairs.length}（TRUE ${pairs.filter((p) => p.label === 'TRUE').length}）`)
const T = pairs.filter((p) => p.label === 'TRUE')
const F = pairs.filter((p) => p.label === 'FALSE')
const stat = (arr, key) => {
  const v = arr.map((p) => p[key]).sort((a, b) => a - b)
  return `min ${v[0].toFixed(3)} / p50 ${v[Math.floor(v.length / 2)].toFixed(3)} / max ${v[v.length - 1].toFixed(3)}`
}
console.log('TRUE  cosine:', stat(T, 'cos'), '| jaccard:', stat(T, 'jac'))
console.log('FALSE cosine:', stat(F, 'cos'), '| jaccard:', stat(F, 'jac'))

console.log('\n阈值扫描（判据：cosine ≥ 0.985 且 jaccard ≥ T）')
console.log('  T    TRUE 认出   FALSE 误伤   精确率')
for (const t of [0.30, 0.40, 0.50, 0.60, 0.70, 0.80, 0.90]) {
  const hitT = T.filter((p) => p.cos >= 0.985 && p.jac >= t).length
  const hitF = F.filter((p) => p.cos >= 0.985 && p.jac >= t).length
  const prec = hitT + hitF > 0 ? (hitT / (hitT + hitF)) : 0
  console.log(
    `  ${t.toFixed(2)}   ${String(hitT).padStart(2)}/${T.length}      ${String(hitF).padStart(2)}/${F.length}       ${(prec * 100).toFixed(0)}%`,
  )
}

// 只看 jaccard 的分布，判断 0.6 是否合理
console.log('\n只看 jaccard（不看余弦）的分离度:')
for (const t of [0.3, 0.5, 0.6, 0.7, 0.8]) {
  const rt = T.filter((p) => p.jac >= t).length / T.length
  const rf = F.filter((p) => p.jac >= t).length / F.length
  console.log(`  jac≥${t.toFixed(1)}: TRUE 召回 ${(rt * 100).toFixed(0)}% | FALSE 误伤 ${(rf * 100).toFixed(0)}%`)
}
fs.writeFileSync('/tmp/merge-sweep.json', JSON.stringify(pairs.slice(0, 400).map((p) => ({ ...p, a: p.a.slice(0, 60), b: p.b.slice(0, 60) })), null, 1))