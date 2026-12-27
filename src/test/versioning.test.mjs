// 非破坏性版本：旧的记忆不该被覆盖，只该"失效但仍可查"。
//
// 为什么：Mem0 2026 把 UPDATE/DELETE 改成 ADD-only，原因是
// "overwrites erased key information / deletes removed information that would be relevant later"。
// 我们此前的 0.95 原地更新 + 0.88 语义归并属于同一类风险：
// "端口 8080" 被 "端口 3000" 覆盖后，历史版本再也查不回来。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { writeMemory } from '../lib/lifecycle/write.js'
import { detectContradiction } from '../lib/lifecycle/polarity.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-ver-'))
const db = openDb(path.join(dir, 'loom.db'))
const T1 = Date.UTC(2026, 11, 1)
const T2 = Date.UTC(2026, 11, 3)

/** probe 返回指定候选（模拟"找到一条相似记忆"）。 */
const probeFor = (cands) => async () => cands

function deps(at, probe) {
  return { db, repo, now: () => at, scope: 'global', sessionId: null, probe }
}

// --- 1. 数字冲突 → 写新行、旧行失效，正文不被改写 ---
{
  const v1 = await writeMemory(deps(T1, async () => []), {
    category: 'fact',
    title: '网关默认端口',
    text: '网关默认端口是 8080，改配置文件即可。',
    score: 0.9,
  })
  const before = repo.getMemory(db, v1.id)
  assert.ok(before, '第一条必须写入')

  // 0.5 = embedding 关掉时 probe 给的占位 similarity；冲突检测靠 textJaccard / 同标题信号。
  const probe = probeFor([{
    id: v1.id, similarity: 0.5, category: 'fact', kind: 'note',
    title: '网关默认端口', text: '网关默认端口是 8080，改配置文件即可。',
  }])
  const v2 = await writeMemory(deps(T2, probe), {
    category: 'fact',
    title: '网关默认端口',
    text: '网关默认端口是 3000，注意别写错。',
    score: 0.9,
  })

  assert.notEqual(v2.id, v1.id, '冲突必须写新行，不能原地更新')
  assert.equal(v2.action, 'supersede', `冲突应走 supersede，实际 ${v2.action}`)

  const oldRow = repo.getMemory(db, v1.id)
  const newRow = repo.getMemory(db, v2.id)
  // 旧行：正文一个字都没变，只是失效
  assert.equal(oldRow.text, before.text, '旧记忆的正文绝不能被改写')
  assert.equal(oldRow.status, 'superseded', '旧行状态应为 superseded')
  assert.ok(Number(oldRow.valid_to) > 0, '旧行必须写 valid_to')
  assert.equal(oldRow.superseded_by, v2.id, '旧行必须指向后继者')
  // 新行：有效
  assert.equal(newRow.status, 'active')
  assert.equal(newRow.valid_to, null, '新行不得有 valid_to')
}

// --- 2. 版本链可回溯 ---
{
  const chain = db.prepare(
    `SELECT id, valid_from, valid_to, superseded_by FROM memory
      WHERE title = '网关默认端口' ORDER BY created_at`,
  ).all()
  assert.equal(chain.length, 2, '两个版本都必须留在库里')
  assert.ok(chain[0].superseded_by === chain[1].id, '版本链必须连起来')
  assert.ok(Number(chain[0].valid_to) <= Number(chain[1].valid_from) + 1000, '旧版失效不晚于新版生效')
}

// --- 3. polarity 极性相反同样走非破坏路径 ---
{
  const a = await writeMemory(deps(T1, async () => []), {
    category: 'lesson',
    title: '部署前是否跑 migrate',
    text: '部署前必须跑 migrate，否则会拒启。',
    score: 0.9,
  })
  const probe = probeFor([{ id: a.id, similarity: 0.72, category: 'lesson', kind: 'note' }])
  const b = await writeMemory(deps(T2, probe), {
    category: 'lesson',
    title: '部署前是否跑 migrate',
    text: '部署前不要跑 migrate，容器会自动迁移。',
    score: 0.9,
  })
  assert.notEqual(b.id, a.id, '极性冲突也必须写新行')
  const oldRow = repo.getMemory(db, a.id)
  assert.ok(String(oldRow.text).includes('必须跑'), '旧版本的措辞必须保留')
  assert.equal(oldRow.status, 'superseded')
}

// --- 4. 高相似但不是冲突：不再语义归并，改为建 related 边 ---
{
  const a = await writeMemory(deps(T1, async () => []), {
    category: 'fact',
    title: '装依赖的方式',
    text: '用 npm install --omit=dev 装依赖，避免裁剪原生包。',
    score: 0.9,
  })
  const probe = probeFor([{ id: a.id, similarity: 0.9, category: 'fact', kind: 'note' }])
  const b = await writeMemory(deps(T2, probe), {
    category: 'fact',
    title: '装依赖的另一种方式',
    text: '也可以用 pnpm install --prod，解析结果一致。',
    score: 0.9,
  })
  assert.notEqual(b.id, a.id, '0.88~0.95 之间不再归并，必须保留两条')
  const rel = db.prepare("SELECT count(*) c FROM edge WHERE relation = 'related'").get().c
  assert.ok(Number(rel) >= 1, '应建 related 边而不是合并正文')
  const oldRow = repo.getMemory(db, a.id)
  assert.equal(oldRow.status, 'active', '仅相关、不冲突的记忆不该被失效')
}

// --- 5. 真·近重复（≥0.95 且无冲突）仍然归并，避免库爆炸 ---
{
  const a = await writeMemory(deps(T1, async () => []), {
    category: 'user',
    title: '偏好：窗口座位',
    text: '用户坐飞机偏好靠窗座位。',
    score: 0.9,
  })
  // probe 行必须带 title：真实 probe 取的是 repo.getMemory 的完整行，
  // 而"是否同一条"现在要看 category+title（见 write.js classify 的注释）。
  const probe = probeFor([{ id: a.id, similarity: 0.97, category: 'user', kind: 'note', title: '偏好：窗口座位' }])
  const b = await writeMemory(deps(T2, probe), {
    category: 'user',
    title: '偏好：窗口座位',
    text: '用户坐飞机偏好靠窗座位（靠窗能看到云）。',
    score: 0.9,
  })
  // ★ 期望已按标定修正（2026-12-05）：同标题但正文有实质补充（Jaccard 0.625）
  //   不再归并，而是 supersede——旧版本留 valid_to，"以前是什么"仍可查。
  //   归并只保留给字面几乎一致（≥0.90）的真重复。
  assert.equal(b.action, 'supersede', `同标题补充内容应 supersede，实际 ${b.action}`)
  // supersede 语义：旧行**正文一个字都不改**（历史可查），只标 status/valid_to。
  const oldRow = repo.getMemory(db, a.id)
  assert.equal(String(oldRow.text), '用户坐飞机偏好靠窗座位。', '旧版本正文必须原样保留')
  assert.equal(oldRow.status, 'superseded', '旧版本应被标记为 superseded')
  assert.ok(oldRow.valid_to, 'superseded 必须写 valid_to，否则"以前是 X"没法判断时间范围')
  // 新行才带补充信息
  const newRow = repo.getMemory(db, b.id)
  assert.ok(String(newRow.text).includes('云'), '新版本承载补充信息')
  assert.equal(newRow.status, 'active')
}

// --- 6. contradicts 边被写入 ---
{
  const cnt = db.prepare("SELECT count(*) c FROM edge WHERE relation IN ('supersedes','contradicts')").get().c
  assert.ok(Number(cnt) >= 1, '冲突必须留下一条可追溯的边')
}

db.close()
try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
console.log('versioning.test OK')
