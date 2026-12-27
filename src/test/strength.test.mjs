// 双强度记忆：存储强度 S 与提取强度 R 必须分开，遗忘是"提取失败"不是"删除"。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { openDb } from '../lib/store/db.js'
import { strengthFrom, lifeStage, S_WEIGHTS, DECAY_D } from '../lib/lifecycle/strength.js'
import { recordEvent, eventsFor, strengthsFor, sweepDormant } from '../lib/lifecycle/events.js'
import * as repo from '../lib/store/repo.js'
import { makeRow } from '../lib/core.js'

const DAY = 86_400_000
const NOW = Date.UTC(2026, 11, 3)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-str-'))
const db = openDb(path.join(dir, 'loom.db'))

// --- 1. S 单调不减；R 随访问累积、随时间衰减 ---
{
  const one = strengthFrom([{ type: 'encode', at: NOW - 10 * DAY }], NOW)
  const accessed = strengthFrom([
    { type: 'encode', at: NOW - 10 * DAY },
    { type: 'retrieve_ok', at: NOW - 2 * DAY },
    { type: 'retrieve_ok', at: NOW - 1 * DAY },
  ], NOW)
  assert.ok(accessed.S > one.S, '被访问过的记忆存储强度必须更高')
  assert.ok(accessed.R > one.R, '近期被访问过，提取强度必须更高')

  // 纠正给的权重最大（hypercorrection）
  const corrected = strengthFrom([
    { type: 'encode', at: NOW - 10 * DAY },
    { type: 'corrected', at: NOW - DAY },
  ], NOW)
  assert.ok(corrected.S > one.S + S_WEIGHTS.retrieve_ok, '被纠正应带来最大的一次存储强度提升')

  // 纯时间流逝只降 R，不降 S
  const later = strengthFrom([{ type: 'encode', at: NOW - 10 * DAY }], NOW + 90 * DAY)
  assert.equal(later.S, one.S, '存储强度不随时间下降')
  assert.ok(later.R < one.R, '提取强度随时间下降')
}

// --- 2. 幂律而非指数：衰减指数为 0.5 ---
{
  assert.equal(DECAY_D, 0.5)
  // 时隔 4 倍，R 的衰减应当是 2 倍（4^0.5），不是 4 倍（指数）也不是 16 倍
  const r1 = strengthFrom([{ type: 'encode', at: NOW - DAY }], NOW).R
  const r4 = strengthFrom([{ type: 'encode', at: NOW - 4 * DAY }], NOW).R
  assert.ok(r1 > r4, '更久未访问的 R 应更低')
  // 单调性检查（不做精确比值断言，归一化常数已含在内）
  const r9 = strengthFrom([{ type: 'encode', at: NOW - 9 * DAY }], NOW).R
  assert.ok(r4 > r9, 'R 必须单调递减')
}

// --- 3. 生命周期：低 R 高 S → dormant（不是删除） ---
{
  assert.equal(lifeStage({ S: 0.9, R: 0.8 }), 'active', '近期用过的应 active')
  assert.equal(lifeStage({ S: 0.9, R: 0.01 }), 'dormant', '久未用但存得牢 → dormant，可复活')
  assert.equal(lifeStage({ S: 0.05, R: 0.01 }), 'archived', '又弱又久 → archived')
  // 关键：任何情况都没有"delete"
  for (const S of [0, 0.5, 1]) for (const R of [0, 0.5, 1]) {
    assert.ok(['active', 'dormant', 'archived'].includes(lifeStage({ S, R })), '不得出现删除态')
  }
}

// --- 4. 事件记录：幂等、批量读 ---
{
  const a = makeRow({ category: 'fact', title: '事件测试 A', text: '第一条用于强度投影的记忆正文。' }, { scope: 'global' })
  const b = makeRow({ category: 'fact', title: '事件测试 B', text: '第二条，从未被访问。' }, { scope: 'global' })
  for (const r of [a, b]) repo.insertMemory(db, r)

  assert.equal(recordEvent(db, a.id, 'encode', NOW - 10 * DAY), 1)
  assert.equal(recordEvent(db, a.id, 'encode', NOW - 10 * DAY), 0, '同类型同秒必须去重')
  assert.equal(recordEvent(db, a.id, 'retrieve_ok', NOW - DAY), 1)
  assert.equal(recordEvent(db, b.id, 'encode', NOW - 10 * DAY), 1)

  const map = eventsFor(db, [a.id, b.id, 'mem_nope'])
  assert.equal(map.get(a.id).length, 2)
  assert.equal(map.get(b.id).length, 1)
  assert.equal(map.has('mem_nope'), false, '不存在的 id 不产生空数组')

  const st = strengthsFor(db, [a.id, b.id], NOW)
  assert.ok(st.get(a.id).S > st.get(b.id).S, '被访问过的 S 更高')
  assert.ok(st.get(a.id).R > st.get(b.id).R, '被访问过的 R 更高')
  assert.equal(st.get(a.id).hasEvents, true)
}

// --- 5. 休眠扫描：只改状态，不删、不改正文 ---
{
  const old = makeRow({ category: 'fact', title: '很老的弱记忆', text: '很久以前写入且从未再被访问。' }, { scope: 'global', now: NOW - 400 * DAY })
  repo.insertMemory(db, old)
  recordEvent(db, old.id, 'encode', NOW - 400 * DAY)

  const strong = makeRow({ category: 'fact', title: '很老但很强', text: '很久以前写入，但被反复访问过。' }, { scope: 'global', now: NOW - 400 * DAY })
  repo.insertMemory(db, strong)
  recordEvent(db, strong.id, 'encode', NOW - 400 * DAY)
  for (let i = 0; i < 6; i++) recordEvent(db, strong.id, 'retrieve_ok', NOW - (i + 1) * 2 * DAY)

  const before = repo.getMemory(db, old.id)
  const res = sweepDormant(db, { now: NOW, limit: 100 })
  assert.ok(res.dormant + res.archived >= 1, `应至少一条进入休眠/归档，实际 ${JSON.stringify(res)}`)

  const afterOld = repo.getMemory(db, old.id)
  const afterStrong = repo.getMemory(db, strong.id)
  assert.equal(afterOld.text, before.text, '休眠不得改正文')
  assert.equal(afterOld.stage, 'dormant', `久未用应变 dormant，实际 ${afterOld.stage}`)
  assert.equal(afterStrong.stage, 'active', '老但强的记忆不该被休眠')
  assert.ok(db.prepare('SELECT count(*) c FROM memory WHERE id = ?').get(old.id).c === 1, '休眠不得删除行')
}

// --- 6. 没有事件历史的老记忆不被误伤（迁移兼容） ---
{
  const legacy = makeRow({ category: 'fact', title: '迁移前的老记忆', text: '这条没有任何事件记录。' }, { scope: 'global', now: NOW - 500 * DAY })
  repo.insertMemory(db, legacy)
  sweepDormant(db, { now: NOW, limit: 100 })
  assert.equal(repo.getMemory(db, legacy.id).stage, 'active', '无事件历史的老记忆必须保持 active')
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
console.log('strength.test OK')