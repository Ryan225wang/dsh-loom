// 通过 GitHub REST API 推送（git 协议通道在本网络不可用，API 可用）。
// 流程：blob → tree → commit → ref → tag
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

const OWNER = process.env.GH_OWNER || ''
const REPO = process.env.GH_REPO || 'dsh-loom'
const TOKEN = process.env.GH_TOKEN
if (!TOKEN) { console.error('缺少 GH_TOKEN'); process.exit(1) }
if (!OWNER) { console.error('缺少 GH_OWNER（仓库所有者）'); process.exit(1) }

const API = 'https://api.github.com'
const H = {
  Authorization: `Bearer ${TOKEN}`,
  Accept: 'application/vnd.github+json',
  'Content-Type': 'application/json',
  'User-Agent': 'dsh-loom-release',
}

async function call(method, url, body) {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const r = await fetch(`${API}${url}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined })
      const text = await r.text()
      let json = null
      try { json = text ? JSON.parse(text) : null } catch { json = null }
      if (!r.ok) {
        if (r.status === 409 || r.status === 422) return { ok: false, status: r.status, json, text }
        throw new Error(`HTTP ${r.status}: ${text.slice(0, 200)}`)
      }
      return { ok: true, status: r.status, json }
    } catch (e) {
      if (attempt === 3) throw e
      await new Promise((r) => setTimeout(r, 800 * (attempt + 1)))
    }
  }
}

// 1) 文件清单（来自本地 git index，保证与提交内容一致）
const root = path.resolve(import.meta.dirname, '..')
const files = execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean)
console.log(`本地文件 ${files.length} 个`)


// 0) 空仓库必须先有一次提交，git/blob API 才可用（GitHub 返回 409 "Git Repository is empty"）
//    已有提交则跳过（重试时不会因为 README 已存在而 422）
{
  let empty = true
  try {
    // call() 返回 { ok, status, json } 包装，注意取 .json
    const res = await call('GET', `/repos/${OWNER}/${REPO}/commits?per_page=1`)
    const list = res?.json
    empty = !Array.isArray(list) || list.length === 0
  } catch { empty = true }
  if (empty) {
    const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8')
    const res = await call('PUT', `/repos/${OWNER}/${REPO}/contents/README.md`, {
      message: 'init',
      content: Buffer.from(readme, 'utf8').toString('base64'),
    })
    if (!res.ok) throw new Error(`初始化失败: ${res.status} ${res.text?.slice(0, 200)}`)
    console.log('仓库已初始化（占位提交）')
  } else {
    console.log('仓库已有提交，跳过初始化')
  }
}

// 2) 并发上传 blob
const tree = []
let done = 0
const CONC = 6
let cursor = 0
async function worker() {
  while (cursor < files.length) {
    const i = cursor++
    const rel = files[i]
    const abs = path.join(root, rel)
    const buf = fs.readFileSync(abs)
    const b64 = buf.toString('base64')
    const res = await call('POST', `/repos/${OWNER}/${REPO}/git/blobs`, { content: b64, encoding: 'base64' })
    if (!res.ok) throw new Error(`blob 失败 ${rel}: ${res.status}`)
    tree.push({ path: rel.split(path.sep).join('/'), mode: '100644', type: 'blob', sha: res.json.sha })
    done++
    if (done % 50 === 0) console.error(`  blob ${done}/${files.length}`)
  }
}
await Promise.all(Array.from({ length: CONC }, worker))
console.log(`blob 完成 ${done}`)

// 3) tree
const t = await call('POST', `/repos/${OWNER}/${REPO}/git/trees`, { tree })
if (!t.ok) throw new Error(`tree 失败: ${t.status} ${t.text?.slice(0, 200)}`)
console.log(`tree ${t.json.sha.slice(0, 10)}（${tree.length} 项）`)

// 4) commit
const message = fs.readFileSync(path.join(root, 'COMMIT_MSG.txt'), 'utf8')
const c = await call('POST', `/repos/${OWNER}/${REPO}/git/commits`, {
  message,
  tree: t.json.sha,
  parents: [],
  author: { name: 'dsh-loom', email: 'dsh-loom@users.noreply.github.com', date: new Date().toISOString() },
})
if (!c.ok) throw new Error(`commit 失败: ${c.status} ${c.text?.slice(0, 200)}`)
console.log(`commit ${c.json.sha.slice(0, 10)}`)

// 5) ref: main —— 强制指到我们的根提交（丢掉占位提交，history 只有 1 个 commit）
const r1 = await call('PATCH', `/repos/${OWNER}/${REPO}/git/refs/heads/main`, { sha: c.json.sha, force: true })
console.log(`refs/heads/main → ${r1.ok ? 'ok（单根提交）' : r1.status + ' ' + JSON.stringify(r1.json?.message ?? '')}`)

// 6) tag v1.0.0（annotated tag 需要 tag object；这里先建轻量 ref，再补 annotated）
const tg = await call('POST', `/repos/${OWNER}/${REPO}/git/tags`, {
  tag: 'v1.0.0',
  message: 'dsh-loom 1.0.0',
  object: c.json.sha,
  type: 'commit',
  tagger: { name: 'dsh-loom', email: 'dsh-loom@users.noreply.github.com', date: new Date().toISOString() },
})
if (tg.ok) {
  const r2 = await call('POST', `/repos/${OWNER}/${REPO}/git/refs`, { ref: 'refs/tags/v1.0.0', sha: tg.json.sha })
  console.log(`refs/tags/v1.0.0 → ${r2.ok ? 'ok' : r2.status}`)
} else {
  console.log('tag object 创建失败（忽略）:', tg.status)
}

// 7) 默认分支设为 main
const up = await call('PATCH', `/repos/${OWNER}/${REPO}`, { default_branch: 'main' })
console.log(`默认分支: ${up.ok ? 'main' : up.status}`)

fs.writeFileSync(path.join(root, '.push-result.json'), JSON.stringify({ commit: c.json.sha, tree: t.json.sha, files: tree.length }, null, 2))
console.log('完成')