// 2026-12-21：把所有 session_cursor 里 last_l0_n > last_capture_n 的“未捕获增量”抽成 observation。
// 只做这 5 个 session 的 delta（= last_l0_n - last_capture_n 条最近的 dialogue 消息）；
// 不是重跑整个历史。会话日志按 session id 在 ~/.dsh/sessions 下递归找，zstd 多 frame 手动拆。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

const SRC = new URL('../src/lib/', import.meta.url).href
const { extractObservations, observationRows } = await import(SRC + 'lifecycle/observe.js')
const { heuristicScore } = await import(SRC + 'lifecycle/score.js')
const { makeRow } = await import(SRC + 'core.js')
const { redactSensitive } = await import(SRC + 'governance/redact.js')
const repo = await import(SRC + 'store/repo.js')
const db = new DatabaseSync(path.join(os.homedir(), '.dsh', 'memory', 'loom.db'))
const DRY = process.argv.includes('--dry')

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
function frameEnd(b, start) {
  let p = start + 4
  const fhd = b[p++]
  const fcsFlag = fhd >> 6, single = (fhd >> 5) & 1, didFlag = fhd & 3, cs = (fhd >> 2) & 1
  if (!single) p += 1
  p += [0, 1, 2, 4][didFlag]
  p += [single ? 1 : 0, 2, 4, 8][fcsFlag]
  for (;;) {
    const h = b[p] | (b[p + 1] << 8) | (b[p + 2] << 16); p += 3
    const last = h & 1, type = (h >>> 1) & 3, size = h >>> 3
    if (type === 0 || type === 2) p += size
    else if (type === 1) p += 1
    else throw new Error('reserved block')
    if (last) break
  }
  if (cs) p += 4
  return p
}
function decodeSession(file) {
  const b = fs.readFileSync(file); const out = []; let pos = 0
  while (pos < b.length) {
    const next = b.indexOf(MAGIC, pos); if (next < 0) break
    if (next !== pos) { pos = next; continue }
    const end = frameEnd(b, pos)
    out.push(zlib.zstdDecompressSync(b.subarray(pos, end)).toString('utf8'))
    pos = end
  }
  return out.join('')
}
function findSessionFile(id) {
  const root = path.join(os.homedir(), '.dsh', 'sessions')
  const stack = [root]
  while (stack.length) {
    const d = stack.pop()
    let ents = []
    try { ents = fs.readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of ents) {
      const p = path.join(d, e.name)
      if (e.isDirectory()) { if (e.name === id) { const f = path.join(p, 'session.v4.jsonl.zstd'); if (fs.existsSync(f)) return f } stack.push(p) }
    }
  }
  return null
}
function dialogueOf(jsonl) {
  const turns = []
  for (const line of jsonl.split('\n')) {
    if (!line.trim()) continue
    let e; try { e = JSON.parse(line) } catch { continue }
    if (e.type === 'user/message') {
      const k = e.data?.source?.kind
      const t = (e.data?.content ?? []).map((x) => x.text ?? '').join('').trim()
      if (k === 'user' && t && !t.startsWith('<system-reminder')) turns.push({ seq: e.seq, at: e.time, speaker: 'user', text: t })
    } else if (e.type === 'assistant/message') {
      const msg = e.data?.message ?? {}
      if (msg.role && msg.role !== 'assistant') continue
      const c = Array.isArray(msg.content) ? msg.content : []
      const t = c.filter((x) => x?.type === 'text').map((x) => x.text ?? '').join('').trim()
      if (t) turns.push({ seq: e.seq, at: e.time, speaker: 'assistant', text: t })
    }
  }
  return turns
}

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/STRATA_API_KEY:\s*(\S+)/)[1]
async function callLlm(system, user) {
  const r = await fetch('http://127.0.0.1:8080/v1/chat/completions', {
    method: 'POST', headers: { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'qwen4-35b-a3b-ud-iq4_xs', temperature: 0, max_tokens: 4000, reasoning_effort: 'low', messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
  })
  const j = await r.json(); return String(j.choices?.[0]?.message?.content ?? '')
}
function acceptedOf(items) {
  const accepted = []
  for (const item of items ?? []) {
    if (!item?.fact) continue
    const base = heuristicScore({ category: 'fact', title: String(item.fact).slice(0, 40), text: item.fact })
    const sources = Math.max(1, Number(item.diaCount ?? String(item.dia ?? '').split(',').filter(Boolean).length) || 1)
    const score = Math.min(1, base + 0.02 * Math.min(5, sources - 1))
    if (score < 0.30) continue
    accepted.push({ ...item, score, scoreSource: 'heuristic' })
  }
  return accepted
}

const rows = db.prepare('SELECT session_id,last_capture_n,last_l0_n FROM session_cursor WHERE last_l0_n > last_capture_n ORDER BY updated_at DESC').all()
console.log('cursor deltas', rows.map((r) => `${r.session_id.slice(0, 20)} ${r.last_capture_n}->${r.last_l0_n}`).join(' | '))
let totalInserted = 0
for (const r of rows) {
  const delta = r.last_l0_n - r.last_capture_n
  const file = findSessionFile(r.session_id)
  console.log('\n', r.session_id, 'delta', delta, 'file', file ? path.basename(path.dirname(file)) : 'MISSING')
  if (!file) continue
  const turns = dialogueOf(decodeSession(file))
  console.log('  total dialogue', turns.length)
  const take = turns.slice(-delta)
  console.log('  take', take.length, take.map((t) => t.speaker + ':' + t.text.slice(0, 30).replace(/\n/g, ' ')).join(' || ').slice(0, 300))
  if (!take.length) continue
  const when = new Date(take[0].at).toISOString().slice(0, 10)
  const session = { when, turns: take.map((t, i) => ({ diaId: `c${i + 1}`, speaker: t.speaker, text: t.text })) }
  let res = null
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await extractObservations(callLlm, session)
    console.log('  extract', attempt + 1, res.ok, res.items?.length, res.reason ?? '')
    if (res.ok) break
  }
  if (!res.ok) { console.log('  skip: unparsable, cursor NOT advanced'); continue }
  const accepted = acceptedOf(res.items)
  console.log('  accepted', accepted.length, accepted.map((a) => a.fact.slice(0, 70)).join(' || ').slice(0, 400))
  if (!DRY) {
    const orows = observationRows(accepted, { when, sessionId: r.session_id, now: Date.now() })
    let inserted = 0
    for (const o of orows) {
      const row = makeRow({
        kind: 'observation', title: o.title, text: redactSensitive(o.date ? `${o.date}: ${o.text}` : o.text),
        speaker: o.speaker, evidence_dia: o.evidenceDia, embed_text: o.embedText,
        score: o.score ?? null, score_source: o.scoreSource ?? null,
      }, { scope: 'global', sessionId: o.sessionId, now: o.createdAt ?? Date.now() })
      const out = repo.insertMemory(db, row); if (out.inserted) inserted++
    }
    totalInserted += inserted
    db.prepare("UPDATE session_cursor SET last_capture_n = ?, last_capture_at = ?, updated_at = ? WHERE session_id = ?")
      .run(r.last_l0_n, Date.now(), Date.now(), r.session_id)
    console.log('  inserted', inserted)
  }
}
console.log('\nTOTAL inserted', totalInserted)
db.close()
