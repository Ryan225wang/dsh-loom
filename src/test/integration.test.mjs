// M1 验收：完整竖切片（真库 + FTS + 排序 + 渲染 + 写入流水线）
// 不依赖 DSH 运行时，验证"记住 → 搜到 → 注入"这条线真的通。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { upsertFts, searchStrong, searchWeak } from '../lib/index/exact.js'
import { buildQuery } from '../lib/retrieve/query.js'
import { rank, admit, mmr } from '../lib/retrieve/rank.js'
import { tier, budgetFor } from '../lib/assemble/budget.js'
import { render } from '../lib/assemble/render.js'
import { writeMemory } from '../lib/lifecycle/write.js'
import { K } from '../lib/core.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-m1-'))
const db = openDb(path.join(dir, 'loom.db'))

// 让写入流水线能用真 FTS 做相似度探测
const probe = (input, limit = 3) => {
  const q = buildQuery([{ role: 'user', content: `${input.title} ${input.text}` }])
  if (!q.ftsQuery) return []
  const hits = [...searchStrong(db, q.ftsQuery, limit), ...searchWeak(db, q.ftsQuery, limit)]
  const seen = new Set()
  return hits
    .filter((h) => (seen.has(h.id) ? false : seen.add(h.id)))
    .slice(0, limit)
    .map((h) => {
      const row = repo.getMemory(db, h.id)
      return { ...row, similarity: 1 / (1 + h.rank), category: row?.category, kind: row?.kind }
    })
}

const deps = { db, repo, probe, now: Date.now(), scope: 'global', sessionId: 's1' }

// --- 1. 写入 ---
const a = await writeMemory(deps, {
  category: 'fact',
  title: '缓存命中率和前缀稳定性决定 token 成本',
  text: '静态段必须文本恒定，否则 KV 缓存前缀失效，价格差 50 倍。',
})
assert.equal(a.action, 'create', '首次写入应为 create')

const b = await writeMemory(deps, {
  category: 'user',
  title: '用户偏好：先给结论再给依据',
  text: '回答时先给一句话结论，再展开论证。',
})
assert.equal(b.action, 'create')

const c = await writeMemory(deps, {
  category: 'lesson',
  title: 'trigram 对两字词失明',
  text: '中文两字词（如缓存）用 FTS5 trigram 搜不到，必须交给 dense/sparse。',
})
assert.equal(c.action, 'create')

// 幂等
const dup = await writeMemory(deps, {
  category: 'fact',
  title: '缓存命中率和前缀稳定性决定 token 成本',
  text: '静态段必须文本恒定，否则 KV 缓存前缀失效，价格差 50 倍。',
})
assert.equal(dup.action, 'noop', '重复写入应幂等')
assert.equal(dup.id, a.id)

// --- 2. 检索 ---
function retrieve(question, { seen = new Set() } = {}) {
  const q = buildQuery([{ role: 'user', content: question }])
  const strong = searchStrong(db, q.ftsQuery, K.OVERSAMPLE.exact)
  const weak = searchWeak(db, q.ftsQuery, K.OVERSAMPLE.exact)
  const ranked = rank({ db, candidates: [...strong, ...weak], scope: 'global', includeSuperseded: false, seen, now: Date.now() })
  return { q, strong, ranked, ok: admit(ranked, strong.length) }
}

const hit = retrieve('缓存和前缀稳定性的问题')
assert.ok(hit.strong.length > 0, '三字以上关键词应命中 strong 通道')
assert.ok(hit.ok, '强命中应放行注入')
assert.ok(
  hit.ranked.slice(0, 3).some((c) => c.row.id === a.id),
  `缓存那条应进前三，实得 ${hit.ranked.slice(0, 3).map((c) => c.row.title)}`,
)

const miss = retrieve('公司的报销流程是什么')
assert.equal(miss.ok, false, '库里没有的内容不应注入')
assert.equal(miss.ranked.length, 0, '不应产生候选')

// --- 3. 首次对话注入 L1 ---
const l1Rows = repo.listRecent(db, 'global', K.L1_MAX_ITEMS)
const l1 = l1Rows.filter((r) => r.pinned || r.category === 'user').map((r) => ({
  id: r.id, title: r.title, snippet: r.text.slice(0, 60), category: r.category,
}))
assert.equal(l1.length, 1, 'L1 只应包含 user 类记忆')

// --- 4. 渲染 + 纯函数性质 ---
const budget = budgetFor(tier(0.3))
const text1 = render({ l1, l2: [], budget, conflicts: [] })
const text2 = render({ l1, l2: [], budget, conflicts: [] })
assert.equal(text1, text2, 'render 必须是纯函数（逐字节相同）')
assert.ok(text1.startsWith('【记忆】'))
assert.ok(!/最近|上次|今天|昨天/.test(text1), '注入文本不得含相对时间')

const l2 = mmr(hit.ranked, 3).map((c) => ({
  id: c.row.id, title: c.row.title, snippet: c.row.text.slice(0, 60), category: c.row.category,
}))
const text3 = render({ l1, l2, budget, conflicts: [] })
assert.ok(text3.includes(a.id), '注入应包含命中的记忆 id')
assert.ok(text3.length <= K.L1_CHARS + K.L2_CHARS, '注入不得超预算')

// --- 5. 更新保留历史 ---
const u = repo.updateMemory(db, b.id, { text: '回答时先给结论，再给三条以内的依据。' }, Date.now())
assert.ok(u.version >= 1, `更新后 history 条数应 ≥1，实际 ${u.version}`)
const hist = db.prepare('select count(*) n from memory_history where memory_id=?').get(b.id).n
assert.ok(hist >= 1, '更新后应留一条历史')

// --- 6. 删除级联 ---
repo.hardDelete(db, c.id)
const gone = repo.getMemory(db, c.id)
assert.equal(gone, null)
const stillHit = searchStrong(db, '"trigram"', 10).find((h) => h.id === c.id)
assert.equal(stillHit, undefined, '删除后 FTS 不应再命中')

// --- 7. 预算分档 ---
assert.deepEqual(['full', 'half', 'l1only', 'none'], [0.3, 0.7, 0.85, 0.95].map(tier))

db.close()
fs.rmSync(dir, { recursive: true, force: true })
console.log('integration.test OK')