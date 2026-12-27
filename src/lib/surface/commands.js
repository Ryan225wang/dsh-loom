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
  '  /memory doctor          体检：向量通道是否在工作、有多少条积压',
  '  /memory archived [n]    列出隔离区（GC 回收前的暂存区）',
  '  /memory restore <id>    把一条隔离的记忆恢复为 active',
  '  /memory restore --all   恢复全部隔离的记忆',
  '  /memory conflicts       列出自动检测到的活跃冲突（contradicts 边）',
  '  /memory conflicts scan  全库扫冲突候选（本地 qwen 复核）',
  '  /memory dream           跑一轮 AutoDream 式整理（去重 / 冲突 / 摘要 / 索引）',
  '  /memory summarize [n]   用观察模型补 n 条 chunk 摘要',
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
  if (!list.length) {
    // list 只查 active，而 stats 统计全表——软删/隔离之后两者会打架（C4）。
    // 这里按"活跃条数为 0"来措辞，并说明库里还有非活跃行，避免自相矛盾。
    const total = Number(stats?.total ?? stats?.count ?? 0)
    const hidden = Number.isFinite(total) && total > 0
      ? `最近没有活跃记忆（库内共 ${total} 条，含已删除/已隔离/已取代）。\n`
      : '记忆库为空。\n'
    return `${hidden}${formatStats(stats)}`
  }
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
  // pin 复用 deps.update；archived / deleted 行会抛 MEMORY_NOT_ACTIVE。
  // 命令面必须把它翻译成人话，别把内部错误码甩给用户（工具面早已是结构化返回）。
  try {
    await deps.update(id, { pinned })
  } catch (err) {
    if (err?.code === 'MEMORY_NOT_ACTIVE') {
      return err.status === 'archived'
        ? `${id} 在隔离区（status=archived），先 /memory restore ${id} 再钉。`
        : `${id} 已删除（status=${err.status}），无法钉住；需要的话先重新写入这条记忆。`
    }
    throw err
  }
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

/**
 * /memory doctor —— 把"向量通道到底在不在工作"变成可查询的事实。
 * 起因：embedder 加载失败时检索会静默退化为纯词法，用户只感觉到"不准"，
 * 完全不知道是模型没加载。这个命令就是让这件事可见。
 */
async function doctorCommand(deps) {
  if (typeof deps.doctor !== 'function') return '体检不可用：当前后端没有提供 doctor()。'
  const d = (await deps.doctor()) ?? {}
  const ok = d.ready === true
  const lines = [
    `向量后端：${d.embedBackend ?? '—'}${ok ? '（已就绪）' : '（**未就绪**）'}`,
    `模型目录：${d.embedModelPath ?? '—'}`,
  ]
  if (!ok && d.reason) lines.push(`未就绪原因：${d.reason}`)
  lines.push(
    `记忆 ${d.memories ?? '—'} 条 · 向量 ${d.vectors ?? '—'} 条 · 稀疏 ${d.sparse ?? '—'} 条 · ` +
    `待编码 **${d.pending ?? '—'}** 条`,
  )
  if (Number(d.pending) > 0) {
    lines.push('待编码 > 0 说明回填没跑完：向量通道对这些条目无效（检索只能用词法）。')
    lines.push('处理：确认 embedBackend 不是 off、模型目录里有 model.onnx，然后重开会话触发回填。')
  }
  if (d.vecTable === false) lines.push('vec0 扩展不可用：向量通道整体关闭（缺 sqlite-vec）。')
  if (d.index) lines.push(`索引页 MEMORY.md：${d.index.lines} 行 / ${(Number(d.index.bytes) / 1024).toFixed(1)} KB` + (d.index.truncated ? ' · **已截断**（超 200 行 / 25KB 上限，需整理）' : ''))
  return lines.join('\n')
}

/**
 * /memory archived [n] —— 列隔离区。
 *
 * GC 从"硬删"改成"先隔离"之后，隔离区就是用户唯一能救回误伤数据的地方，
 * 所以必须有一个可见的入口；否则"暂时不可见"和"丢失"没有区别。
 */
async function archivedCommand(deps, arg) {
  if (typeof deps.archived !== 'function') return '隔离区不可用：当前后端没有提供 archived()。'
  // 注意 0 是 falsy：`Number(arg) || 20` 会把 archived 0 变成 20。
  // 显式区分"没传"和"传了 0"（C6）。
  const parsed = arg === undefined || arg === null || String(arg).trim() === '' ? 20 : Number(arg)
  const limit = Math.max(1, Math.min(Number.isFinite(parsed) ? parsed : 20, 200))
  const rows = await deps.archived(limit)
  if (!Array.isArray(rows) || !rows.length) return '隔离区是空的。'
  const lines = [`隔离区 ${rows.length} 条（按归档时间倒序）：`]
  rows.forEach((r, i) => {
    const when = Number(r.valid_to) ? formatDate(r.valid_to) : '----------'
    lines.push(
      `${String(i + 1).padStart(2)}. [${r.category ?? '—'}] ${when} ` +
      `${clip(r.title, TITLE_MAX)} （${r.id}）`,
    )
  })
  lines.push('', '恢复单条：/memory restore <id>　全部恢复：/memory restore --all')
  return lines.join('\n')
}

/** /memory restore <id> | --all */
async function restoreCommand(deps, arg) {
  if (typeof deps.restore !== 'function') return '恢复不可用：当前后端没有提供 restore()。'
  const target = String(arg ?? '').trim()
  if (!target) return '用法：/memory restore <id>　或　/memory restore --all'

  if (target === '--all' || target === 'all') {
    if (typeof deps.restoreAll !== 'function') return '批量恢复不可用。'
    const r = await deps.restoreAll()
        return r?.restored
          ? `已恢复 ${r.restored} 条隔离记忆${r.pending
            ? (r.backfill === 'disabled'
              ? `；embedBackend=off，向量/sparse 未回填（pending ${r.pending} 条，目前只能靠词法/FTS 命中）`
              : `；向量/sparse 后台回填中（pending ${r.pending} 条，补完前主要靠词法/FTS 命中）`)
            : '。'}`
          : '隔离区是空的，没有可恢复的条目。'
  }

  const r = await deps.restore(target)
  if (r?.ok) return `已恢复 ${target}（status=active）。`
  const reason = String(r?.reason ?? '')
  if (reason === 'not-found') return `未找到记忆：${target}`
  if (reason.startsWith('not-archived:')) {
    return `${target} 不在隔离区（当前 status=${reason.split(':')[1]}），无需恢复。`
  }
  return `恢复失败：${reason || '未知原因'}`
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
  // ★ 文件层（L0）与 observation 是两条独立路径：没配模型时原文仍然会写。
  //   所以这里的提示必须把"写了多少原文"与"为什么没抽事实"分开说。
  const l0 = Number(out?.l0 ?? 0)
  const l0Note = l0 > 0 ? `（原文已写入 ${l0} 节）` : ''
  if (out?.skipped === 'no-model') {
    return `未配置抽取模型：请先设置 observeProvider / observeModel。${l0Note}`
  }
  if (out?.skipped === 'no-session') {
    return '还没有可捕获的会话上下文（本次对话尚未产生消息）。'
  }
  if (out?.skipped === 'too-small') {
    return `增量还不够大（${out.pending} 轮，门槛 ${K.CAPTURE_MIN_TURNS} 轮）。${l0Note}`
  }
  if (out?.skipped) return `跳过：${out.skipped}${l0Note}`
  return `已消费 ${out.consumed} 轮，写入 ${out.written} 条，丢弃 ${out.dropped} 条（低价值）${l0Note}。`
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
      if (out && out.ok === false) return `没有名为 ${key} 的覆盖项（当前没有可恢复的值）。`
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
/**
 * /memory conflicts [scan] —— 自动冲突检测的出口。
 */
async function conflictsCommand(deps, arg) {
  const a = String(arg ?? '').trim().toLowerCase()
  if (a === 'scan' || a.startsWith('scan ')) {
    if (typeof deps.scanConflicts !== 'function') return '冲突扫描不可用：当前后端没有提供 scanConflicts()。'
    const r = await deps.scanConflicts({ since: 0, limit: 5000 })
    if (r?.skipped) return `冲突扫描跳过：${r.skipped}`
    return `冲突扫描：扫 ${r.scanned} 条 active · 候选 ${r.candidates} 对 · 新候选 ${r.fresh} · qwen 复核确认 ${r.confirmed} / 否决 ${r.rejected} / 未判定 ${r.unjudged}`
  }
  if (typeof deps.listConflicts !== 'function') return '冲突列表不可用：当前后端没有提供 listConflicts()。'
  const rows = await deps.listConflicts(20)
  if (!Array.isArray(rows) || !rows.length) return '没有活跃的冲突（contradicts 边为空）。'
  const lines = [`活跃冲突 ${rows.length} 对（contradicts）：`]
  rows.forEach((r, i) => {
    lines.push(`${String(i + 1).padStart(2)}. [${r.src}] ${clip(r.aTitle, TITLE_MAX)}`)
    lines.push(`    ⇄ [${r.dst}] ${clip(r.bTitle, TITLE_MAX)}`)
  })
  return lines.join('\n')
}

/**
 * /memory dream [plan] —— AutoDream 式整理：重复归并 → 冲突扫描 → 补摘要 → 重建索引。
 */
async function dreamCommand(deps, arg) {
  if (typeof deps.dream !== 'function') return 'AutoDream 不可用：当前后端没有提供 dream()。'
  const dry = /^(plan|dry)$/i.test(String(arg ?? '').trim())
  const r = await deps.dream({ dry })
  if (r?.skipped) return `AutoDream 跳过：${r.skipped}`
  if (dry) {
    return `AutoDream 预演（不改库）：重复组 ${r.duplicates?.length ?? 0} 个\n` +
      (r.duplicates ?? []).slice(0, 10).map((d) => `  · [${d.category}] ${clip(d.title, TITLE_MAX)} → 留 ${d.keep}（旧 ${d.older.length} 条）`).join('\n')
  }
  const c = r.conflicts ?? {}
  const s = r.summaries ?? {}
  const idx = r.index ?? {}
  return [
    `AutoDream 完成（${r.at}）：`,
    `  重复归并：${r.duplicates?.length ?? 0} 组，supersede ${(r.duplicates ?? []).reduce((n, d) => n + (d.older?.length ?? 0), 0)} 条`,
    `  冲突扫描：扫 ${c.scanned ?? '?'} · 候选 ${c.candidates ?? '?'} · 确认 ${c.confirmed ?? '?'} · 否决 ${c.rejected ?? '?'} · 未判定 ${c.unjudged ?? '?'}`,
    `  chunk 摘要：完成 ${s.summarized ?? 0}，本轮仍剩 ${s.pending ?? 0}`,
    `  索引页：${idx.lines ?? '?'} 行 / ${idx.bytes ?? '?'} 字节${idx.truncated ? ' · 仍超限' : ''}`,
  ].join('\n')
}

/** /memory summarize [n] —— 用观察模型补 chunk 摘要。 */
async function summarizeCommand(deps, arg) {
  if (typeof deps.summarize !== 'function') return '摘要不可用：当前后端没有提供 summarize()。'
  const n = Math.max(1, Math.min(Number(arg) > 0 ? Math.floor(Number(arg)) : 10, 200))
  const r = await deps.summarize(n)
  if (r?.skipped) return `未补摘要：${r.skipped}`
  return `chunk 摘要：本轮完成 ${r.summarized ?? 0} 条。`
}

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
        case 'doctor':
          return doctorCommand(deps)
        case 'archived':
          return archivedCommand(deps, arg)
        case 'restore':
          return restoreCommand(deps, arg)
        case 'conflicts':
          return conflictsCommand(deps, arg)
        case 'dream':
          return dreamCommand(deps, arg)
        case 'summarize':
          return summarizeCommand(deps, arg)
        case 'help':
        case '?':
          return USAGE
        default:
          return `未知子命令：${sub}\n\n${USAGE}`
      }
    },
  }
}
