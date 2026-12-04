// 遗忘策略回归：冷记忆（hits=0 且未钉住）按 1τ 回收，热记忆/钉住仍走 3τ。
// 修改前的行为：所有记忆一律 3τ，hits 在过期判定里完全不起作用（实测见 eval/bench/m4/forgetting.mjs）。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { sweep, expireByTau } from '../lib/lifecycle/decay.js'
import { makeRow, K } from '../lib/core.js'

const DAY = 86_400_000
const T0 = Date.UTC(2026, 0, 1)

function freshDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-fg-'))
  return { db: openDb(path.join(dir, 'loom.db')), dir }
}

function add(db, { group, category, hits = 0, pinned = 0, score }) {
  const row = makeRow(
    { category, title: `${group}-${Math.random().toString(36).slice(2, 8)}`, text: `${group} 组内容` },
    { scope: 'global', now: T0 },
  )
  if (score !== undefined) row.score = score
  row.pinned = pinned
  repo.insertMemory(db, row)
  if (hits) db.prepare('UPDATE memory SET hits = ? WHERE id = ?').run(hits, row.id)
  return row.id
}

const statusOf = (db, id) => db.prepare('SELECT status, valid_to FROM memory WHERE id = ?').get(id)

// --- 1. 冷记忆的回收时点由分数决定（tau_eff = tau x (0.6 + 1.4 x score)）---
{
  const { db, dir } = freshDb()
  const low = add(db, { group: 'cold-low', category: 'fact', score: 0 })    // x0.6 -> 54d
  const mid = add(db, { group: 'cold-mid', category: 'fact', score: 0.5 })  // x1.3 -> 117d
  const high = add(db, { group: 'cold-high', category: 'fact', score: 1 })  // x2.0 -> 180d

  expireByTau(db, T0 + 53 * DAY)
  assert.equal(statusOf(db, low).status, 'active', '0.6 tau 之前不该过期')

  expireByTau(db, T0 + 55 * DAY)
  assert.equal(statusOf(db, low).status, 'expired', '低分冷记忆应在 0.6 tau 后回收')
  assert.equal(statusOf(db, mid).status, 'active', '同年龄的中分记忆必须还在')
  assert.ok(statusOf(db, low).valid_to != null, '过期必须写 valid_to（表级 CHECK）')

  expireByTau(db, T0 + 118 * DAY)
  assert.equal(statusOf(db, mid).status, 'expired', '中分冷记忆应在 1.3 tau 后回收')
  assert.equal(statusOf(db, high).status, 'active', '同年龄的高分记忆必须还在')

  expireByTau(db, T0 + 181 * DAY)
  assert.equal(statusOf(db, high).status, 'expired', '高分冷记忆应在 2 tau 后回收')
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

// --- 2. 热记忆与钉住不受 1τ 影响，仍走 3τ ---
{
  const { db, dir } = freshDb()
  const hot = add(db, { group: 'hot', category: 'fact', hits: 5, score: 0.5 })  // ×1.3 → 351d
  const pin = add(db, { group: 'pin', category: 'user', pinned: 1 })

  expireByTau(db, T0 + 100 * DAY)
  assert.equal(statusOf(db, hot).status, 'active', '热记忆在 1τ 后必须保留')
  assert.equal(statusOf(db, pin).status, 'active', '钉住必须保留')

  // 热记忆走 3τ，再乘以分数倍率：默认 importance 0.5 → ×1.3 → 约 351 天
  expireByTau(db, T0 + 300 * DAY)
  assert.equal(statusOf(db, hot).status, 'active', '3τ×倍率之前必须保留')
  expireByTau(db, T0 + 352 * DAY)
  assert.equal(statusOf(db, hot).status, 'expired', '热记忆应在 3τ×分数倍率后过期')
  assert.equal(statusOf(db, pin).status, 'active', 'user 的 3τ 是 1095 天，仍应保留')
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

// --- 3. coldFactor=3 可精确复现旧行为（回归开关）---
{
  const { db, dir } = freshDb()
  const cold = add(db, { group: 'cold', category: 'fact' })
  expireByTau(db, T0 + 100 * DAY, { coldFactor: K.THREE_TAU })
  assert.equal(statusOf(db, cold).status, 'active', 'coldFactor=3 时冷记忆不应在 1τ 过期（复现旧行为）')
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

// --- 4. sweep 会把这套策略跑起来（不是只有单测在调）---
{
  const { db, dir } = freshDb()
  const cold = add(db, { group: 'cold', category: 'topic' })   // topic τ=14d
  const hot = add(db, { group: 'hot', category: 'topic', hits: 3 })
  const out = await sweep({ db, repo, now: T0 + 20 * DAY })
  assert.ok(out.expired >= 1, 'sweep 应回收过期的冷记忆')
  assert.equal(statusOf(db, cold).status, 'expired', 'topic 冷记忆 20 天后应过期')
  assert.equal(statusOf(db, hot).status, 'active', 'topic 热记忆 20 天仍在 3τ 内')
  db.close()
  fs.rmSync(dir, { recursive: true, force: true })
}

console.log('forgetting.test OK')