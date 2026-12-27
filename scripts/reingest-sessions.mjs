// 从 DSH 会话日志重建记忆：Stage 1（原文层，零 LLM）+ Stage 2（observation，需模型）。
//
// 设计要点
//   · 幂等：原文层按 `<session>-<day>.md` 一份文档，段按"已存在的小节标题+正文前缀"跳过；
//     observation 按 hash（kind|category|title|text）与 (session, dia) 双保险去重。
//   · 安全：默认只写 --db 指定的库，线上库必须显式传；带 --dry 时只统计不写。
//   · 不碰当前会话上下文：整个过程在独立进程里跑，不经过任何 agent。
//
// 用法：
//   node --experimental-sqlite scripts/reingest-sessions.mjs --db <path> --stage l0 [--dry]
//   node --experimental-sqlite scripts/reingest-sessions.mjs --db <path> --stage observe [--limit N]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { openDb } from '../src/lib/store/db.js'
import { ensureDoc, appendSection } from '../src/lib/store/files.js'
import { upsertChunkFts } from '../src/lib/index/chunk.js'
import { planSessionFiles } from '../src/lib/lifecycle/segment.js'
import { extractObservations } from '../src/lib/lifecycle/observe.js'
import * as repo from '../src/lib/store/repo.js'
import { writeMemory } from '../src/lib/lifecycle/write.js'

const argv = process.argv.slice(2)
const arg = (name, def = null) => {
  const i = argv.indexOf(`--${name}`)
  return i === -1 ? def : argv[i + 1]
}
const has = (name) => argv.includes(`--${name}`)

const HOME = os.homedir()
const DB_ARG = arg('db')
if (!DB_ARG) {
  console.error('必须显式指定 --db <path>（不要默认写线上库）')
  process.exit(2)
}
const LIVE = path.join(HOME, '.dsh', 'memory', 'loom.db')
if (path.resolve(DB_ARG) === path.resolve(LIVE) && !has('allow-live')) {
  console.error('拒绝直接写线上库；确认无误后加 --allow-live')
  process.exit(2)
}
const MEMORY_DIR = path.dirname(path.resolve(DB_ARG))
const STAGE = arg('stage', 'l0')
const DRY = has('dry')
const LIMIT = Number(arg('limit', '0')) || Infinity
const SINCE = arg('since', '')
const CONC = Number(arg('conc', '8')) || 8
const WIN = Number(arg('win', '8')) || 8
const MODEL_NAME = arg('model', 'deepseek-v4.1-flash')

const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = 'deepseek-v4.1-flash'
const KEY = fs.readFileSync(path.join(HOME, '.dsh', '.credentials.yaml'), 'utf8')
  .match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

function readSession(file) {
  const buf = fs.readFileSync(file)
  const parts = []
  let i = buf.indexOf(MAGIC)
  while (i !== -1) {
    const nx = buf.indexOf(MAGIC, i + 4)
    const end = nx === -1 ? buf.length : nx
    try { parts.push(zlib.zstdDecompressSync(buf.subarray(i, end))) } catch {}
    if (nx === -1) break
    i = nx
  }
  const text = Buffer.concat(parts).toString('utf8')
  const turns = []
  for (const line of text.split('\n').filter(Boolean)) {
    let ev
    try { ev = JSON.parse(line) } catch { continue }
    if (ev.type !== 'user/message' && ev.type !== 'assistant/message') continue
    const msg = ev.data?.message ?? ev.data
    if (!msg || msg.source?.kind === 'dsh-loom:memory') continue
    if (msg.role !== 'user' && msg.role !== 'assistant') continue
    // 宿主注入的上下文/时间/技能清单不是对话内容（它们的 source.kind 各不相同）
    const kind = msg.source?.kind
    if (new Set(['runtime-context', 'skill-catalog', 'time-context', 'system-prompt', 'dsh-loom:memory']).has(kind)) continue
    const body = (Array.isArray(msg.content) ? msg.content : [])
      .filter((b) => b?.type === 'text')
      .map((b) => b.text)
      .join(' ')
      .trim()
    if (!body) continue
    if (body.startsWith('<system-reminder') || body.startsWith('Time sampled while preparing')
        || body.startsWith('Browser time zone for this request')) continue
    turns.push({ speaker: msg.role === 'user' ? 'user' : 'assistant', text: body, at: ev.time ?? Date.now() })
  }
  return turns
}

function listSessions() {
  const base = path.join(HOME, '.dsh', 'sessions')
  const out = []
  for (const dir of fs.readdirSync(base)) {
    const d = path.join(base, dir)
    if (!fs.statSync(d).isDirectory()) continue
    for (const sid of fs.readdirSync(d)) {
      const f = path.join(d, sid, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(f)) continue
      const mtime = fs.statSync(f).mtimeMs
      if (SINCE && new Date(mtime).toISOString().slice(0, 10) < SINCE) continue
      out.push({ dir, sid, file: f, mtime })
    }
  }
  return out.sort((a, b) => a.mtime - b.mtime)
}

const db = openDb(DB_ARG)
const sessions = listSessions()
console.log(`会话 ${sessions.length} 个 · 目标库 ${DB_ARG} · 阶段 ${STAGE}${DRY ? '（dry-run）' : ''}`)

// ---------------- Stage 1：原文层 ----------------
function resetL0() {
  const docs = db.prepare("SELECT id, path FROM doc WHERE kind = 'session'").all()
  let chunks = 0
  for (const d of docs) {
    const ids = db.prepare('SELECT id FROM chunk WHERE doc_id = ?').all(d.id).map((r) => Number(r.id))
    for (const id of ids) { try { db.prepare('DELETE FROM chunk_fts WHERE rowid = ?').run(id) } catch {} }
    chunks += ids.length
    try { db.prepare('DELETE FROM chunk WHERE doc_id = ?').run(d.id) } catch {}
    try { db.prepare('DELETE FROM doc WHERE id = ?').run(d.id) } catch {}
    try { fs.rmSync(path.join(MEMORY_DIR, d.path), { force: true }) } catch {}
  }
  console.log(`已清空会话文档 ${docs.length} 份 / 块 ${chunks} 条`)
}

async function stageL0() {
  let docs = 0, sections = 0, chunks = 0, skipped = 0, turnsTotal = 0
  for (const s of sessions.slice(0, LIMIT)) {
    const turns = readSession(s.file)
    if (!turns.length) continue
    turnsTotal += turns.length
    const plan = planSessionFiles(turns, { sessionId: s.sid })
    for (const f of plan.files) {
      const relPath = f.relPath
      const existingChunks = Number(
        db.prepare('SELECT COUNT(*) n FROM chunk c JOIN doc d ON d.id=c.doc_id WHERE d.path = ?').get(relPath)?.n ?? 0,
      )
      if (existingChunks >= f.sections.length) { skipped++; continue }
      if (DRY) { docs++; sections += f.sections.length; continue }
      const head = ensureDoc(db, MEMORY_DIR, {
        relPath, kind: 'session', title: `会话 ${f.day}`, sessionId: s.sid, now: s.mtime,
      })
      // 已有段数（重复跑时只追加新增的尾部）
      const have = Number(
        db.prepare('SELECT COUNT(*) n FROM chunk WHERE doc_id = ?').get(head.id)?.n ?? 0,
      )
      for (const sec of f.sections.slice(have)) {
        const out = appendSection(db, MEMORY_DIR, head.id, { title: sec.title, body: sec.body, now: s.mtime })
        upsertChunkFts(db, { id: out.chunkId, title: sec.title, summary: null, body: sec.body })
        sections++
        chunks++
      }
      docs++
    }
  }
  console.log(`原文层：会话 ${turnsTotal} 轮 → 文档 ${docs} · 新增段 ${sections} · 跳过 ${skipped}`)
  if (!DRY) {
    const total = Number(db.prepare('SELECT COUNT(*) n FROM chunk').get().n)
    console.log(`  当前库里 chunk 共 ${total} 条`)
  }
}

// ---------------- Stage 2：observation ----------------
async function callLlm(system, user) {
  const r = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      // 这个网关的模型先产 reasoning；不加这句会把预算全烧在推理上，
      // content 为空、解析出 0 条（实测 4000/12000 预算都会 finish=length）。
      messages: [
        { role: 'system', content: `${system}\n\nDo not explain your reasoning. Output the JSON object only.` },
        { role: 'user', content: user },
      ],
      temperature: 0,
      max_tokens: 6000,
    }),
  })
  if (!r.ok) throw new Error(`HTTP ${r.status}`)
  const j = await r.json()
  const m = j.choices?.[0]?.message ?? {}
  return String(m.content || m.reasoning_content || '')
}

async function stageObserve() {
  const deps = { db, repo, now: Date.now(), scope: 'global', probe: async () => [] }
  // 先按窗口切好，再并发抽取
  const wins = []
  for (const s of sessions.slice(0, LIMIT)) {
    const turns = readSession(s.file)
    if (turns.length < 2) continue
    for (let i = 0; i < turns.length; i += WIN) {
      const slice = turns.slice(i, i + WIN)
      if (slice.length < 2) break
      const when = new Date(slice[0].at).toISOString().slice(0, 10)
      wins.push({
        sid: s.sid,
        idx: i,
        when,
        turns: slice.map((t, k) => ({ diaId: `D${s.sid.slice(-4)}:${i + k}`, speaker: t.speaker, text: t.text })),
        firstDia: `D${s.sid.slice(-4)}:${i}`,
      })
    }
  }
  console.log(`观察层：${wins.length} 个窗口（每窗 ${WIN} 轮，并发 ${CONC}）`)

  // (session, dia) 已入库的观察 → 跳过（重复跑幂等）
  // 幂等键用 (session_id, 窗口起始轮次) 存在 source_seq 里。
  // 不能用 evidence_dia：模型给的 dia 编号是它自己重编的，与窗口下标不一致，
  // 重跑时键对不上 → 同一窗口会被反复抽取（实测第二遍又多出 8 条）。
  const seen = new Set()
  for (const r of db.prepare("SELECT session_id, source_seq FROM memory WHERE kind='observation' AND source_seq IS NOT NULL").all()) {
    if (r.session_id) seen.add(`${r.session_id}|${r.source_seq}`)
  }

  let processed = 0, created = 0, dup = 0, failed = 0, skipped = 0
  const t0 = Date.now()
  let cursor = 0
  async function worker() {
    while (cursor < wins.length) {
      const w = wins[cursor++]
      if (seen.has(`${w.sid}|${w.idx}`)) { skipped++; continue }
      try {
        // 注意：extractObservations 返回 { ok, items, reason }，不是数组
        const res = await extractObservations(callLlm, { when: w.when, turns: w.turns, sessionId: w.sid })
        processed++
        const items = Array.isArray(res) ? res : (res?.items ?? [])
        if (!items.length) {
          if (failed < 3 && res?.reason) console.error(`  空产出 ${w.sid.slice(0, 10)}: ${res.reason}`)
          failed++
          continue
        }
        for (const it of items) {
          const row = {
            kind: 'observation',
            category: 'fact',
            title: `${it.speaker ?? 'unknown'}: ${String(it.fact).slice(0, 60)}`,
            text: String(it.fact),
            speaker: it.speaker ?? null,
            evidence_dia: it.dia ?? null,
            session_id: w.sid,
            source_seq: w.idx,
            source_kind: 'tool',
            score: 0.6,
          }
          if (DRY) { created++; continue }
          // session_id 由 deps.sessionId 决定（makeRow 不读输入里的同名字段），
          // 每个窗口必须带自己的会话 id，否则落库全是 null、幂等键也就失效了。
          const res = await writeMemory({ ...deps, sessionId: w.sid }, row)
          if (res.action === 'create') created++
          else dup++
        }
        if (processed % 50 === 0) {
          const el = ((Date.now() - t0) / 1000).toFixed(0)
          console.log(`  进度 ${processed}/${wins.length} 窗口 · 新增 ${created} · 去重 ${dup} · 跳过 ${skipped} · 失败 ${failed} · ${el}s`)
        }
      } catch (err) {
        failed++
        if (failed <= 3) console.error(`  窗口失败 ${w.sid.slice(0, 10)}: ${String(err?.message ?? err).slice(0, 80)}`)
      }
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker))
  const el = ((Date.now() - t0) / 1000).toFixed(0)
  console.log(`观察层：窗口 ${processed} · 新增 ${created} · 去重 ${dup} · 预跳过 ${skipped} · 失败 ${failed} · 用时 ${el}s`)
}

if (STAGE === 'l0' || STAGE === 'both') {
  if (has('reset') && !DRY) resetL0()
  await stageL0()
}
if (STAGE === 'observe' || STAGE === 'both') await stageObserve()
db.close()