// 把副本库里"多来源观察"复制到线上库（保留原 id / 会话 / 证据），并补齐向量与稀疏编码。
//
// 幂等：同 id 已存在则跳过（INSERT OR IGNORE + 计数）。
// 安全：默认 dry-run，只有加 --apply 才写线上库。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/lib/store/db.js'
import * as repo from '../src/lib/store/repo.js'
import { upsertVector } from '../src/lib/index/dense.js'
import { upsertSparse } from '../src/lib/index/sparse.js'
import { createEmbedder } from '../src/lib/embed/provider.js'

const argv = process.argv.slice(2)
const APPLY = argv.includes('--apply')
const MIN_DIA = Number((argv.find((a) => a.startsWith('--min-dia=')) ?? '--min-dia=2').split('=')[1])
const SRC = path.resolve(argv.find((a) => a.startsWith('--from='))?.split('=')[1] ?? './loom-copy-probe.db')
const DST = path.resolve(argv.find((a) => a.startsWith('--to='))?.split('=')[1] ?? path.join(os.homedir(), '.dsh', 'memory', 'loom.db'))
const MODEL = process.env.LOOM_MODEL_DIR || ''

console.log(`源 ${SRC}\n目标 ${DST}\n条件：kind=observation 且证据轮 ≥${MIN_DIA}${APPLY ? '' : '（dry-run）'}`)
const src = openDb(SRC)
const dst = openDb(DST)

const cols = src.prepare('PRAGMA table_info(memory)').all().map((c) => c.name)
const rows = src.prepare("SELECT * FROM memory WHERE kind='observation' AND status='active'").all()
  .filter((r) => String(r.evidence_dia ?? '').split(',').filter(Boolean).length >= MIN_DIA)
console.log(`候选 ${rows.length} 条`)

let inserted = 0, skipped = 0
for (const r of rows) {
  const row = {}
  for (const c of cols) if (r[c] !== undefined) row[c] = r[c]
  row.embed_state = 'pending'   // 稍后统一编码
  if (!APPLY) { inserted++; continue }
  try {
    const res = repo.insertMemory(dst, row)
    if (res?.inserted === false) skipped++
    else inserted++
  } catch (err) {
    skipped++
    if (skipped <= 3) console.error(`  跳过 ${r.id}: ${String(err?.message).slice(0, 80)}`)
  }
}
console.log(`${APPLY ? '已写入' : '将写入'} ${inserted} 条 · 跳过 ${skipped} 条`)

if (APPLY && inserted > 0) {
  // 统一编码（dense + sparse），否则这些行在向量通道里等于不存在
  const t0 = Date.now()
  const e = createEmbedder({ embedBackend: 'cpu', embedModelPath: MODEL })
  await e.load?.(); await e.ready?.()
  const pending = dst.prepare("SELECT id, title, text FROM memory WHERE embed_state='pending' AND status='active' LIMIT 5000").all()
  console.log(`待编码 ${pending.length} 条（模型 ${MODEL || '(default)'}）`)
  let done = 0
  for (let i = 0; i < pending.length; i += 16) {
    const slice = pending.slice(i, i + 16)
    const vecs = await e.embed(slice.map((r) => `${r.title}\n${r.text}`))
    for (let j = 0; j < slice.length; j++) {
      const v = vecs[j]
      if (!v?.dense) continue
      upsertVector(dst, slice[j].id, v.dense)
      if (Array.isArray(v.sparse) && v.sparse.length) upsertSparse(dst, slice[j].id, v.sparse)
      dst.prepare("UPDATE memory SET embed_state='ok' WHERE id=?").run(slice[j].id)
      done++
    }
    if (done % 160 === 0) console.log(`  编码 ${done}/${pending.length} · ${((Date.now() - t0) / 1000).toFixed(0)}s`)
  }
  console.log(`编码完成 ${done} 条 · ${((Date.now() - t0) / 1000).toFixed(0)}s`)
}

const total = Number(dst.prepare("SELECT count(*) n FROM memory WHERE status='active'").get().n)
console.log(`目标库活跃记忆：${total} 条`)
src.close(); dst.close()