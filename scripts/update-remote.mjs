// 用 Contents API 更新远端文件（git 协议通道不可用时的常规更新路径）。
// 用法：GH_TOKEN=... node scripts/update-remote.mjs <file1> [file2 ...]
import fs from 'node:fs'
import path from 'node:path'

const OWNER = process.env.GH_OWNER || ''
const REPO = process.env.GH_REPO || 'dsh-loom'
const BRANCH = 'main'
const TOKEN = process.env.GH_TOKEN
if (!TOKEN) { console.error('缺少 GH_TOKEN'); process.exit(1) }
if (!OWNER) { console.error('缺少 GH_OWNER'); process.exit(1) }

const H = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'Content-Type': 'application/json',
  'User-Agent': 'dsh-loom-release',
}
const API = 'https://api.github.com'

async function call(method, url, body) {
  for (let a = 0; a < 4; a++) {
    try {
      const r = await fetch(`${API}${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined })
      const text = await r.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch {}
      if (!r.ok) throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`)
      return json
    } catch (e) {
      if (a === 3) throw e
      await new Promise((r) => setTimeout(r, 700 * (a + 1)))
    }
  }
}

const root = path.resolve(import.meta.dirname, '..')
const files = process.argv.slice(2)
if (!files.length) { console.error('用法: node update-remote.mjs <file...>'); process.exit(1) }

for (const rel of files) {
  const abs = path.join(root, rel)
  const content = fs.readFileSync(abs).toString('base64')
  let sha
  try {
    const cur = await call('GET', `/repos/${OWNER}/${REPO}/contents/${encodeURIComponent(rel)}?ref=${BRANCH}`)
    sha = cur?.sha
  } catch { sha = undefined }
  const body = { message: `docs: update ${rel}`, content, branch: BRANCH }
  if (sha) body.sha = sha
  const res = await call('PUT', `/repos/${OWNER}/${REPO}/contents/${encodeURIComponent(rel)}`, body)
  console.log(`${rel} → ${res?.commit?.sha?.slice(0, 10) ?? 'ok'}`)
}