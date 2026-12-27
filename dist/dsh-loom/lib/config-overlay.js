// 配置覆盖层：把用户改动落在 ~/.dsh/memory/config.json，而不是改宿主 patch。
//
// 为什么需要它：DSH 给 bundle 安装的插件设置页不会传 `form`
// （设置页按 rowId 查命名空间，而 bundle 的 entryId 带 `include:` 前缀），
// 所以设置面板只能读不能写。这条覆盖层让"改配置"有确定的落点，
// 也便于 `/memory config set` 命令与面板显示同一份有效值。
//
// 合并顺序：宿主 loader config < 覆盖层 < 环境变量（最后留给临时调试）。
import fs from 'node:fs'
import path from 'node:path'

export const OVERLAY_FILE = 'config.json'

/** 允许通过覆盖层修改的键（与 Config schema 一一对应）。 */
export const OVERLAY_KEYS = Object.freeze([
  'enabled', 'injectMaxItems', 'autoInject', 'injectMode', 'directInject',
  'embedBackend', 'embedModelPath', 'sessionWriteCap',
  'observeOnCompaction', 'observeProvider', 'observeModel', 'observeReasoningEffort',
  // 读时重判（v15）：这是本项目第五处"清单式白名单"，
  // config.js 加键时必须同步这里，否则覆盖层写得进去、插件读不到。
  'rejudge', 'rejudgeProvider', 'rejudgeModel', 'rejudgeMax',
])

export function overlayPath(memoryDir) {
  return path.join(memoryDir, OVERLAY_FILE)
}

/** 读覆盖层；文件缺失/损坏都返回空对象（fail-open，不能让配置坏了插件起不来）。 */
export function readOverlay(memoryDir) {
  try {
    const raw = fs.readFileSync(overlayPath(memoryDir), 'utf8')
    const json = JSON.parse(raw)
    if (!json || typeof json !== 'object' || Array.isArray(json)) return {}
    const out = {}
    for (const key of OVERLAY_KEYS) {
      if (Object.prototype.hasOwnProperty.call(json, key)) out[key] = json[key]
    }
    return out
  } catch {
    return {}
  }
}

export function writeOverlay(memoryDir, values) {
  fs.mkdirSync(memoryDir, { recursive: true })
  fs.writeFileSync(overlayPath(memoryDir), JSON.stringify(values, null, 2) + '\n')
  return values
}

/** 类型校验：只按 DEFAULTS 的运行时类型判定，避免把 "3" 写进数字字段。 */
export function coerceValue(key, raw, defaults) {
  if (!OVERLAY_KEYS.includes(key)) throw new Error(`未知配置项：${key}`)
  const sample = defaults[key]
  if (typeof sample === 'boolean') {
    if (typeof raw === 'boolean') return raw
    const s = String(raw).trim().toLowerCase()
    if (['true', '1', 'yes', 'on'].includes(s)) return true
    if (['false', '0', 'no', 'off'].includes(s)) return false
    throw new Error(`${key} 需要布尔值（true/false）`)
  }
  if (typeof sample === 'number') {
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`${key} 需要数字`)
    return n
  }
  if (key === 'observeReasoningEffort') {
    const s = String(raw).trim()
    if (!['', 'off', 'low', 'medium', 'high', 'xhigh'].includes(s)) throw new Error('observeReasoningEffort 只能是 off/low/medium/high/xhigh 或留空')
    return s
  }
  if (key === 'injectMode') {
    const s = String(raw).trim()
    if (!['auto', 'on_demand'].includes(s)) throw new Error('injectMode 只能是 auto/on_demand')
    return s
  }
  if (key === 'scope') {
    const s = String(raw).trim()
    if (!['both', 'global', 'project'].includes(s)) throw new Error('scope 只能是 both/global/project')
    return s
  }
  if (key === 'embedBackend') {
    const s = String(raw).trim()
    if (!['off', 'cpu', 'dml'].includes(s)) throw new Error('embedBackend 只能是 off/cpu/dml')
    return s
  }
  return String(raw)
}

/** 合并：宿主值打底，覆盖层覆盖。返回 {config, overlay}。 */
export function withOverlay(config, memoryDir) {
  const overlay = readOverlay(memoryDir)
  // enabled/rejudge 是 DSH 设置页可热更的 volatile 字段，以宿主的 live 配置为准；
  // 旧版 ~/.dsh/memory/config.json 里残留的 enabled=true 不能覆盖 GUI 的开关。
  // 其余字段仍按“覆盖层优先”兼容手工配置。
  const { enabled: _enabledFromFile, rejudge: _rejudgeFromFile, ...fileConfig } = overlay
  return { config: { ...config, ...fileConfig }, overlay }
}
