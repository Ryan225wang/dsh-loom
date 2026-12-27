// dsh-loom QA-LIVE ②：/memory 命令面在空库 / 缺参 / 非法参数 / 隔离区上的行为
//
//   node --experimental-sqlite test/qa-live-commands.test.mjs
//
// 覆盖的真实缺陷（每个断言都写清"为什么这算缺陷"）：
//   C1 /memory pin <已隔离的 id> 直接把内部异常 MEMORY_NOT_ACTIVE 抛给宿主
//   C2 /memory config reset：返回的"清空 N 项"数字永远是 0（先删再数）
//   C3 /memory config reset <不存在的键> 报告"已恢复…默认值"（什么都没做却说成功）
//   C4 /memory 概览自相矛盾：同一段输出里既说"记忆库为空"，又说"记忆 N 条"
//   C5 /memory export → /memory import 不是无损备份：archived 行导入必失败
//   C6 /memory archived 0 被当成"没传参数" → 回退 20 条
//
// 已探测、无缺陷（这些用例是绿的，防止以后退化）：
//   · 空库下 help / stats / doctor / export / archived / restore --all / capture 都有可读文本
//   · 缺参数（search / forget / pin / restore / import / config set）返回用法而不是抛错
//   · 未知子命令返回用法；未知配置项 set 会响亮失败；坏 JSON 行只计入 failed 并带行号

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-qa-live-cmd-'))
// 安全闸：DSH_HOME 必须是临时目录，绝不碰线上库 ~/.dsh/memory/loom.db
assert.ok(home.startsWith(os.tmpdir()), `QA 只允许临时目录，实际 ${home}`)
assert.notEqual(path.resolve(home), path.resolve(os.homedir(), '.dsh'), 'QA 不得使用线上 DSH_HOME')
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const repo = await import('../lib/store/repo.js')
const { openDb } = await import('../lib/store/db.js')


const tools = new Map()
const commands = new Map()
const hooks = new Map()
const disposers = []
apply(
  {
    logger: { info() {}, warn() {} },
    tools: { register: (d) => (tools.set(d.name, d), () => {}) },
    commands: { register: (d) => (commands.set(d.name, d), () => {}) },
    on: (e, f) => (hooks.set(e, f), () => {}),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    get: () => undefined,
  },
  {
    enabled: true, embedBackend: 'off', autoInject: false,
    observeProvider: '', observeModel: '',
  },
)

const db = openDb(path.join(home, 'memory', 'loom.db'))
const cmd = commands.get('memory').handler
const remember = tools.get('memory_remember').handler

/** 造一条被隔离（status=archived / stage=archived）的记忆。
 *  直接用 SQL 置状态，等价于 GC 的隔离写入，但不依赖 GC 的选行逻辑（那本身就是另一个缺陷，见 state 文件）。 */
async function makeArchived() {
  const victim = await remember({
    category: 'fact', title: `隔离候选-${Math.random().toString(16).slice(2, 8)}`,
    text: '隔离候选正文 缓存 设计', score: 0.9, importance: 0.05,
  })
  db.prepare("UPDATE memory SET status='archived', stage='archived', valid_to=? WHERE id=?")
    .run(Date.now(), victim.id)
  assert.equal(repo.getMemory(db, victim.id)?.status, 'archived', '准备阶段：受害行必须已被隔离')
  return victim
}

// ---------------------------------------------------------------------------
// C1：pin 一条已隔离的记忆
// ---------------------------------------------------------------------------

test('C1 /memory pin <archived> 必须返回可读文本，不能把内部异常抛给宿主', async () => {
  const victim = await makeArchived()
  let outcome
  try {
    outcome = await cmd(`pin ${victim.id}`)
  } catch (err) {
    outcome = { threw: true, code: err?.code, message: err?.message }
  }
  console.log('    pin 结果:', outcome)
  // 为什么算缺陷：/memory 的契约是"输出一律纯文本，未知子命令返回用法而不是抛错"
  // （lib/surface/commands.js 文件头）。pin 却把 repo.updateMemory 的 MEMORY_NOT_ACTIVE
  // 原样抛到宿主，用户看到的是内部错误码而不是"这条在隔离区，先 restore"。
  // 同类路径 memory_update 工具已经改成了结构化返回（tools.js:232-239），命令面漏了。
  assert.equal(
    typeof outcome,
    'string',
    `pin 已隔离记忆应返回提示文本，实际抛出 ${outcome?.code ?? ''}: ${String(outcome?.message ?? '').slice(0, 80)}`,
  )
  assert.match(String(outcome), /隔离|恢复|restore|不可|删除/, '提示里必须说明"这条已隔离、不能直接钉"，而不是内部错误码')
})

// ---------------------------------------------------------------------------
// C2 / C3：config reset 的返回值与文案
// ---------------------------------------------------------------------------

test('C2 /memory config reset（不带键）必须如实报告清掉了多少项', async () => {
  await cmd('config set injectMaxItems=7')
  await cmd('config set rejudgeMax=9')
  const out = await cmd('config reset')
  console.log('    reset 输出:', out)
  const n = Number((String(out).match(/(\d+)\s*项/) ?? [])[1])
  // 为什么算缺陷：index.js 的 config.reset 先 delete，再返回 Object.keys(current).length，
  // 所以"清空全部"时数字必然为 0（全删光了），用户会以为什么都没清。
  assert.equal(n, 2, `实际覆盖层有 2 项，reset 后应报告 2 项，实际报告 ${n} 项`)
})

test('C3 /memory config reset <不存在的键> 不得谎报成功', async () => {
  const out = await cmd('config reset notAKnob')
  console.log('    reset 未知键输出:', out)
  // 为什么算缺陷：set 路径有 coerceValue 校验（未知键响亮失败），reset 路径没有；
  // 删除一个不存在的键返回 {ok:true, removed:0}，命令层把 ok 直接翻成"已恢复默认值"。
  assert.match(String(out), /未知|不存在|没有/, `未知配置项应报错，实际输出「${out}」`)
})

// ---------------------------------------------------------------------------
// C4：概览的统计口径与列表口径不一致
// ---------------------------------------------------------------------------

test('C4 /memory 概览不得同时说"记忆库为空"和"记忆 N 条"', async () => {
  // 先把当前所有 active 行软删掉（软删后列表为空，但行还在库里）
  for (const row of db.prepare("SELECT id FROM memory WHERE status='active'").all()) {
    await tools.get('memory_forget').handler({ id: row.id })
  }
  const out = String(await cmd(''))
  console.log('    概览输出:', JSON.stringify(out))
  // 为什么算缺陷：overview 用 listRecent（只查 active）判断"空"，却用 countMemories（不筛 status）
  // 报"记忆 N 条"。两者放在同一条消息里，用户无法判断到底有没有记忆；
  // GC/软删之后这个矛盾长期存在（deleted / archived 都算进 count）。
  const saysEmpty = /记忆库为空/.test(out)
  const total = Number((out.match(/记忆\s+(\d+)\s*条/) ?? [])[1])
  assert.ok(
    !(saysEmpty && total > 0),
    `同一条输出里出现「记忆库为空」与「记忆 ${total} 条」：空态判定（active）与计数口径（全部 status）不一致`,
  )
})

// ---------------------------------------------------------------------------
// C5：export → import 不是无损备份（archived 行被拒）
// ---------------------------------------------------------------------------

test('C5 /memory export 导出的 archived 行必须能被 /memory import 原样导入', async () => {
  const archivedCount = Number(db.prepare("select count(*) n from memory where status='archived'").get().n)
  assert.ok(archivedCount > 0, '准备阶段：库里应有 archived 行（C1 已造）')
  const exported = String(await cmd('export'))
  const lines = exported.split('\n').filter(Boolean)
  const exportedArchived = lines.filter((l) => JSON.parse(l).status === 'archived').length
  assert.ok(exportedArchived > 0, '准备阶段：export 应包含 archived 行')

  const out = await cmd(`import ${exported}`)
  console.log('    import 输出:', out)
  // 为什么算缺陷：export 的注释写明"全库导出"，import 是官方恢复路径；
  // 但 core.STATUSES 没有 'archived'（core.js:288），prepareImportRow 在 port.js:196
  // 直接抛 `invalid status: archived`。结果：备份里最需要恢复的隔离区数据，
  // 恰好是唯一导入不回去的那一类。
  const failed = Number((out.match(/失败\s+(\d+)\s*条/) ?? [])[1] ?? 0)
  assert.equal(failed, 0, `同库回导应 0 失败，实际失败 ${failed} 条：${out.split('\n')[1] ?? ''}`)
})

// ---------------------------------------------------------------------------
// C6：archived 的 limit 参数
// ---------------------------------------------------------------------------

test('C6 /memory archived 0 应按"最多 1 条"处理，而不是回退成默认 20', async () => {
  // 多造两条隔离行，保证 limit 差异可观察
  await makeArchived()
  const total = Number(db.prepare("select count(*) n from memory where status='archived'").get().n)
  assert.ok(total >= 2, `准备阶段：隔离区应有 ≥2 条，实际 ${total}`)
  const out = String(await cmd('archived 0'))
  const shown = Number((out.match(/隔离区\s+(\d+)\s*条/) ?? [])[1] ?? 0)
  console.log(`    隔离区 ${total} 条，archived 0 显示了 ${shown} 条`)
  // 为什么算缺陷：`Number(arg) || 20` 把合法的 0 当成了"没传"，于是 0 变成 20。
  // 边界参数应按 0 夹到最小值 1，而不是悄悄返回 20 条。
  assert.equal(shown, 1, `archived 0 应最多显示 1 条，实际显示 ${shown} 条`)
})

// ---------------------------------------------------------------------------
// 已探测、无缺陷：空库 / 缺参 / 非法参数的正常路径
// ---------------------------------------------------------------------------

test('D1 空库与缺参数：每个子命令都返回非空文本，且不抛错', async () => {
  const cases = [
    ['', /记忆库为空|最近/],
    ['help', /用法/],
    ['?', /用法/],
    ['stats', /统计/],
    ['doctor', /向量后端/],
    ['export', /记忆库为空|^\d|\{/],
    ['archived', /隔离区/],
    ['restore', /用法/],
    ['restore --all', /隔离区|已恢复/],
    ['restore 不存在', /未找到/],
    ['capture', /未配置抽取模型|捕获不可用|跳过/],
    ['search', /用法/],
    ['forget', /用法/],
    ['pin', /用法/],
    ['import', /用法/],
    ['config', /有效配置/],
    ['config set', /用法/],
    ['config set bogusKey=1', /设置失败|未知/],
    ['import {bad json}', /失败 1 条|JSON 解析失败/],
    ['未知子命令xyz', /未知子命令/],
  ]
  for (const [line, re] of cases) {
    const out = await cmd(line)
    assert.equal(typeof out, 'string', `/memory ${line} 必须返回文本，实际 ${typeof out}`)
    assert.match(out, re, `/memory ${line} 的输出不符合预期：${JSON.stringify(String(out).slice(0, 120))}`)
  }
  // 空库时 forget 未知 id 必须是"未找到"，而不是成功
  assert.match(await cmd('forget nope'), /未找到/)
  assert.match(await cmd('pin nope'), /未找到/)
})

test('D2 已探测、无缺陷：隔离区的 restore 会把 status/stage/valid_to 全部复位', async () => {
  const victim = await makeArchived()
  const restored = await cmd(`restore ${victim.id}`)
  assert.match(restored, /已恢复/)
  const row = repo.getMemory(db, victim.id)
  assert.equal(row.status, 'active', 'restore 后 status 必须回到 active')
  assert.equal(row.stage, 'active', 'restore 后 stage 必须回到 active（否则仍不可检索）')
  assert.equal(row.valid_to, null, 'restore 后 valid_to 必须清空（active 的 CHECK 要求）')
})

// 注意：不要在文件末尾调用 disposers —— node:test 的用例在模块求值**之后**才跑，
// 提前 close db 会让所有用例报 "database is not open"。