// 增量 API 推送：只上传与远端不同的文件（避免 381 个 blob 触发二级速率限制）。
//
// 流程：取远端 main 的 tree → 用 git hash-object 算本地每个文件的 blob sha →
//       只上传 sha 不同的文件 → 全部条目（新的 + 复用的）合成新 tree →
//       建 commit（父提交 = 当前远端 HEAD）→ 更新 ref。
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const OWNER = process.env.GH_OWNER || ''
const REPO = process.env.GH_REPO || 'dsh-loom'
const TOKEN = process.env.GH_TOKEN || ''
const BRANCH = 'main'
if (!OWNER || !TOKEN) { console.error('缺少 GH_OWNER / GH_TOKEN'); process.exit(1) }

const API = 'https://api.github.com'
const H = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'Content-Type': 'application/json',
  'User-Agent': 'dsh-loom-release',
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function call(method, url, body, attempt = 0) {
  try {
    const r = await fetch(`${API}${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined })
    const text = await r.text()
    let json = null
    try { json = text ? JSON.parse(text) : null } catch {}
    if (r.ok) return json
    // 403/429 = 二级速率限制：指数退避重试（最多 6 次）
    if ((r.status === 403 || r.status === 429) && attempt < 6) {
      const wait = 3000 * Math.pow(1.8, attempt)
      console.error(`  [rate-limit] ${r.status}，等 ${Math.round(wait / 1000)}s 重试`)
      await sleep(wait)
      return call(method, url, body, attempt + 1)
    }
    throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`)
  } catch (err) {
    if (attempt < 6 && /fetch failed|ECONNRESET|ETIMEDOUT/i.test(String(err?.message))) {
      await sleep(2000 * (attempt + 1))
      return call(method, url, body, attempt + 1)
    }
    throw err
  }
}

const root = path.resolve(import.meta.dirname, '..')
const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)

// 1) 远端现有 tree
const ref = await call('GET', `/repos/${OWNER}/${REPO}/git/ref/heads/${BRANCH}`).catch(() => null)
const headSha = ref?.object?.sha ?? null
const remoteTree = new Map()
let remoteTreeSha = null
if (headSha) {
  const commit = await call('GET', `/repos/${OWNER}/${REPO}/git/commits/${headSha}`)
  remoteTreeSha = commit.tree.sha
  const t = await call('GET', `/repos/${OWNER}/${REPO}/git/trees/${remoteTreeSha}?recursive=1`)
  for (const e of t.tree ?? []) if (e.type === 'blob') remoteTree.set(e.path, e.sha)
}
console.log(`远端文件 ${remoteTree.size} 个，本地 ${files.length} 个`)

// 2) 算本地 blob sha（git hash-object 与 GitHub blob sha 一致）
const entries = []
let uploaded = 0
let reused = 0
for (const rel of files) {
  const abs = path.join(root, rel)
  const posix = rel.split(path.sep).join('/')
  const localSha = execFileSync('git', ['hash-object', abs], { cwd: root, encoding: 'utf8' }).trim()
  if (remoteTree.get(posix) === localSha) {
    entries.push({ path: posix, mode: '100644', type: 'blob', sha: localSha })
    reused++
    continue
  }
  const content = fs.readFileSync(abs).toString('base64')
  const blob = await call('POST', `/repos/${OWNER}/${REPO}/git/blobs`, { content, encoding: 'base64' })
  entries.push({ path: posix, mode: '100644', type: 'blob', sha: blob.sha })
  uploaded++
  if (uploaded % 25 === 0) console.error(`  已上传 ${uploaded}`)
  await sleep(120) // 温和节流，避免二级限制
}
console.log(`上传 ${uploaded} 个 · 复用 ${reused} 个 · 删除 ${Math.max(0, remoteTree.size - reused - 0)} 个（远端多出的不入新 tree）`)

// 3) tree（不带 base_tree：只含本地全量条目，等价于覆盖）
const tree = await call('POST', `/repos/${OWNER}/${REPO}/git/trees`, { tree: entries })
console.log('tree', tree.sha.slice(0, 10), `(${entries.length} 项)`)

// 4) commit + ref
const message = fs.readFileSync(path.join(root, 'COMMIT_MSG.txt'), 'utf8')
const commit = await call('POST', `/repos/${OWNER}/${REPO}/git/commits`, {
  message,
  tree: tree.sha,
  parents: headSha ? [headSha] : [],
  author: { name: 'dsh-loom', email: 'dsh-loom@users.noreply.github.com', date: new Date().toISOString() },
})
console.log('commit', commit.sha.slice(0, 10))

await call('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/${BRANCH}`, { sha: commit.sha, force: true })
console.log(`refs/heads/${BRANCH} → ${commit.sha.slice(0, 10)}`)

// 5) 打 tag v1.1.0（替换旧的）
for (const tag of ['v1.1.0']) {
  try { await call('DELETE', `/repos/${OWNER}/${REPO}/git/refs/tags/${tag}`) } catch {}
  const tg = await call('POST', `/repos/${OWNER}/${REPO}/git/tags`, {
    tag, message: `dsh-loom ${tag}`, object: commit.sha, type: 'commit',
    tagger: { name: 'dsh-loom', email: 'dsh-loom@users.noreply.github.com', date: new Date().toISOString() },
  })
  await call('POST', `/repos/${OWNER}/${REPO}/git/refs`, { ref: `refs/tags/${tag}`, sha: tg.sha })
  console.log('tag', tag, 'ok')
}
fs.writeFileSync(path.join(root, '.push-result.json'), JSON.stringify({ commit: commit.sha, tree: tree.sha, uploaded, reused }, null, 2))