import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openDb } from '../lib/store/db.js'
import { makeRow, looksLikePreference } from '../lib/core.js'
import * as repo from '../lib/store/repo.js'
import { detectSensitive, redactSensitive } from '../lib/governance/redact.js'

test('review-fix: updateMemory 真正更新 claim_type 且拒绝非法枚举', () => {
  const db = openDb(':memory:')
  try {
    const row = makeRow({ id: 'r1', kind: 'note', category: 'fact', title: 'claim', text: '事实文本', claim_type: 'fact' }, { scope: 'global', sourceKind: 'manual' })
    repo.insertMemory(db, row)
    repo.updateMemory(db, 'r1', { claim_type: 'belief' })
    assert.equal(repo.getMemory(db, 'r1').claim_type, 'belief')
    assert.throws(() => repo.updateMemory(db, 'r1', { claim_type: 'garbage' }))
  } finally { db.close() }
})

test('review-fix: observation 不再被“用户要求/希望”误标为常驻偏好；显式 directive 仍放行', () => {
  const obs = { kind: 'observation', category: 'fact', title: '用户要求清理第三方驱动', text: '用户要求清理第三方驱动。' }
  assert.equal(looksLikePreference(obs), false)
  assert.equal(looksLikePreference({ ...obs, directive: true }), true)
  assert.equal(looksLikePreference({ kind: 'note', category: 'fact', title: '以后都用中文回答', text: '以后都用中文回答。' }), true)
})

test('review-fix: 中文标签密码 / admin/<口令> 能被检测并打码；普通文字不误报', () => {
  for (const s of ['路由器管理密码：hunter2', '宽带 PPPoE 密码是 123456', '初始密码是：Abc12345', '管理密码为：hunter2', '路由器后台账号 `admin/admin`', '已抓取 192.168.5.1 admin/FakePass123! 的配置', "gs_initdb -w 'FakeDb12345' 初始化"]) {
    assert.ok(detectSensitive(s), `应命中：${s}`)
    assert.equal(detectSensitive(redactSensitive(s)), null, `打码后不应再命中：${s}`)
  }
  for (const s of ['密码长度至少 8 位，忘记密码可以用邮箱重置。', '忘记密码 email 找回可以解决。', '登录密码 minimum 8 位。', 'source.kind 应为 user/message', '文件在 /data/nextcloud-data/admin/files 下', '日志位于 user/profile-1 目录', '文件 user/message-2 是协议样例', '看 admin/dashboard-2 页面', '服务 root/nginx-1.0 已启动']) {
    assert.equal(detectSensitive(s), null, `不应误报：${s}`)
  }
})
