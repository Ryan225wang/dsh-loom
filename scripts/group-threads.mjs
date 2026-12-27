// 把线索归到项目下（一次性的归类任务，可重复跑）。
//
// 用法：node --experimental-sqlite group-threads.mjs [--dry]
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const SRC = pathToFileURL(path.resolve(import.meta.dirname, '../src/lib')).href
const BASE = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
const MODEL = process.env.MODEL ?? 'deepseek-v4.1-flash'
const CHUNK = Number(process.env.CHUNK ?? 45)
const DRY = process.argv.includes('--dry')

const yaml = fs.readFileSync(path.join(os.homedir(), '.dsh', '.credentials.yaml'), 'utf8')
const KEY = yaml.match(/QWEN_TOKEN_PLAN_CN_API_KEY:\s*(\S+)/)[1]

const { PROJECT_PROMPT, parseProjects, projectRow, linkThreadToProject } = await import(`${SRC}/../offline/projects.js`)
const { openDb } = await import(`${SRC}/store/db.js`)
const { writeMemory } = await import(`${SRC}/lifecycle/write.js`)
const repo = await import(`${SRC}/store/repo.js`)
const { recordEvent } = await import(`${SRC}/lifecycle/events.js`)

// 这个网关先产 reasoning：90 条标题的推理动辄 13k+，预算给不足时 content 为空、
// 回落拿到的是推理文本（本项目第 6 次踩这个坑）。
async function call(system, user, maxTokens = 20000) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 180000)
  try {
    const r = await fetch(`${BASE}/chat/completions`, {
      method: 'POST', signal: ctl.signal,
      headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        max_tokens: maxTokens, temperature: 0,
      }),
    })
    if (!r.ok) throw new Error(`HTTP ${r.status}`)
    const j = await r.json()
    const m = j.choices?.[0]?.message ?? {}
    return String(m.content || m.reasoning_content || '').trim()
  } finally { clearTimeout(timer) }
}

const db = openDb(process.env.HOME + '/.dsh/memory/loom.db')
const rows = db.prepare("SELECT id, title FROM memory WHERE title LIKE '线索：%' AND status = 'active'").all()
console.log(`线索 ${rows.length} 条`)

const byName = new Map(rows.map((r) => [r.title.replace(/^线索：/, '').trim(), r]))

const projects = []
for (let i = 0; i < rows.length; i += CHUNK) {
  const slice = rows.slice(i, i + CHUNK)
  const list = slice.map((r, j) => `${j + 1}. ${r.title.replace(/^线索：/, '')}`).join('\n')
  let got = []
  for (let a = 0; a < 3; a++) {
    try {
      const raw = await call(PROJECT_PROMPT, list)
      got = parseProjects(raw)
      if (!got.length) console.error(`    解析 0 个；原始长度 ${raw.length}，开头: ${raw.slice(0, 160).replace(/\n/g, ' ')}`)
      break
    } catch (e) { console.error(`    调用失败: ${String(e.message).slice(0, 80)}`); await new Promise((r) => setTimeout(r, 800)) }
  }
  projects.push(...got)
  console.log(`  块 ${Math.floor(i / CHUNK) + 1}: 得到 ${got.length} 个项目`)
}

// 合并同名项目
const merged = new Map()
for (const p of projects) {
  const key = p.name.replace(/\s+/g, '')
  const hit = merged.get(key)
  if (!hit) { merged.set(key, { ...p }); continue }
  hit.threads = [...new Set([...hit.threads, ...p.threads])]
  if (!hit.goal && p.goal) hit.goal = p.goal
}
const list = [...merged.values()].filter((p) => p.threads.length >= 2)
console.log(`\n项目 ${list.length} 个`)
for (const p of list) console.log(`  ${p.name}（${p.threads.length} 条）`)

if (DRY) { db.close(); process.exit(0) }

let created = 0, linked = 0, missing = 0
for (const p of list) {
  const row = projectRow(p)
  const out = await writeMemory(
    { db, repo, now: Date.now(), scope: 'global', sessionId: null, probe: async () => [] },
    row,
  )
  created++
  for (const t of p.threads) {
    const target = byName.get(t.trim())
    if (!target) { missing++; continue }
    linked += linkThreadToProject(db, target.id, out.id)
  }
  // 项目也要有 encode 事件，否则双强度引擎看不到它
  try { recordEvent(db, out.id, 'encode', Date.now()) } catch {}
}
console.log(`\n创建项目 ${created}，挂线索 ${linked} 条（未匹配 ${missing}）`)
db.close()