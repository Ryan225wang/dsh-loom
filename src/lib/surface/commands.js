// dsh-loom 命令面：`/memory`（SRS FR-23，六子命令）。
// 无参=最近 10 条 + 统计；search / forget / pin / stats / export。
// 输出一律纯文本（终端直接可读），未知子命令返回用法而不是抛错。
// 能力同样全部由注入的 deps 提供：{ list, stats, search, forget, read, update, export }

import { K } from '../core.js'

// FR-23 规定"无参 = 最近 10 条"；K 里没有该常量，故在此声明。
const RECENT_LIMIT = 10
const SNIPPET_MAX = 100
const TITLE_MAX = 70

const USAGE = [
  '用法：',
  '  /memory                 最近 10 条记忆 + 统计',
  '  /memory search <关键词> 检索记忆',
  '  /memory forget <id>     删除一条记忆',
  '  /memory pin <id>        钉住 / 取消钉住（L1 常驻层）',
  '  /memory stats           统计信息',
  '  /memory export          导出全部记忆（JSONL）',
  '  /memory import <jsonl>  从 JSONL 导入（幂等，按 hash 去重）',
  '  /memory capture         立刻把上次捕获到现在的对话抽成记忆',
  '  /memory trust           信任当前记忆库（仅来源未确认时需要）',
].join('\n')

// 必需能力：index.js 一定会提供。`export` 不在此列——它是可选能力，
// 缺失时只让 /memory export 提示不可用，而不是让整条命令注册失败（NFR-05 fail-open）。
const REQUIRED_DEPS = ['list', 'stats', 'search', 'forget', 'read', 'update']

function assertDeps(deps) {
  if (!deps || typeof deps !== 'object') throw new Error('createCommands: deps required')
  for (const name of REQUIRED_DEPS) {
    if (typeof deps[name] !== 'function') {
      throw new Error(`createCommands: deps.${name} must be a function`)
    }
  }
}

function clip(text, max = SNIPPET_MAX) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function formatDate(ts) {
  const n = Number(ts)
  if (!Number.isFinite(n)) return '----------'
  const d = new Date(n)
  if (Number.isNaN(d.getTime())) return '----------'
  const p = (v) => String(v).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

function formatNumber(value) {
  return Number.isFinite(Number(value)) ? String(Number(value)) : '—'
}

function formatSize(mb) {
  const n = Number(mb)
  if (!Number.isFinite(n)) return '— MB'
  return `${n.toFixed(n < 10 ? 1 : 0)} MB`
}

function formatScore(score) {
  const n = Number(score)
  return Number.isFinite(n) ? n.toFixed(2) : '—'
}

function formatStats(stats) {
  const s = stats ?? {}
  return (
    `统计：记忆 ${formatNumber(s.count)} 条 · ${formatSize(s.sizeMB)} · ` +
    `命中 ${formatNumber(s.hits)} 次 · 注入 ${formatNumber(s.injectedTokens)} token`
  )
}

function formatRow(row, index) {
  const marks = []
  if (row.pinned) marks.push('钉')
  if (row.kind === 'digest') marks.push('摘要')
  if (row.status && row.status !== 'active') marks.push(row.status)
  const tag = marks.length ? `·${marks.join('·')}` : ''
  const category = row.category ?? row.kind ?? '—'
  return (
    `${String(index).padStart(2)}. [${category}${tag}] ${formatDate(row.updated_at)} ` +
    `${clip(row.title, TITLE_MAX)} （${row.id}）`
  )
}

async function overview(deps) {
  const [rows, stats] = await Promise.all([
    deps.list({ limit: RECENT_LIMIT }),
    deps.stats(),
  ])
  const list = Array.isArray(rows) ? rows : []
  if (!list.length) return `记忆库为空。\n${formatStats(stats)}`
  const lines = [`最近 ${list.length} 条记忆：`]
  list.forEach((row, i) => lines.push(formatRow(row ?? {}, i + 1)))
  lines.push('', formatStats(stats))
  return lines.join('\n')
}

async function searchCommand(deps, query) {
  if (!query) return '用法：/memory search <关键词>'
  const rows = await deps.search(query, { limit: RECENT_LIMIT })
  const list = Array.isArray(rows) ? rows : []
  if (!list.length) return `没有命中「${clip(query, 40)}」的记忆。`
  const lines = [`检索「${clip(query, 40)}」：${list.length} 条`]
  list.forEach((row, i) => {
    const hit = row ?? {}
    lines.push(
      `${String(i + 1).padStart(2)}. ${formatScore(hit.score)} ` +
        `[${hit.category ?? hit.kind ?? '—'}] ${clip(hit.title, TITLE_MAX)} （${hit.id}）`,
    )
    const snippet = clip(hit.snippet, SNIPPET_MAX)
    if (snippet) lines.push(`    ${snippet}`)
  })
  return lines.join('\n')
}

async function forgetCommand(deps, id) {
  if (!id) return '用法：/memory forget <id>'
  const result = (await deps.forget(id, false)) ?? {}
  if (result.ok === false) return `未找到记忆：${id}`
  const cascaded = Number(result.cascaded)
  const suffix = Number.isFinite(cascaded) && cascaded > 0 ? `（级联清理 ${cascaded} 条边/索引）` : ''
  return `已删除 ${id}${suffix}`
}

async function pinCommand(deps, id) {
  if (!id) return '用法：/memory pin <id>'
  const detail = (await deps.read(id, { withHistory: false })) ?? {}
  const row = detail.row ?? detail
  if (!row || !row.id) return `未找到记忆：${id}`
  const pinned = !row.pinned
  await deps.update(id, { pinned })
  return pinned
    ? `已钉住 ${id}（L1 常驻层会优先带上它）`
    : `已取消钉住 ${id}`
}

async function exportCommand(deps) {
  if (typeof deps.export !== 'function') return '导出不可用：当前后端没有提供 export() 能力。'
  const output = await deps.export()
  if (typeof output !== 'string') return '导出失败：后端未返回文本。'
  return output.trim() ? output : '记忆库为空，没有可导出的内容。'
}

async function trustCommand(deps) {
  if (typeof deps.trust !== 'function') return '信任操作不可用：当前后端没有提供 trust() 能力。'
  const r = await deps.trust()
  return r?.ok ? `已信任 ${r.dir}，下次注入生效。` : '信任失败。'
}

async function importCommand(deps, arg) {
  if (typeof deps.import !== 'function') return '导入不可用：当前后端没有提供 import() 能力。'
  if (!arg) return '用法：/memory import <JSONL 文本>（可直接粘贴 /memory export 的输出）'
  const r = await deps.import(arg)
  const head = `导入完成：新增 ${r.inserted} 条，跳过 ${r.skipped} 条（已存在），失败 ${r.failed?.length ?? 0} 条`
  if (!r.failed?.length) return head
  const lines = r.failed.slice(0, 5).map((f) => `  · 第 ${f.line} 行：${f.reason}`)
  return [head, ...lines, r.failed.length > 5 ? `  · …还有 ${r.failed.length - 5} 条` : ''].filter(Boolean).join('\n')
}

/**
 * /memory capture —— 立刻把"上次捕获到现在"的对话抽成记忆。
 * 平时它会在 memory_remember 前自动跑；这个命令用于手动补一次或验证配置是否生效。
 */
async function captureCommand(deps) {
  if (typeof deps.capture !== 'function') return '捕获不可用：当前后端没有提供 capture()。'
  const out = await deps.capture()
  if (out?.skipped === 'no-model') return '未配置抽取模型：请先设置 observeProvider / observeModel。'
  if (out?.skipped === 'too-small') return `增量还不够大（${out.pending} 轮，门槛 ${K.CAPTURE_MIN_TURNS} 轮）。`
  if (out?.skipped) return `跳过：${out.skipped}`
  return `已消费 ${out.consumed} 轮，写入 ${out.written} 条，丢弃 ${out.dropped} 条（低价值）。`
}

/**
 * /memory config [set k=v | reset [k]]
 *
 * 为什么需要它：bundle 安装的插件在 DSH 设置页拿不到宿主表单
 * （设置页按 rowId 查命名空间，而 bundle 的 entryId 带 include: 前缀），
 * 所以配置改动需要一个确定的、可用的入口。
 */
async function configCommand(deps, arg) {
  if (!deps.config) return '配置能力不可用：当前后端没有提供 config()。'
  const parts = String(arg ?? '').trim().split(/\s+/).filter(Boolean)
  const action = (parts[0] ?? '').toLowerCase()

  if (action === 'set') {
    const kv = parts.slice(1).join(' ')
    const eq = kv.indexOf('=')
    if (eq < 0) return '用法：/memory config set <key>=<value>'
    const key = kv.slice(0, eq).trim()
    const value = kv.slice(eq + 1).trim()
    try {
      const out = await deps.config.set(key, value)
      return `已设置 ${out.key} = ${JSON.stringify(out.value)}。重启插件后生效。`
    } catch (err) {
      return `设置失败：${err?.message ?? err}`
    }
  }

  if (action === 'reset') {
    const key = parts[1]
    try {
      const out = await deps.config.reset(key)
      return key ? `已恢复 ${key} 的宿主默认值。` : `已清空全部覆盖值（${out.removed} 项）。`
    } catch (err) {
      return `恢复失败：${err?.message ?? err}`
    }
  }

  const view = await deps.config.get()
  const lines = ['有效配置：']
  for (const k of Object.keys(view).sort()) lines.push(`  ${k} = ${JSON.stringify(view[k])}`)
  lines.push('', '改法：/memory config set injectMaxItems=5')
  return lines.join('\n')
}

/**
 * 构造 `/memory` 命令定义。
 * @param {object} deps 记忆能力（注入，不直接 import 其他模块）
 * @returns {{name:string, description:string, handler:(line?:string)=>Promise<string>}}
 */
export function createCommands(deps) {
  assertDeps(deps)

  return {
    name: 'memory',
    description: '浏览、检索、删除或钉住记忆，查看统计，导出全部记忆。',
    handler: async (line = '') => {
      // 容错：宿主可能把 "/memory" 前缀一起传进来。
      const raw = String(line ?? '').trim().replace(/^\/?memory\b/i, '').trim()
      if (!raw) return overview(deps)

      const at = raw.search(/\s/)
      const sub = (at === -1 ? raw : raw.slice(0, at)).toLowerCase()
      const arg = at === -1 ? '' : raw.slice(at).trim()

      switch (sub) {
        case 'search':
          return searchCommand(deps, arg)
        case 'forget':
          return forgetCommand(deps, arg)
        case 'pin':
          return pinCommand(deps, arg)
        case 'stats':
          return formatStats(await deps.stats())
        case 'export':
          return exportCommand(deps)
        case 'import':
          return importCommand(deps, arg)
        case 'capture':
          return captureCommand(deps)
        case 'config':
          return configCommand(deps, arg)
        case 'trust':
          return trustCommand(deps)
        case 'help':
        case '?':
          return USAGE
        default:
          return `未知子命令：${sub}\n\n${USAGE}`
      }
    },
  }
}