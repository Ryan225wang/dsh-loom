// 配置覆盖层：宿主值打底 + ~/.dsh/memory/config.json 覆盖。
// 存在的原因：bundle 安装的插件在 DSH 设置页拿不到宿主表单
// （设置页按 rowId 查命名空间，bundle 的 entryId 带 include: 前缀），
// 所以需要一个确定的、可测试的写入落点。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

import {
  OVERLAY_KEYS, overlayPath, readOverlay, writeOverlay, coerceValue, withOverlay,
} from '../lib/config-overlay.js'
import { DEFAULTS } from '../lib/config.js'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-cfg-'))

// --- 1. 缺文件/坏文件都 fail-open ---
{
  assert.deepEqual(readOverlay(dir), {}, '没有覆盖层时返回空对象')
  fs.writeFileSync(overlayPath(dir), '{ this is not json')
  assert.deepEqual(readOverlay(dir), {}, '坏 JSON 不能让插件起不来')
  fs.writeFileSync(overlayPath(dir), '["array"]')
  assert.deepEqual(readOverlay(dir), {}, '非对象也当空')
}

// --- 2. 写入/读回，且只保留已知键 ---
{
  writeOverlay(dir, { injectMaxItems: 5, bogusKey: 1 })
  const back = readOverlay(dir)
  assert.equal(back.injectMaxItems, 5)
  assert.equal('bogusKey' in back, false, '未知键不得被覆盖层带进来')
}

// --- 3. 类型校验 ---
{
  assert.equal(coerceValue('enabled', 'false', DEFAULTS), false)
  assert.equal(coerceValue('enabled', 'TRUE', DEFAULTS), true)
  assert.equal(coerceValue('injectMaxItems', '7', DEFAULTS), 7)
  assert.throws(() => coerceValue('injectMaxItems', 'abc', DEFAULTS), /需要数字/)
  // scope 已于 2026-12-05 删除：它暴露在配置里但没有任何代码读取
  // （见 design/SIMPLIFY-AUDIT.md），现在传它应当直接报「未知配置项」。
  assert.throws(() => coerceValue('scope', 'everywhere', DEFAULTS), /未知配置项/)
  assert.throws(() => coerceValue('embedBackend', 'gpu', DEFAULTS), /off\/cpu\/dml/)
  assert.throws(() => coerceValue('nope', 1, DEFAULTS), /未知配置项/)
  // 字符串字段不做白名单
  assert.equal(coerceValue('embedModelPath', '/x/y', DEFAULTS), '/x/y')
}

// --- 4. 合并顺序：宿主值被覆盖层盖住，未覆盖的保持宿主值 ---
{
  writeOverlay(dir, { injectMaxItems: 9, embedBackend: 'dml' })
  // gcMaxItems 同样已删除（没有接线），改用仍然存在的 sessionWriteCap 验证同一性质
  const { config, overlay } = withOverlay({ ...DEFAULTS, sessionWriteCap: 1234 }, dir)
  assert.equal(config.injectMaxItems, 9, '覆盖层优先')
  assert.equal(config.embedBackend, 'dml')
  assert.equal(config.sessionWriteCap, 1234, '未覆盖的键沿用宿主值')
  assert.deepEqual(Object.keys(overlay).sort(), ['embedBackend', 'injectMaxItems'])
}

// --- 5. 覆盖层的键必须与 schema 一一对应（防漂移）---
{
  const schemaKeys = Object.keys(DEFAULTS).sort()
  assert.deepEqual([...OVERLAY_KEYS].sort(), schemaKeys, 'OVERLAY_KEYS 必须与 DEFAULTS 的键集合一致')
}

try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
console.log('config-overlay.test OK')