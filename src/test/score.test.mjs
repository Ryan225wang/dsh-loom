// 价值分：阈值、归并抬分、命中抬分、按分缩放保留期。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { makeRow, K } from '../lib/core.js'
import { heuristicScore, clampScore, effectiveScore, boostedScore, retentionFactor } from '../lib/lifecycle/score.js'
import { writeMemory } from '../lib/lifecycle/write.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-score-'))
const db = openDb(path.join(dir, 'loom.db'))
const T0 = Date.UTC(2026, 0, 1)

// --- 1. 启发式：垃圾分低、过程知识分高 ---
{
  assert.ok(heuristicScore({ category: 'topic', title: 'x', text: '嗯' }) < K.SCORE_THRESHOLD,
    '极短的话题寒暄必须低于阈值')
  assert.ok(heuristicScore({ category: 'user', title: '偏好', text: '回答先给一句话结论，再展开。' }) >= K.SCORE_THRESHOLD,
    '用户偏好必须过阈值（中文 8~40 字是正常密度）')
  const proc = heuristicScore({
    category: 'lesson',
    title: '打包坑',
    text: '安装时不能加 --omit=optional，否则 sqlite-vec 的平台包缺失，向量通道会静默关闭。结论：必须用 npm install --omit=dev。',
  })
  assert.ok(proc > 0.6, `过程性教训应当高分，实得 ${proc}`)
  // 相似度会打折
  const discounted = heuristicScore({ category: 'fact', title: 't', text: '端口是 8080，注意不要改' }, { existingSimilarity: 0.9 })
  const raw = heuristicScore({ category: 'fact', title: 't', text: '端口是 8080，注意不要改' })
  assert.ok(discounted < raw, '和既有记忆高度相似时价值应打折')
}

// --- 2. 分数工具函数 ---
{
  assert.equal(clampScore(1.7), 1)
  assert.equal(clampScore(-3), 0)
  assert.equal(clampScore('abc'), null)
  assert.equal(effectiveScore({ score: 0.8, importance: 0.2 }), 0.8, 'score 优先')
  assert.equal(effectiveScore({ score: null, importance: 0.2 }), 0.2, '老数据回落到 importance')
  assert.equal(effectiveScore({}), 0.5)
  assert.ok(boostedScore(0.5, 4) > 0.5, '命中应抬分')
  assert.ok(boostedScore(0.5, 100) <= 1, '抬分有上限')
  assert.ok(retentionFactor(0) < retentionFactor(0.5) && retentionFactor(0.5) < retentionFactor(1),
    '保留倍率随分数单调递增')
  assert.equal(retentionFactor(0), K.SCORE_RETENTION_MIN)
  assert.equal(retentionFactor(1), K.SCORE_RETENTION_MAX)
}

// --- 3. 命中抬分（repo.touchHits）---
{
  const row = makeRow({ category: 'fact', title: '命中测试', text: '端口 8080 的用法说明放在这里。' }, { scope: 'global', now: T0 })
  row.score = 0.5
  repo.insertMemory(db, row)
  const before = repo.getMemory(db, row.id).score
  repo.touchHits(db, [row.id], T0 + 1000)
  const mid = repo.getMemory(db, row.id)
  assert.equal(mid.hits, 1)
  assert.ok(mid.score > before, `命中后 score 必须上升：${before} → ${mid.score}`)

  for (let i = 0; i < 200; i++) repo.touchHits(db, [row.id], T0 + 2000 + i)
  assert.ok(repo.getMemory(db, row.id).score <= 1, '反复命中不得超过 1.0')
}

// --- 4. 老数据（没有 score）在命中时也能被抬分 ---
{
  const row = makeRow({ category: 'fact', title: '老数据', text: '没有 score 字段的历史记忆也需要能被抬分。' }, { scope: 'global', now: T0 })
  repo.insertMemory(db, row)
  assert.equal(repo.getMemory(db, row.id).score, null, '刚写入且未给分时 score 为 null')
  repo.touchHits(db, [row.id], T0 + 5000)
  assert.ok(repo.getMemory(db, row.id).score > 0, '老数据命中后应回落到 importance 起算并抬分')
}

// --- 5. 写入管道必须原样保留 score（真机踩过：白名单漏字段，分数被静默丢掉）---
{
  const deps = { db, repo, now: T0, scope: 'global', sessionId: null, probe: async () => [] }
  const out = await writeMemory(deps, {
    category: 'fact',
    title: '透传检查',
    text: '这是一条用于检查 score 与分数来源能否穿过写入管道的正文。',
    score: 0.87,
    score_source: 'agent',
  })
  const row = repo.getMemory(db, out.id)
  assert.equal(row.score, 0.87, 'score 必须穿过写入管道落库')
  assert.equal(row.score_source, 'agent', 'score_source 必须一并保留')

  const out2 = await writeMemory(deps, {
    category: 'user',
    title: '透传检查二',
    text: '再检查一遍其他透传字段是否被白名单漏掉。',
    score: 0.9,
    importance: 0.77,
    keywords: ['透传', '白名单'],
    pinned: true,
  })
  const row2 = repo.getMemory(db, out2.id)
  assert.equal(row2.importance, 0.77, 'importance 必须保留')
  assert.equal(row2.pinned, 1, 'pinned 必须保留')
  assert.ok(String(row2.keywords_explicit).includes('透传'), 'keywords 必须保留')
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
console.log('score.test OK')