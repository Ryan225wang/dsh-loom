// ① 评估候选归并规则（召回/误伤）；② 复现 probe 相似度，查为什么会把不同会话判成 ≥0.985。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEmbedder } from '../src/lib/embed/provider.js'

const MODEL_DIR = process.env.LOOM_MODEL_DIR || new URL('../eval/bench/m0/models/bge-m3-sparse', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const OUT = path.join(os.tmpdir(), 'merge-sweep.json')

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

const FACTS = [
  '家里路由器是中兴 BE5100 Pro，IPv4 走桥接，由光猫拨号。',
  '公网 IP 是 203.0.113.10，DDNS 已上线，域名解析到这台机器。',
  'NAS 上跑的是 Nextcloud，4C8G 内存，系统盘 200G，数据盘 5T。',
  'HAOS 部署在 508MB 的镜像上，实际监听 80 端口。',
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
// 与上一轮相同的 20 条改写（模型生成过，这里直接写回，保证可复现）
const REWRITTEN = [
  ['家里路由器是中兴 BE5100 Pro，IPv4 走桥接，由光猫拨号。', '路由设备用的是中兴 BE5100 Pro，IPv4 模式为桥接，拨号由光猫负责。'],
  ['公网 IP 是 203.0.113.10，DDNS 已上线，域名解析到这台机器。', '这台机器的公网地址是 203.0.113.10，DDNS 已经配置好了，域名就指向它。'],
  ['NAS 上跑的是 Nextcloud，4C8G 内存，系统盘 200G，数据盘 5T。', 'NAS 部署了 Nextcloud，配置为 4 核 8G，200G 系统盘加 5T 数据盘。'],
  ['HAOS 部署在 508MB 的镜像上，实际监听 80 端口。', 'HAOS 用的是 508MB 镜像，运行后监听的是 80 端口。'],
  ['端到端排查顺序是：先确认 TCP 连通，再谈 SNI 与证书匹配。', '排查顺序上，先看 TCP 通不通，之后才轮到 SNI 和证书是否匹配。'],
  ['向量后端 DirectML 首次加载约 4 秒，CPU 约 2.5 秒。', 'DirectML 向量后端第一次加载要 4 秒左右，CPU 后端约 2.5 秒。'],
  ['中文全文检索要做 bigram 切分，单字切分会查不到东西。', '中文做全文检索必须按 bigram 切分，如果只按单字切分就检索不到。'],
  ['写入记忆时列白名单必须三处同步，否则字段会被静默丢弃。', '往记忆里加字段时，列白名单要在三个地方一起改，不同步字段就会悄悄丢掉。'],
  ['会话日志是多帧 zstd，解压要按魔数切分，不能只解第一帧。', '会话日志用多帧 zstd 存储，解压时必须按魔数拆分，只解第一帧是不行的。'],
  ['推理模型的思考 token 也算进输出配额，正文会因此为空。', '思考过程消耗的 token 计入输出配额，所以正文经常是空的。'],
  ['去重键用 hash + 时间，单看 hash 会把更新过的内容当成旧条目。', '去重应该用 hash 加时间，只看 hash 的话，更新后的内容会被误判为旧记录。'],
  ['部署前的迁移只加列不重建表，避免 CHECK 约束导致整表拷贝。', '迁移策略是只新增列、不重建表，这样就不用因为 CHECK 约束而整表复制。'],
  ['评分闸门 0.30，价值分只做 tiebreaker，不能喧宾夺主。', '闸门定在 0.30，价值分仅用于同分排序，不能主导结果。'],
  ['线索按 part_of 归到项目下，回答"我有几摊事"才有据可依。', '线索通过 part_of 挂到项目上，这样回答"手头有几件事"才有依据。'],
  ['教训要走强触发通道，等用户问到再给就晚了。', '教训必须用强触发方式推送，等到用户主动问就已经晚了。'],
  ['偏好不进检索排序，单独常驻一小块，因为词法匹配不上。', '偏好不参与检索排序，而是单独常驻一个小块，因为词法根本匹配不上。'],
  ['压缩摘要只能当索引键，不能当注入内容，否则掉 13 分。', '摘要只适合当索引键用，一旦拿来注入正文就会掉 13 分。'],
  ['小样本结论不能外推，199 题的置信区间本身就宽。', '样本小的时候结论不能外推，199 道题的置信区间本来就很宽。'],
  ['实验给出完全相同数字时，要先怀疑装置而不是假设成立。', '如果两次实验得到一模一样的数字，先该怀疑实验装置，而不是相信假设被验证了。'],
  ['窗口化回取覆盖最高但分数最低，说明召回不是目标。', '窗口化回取的覆盖率最高，得分却最低，可见召回本身不是目的。'],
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

const e = createEmbedder({ embedBackend: 'cpu', embedModelPath: MODEL_DIR })
if (e?.ready?.() === false && typeof e.load === 'function') await e.load()
await e.ready?.()
if (!e.ready?.()) { console.log('embedder 不可用'); process.exit(1) }

const ALL = [...FACTS, ...REWRITTEN.map((x) => x[1]), ...SESSIONS]
const V = new Map()
const vs = await e.embed(ALL)
ALL.forEach((t, i) => { if (vs[i]?.dense) V.set(t, vs[i].dense) })

const pairs = []
for (const [a, b] of REWRITTEN) pairs.push({ label: 'TRUE', a, b })
let seed = 42
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
for (let i = 0; i < 120; i++) {
  const x = Math.floor(rnd() * SESSIONS.length); let y = Math.floor(rnd() * SESSIONS.length)
  if (y === x) y = (y + 1) % SESSIONS.length
  pairs.push({ label: 'FALSE', a: SESSIONS[x], b: SESSIONS[y] })
}
for (let i = 0; i < 60; i++) {
  const x = Math.floor(rnd() * FACTS.length); let y = Math.floor(rnd() * FACTS.length)
  if (y === x) y = (y + 1) % FACTS.length
  pairs.push({ label: 'FALSE', a: FACTS[x], b: FACTS[y] })
}
for (const p of pairs) {
  const va = V.get(p.a), vb = V.get(p.b)
  p.cos = va && vb ? cos(va, vb) : 0
  p.jac = jaccard(p.a, p.b)
  p.long = p.a.length > 400 || p.b.length > 400
}

const T = pairs.filter((p) => p.label === 'TRUE')
const F = pairs.filter((p) => p.label === 'FALSE')

/** 候选规则：短文本 (cos≥a && jac≥b)；长文本 (cos≥c && jac≥d)。 */
function evaluate(name, short, long) {
  const pred = (p) => (p.long ? long : short)
  const tp = T.filter((p) => pred(p)(p)).length
  const fp = F.filter((p) => pred(p)(p)).length
  const recall = tp / T.length
  const prec = tp + fp > 0 ? tp / (tp + fp) : 0
  console.log(`  ${name.padEnd(34)} TRUE ${String(tp).padStart(2)}/${T.length}（召回 ${(recall * 100).toFixed(0)}%）· FALSE 误伤 ${fp}/${F.length}（精确率 ${(prec * 100).toFixed(0)}%）`)
}

console.log(`\nTRUE ${T.length} 对（短 ${T.filter((p) => !p.long).length}）· FALSE ${F.length} 对（长 ${F.filter((p) => p.long).length}）`)
console.log('余弦分布：TRUE', T.map((p) => p.cos.toFixed(3)).sort().slice(0, 3).join('/'), '…', T.map((p) => p.cos.toFixed(3)).sort().slice(-3).join('/'))
console.log('           FALSE', F.map((p) => p.cos.toFixed(3)).sort().slice(-3).join('/'), '(最大三个)')
console.log('Jaccard：TRUE p50', T.map((p) => p.jac).sort()[Math.floor(T.length / 2)].toFixed(3),
  '| FALSE 长 p50', (F.filter((p) => p.long).map((p) => p.jac).sort()[Math.floor(F.filter((p) => p.long).length / 2)] ?? 0).toFixed(3))

console.log('\n候选规则对比：')
evaluate('当前实现 cos≥0.985 ∧ jac≥0.6', (p) => p.cos >= 0.985 && p.jac >= 0.6, (p) => p.cos >= 0.985 && p.jac >= 0.6)
evaluate('cos≥0.93 ∧ jac≥0.45（短/长同）', (p) => p.cos >= 0.93 && p.jac >= 0.45, (p) => p.cos >= 0.93 && p.jac >= 0.45)
evaluate('短 cos≥0.93∧jac≥0.45；长 cos≥0.97∧jac≥0.6', (p) => p.cos >= 0.93 && p.jac >= 0.45, (p) => p.cos >= 0.97 && p.jac >= 0.6)
evaluate('短 cos≥0.94∧jac≥0.40；长 cos≥0.98∧jac≥0.65', (p) => p.cos >= 0.94 && p.jac >= 0.40, (p) => p.cos >= 0.98 && p.jac >= 0.65)

fs.writeFileSync(OUT, JSON.stringify(pairs.map((p) => ({ label: p.label, cos: +p.cos.toFixed(4), jac: +p.jac.toFixed(4), long: p.long })), null, 1))
console.log('\n已写', OUT)

// ---- ② probe 相似度复现：插件里 1 - d²/2 到底算出多少 ----
console.log('\n=== probe 相似度复现（长度对 1-d²/2 的影响）===')
const A = V.get(SESSIONS[0]), B = V.get(SESSIONS[1])
if (A && B) {
  let dot = 0, na = 0, nb = 0
  for (let i = 0; i < A.length; i++) { dot += A[i] * B[i]; na += A[i] * A[i]; nb += B[i] * B[i] }
  const realCos = dot / (Math.sqrt(na) * Math.sqrt(nb))
  const l2 = Math.sqrt(na + nb - 2 * dot)
  console.log(`两段会话：真实余弦 ${realCos.toFixed(4)} · L2 距离 ${l2.toFixed(4)} · 插件公式 1-d²/2 = ${(1 - (l2 * l2) / 2).toFixed(4)}`)
  console.log(`向量范数：a=${Math.sqrt(na).toFixed(3)} b=${Math.sqrt(nb).toFixed(3)}（若不为 1，说明没归一化，1-d²/2 就不成立）`)
}