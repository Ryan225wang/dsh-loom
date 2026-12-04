// 全量会话扫描：把整个 session 日志（不只当前上下文）抽成记忆。
//
// 为什么用脚本而不是子 agent：日志解压后 15 MB+，塞进任何上下文都会炸。
// 这里全程在进程内处理：解压 → 切窗 → 调模型抽取 → 过滤 → 写库，
// 只有最终摘要回到对话里。
//
// 用法：
//   node sweep-session.mjs <session.jsonl.zstd> [--dry]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../src/lib')).href
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
const WINDOW = Number(process.env.WINDOW ?? 16)     // 每个窗口多少条消息
const CONC = Number(process.env.CONC ?? 4)
// 配额：**按会话**取，而不是全局截断。
// 旧行为：1307 个候选按分数全局排序只留 80 条，等于丢掉 94%；
// 而"DDNS 已上线：<域名> 解析到 <地址>"这种关键状态类事实自评只有 0.55，
// 排在最末，永远进不来。实测漏掉的正是这类"分数低但事实关键"的条目。
// 用户决策（2026-12-04）：**不设配额**，全量写入，靠遗忘机制降噪。
// 理由：截断是按"模型自评分"砍的，而实测自评分与事实重要性不相关
//（"DDNS 已上线：<域名> 解析到 <地址>" 自评只有 0.55，被截掉）。
// 宁可现在多存，让 τ/命中/双强度按使用情况淘汰，也不要按一次自评误杀。
// MAX_WRITE 只作为防爆炸的安全阀（0 = 不限制）。
const MAX_WRITE = Number(process.env.MAX_WRITE ?? 0)
const PER_SESSION = Number(process.env.PER_SESSION ?? 0)   // 0 = 每会话不限
const DRY = process.argv.includes('--dry')

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const KEY = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

// ---- 1. 解压（每行一个独立 zstd 帧） ----
function decompress(file) {
  const buf = fs.readFileSync(file)
  const idx = []
  let i = 0
  while ((i = buf.indexOf(MAGIC, i)) !== -1) { idx.push(i); i += 4 }
  idx.push(buf.length)
  const parts = []
  for (let k = 0; k < idx.length - 1; k++) {
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(idx[k], idx[k + 1]))) } catch {}
  }
  return Buffer.concat(parts).toString('utf8')
}

// ---- 2. 抽消息 ----
function messages(raw) {
  const out = []
  for (const line of raw.split('\n')) {
    if (!line) continue
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type === 'user/message') {
      const text = (ev.data?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
      if (text) out.push({ role: 'user', text })
    } else if (ev.type === 'assistant/message') {
      // 只要正文，不要 reasoning（推理过程对记忆没有价值，还占预算）
      const text = (ev.data?.message?.content ?? []).filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim()
      if (text) out.push({ role: 'assistant', text })
    }
  }
  return out
}

// ---- 3. 调模型抽记忆 ----
const SYSTEM = [
  '你在把一个工程师与 AI 的完整工作会话压缩成长期记忆。只输出 JSON 数组。',
  '',
  '每条记忆的格式：{"title": "一句话标题", "text": "结论 + 必要背景，未来的自己看得懂", "category": "user|fact|lesson|topic", "score": 0.0~1.0}',
  '',
  '评分标准（严格执行）：',
  '- 0.85~1.0：可复用的方法/结论、用户长期偏好、踩过且会再踩的坑',
  '- 0.6~0.8：项目里的具体决策与取舍、工具/命令的正确用法',
  '- 0.35~0.6：一次性的中间结果、有待验证的假设',
  '- <0.35：寒暄、重复确认、纯过程输出 —— 不要输出这类',
  '',
  '规则：',
  '- 一条记忆只讲一件事；合并同义内容，不要把同一结论写成多条',
  '- 优先记"为什么这么定"和"下次该怎么做"，而不是"这次做了什么"',
  '- 数字、路径、命令、报错原文要保留精确值，不要概括',
  '- 用户表达过的偏好和纠正优先级最高',
  '- 最多 6 条；没有值得记的就输出 []',
].join('\n')

async function extract(window, index, total) {
  const body = {
    model: MODEL,
    messages: [
      { role: 'system', content: SYSTEM },
      { role: 'user', content: `这是会话的第 ${index + 1}/${total} 段：\n\n${window}` },
    ],
    max_tokens: 2000,
    temperature: 0,
  }
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  const text = (j.choices?.[0]?.message?.content ?? '').trim()
  const m = text.match(/\[[\s\S]*\]/)
  if (!m) return []
  try {
    const arr = JSON.parse(m[0])
    return Array.isArray(arr) ? arr : []
  } catch { return [] }
}

const files = process.argv.slice(2).filter((a) => !a.startsWith('--'))
if (!files.length) { console.error('用法: node sweep-session.mjs <f1> [f2 ...] [--dry]'); process.exit(2) }

const msgs = []
for (const file of files) {
  const raw = decompress(file)
  const got = messages(raw)
  if (got.length < 3) { console.log(`  跳过（仅 ${got.length} 条消息）: ${path.basename(path.dirname(file))}`); continue }
  console.log(`  ${path.basename(path.dirname(file)).slice(0, 8)}: ${(raw.length / 1024 / 1024).toFixed(1)}MB / ${got.length} 条`)
  const sid = path.basename(path.dirname(file))
  msgs.push(...got.map((m) => ({ ...m, sid })))
}
console.log(`合计 ${msgs.length} 条消息`)

// ---- 4. 切窗 ----
const windows = []
for (let i = 0; i < msgs.length; i += WINDOW) {
  const slice = msgs.slice(i, i + WINDOW)
  const text = slice.map((m) => `【${m.role === 'user' ? '用户' : 'AI'}】${m.text.slice(0, 1200)}`).join('\n\n')
  if (text.length > 400) windows.push({ text, sid: slice[0].sid ?? 'unknown' })
}
console.log(`切成 ${windows.length} 个窗口（每窗 ${WINDOW} 条）`)

// ---- 5. 并发抽取 ----
const items = []
let done = 0, failed = 0
async function worker(offset) {
  for (let i = offset; i < windows.length; i += CONC) {
    try {
      const got = await extract(windows[i].text, i, windows.length)
      for (const it of got) {
        if (!it || typeof it.text !== 'string' || !it.text.trim()) continue
        items.push({
          // 会话键：按会话配额需要它，否则所有候选会被当成同一个桶
          sessionKey: windows[i].sid,
          title: String(it.title ?? it.text).slice(0, 80),
          text: it.text.trim(),
          category: ['user', 'fact', 'lesson', 'topic'].includes(it.category) ? it.category : 'fact',
          score: Math.max(0, Math.min(1, Number(it.score) || 0.5)),
        })
      }
      done++
    } catch (e) {
      failed++
      console.error(`  窗口 ${i} 失败: ${String(e.message).slice(0, 60)}`)
    }
    if ((done + failed) % 10 === 0) console.error(`  进度 ${done + failed}/${windows.length}`)
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, windows.length) }, (_, i) => worker(i)))

console.log(`抽取完成：${items.length} 条候选，失败窗口 ${failed}`)

// ---- 6. 去重 + 阈值 ----
function norm(s) {
  return String(s).toLowerCase().replace(/[\s\p{P}]+/gu, '')
}
function near(a, b) {
  const A = new Set(a.split(/(?=.{2})/g))
  const B = new Set(b.split(/(?=.{2})/g))
  let inter = 0
  for (const x of A) if (B.has(x)) inter++
  return inter / Math.max(1, Math.min(A.size, B.size))
}
// 先按会话分桶，各自取前 PER_SESSION 条；再按分数合并到全局上限。
// 这样单个"话很多"的会话不会挤掉其他会话的关键事实。
const bySession = new Map()
for (const it of items) {
  if (it.score < 0.35) continue
  const key = it.sessionKey ?? it.session ?? 'unknown'
  if (!bySession.has(key)) bySession.set(key, [])
  bySession.get(key).push(it)
}
const quota = []
for (const [, list] of bySession) {
  list.sort((a, b) => b.score - a.score)
  quota.push(...(PER_SESSION > 0 ? list.slice(0, PER_SESSION) : list))
}
const kept = []
for (const it of quota.sort((a, b) => b.score - a.score)) {
  const t = norm(it.text)
  if (kept.some((k) => norm(k.title) === norm(it.title) || near(norm(k.text), t) > 0.65)) continue
  kept.push(it)
  if (MAX_WRITE > 0 && kept.length >= MAX_WRITE) break
}
console.log(`阈值 0.35 + 按会话配额(${PER_SESSION}/会话, ${bySession.size} 个会话) + 去重后保留 ${kept.length} 条`)

if (DRY) {
  for (const k of kept) console.log(`[${k.category}] ${k.score.toFixed(2)} ${k.title}`)
  process.exit(0)
}

// ---- 7. 写库（真实库；走插件自己的写入路径） ----
const { openDb } = await import(`${SRC}/store/db.js`)
const repo = await import(`${SRC}/store/repo.js`)
const { writeMemory } = await import(`${SRC}/lifecycle/write.js`)
const { buildQuery } = await import(`${SRC}/retrieve/query.js`)
const { searchVectors, upsertVector } = await import(`${SRC}/index/dense.js`)
const { createEmbedder } = await import(`${SRC}/embed/provider.js`)

const dbFile = path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'memory', 'loom.db')
const db = openDb(dbFile)

// 与库里已有的比一遍：标题相同或正文高度重合就跳过（避免多轮扫描互相重复）
const existing = db.prepare("SELECT title, text FROM memory WHERE status='active'").all()
const dupeOfExisting = (it) => existing.some(
  (e) => norm(e.title) === norm(it.title) || near(norm(e.text), norm(it.text)) > 0.8,
)

// 走 writeMemory，而不是直接 insertMemory。
// 理由：直接插入会绕过 probe → classify → merge / supersede / 建边，
// 我们真机上就是这么把整条归并链路走成死代码的（97 条记忆 0 边 0 历史）。
// 与生产 probe 一致：用**真实余弦**（旧实现返回 1/(1+rank) ≤ 0.5，
// 而归并阈值 0.80/0.88/0.95 永远够不到 —— 这就是 0 条边的根因）。
const embedder = createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
await embedder.load()

// 先把库里已有记忆补上向量（否则新写入永远找不到相似项）
{
  const rows = db.prepare("SELECT id, title, text FROM memory WHERE id NOT IN (SELECT memory_id FROM memory_vec)").all()
  if (rows.length) {
    console.log(`补向量 ${rows.length} 条…`)
    for (let i = 0; i < rows.length; i += 32) {
      const slice = rows.slice(i, i + 32)
      const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
      for (let j = 0; j < slice.length; j++) {
        if (vecs[j]?.dense) upsertVector(db, slice[j].id, vecs[j].dense)
      }
    }
  }
}

const probe = async (input, limit = 3) => {
  const q = buildQuery([{ role: 'user', content: `${input.title} ${input.text}` }])
  const [e] = await embedder.embed([q.text])
  if (!e?.dense) return []
  const hits = searchVectors(db, e.dense, Math.max(limit * 8, 24))
  return hits
    .map((h) => {
      const row = repo.getMemory(db, h.id)
      if (!row) return null
      const d = Number(h.distance ?? 0)
      const cos = Math.max(0, Math.min(1, 1 - (d * d) / 2))
      return { ...row, similarity: Number(cos.toFixed(4)) }
    })
    .filter(Boolean)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, limit)
}

let inserted = 0, merged = 0, superseded = 0, skipped = 0
for (const it of kept) {
  if (dupeOfExisting(it)) { skipped++; continue }
  const out = await writeMemory(
    { db, repo, now: Date.now(), scope: 'global', sessionId: null, probe },
    { category: it.category, title: it.title, text: it.text, score: it.score, score_source: 'sweep' },
  )
  if (out.action === 'merge') merged++
  else if (out.action === 'supersede') superseded++
  else if (out.action === 'create') inserted++
  else skipped++
}
const after = db.prepare(
  `SELECT (SELECT count(*) FROM edge) AS edges,
          (SELECT count(*) FROM memory_history) AS hist,
          (SELECT count(*) FROM memory WHERE status='superseded') AS sup,
          (SELECT count(*) FROM memory) AS total`,
).get()
console.log(`写入 ${inserted} 条，归并 ${merged}，取代 ${superseded}，跳过 ${skipped}`)
console.log(`链路检查：edge=${after.edges} history=${after.hist} superseded=${after.sup} 总数=${after.total}`)
if (Number(after.edges) === 0) console.log('⚠ 仍然 0 条边 —— probe 可能没命中任何相似项')
db.close()

fs.writeFileSync(path.join(import.meta.dirname, 'sweep-result.json'), JSON.stringify(kept, null, 2))
console.log('候选清单已存 sweep-result.json')
embedder.release()