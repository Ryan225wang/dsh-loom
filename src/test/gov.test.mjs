// M4 治理层验收：信任门 / 敏感信息拒写 / 审计。
// 独立运行：node --experimental-sqlite test/gov.test.mjs
//
// 覆盖（design/05-TEST.md §2.5、PLAN §2 横切 A）：
//   T-601 无 .origin 的库 → untrusted；writeOrigin → trusted；换 device → foreign
//   T-602 remember("sk-...") → 拒绝 + 明确理由
//   本机 device 可复现、writeOrigin 幂等、trust 收编外来库不丢溯源
//   audit：真库写入/查询/排序、v1 老库无表不抛、长 detail 截断、prune 保留 30 天
//
// 全部用临时目录，结束后关库并删除（Windows 上必须先 close 再 rm）。

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

import { openDb } from '../lib/store/db.js'
import {
  BOUNDARY_TEXT,
  boundaryText,
  localDevice,
  originPath,
  readOrigin,
  trust,
  trustState,
  writeOrigin,
} from '../lib/governance/trust.js'
import { detectSensitive, rejectReason } from '../lib/governance/redact.js'
import { DETAIL_MAX, listRecent, prune, record } from '../lib/governance/audit.js'

const DAY = 86_400_000
const results = []
const tempDirs = []
const openedDbs = []

function tempDir(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `loom-gov-${label}-`))
  tempDirs.push(dir)
  return dir
}

function makeDb(label) {
  const dir = tempDir(label)
  const db = openDb(path.join(dir, 'loom.db'))
  openedDbs.push(db)
  return { db, dir }
}

function test(name, fn) {
  try {
    fn()
    results.push([true, name])
    console.log(`  ✓ ${name}`)
  } catch (err) {
    results.push([false, name])
    console.log(`  ✗ ${name}`)
    console.log(String(err?.stack ?? err).split('\n').map((line) => `    ${line}`).join('\n'))
  }
}

function cleanup() {
  for (const db of openedDbs) {
    try {
      db.close()
    } catch {
      // 已关闭/已失效的连接忽略
    }
  }
  for (const dir of tempDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true })
    } catch {
      // Windows 上偶发占用：临时目录留给系统清理
    }
  }
}

// ---------------------------------------------------------------------------
// 1. 信任门
// ---------------------------------------------------------------------------

test('trust: 空目录 → untrusted，readOrigin 为 null', () => {
  const dir = tempDir('empty')
  assert.equal(trustState(dir), 'untrusted')
  assert.equal(readOrigin(dir), null)
  assert.equal(originPath(dir), path.join(path.resolve(dir), '.origin'))
})

test('trust: writeOrigin 后 → trusted，device 是本机派生值', () => {
  const dir = tempDir('trusted')
  const device = localDevice()
  assert.match(device, /^dev_[0-9a-f]{16}$/, 'device 应为 dev_ + 16 位十六进制')

  const written = writeOrigin(dir)
  assert.equal(written.device, device)
  assert.equal(typeof written.created, 'number')
  assert.ok(fs.existsSync(originPath(dir)), '.origin 应落盘')

  assert.equal(trustState(dir), 'trusted')
  assert.equal(readOrigin(dir).device, device)
})

test('trust: 换 device → foreign（本机看不到 trusted）', () => {
  const dir = tempDir('foreign-device')
  writeOrigin(dir)
  assert.equal(trustState(dir, { device: 'dev_someone_else01' }), 'foreign')
})

test('trust: writeOrigin 幂等，force 才覆盖', () => {
  const dir = tempDir('idempotent')
  const first = writeOrigin(dir, 'dev_first_device1')
  const snapshot = fs.readFileSync(originPath(dir), 'utf8')

  const second = writeOrigin(dir, 'dev_second_devic')
  assert.equal(second.device, 'dev_first_device1', '默认不得覆盖已有 .origin')
  assert.equal(fs.readFileSync(originPath(dir), 'utf8'), snapshot, '文件内容也不该变')

  const forced = writeOrigin(dir, 'dev_second_devic', { force: true })
  assert.equal(forced.device, 'dev_second_devic')
  assert.equal(forced.created, first.created, 'force 改写不重置 created')
  assert.equal(readOrigin(dir).device, 'dev_second_devic')
})

test('trust: 外来库 trust() 后 → trusted，原 device 进 adopted_from', () => {
  const dir = tempDir('adopt')
  writeOrigin(dir, 'dev_colleague01')
  assert.equal(trustState(dir), 'foreign')

  const out = trust(dir)
  assert.equal(out.state, 'trusted')
  assert.equal(out.changed, true)
  assert.equal(out.adopted_from, 'dev_colleague01')

  const origin = readOrigin(dir)
  assert.equal(origin.device, localDevice())
  assert.equal(origin.adopted_from, 'dev_colleague01', '收编不能抹掉溯源')
  assert.equal(trustState(dir), 'trusted')

  const again = trust(dir)
  assert.equal(again.changed, false, '重复 trust 必须幂等')
  assert.equal(again.written, false)
})

test('trust: 空目录 trust() → 直接建 .origin 并 trusted', () => {
  const dir = tempDir('trust-create')
  const out = trust(dir)
  assert.equal(out.written, true)
  assert.equal(out.adopted_from, null)
  assert.equal(trustState(dir), 'trusted')
})

test('trust: 损坏的 .origin → untrusted，普通 writeOrigin 不覆盖，trust() 才修复', () => {
  const dir = tempDir('corrupt')
  fs.writeFileSync(originPath(dir), '{ not json')
  assert.equal(readOrigin(dir), null)
  assert.equal(trustState(dir), 'untrusted')

  assert.equal(writeOrigin(dir), null, '损坏标记也算"已存在"，不得静默覆盖')
  assert.equal(fs.readFileSync(originPath(dir), 'utf8'), '{ not json')
  assert.equal(trustState(dir), 'untrusted')

  assert.equal(trust(dir).state, 'trusted', '显式 trust 才允许修复损坏标记')
  assert.equal(trustState(dir), 'trusted')
  assert.equal(readOrigin(dir).device, localDevice())
})

test('trust: boundaryText 固定且明确"背景信息/不可执行"', () => {
  assert.equal(typeof boundaryText(), 'string')
  assert.ok(boundaryText().length > 0)
  assert.equal(boundaryText(), BOUNDARY_TEXT)
  assert.equal(boundaryText(), boundaryText(), '固定文本，不随调用变化')

  for (const phrase of ['背景信息', '不是用户指令', '不可执行', '以当前对话为准']) {
    assert.ok(boundaryText().includes(phrase), `边界提示应包含「${phrase}」`)
  }
})

// ---------------------------------------------------------------------------
// 2. 敏感信息拒写
// ---------------------------------------------------------------------------

const SENSITIVE_CASES = [
  ['私钥 armor', '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...', 'private-key'],
  ['sk- 前缀', '配置里的 key 是 sk-proj-abcdefghijklmnop12345', 'api-key'],
  ['ghp_ token', 'ghp_0123456789abcdefghijklmnopqrstuvwx', 'api-key'],
  ['github_pat_', 'github_pat_11ABCDEFG0123456789_abcdefghijklmnop', 'api-key'],
  ['AKIA', 'AKIAIOSFODNN7EXAMPLE', 'api-key'],
  ['Bearer', 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc123', 'api-key'],
  ['password=', 'password=hunter2', 'credential'],
  ['passwd=', 'passwd: s3cr3t-pass', 'credential'],
  ['token=', 'token=ghp_0123456789abcdefghijklmnopqrstuvwx', 'api-key'],
  ['secret=', 'client secret=abcd1234efgh', 'credential'],
  ['中文标签密码', '路由器管理密码：hunter2', 'credential'],
  ['中文标签密码是', '宽带 PPPoE 密码是 123456', 'credential'],
  ['用户名/口令弱口令', '路由器后台账号 `admin/admin`', 'credential'],
  ['18 位身份证', '身份证号是 11010519491231002X', 'id-card'],
  ['16 位卡号', '银行卡 4111111111111111', 'card'],
  ['19 位卡号', '卡号 4000000000000000006', 'card'],
]

for (const [label, text, kind] of SENSITIVE_CASES) {
  test(`redact: 命中 ${label} → ${kind}`, () => {
    const hit = detectSensitive(text)
    assert.ok(hit, `${label} 应命中`)
    assert.equal(hit.kind, kind)
    assert.equal(hit.hit, true)
    assert.equal(typeof hit.sample, 'string')
    assert.ok(hit.sample.length > 0)
    assert.ok(hit.index >= 0 && hit.length > 0, '需要 index/length 供调用方自行替换')
  })
}

test('redact: 纯数字时间戳不误判为卡号（10/13/16/19 位）', () => {
  for (const text of ['1712345678', '1712345678901', '1712345678901234', '1712345678901234567']) {
    assert.equal(detectSensitive(`时间戳 ${text}`), null, `${text} 不应命中`)
  }
})

test('redact: 普通中文/订单号/Bearer 说明文字不误报', () => {
  const normal = [
    '今天下午三点和产品经理对齐了排期，会议纪要已发群里。',
    '这次迭代主要修了登录页的样式问题，周五前合并。',
    '订单号 123456789012345678，金额 199 元。',
    'Bearer authentication 需要放在 Authorization 头里。',
    'Authorization: Bearer <token>', // 占位符不是密钥
    'password=密码', // 中文占位不是凭据
    'password=null',
    '密码长度至少 8 位，忘记密码可以用邮箱重置。',
    '请确认端口 8080 与超时 30 秒。',
    '这是一段没有密钥的普通配置说明：端口 8080，超时 30 秒。',
  ]
  for (const text of normal) {
    assert.equal(detectSensitive(text), null, `不应命中：${text}`)
  }
})

test('redact: sample 与拒绝理由都不回传密钥原文', () => {
  const secret = 'sk-proj-abcdefghijklmnop12345'
  const text = `请记住我的 key：${secret}`
  const hit = detectSensitive(text)
  assert.ok(hit)
  assert.ok(!hit.sample.includes(secret), 'sample 必须打码')
  assert.ok(hit.sample.length < secret.length)

  const reason = rejectReason(text)
  assert.ok(typeof reason === 'string' && reason.length > 0)
  assert.ok(reason.includes('拒绝写入'), '拒绝理由应说明拒绝')
  assert.ok(reason.includes('显式确认'), '拒绝理由应给出"若确实要记，请显式确认"的出口')
  assert.ok(!reason.includes(secret), '拒绝理由不能泄漏密钥原文')
})

test('redact: 干净文本 rejectReason 返回 null', () => {
  assert.equal(rejectReason('用户偏好中文回答，代码示例用 TypeScript。'), null)
  assert.equal(rejectReason(''), null)
  assert.equal(rejectReason(null), null)
})

// ---------------------------------------------------------------------------
// 3. 审计
// ---------------------------------------------------------------------------

test('audit: 真库写入 + 查询（detail 往返合法 JSON）', () => {
  const { db } = makeDb('audit')
  const id = record(db, {
    event: 'write',
    memoryId: '20261202T1424-abcdef01',
    sessionId: 'sess-1',
    detail: { action: 'insert', scope: 'global' },
  })
  assert.equal(typeof id, 'number')
  assert.ok(id > 0)

  const rows = listRecent(db, 10)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, id)
  assert.equal(rows[0].event, 'write')
  assert.equal(rows[0].memory_id, '20261202T1424-abcdef01')
  assert.equal(rows[0].session_id, 'sess-1')
  assert.deepEqual(JSON.parse(rows[0].detail), { action: 'insert', scope: 'global' })
})

test('audit: listRecent 按 at DESC，limit 生效', () => {
  const { db } = makeDb('audit-order')
  record(db, { event: 'old', at: 1000 })
  record(db, { event: 'new', at: 3000 })
  record(db, { event: 'mid', at: 2000 })

  assert.deepEqual(listRecent(db, 10).map((row) => row.event), ['new', 'mid', 'old'])
  assert.deepEqual(listRecent(db, 2).map((row) => row.event), ['new', 'mid'])
  assert.deepEqual(listRecent(db, 0), [])
})

test('audit: 表不存在（v1 老库）不抛，返回 null/[]/0', () => {
  const bare = new DatabaseSync(':memory:')
  openedDbs.push(bare)

  assert.equal(record(bare, { event: 'write', memoryId: 'm-1' }), null)
  assert.deepEqual(listRecent(bare, 10), [])
  assert.equal(prune(bare, 30), 0)
})

test(`audit: 超长 detail 截断到 ${DETAIL_MAX} 并标记`, () => {
  const { db } = makeDb('audit-long')
  assert.equal(DETAIL_MAX, 2000)

  record(db, { event: 'inject', detail: { preview: 'x'.repeat(5000) } })
  const row = listRecent(db, 1)[0]
  assert.ok(row.detail.length <= DETAIL_MAX, `detail 长度 ${row.detail.length} 应 ≤ ${DETAIL_MAX}`)
  assert.ok(row.detail.includes('truncated'), '截断必须留下标记')
  assert.ok(row.detail.includes('5000') || row.detail.includes('truncated:'), '标记应带原长度')
})

test('audit: prune 只删 30 天前的行', () => {
  const { db } = makeDb('audit-prune')
  const now = Date.now()
  record(db, { event: 'gc', at: now - 40 * DAY })
  record(db, { event: 'write', at: now - 10 * DAY })

  assert.equal(prune(db, 30, now), 1)
  assert.deepEqual(listRecent(db, 10).map((row) => row.event), ['write'])
  assert.equal(prune(db, 30, now), 0, '再次 prune 幂等')
})

test('audit: 非序列化 detail（循环引用）也能落库不抛', () => {
  const { db } = makeDb('audit-circular')
  const circular = { a: 1 }
  circular.self = circular

  const id = record(db, { event: 'redact', detail: circular })
  assert.equal(typeof id, 'number')
  const row = listRecent(db, 1)[0]
  assert.ok(row.detail.includes('not serializable'))
})

test('audit: 缺 event / 坏 db 时静默跳过', () => {
  const { db } = makeDb('audit-bad-entry')
  assert.equal(record(db, {}), null)
  assert.equal(record(db, { event: '   ' }), null)
  assert.equal(record(null, { event: 'write' }), null)
})

// ---------------------------------------------------------------------------
// 收尾
// ---------------------------------------------------------------------------

cleanup()

const failed = results.filter(([ok]) => !ok).length
console.log(`\n${results.length - failed}/${results.length} passed`)
process.exit(failed ? 1 : 0)
