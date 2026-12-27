// 重建 related 边（零 LLM）：用**库内已存向量**做近邻，给每条活跃记忆连 top-K 相似条目。
//
// 背景：12-05 的 GC 硬删触发 ON DELETE CASCADE，连带删掉 913 条边与 111 条历史。
// 记忆行后来从备份恢复，但边/历史没备份。这里重建"语义相关"这一类：
//   · related      ← 向量近邻（本脚本，无 LLM）
//   · part_of      ← 需重跑 group-threads.mjs（LLM 归类）
//   · derived_from ← 需重新声明前提，无法从正文反推
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/lib/store/db.js'
import * as repo from '../src/lib/store/repo.js'

const DRY = process.argv.includes('--dry')
const TOPK = Number(process.env.TOPK ?? 3)
const MINCOS = Number(process.env.MINCOS ?? 0.80)

const db = openDb(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'))
const rows = db.prepare("SELECT id FROM memory WHERE status = 'active'").all()
console.log(`活跃记忆 ${rows.length} 条 · 目标 COS ≥ ${MINCOS} · 每条例 ${TOPK} 条`)

// 一次性把向量读进内存（1186 × 1024 float32 ≈ 4.8MB）
const t0 = Date.now()
const vecs = new Map()
for (const r of db.prepare('SELECT memory_id, embedding FROM memory_vec').all()) {
  const b = r.embedding
  if (!b) continue
  vecs.set(String(r.memory_id), new Float32Array(b.buffer ? b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) : b))
}
console.log(`读入向量 ${vecs.size} 条（${Date.now() - t0}ms）`)

const norm = (v) => { let s = 0; for (let i = 0; i < v.length; i++) s += v[i] * v[i]; return Math.sqrt(s) || 1 }
// 预先归一化，点积即余弦
const unit = new Map()
for (const [id, v] of vecs) unit.set(id, (() => { const n = norm(v); const o = new Float32Array(v.length); for (let i = 0; i < v.length; i++) o[i] = v[i] / n; return o })())

const ids = [...unit.keys()]
const before = Number(db.prepare('SELECT count(*) c FROM edge').get().c)
const seenPair = new Set()
for (const r of db.prepare("SELECT src, dst FROM edge").all()) seenPair.add([r.src, r.dst].sort().join('|'))

let made = 0
let skipped = 0
const t1 = Date.now()
for (const a of ids) {
  const va = unit.get(a)
  if (!va) { skipped++; continue }
  const scored = []
  for (const b of ids) {
    if (b === a) continue
    const vb = unit.get(b)
    let dot = 0
    for (let i = 0; i < va.length; i++) dot += va[i] * vb[i]
    if (dot >= MINCOS) scored.push([b, dot])
    if (scored.length > 4000) break     // 超大库时截止，按已收集的排序
  }
  scored.sort((x, y) => y[1] - x[1])
  let n = 0
  for (const [b, cos] of scored) {
    const key = [a, b].sort().join('|')
    if (seenPair.has(key)) continue
    seenPair.add(key)
    if (!DRY) {
      try {
        repo.insertEdge(db, {
          src: a, dst: b, relation: 'related', origin: 'auto',   // origin 只有 auto|manual 两档（CHECK 约束）
          weight: Number(cos.toFixed(3)), created_at: Date.now(),
        })
      } catch { /* 约束失败忽略 */ }
    }
    made++
    if (++n >= TOPK) break
  }
}

const after = Number(db.prepare('SELECT count(*) c FROM edge').get().c)
console.log(`${DRY ? '（dry-run）' : ''}新增 related 边 ${made} 条 · 跳过 ${skipped} 条 · 耗时 ${((Date.now() - t1) / 1000).toFixed(1)}s`)
console.log(`边总数：${before} → ${after}`)
console.log('按关系:', JSON.stringify(db.prepare('SELECT relation, count(*) c FROM edge GROUP BY relation').all()))
db.close()