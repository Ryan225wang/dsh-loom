// 用本地 qwen 补 chunk 摘要（chunk.summary 为空 → 写一句话摘要 + 更新 chunk_fts）。
// 2026-12-18：观察模型已指向 strata-local / qwen4-35b-a3b-ud-iq4_xs（effort low）。
//
// 用法：node --experimental-sqlite scripts/backfill-chunk-summaries.mjs [limit]
//   limit 省略=全部待补； 环境变量 MODEL/BASE 可覆盖。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const SRC = pathToFileURL(path.join(here, '../src/lib')).href
const memDir = path.join(os.homedir(), '.dsh', 'memory')
const db = new DatabaseSync(path.join(memDir, 'loom.db'))

const { chunksNeedingSummary, chunkText, setChunkSummary } = await import(`${SRC}/store/files.js`)
const { upsertChunkFts } = await import(`${SRC}/index/chunk.js`)

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/STRATA_API_KEY:\s*(\S+)/)[1]
const BASE = process.env.BASE ?? 'http://127.0.0.1:8080/v1'
const MODEL = process.env.MODEL ?? 'qwen4-35b-a3b-ud-iq4_xs'
const LIMIT = Number(process.argv[2] ?? 0) || Infinity
const SYS = 'Summarize the following section of a work log in ONE sentence (≤60 Chinese chars or ≤25 words). ' +
  'Keep concrete specifics: names, commands, paths, numbers, dates. Output only the sentence.'

async function ask(title, body) {
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: SYS },
        { role: 'user', content: `标题：${title}\n\n正文：\n${body.slice(0, 4000)}` },
      ],
      max_tokens: 160,
      temperature: 0,
      reasoning_effort: 'low',
    }),
  })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  const j = await r.json()
  return String(j.choices?.[0]?.message?.content ?? '').trim()
}

let done = 0
let failed = 0
const started = Date.now()
while (done + failed < LIMIT) {
  const rows = chunksNeedingSummary(db, 1)
  if (!rows.length) break
  const row = rows[0]
  const t = chunkText(memDir, db, row.id)
  if (!t || !String(t.body ?? '').trim()) {
    setChunkSummary(db, row.id, '(空)')
    try { upsertChunkFts(db, { id: row.id, title: row.title, summary: '(空)', body: t?.body ?? '' }) } catch {}
    done++
    continue
  }
  try {
    let reply = ''
    let err
    for (let attempt = 0; attempt < 2; attempt++) {
      try { reply = await ask(t.title, t.body); err = null; break } catch (e) { err = e }
    }
    if (err) throw err
    const line = String(reply ?? '').trim().split('\n').filter(Boolean).pop() ?? ''
    setChunkSummary(db, row.id, line || t.title)
    try { upsertChunkFts(db, { id: row.id, title: row.title, summary: line || t.title, body: t.body }) } catch {}
    done++
    if (done % 10 === 1 || done % 25 === 0) {
      console.log(`[${new Date().toISOString()}] ${done} done (${failed} failed) · last=${row.id} · ${((Date.now() - started) / 1000 / done).toFixed(1)}s/chunk`)
      console.log('  ', (line || t.title).slice(0, 120))
    }
  } catch (e) {
    failed++
    console.log(`[${new Date().toISOString()}] FAILED chunk ${row.id}: ${String(e?.message ?? e).slice(0, 200)}`)
    if (failed >= 5) break
  }
}
const left = chunksNeedingSummary(db, 1).length
console.log(`done ${done}, failed ${failed}, remaining ${left ? '>0' : '0'}`)
db.close()
