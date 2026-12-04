// 文件层：行锚定的 chunk 表。
//
// 核心不变量：**append-only 时行号永不移位**，所以 chunk 的 start/end 可以长期可信。
// 一旦文件被外部改写，行锚定就失效——必须能检测出来（content_hash）。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { openDb, CODE_SCHEMA_VERSION } from '../lib/store/db.js'
import {
  ensureDoc, appendSection, outline, readLines, isStale, renderIndex,
  safeRelPath, sectionTitle, approxTokens,
} from '../lib/store/files.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-files-'))
const db = openDb(path.join(dir, 'loom.db'))
const T0 = Date.UTC(2026, 11, 3)

// --- 1. schema v6 建出了两张表 ---
{
  assert.ok(CODE_SCHEMA_VERSION >= 6)
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name)
  assert.ok(tables.includes('doc'), 'doc 表必须存在')
  assert.ok(tables.includes('chunk'), 'chunk 表必须存在')
}

// --- 2. 路径安全 ---
{
  assert.equal(safeRelPath('sessions/2026-12-03.md'), 'sessions/2026-12-03.md')
  assert.equal(safeRelPath('\\sessions\\a.md'), 'sessions/a.md')
  assert.throws(() => safeRelPath('../etc/passwd'), /\.\./)
  assert.throws(() => safeRelPath(''), /相对路径/)
}

// --- 3. 追加两节：行号必须精确指向正文 ---
{
  const doc = ensureDoc(db, dir, { relPath: 'sessions/2026-12-03-test.md', kind: 'session', title: '测试会话', now: T0 })
  assert.ok(doc.id.startsWith('doc_'))
  assert.equal(doc.lineCount, 0)

  const b1 = '第一条观察：打包不能省略 optional 依赖。\n第二行补充说明。'
  const c1 = appendSection(db, dir, doc.id, { title: '依赖坑', body: b1, memoryId: 'mem_1', now: T0 })

  const abs = path.join(dir, 'sessions/2026-12-03-test.md')
  const lines = fs.readFileSync(abs, 'utf8').split('\n')
  // chunk 的区间必须正好落在正文上，且逐字相等
  const got = lines.slice(c1.startLine - 1, c1.endLine).join('\n')
  assert.equal(got, b1, '行锚定必须精确：读出的内容要和写入的正文逐字一致')
  assert.equal(c1.ordinal, 0)
  assert.ok(c1.tokens > 0)

  const b2 = '第二条：向量通道的稀疏下限要两层门槛。'
  const c2 = appendSection(db, dir, doc.id, { body: b2, now: T0 })
  assert.equal(c2.ordinal, 1)
  assert.ok(c2.startLine > c1.endLine, '第二节必须排在第一节之后')

  // append-only：第一节的行号没有移动
  const again = fs.readFileSync(abs, 'utf8').split('\n').slice(c1.startLine - 1, c1.endLine).join('\n')
  assert.equal(again, b1, '追加第二节后，第一节的行号不得移动')

  // 第二节的标题是抽取式的（取首句）
  const ol = outline(db, doc.id)
  assert.equal(ol.chunks.length, 2)
  assert.equal(ol.chunks[1].title, sectionTitle(b2))
  assert.equal(ol.chunks[0].memoryId, 'mem_1')
  assert.equal(ol.line_count, fs.readFileSync(abs, 'utf8').split('\n').length - 1)
}

// --- 4. readLines 闭区间、越界收敛 ---
{
  const doc = ensureDoc(db, dir, { relPath: 'sessions/2026-12-03-test.md', kind: 'session' })
  const ol = outline(db, doc.id)
  const c = ol.chunks[0]
  const r = readLines(dir, doc.path, c.startLine, c.endLine)
  assert.equal(r.text.split('\n').length, c.endLine - c.startLine + 1, '闭区间：两端都含')
  // 越界：不报错，收敛到文件末尾
  const over = readLines(dir, doc.path, 1, 99999)
  assert.ok(over.actualEndLine < 99999, '越界必须收敛')
}

// --- 5. 陈旧检测：外部改写后必须能发现 ---
{
  const doc = ensureDoc(db, dir, { relPath: 'web/example.md', kind: 'web', title: '网页' })
  appendSection(db, dir, doc.id, { body: '抓来的资料正文。', now: T0 })
  assert.equal(isStale(db, dir, doc.id), false, '刚写完不应陈旧')

  const abs = path.join(dir, 'web/example.md')
  fs.appendFileSync(abs, '\n外部手动加的一行\n', 'utf8')
  assert.equal(isStale(db, dir, doc.id), true, '文件被外部改动后必须报陈旧（行锚定可能失效）')
}

// --- 6. 空正文、未知 doc 都要拒绝 ---
{
  const doc = ensureDoc(db, dir, { relPath: 'topics/t.md', kind: 'topic' })
  assert.throws(() => appendSection(db, dir, doc.id, { body: '   ' }), /空的节/)
  assert.throws(() => appendSection(db, dir, 'doc_nope', { body: 'x' }), /未知 docId/)
  assert.equal(outline(db, 'doc_nope'), null)
}

// --- 7. 标题抽取与 token 估算 ---
{
  assert.equal(sectionTitle('第一句。第二句。'), '第一句。')
  assert.equal(sectionTitle('a'.repeat(100), 10).length, 10)
  assert.equal(sectionTitle(''), '(空)')
  assert.ok(approxTokens('中文') === 1)
}

// --- 8. 索引页：派生、可重写、不碰正文 ---
{
  const doc = ensureDoc(db, dir, { relPath: 'sessions/2026-12-03-idx.md', kind: 'session', title: '索引测试' })
  appendSection(db, dir, doc.id, { title: '第一节', body: '第一节正文。', now: T0 })
  const before = fs.readFileSync(path.join(dir, 'sessions/2026-12-03-idx.md'), 'utf8')

  const out = renderIndex(db, dir)
  assert.equal(out.path, 'MEMORY.md')
  const md = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8')
  assert.ok(md.startsWith('# 记忆索引'), '索引页要有标题')
  assert.ok(md.includes('sessions/2026-12-03-idx.md'), '索引页要列出文件路径')
  assert.ok(md.includes('第一节'), '索引页要列出小节标题')
  assert.ok(/L\d+–\d+/.test(md), '索引页要给出行号区间')

  // 渲染索引页不得改动正文文件（哪怕一个字节）
  const after = fs.readFileSync(path.join(dir, 'sessions/2026-12-03-idx.md'), 'utf8')
  assert.equal(after, before, '渲染索引页绝不能改动 append-only 的正文')

  // 预算：超限要显式说明被省略
  const tight = renderIndex(db, dir, { maxLines: 4, maxBytes: 400 })
  assert.equal(tight.truncated, true, '超预算必须标记 truncated')
  const tightMd = fs.readFileSync(path.join(dir, 'MEMORY.md'), 'utf8')
  assert.ok(/已达上限/.test(tightMd), '超预算时要说明还有多少未展示')
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
console.log('files.test OK')