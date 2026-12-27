// dsh-loom 对外工具面：5 个记忆工具（design/04-IMPL.md §17）。
// 本文件只做参数校验与转调，能力全部由注入的 deps 提供：
//   deps = { remember, update, search, read, forget }（另见 lib/config.js 与 index.js 的装配）
// 描述必须是"何时调用"而不是"做什么"（SRS FR-02 验收点，PLAN §2）。

import { CATEGORIES, CLAIM_TYPES, clamp } from '../core.js'

// 检索条数默认/上限：K 没有查询条数常量（§17 未定义），接口层自定；M2 若统一再上移。
const SEARCH_DEFAULT_LIMIT = 5
const SEARCH_MAX_LIMIT = 20
// 与 core.extractKeywords 的默认 limit 对齐；K 无专门常量，故在此声明。
const KEYWORDS_MAX = 8

/** DSH tool 契约要求 output: { schema, render }；render 返回内容块。 */
function textBlock(value) {
  return [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }]
}

const OBJECT_OUTPUT = Object.freeze({ type: 'object', additionalProperties: true })

/** 检索结果渲染：给模型看"标题 + id + 日期 + 摘要"，不是裸 JSON。 */
function renderBriefs(value) {
  const list = Array.isArray(value) ? value : []
  if (!list.length) return [{ type: 'text', text: '没有匹配的记忆。' }]
  const lines = list.map((r) => {
    const date = r?.date ? ` (${r.date})` : ''
    const snip = r?.snippet ? ` —— ${r.snippet}` : ''
    return `· ${r?.title ?? ''} [${r?.id ?? ''}]${date}${snip}`
  })
  return [{ type: 'text', text: lines.join('\n') }]
}

/** 工具面必需的能力（顺序即报错顺序）。 */
const REQUIRED_DEPS = ['remember', 'update', 'search', 'read', 'forget', 'outline', 'readLines', 'listDocs']

function assertDeps(deps) {
  if (!deps || typeof deps !== 'object') throw new Error('createTools: deps required')
  for (const name of REQUIRED_DEPS) {
    if (typeof deps[name] !== 'function') throw new Error(`createTools: deps.${name} must be a function`)
  }
}

function requireString(value, field) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (!text) throw new Error(`${field} required`)
  return text
}

function normalizeCategory(value) {
  const category = requireString(value, 'category')
  if (!CATEGORIES.includes(category)) {
    throw new Error(`invalid category: ${category} (expected one of ${CATEGORIES.join(', ')})`)
  }
  return category
}

/** 接受数组或 "a,b c" 字符串；去重、去空、截断到 KEYWORDS_MAX。 */
function normalizeKeywords(value) {
  const list = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[,，;；\s]+/)
      : []
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (typeof item !== 'string') continue
    const keyword = item.trim()
    if (!keyword) continue
    const key = keyword.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(keyword)
    if (out.length >= KEYWORDS_MAX) break
  }
  return out
}

function normalizeImportance(value) {
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new Error(`invalid importance: ${value} (expected number 0..1)`)
  }
  return clamp(n)
}

function normalizeLimit(value) {
  if (value === undefined || value === null || value === '') return SEARCH_DEFAULT_LIMIT
  const n = typeof value === 'string' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw new Error(`invalid limit: ${value} (expected number)`)
  }
  return clamp(Math.floor(n), 1, SEARCH_MAX_LIMIT)
}

function normalizeFlag(value, field) {
  if (value === undefined || value === null) return false
  if (typeof value !== 'boolean') {
    throw new Error(`invalid ${field}: ${value} (expected boolean)`)
  }
  return value
}

/**
 * 构造 5 个工具定义。
 * @param {object} deps 记忆能力（注入，不直接 import 其他模块）
 * @returns {Array<{name:string, description:string, parameters:object, handler:Function}>}
 */
export function createTools(deps) {
  assertDeps(deps)

  return [
    {
      name: 'memory_remember',
      description:
        '在以下情况调用：用户表达长期偏好、稳定事实或身份信息；用户纠正你此前的判断；双方确认了一个决策或约定。' +
        '不要用于一次性任务细节、临时路径、命令输出，或只在本次对话内有效的信息。' +
        '只记从代码/仓库里推不出来的、未来对话还能复用的；写之前先 memory_search 看是否已有。',
      parameters: {
        type: 'object',
        properties: {
          category: {
            type: 'string',
            enum: [...CATEGORIES],
            description: '记忆类别：user=偏好/身份，fact=稳定事实，lesson=教训/纠正，topic=话题结论。',
          },
          title: {
            type: 'string',
            description: '一句话标题，便于以后按标题认出这条记忆；超长会被截断。',
          },
          text: {
            type: 'string',
            description: '记忆正文：结论 + 必要背景，写清"未来的你为什么需要它"，不要复制整段对话。',
          },
          keywords: {
            type: 'array',
            items: { type: 'string' },
            description: `可选关键词，最多 ${KEYWORDS_MAX} 个，用于提高检索命中。`,
          },
          score: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description:
              '这条记忆的价值分(0~1)。后续会用它决定是否入库(<0.35 丢弃)、保留多久(分数越高越久)和注入排序。' +
              '传之前先自问：三个月后它还值得看吗？过程性知识(命令/路径/坑/结论)通常 0.6~0.9；寒暄和重复确认 0.1~0.3。',
          },
          importance: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: '可选重要度 0..1；缺省由 category 决定（user 最高、topic 最低）。',
          },
          valueKey: {
            type: 'string',
            maxLength: 60,
            description:
              '可选：这条记忆属于哪条「属性线」（写成 `东西 · 属性`，如「部署 · 端口」）。' +
              '填了之后同一 key 的历史值会排成一条时间线，能回答"以前是多少、什么时候变的"。' +
              '只在你确实知道属性名时填，猜错会污染整条线。',
          },
          changed: {
            type: 'boolean',
            description:
              '配合 valueKey：当用户**明确说明**这个值变了（不是你没听清）时传 true，' +
              '否则新值会被标记为"与旧值矛盾"，注入时会提示需复核。',
          },
          directive: {
            type: 'boolean',
            description:
              '是否为偏好/长期指令（如"以后都用中文回答""不要给我加总结"）。' +
              '这类记忆会进【偏好】常驻块，不走检索排序——因为它和问题在词法上通常对不上。',
          },
          claimType: {
            type: 'string',
            enum: [...CLAIM_TYPES],
            description: '可选：claim 类型（fact 事实 / belief 信念 / opinion 观点 / procedure 可复用流程），默认 fact。',
          },
          confidence: {
            type: 'number', minimum: 0, maximum: 1,
            description: '可选：对该条 claim 的置信度 0..1（默认 0.8）。belief/opinion 建议低于 fact。',
          },
          derivedFrom: {
            type: 'array', items: { type: 'string' },
            description: '可选：前提记忆的 id 列表。前提被取代后会自动给这条结论标 stale。',
          },
        },
        required: ['category', 'title', 'text'],
      },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async (args = {}) => {
        const input = {
          category: normalizeCategory(args.category),
          ...(typeof args.valueKey === 'string' && args.valueKey.trim() ? { valueKey: args.valueKey.trim() } : {}),
          ...(args.changed === true ? { changed: true } : {}),
          ...(args.directive === true ? { directive: true } : {}),
          title: requireString(args.title, 'title'),
          text: requireString(args.text, 'text'),
        }
        if (args.keywords !== undefined) input.keywords = normalizeKeywords(args.keywords)
        if (args.importance !== undefined) input.importance = normalizeImportance(args.importance)
        // 价值分必须透传：不透传的话 agent 打的分会被启发式覆盖（真机踩过）
        if (args.score !== undefined) input.score = normalizeImportance(args.score)
        if (args.claimType !== undefined) {
          if (!CLAIM_TYPES.includes(args.claimType)) throw new Error(`invalid claimType: ${args.claimType} (expected one of ${CLAIM_TYPES.join(', ')})`)
          input.claim_type = args.claimType
        }
        if (args.confidence !== undefined) input.confidence = normalizeImportance(args.confidence)
        if (Array.isArray(args.derivedFrom)) input.derivedFrom = args.derivedFrom.map((x) => String(x ?? '').trim()).filter(Boolean)
        return deps.remember(input)
      },
    },

    {
      name: 'memory_capture',
      description:
        '在以下情况调用：用户明确要求“保存/捕获当前会话尚未保存的增量对话”，或你要手动补一次 ' +
        '/memory capture。它把自上次 capture 游标之后的真实对话交给观察模型抽成 observation 记忆；' +
        '不需要先写一条 memory。force=true 时忽略“至少 4 条”的门槛，把尾巴也抽掉。',
      parameters: {
        type: 'object',
        properties: {
          force: { type: 'boolean', description: '可选：true 时即使增量不足 4 条也抽取（默认 false）' },
        },
      },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async (args = {}) => {
        if (typeof deps.capture !== 'function') throw new Error('memory_capture 不可用：后端没有提供 capture()')
        return deps.capture({ force: args.force === true })
      },
    },

    {
      name: 'memory_capture_all',
      description:
        '在以下情况调用：用户要求“把所有会话/其他会话里尚未保存的增量对话写入记忆”，而不是只补当前会话。' +
        '遍历 session_cursor 里的未捕获 delta（last_l0_n > last_capture_n）→ 从 DSH 会话日志取最后 delta 条真实对话 → ' +
        '本地 qwen 抽 observation；成功才推进 cursor。不重抽整个历史。',
      parameters: { type: 'object', properties: {} },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async () => {
        if (typeof deps.captureAllSessions !== 'function') throw new Error('memory_capture_all 不可用：后端没有提供 captureAllSessions()')
        return deps.captureAllSessions()
      },
    },

    {
      name: 'memory_update',
      description:
        '在以下情况调用：用户明确纠正了某条已存记忆（先用 memory_search 拿到 id）；某个事实发生变化，而旧记忆之后还会被检索到。' +
        '不要用它追加无关的新信息（那是 memory_remember），也不要改类别（改类别请新建一条）。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要修改的记忆 id；id 不会变，旧文本进入编辑历史。' },
          title: { type: 'string', description: '可选：新标题。' },
          text: { type: 'string', description: '可选：新正文（整段替换，不是追加）。' },
          keywords: {
            type: 'array',
            items: { type: 'string' },
            description: `可选：新的关键词，最多 ${KEYWORDS_MAX} 个（整组替换）。`,
          },
          importance: {
            type: 'number',
            minimum: 0,
            maximum: 1,
            description: '可选：新的重要度 0..1。',
          },
          claimType: {
            type: 'string', enum: [...CLAIM_TYPES],
            description: '可选：修正 claim 类型（fact/belief/opinion/procedure）。',
          },
          confidence: {
            type: 'number', minimum: 0, maximum: 1,
            description: '可选：新的置信度 0..1。',
          },
        },
        required: ['id'],
      },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async (args = {}) => {
        const id = requireString(args.id, 'id')
        const patch = {}
        if (args.title !== undefined) patch.title = requireString(args.title, 'title')
        if (args.text !== undefined) patch.text = requireString(args.text, 'text')
        if (args.keywords !== undefined) patch.keywords = normalizeKeywords(args.keywords)
        if (args.importance !== undefined) patch.importance = normalizeImportance(args.importance)
        if (args.claimType !== undefined) {
          if (!CLAIM_TYPES.includes(args.claimType)) throw new Error(`invalid claimType: ${args.claimType}`)
          patch.claim_type = args.claimType
        }
        if (args.confidence !== undefined) patch.confidence = normalizeImportance(args.confidence)
        if (!Object.keys(patch).length) {
          throw new Error('title, text, keywords or importance required (nothing to update)')
        }
        // 已删除 / 已归档的行不允许更新：以前会"改成功但永远不被注入"，
        // 属于说谎式成功。这里返回结构化错误而不是抛异常，调用方好判断。
        try {
          return await deps.update(id, patch)
        } catch (err) {
          if (err?.code === 'MEMORY_NOT_ACTIVE') {
            return { ok: false, reason: 'not-active', status: err.status, id, hint: '先 /memory restore 或重新写入' }
          }
          throw err
        }
      },
    },

    {
      name: 'memory_search',
      description:
        '在以下情况调用：用户提到过去说过的事、上次的决定或既有偏好；本轮任务需要历史约定作为依据；' +
        '在 memory_read / memory_update / memory_forget 之前定位 id。不要用于本轮对话里已经能直接回答的问题。',
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '自然语言查询；专有名词、错误码、文件名照原样写，更容易精确命中。',
          },
          category: {
            type: 'string',
            enum: [...CATEGORIES],
            description: '可选：只在某一类记忆里检索。',
          },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: SEARCH_MAX_LIMIT,
            description: `可选：返回条数，默认 ${SEARCH_DEFAULT_LIMIT}，上限 ${SEARCH_MAX_LIMIT}。`,
          },
          includeSuperseded: {
            type: 'boolean',
            description: '可选：同时返回已被取代的旧版本；回答"改过几次、上一版写的什么"时用。',
          },
        },
        required: ['query'],
      },
      output: { schema: { type: 'array', items: OBJECT_OUTPUT }, render: (_a, v) => renderBriefs(v) },
      execute: async (args = {}) => {
          // 允许直接传字符串当 query（脚本/测试常这么用）；宿主传的永远是对象。
          if (typeof args === 'string') args = { query: args }
        const query = requireString(args.query, 'query')
        const opts = { limit: normalizeLimit(args.limit) }
        if (args.category !== undefined && args.category !== null && args.category !== '') {
          opts.category = normalizeCategory(args.category)
        }
        if (args.includeSuperseded !== undefined) {
          opts.includeSuperseded = normalizeFlag(args.includeSuperseded, 'includeSuperseded')
        }
        return deps.search(query, opts)
      },
    },

    {
      name: 'memory_inject',
      description:
        '在以下情况调用：系统给的【记忆】提示里写着「有 N 条可能相关（未展开）」，或本轮还需要更多历史依据时。' +
        '它按你给的 query 再走一遍与自动注入相同的检索（词法→排序→原文块），把【记忆】块立即还给上下文。' +
        '同一轮可以多次调用（换关键词再查）；拿到 id 后可用 memory_read 看全文。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要展开的记忆主题/关键词；专有名词、错误码、文件名照原样写。' },
          limit: { type: 'integer', minimum: 1, maximum: 3, description: '最多返回几条（默认沿用 injectMaxItems，最多 3）。' },
        },
        required: ['query'],
      },
      output: {
        schema: { type: 'object', additionalProperties: true },
        render: (_a, v) => [{ type: 'text', text: typeof v?.text === 'string' ? v.text : JSON.stringify(v) }],
      },
      execute: async (args = {}) => {
        if (typeof args === 'string') args = { query: args }
        const query = requireString(args.query, 'query')
        const lim = args.limit === undefined || args.limit === null || args.limit === ''
          ? undefined
          : Number(args.limit)
        if (lim !== undefined && (!Number.isFinite(lim) || lim < 1)) throw new Error('limit 需为 >=1 的整数')
        return deps.inject(query, { limit: lim })
      },
    },


    {
      // 线索检索：用户问"讲一下 XX 的过程/是怎么做的"时用。
      // 与 memory_search 的区别：只在「线索」池里排（title 以「线索：」开头），
      // 并按时间排序返回——过程类问题需要的是顺序，不是最相关的那一条。
      name: 'memory_threads',
      description:
        '在以下情况调用：用户问"这个过程是怎么样的 / 讲一下 XX 是怎么做的 / 当初为什么这么定"；' +
        '需要还原一件事的先后顺序而不是单条事实时。取一件事的完整脉络（线索）。' +
        '返回按时间排序的若干条线索正文，可直接据此复述过程。普通事实查询请用 memory_search。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要还原的事情，例如"自建服务器搭建"。' },
          limit: { type: 'integer', minimum: 1, maximum: 20, description: '可选：返回条数，默认 8。' },
        },
        required: ['query'],
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            total: { type: 'integer' },
            threads: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  when: { type: 'string' },
                  status: { type: 'string' },
                  text: { type: 'string' },
                },
                required: ['id', 'title', 'text'],
              },
            },
          },
          required: ['total', 'threads'],
        },
        // 宿主约定：render 必须返回内容块数组（不是字符串）
        render: (_a, v) => {
          const list = Array.isArray(v?.threads) ? v.threads : []
          if (!list.length) return [{ type: 'text', text: '没有找到相关线索。' }]
          const text = list
            .map((t, i) => `${i + 1}. ${t.title}${t.when ? `（${t.when}）` : ''}${t.status ? ` [${t.status}]` : ''}\n${t.text}`)
            .join('\n\n')
          return [{ type: 'text', text }]
        },
      },
      execute: async (args = {}) => {
          // 允许直接传字符串当 query（脚本/测试常这么用）；宿主传的永远是对象。
          if (typeof args === 'string') args = { query: args }
        const query = requireString(args.query, 'query')
        const limit = normalizeLimit(args.limit ?? 8)
        return deps.threads(query, { limit })
      },
    },

    {
      // 项目全景：用户问"我有几摊事 / 都在什么阶段 / 各自卡在哪"时用。
      // 数据来自 part_of 边（线索 → 项目），比逐条检索更适合"全景"这类问题。
      name: 'memory_projects',
      description:
        '在以下情况调用：用户问"我有几摊事 / 这些事各自到哪一步了 / 有哪些还没完成 / 全局盘点"；' +
        '需要按项目而不是按单条记忆来看进展时。返回每个项目的线索数、状态分布、最近活动与待办。',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '可选：只保留标题或正文匹配的项目（如"服务器""记忆插件"）。' },
          limit: { type: 'integer', minimum: 1, maximum: 40, description: '可选：返回项目数，默认 12。' },
        },
      },
      output: {
        schema: {
          type: 'object',
          properties: {
            total: { type: 'integer' },
            projects: { type: 'array', items: OBJECT_OUTPUT },
          },
          required: ['total', 'projects'],
        },
        render: (_a, v) => {
          const list = Array.isArray(v?.projects) ? v.projects : []
          if (!list.length) return [{ type: 'text', text: '没有找到项目。' }]
          const lines = list.map((p, i) => {
            const s = p.status ?? {}
            const parts = [
              s.ongoing ? `进行中 ${s.ongoing}` : '',
              s.blocked ? `卡住 ${s.blocked}` : '',
              s.done ? `完成 ${s.done}` : '',
            ].filter(Boolean).join(' / ')
            const todo = p.todos?.length ? `\n   待办：${p.todos.join('；')}` : ''
            return `${i + 1}. ${p.title}（${p.threads} 条线索${parts ? `；${parts}` : ''}${p.last ? `；最近 ${p.last}` : ''}）${todo}`
          })
          return [{ type: 'text', text: lines.join('\n') }]
        },
      },
      execute: async (args = {}) => {
          // 允许直接传字符串当 query（脚本/测试常这么用）；宿主传的永远是对象。
          if (typeof args === 'string') args = { query: args }
        const q = args.query === undefined || args.query === null ? '' : String(args.query)
        return deps.projects(q, { limit: normalizeLimit(args.limit ?? 12) })
      },
    },
    {
      name: 'memory_read',
      description:
        '在以下情况调用：memory_search 命中的条目关键或可疑，需要看全文与关联边；' +
        '回答"这条记忆改过几次、上一版写的什么"；或准备 memory_update / memory_forget 之前确认目标。不要用它遍历式地批量读库。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '记忆 id（memory_search / memory_remember 返回的 id）。' },
          withHistory: {
            type: 'boolean',
            description: '可选：一并返回编辑历史（被 update 覆盖的旧正文）。',
          },
        },
        required: ['id'],
      },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async (args = {}) => {
        const id = requireString(args.id, 'id')
        return deps.read(id, { withHistory: normalizeFlag(args.withHistory, 'withHistory') })
      },
    },

    {
      name: 'memory_outline',
      description:
        '在以下情况调用：你想展开某份原始记录，但不想整篇读。它会返回该文件的**小节表**' +
        '（每节的行号、标题、token 估算），你据此决定读哪一节。' +
        '不传参数时列出最近的文件。',
      parameters: {
        type: 'object',
        properties: {
          doc: { type: 'string', description: '文件路径或 doc id；省略则列出最近的文件。' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '省略 doc 时返回的文件数，默认 10。' },
        },
      },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async (args = {}) => {
        // 输出 schema 是 object：无参时也必须包一层，否则宿主会拒（"value must be an object"）
        if (!args.doc) return { docs: deps.listDocs(args.limit ?? 10) }
        const doc = deps.outline(String(args.doc))
        if (!doc) throw new Error(`未找到文件：${args.doc}`)
        return doc
      },
    },
    {
      name: 'memory_open',
      description:
        '在以下情况调用：你已经用 memory_outline 看过小节表，要把某一节读出来。' +
        '**必须带行号范围**；不要整篇读（整篇会把上下文塞满且稀释重点）。',
      parameters: {
        type: 'object',
        properties: {
          doc: { type: 'string', description: '文件路径（memory_outline 返回的 path）。' },
          from: { type: 'integer', minimum: 1, description: '起始行号（含）。' },
          to: { type: 'integer', minimum: 1, description: '结束行号（含）。' },
        },
        required: ['doc', 'from', 'to'],
      },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async (args = {}) => {
        const doc = requireString(args.doc, 'doc')
        const from = Number(args.from)
        const to = Number(args.to)
        if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) {
          throw new Error('需要合法的行号范围：from ≥ 1 且 to ≥ from')
        }
        // 文件不存在时给可操作的提示，而不是把 ENOENT 原样抛给调用方
        //（实测：memory_open 传错路径会直接冒 `ENOENT: no such file or directory`）。
        try {
          return await deps.readLines(doc, from, to)
        } catch (err) {
          if (err?.code === 'ENOENT') {
            return { ok: false, reason: 'no-such-doc', doc, hint: '先 memory_outline 列出可用文件（返回 path），再用它的 path 打开' }
          }
          throw err
        }
      },
    },
    {
      name: 'memory_forget',
      description:
        '在以下情况调用：用户明确要求忘记某件事或删除某条记忆；记忆内容已失效，继续注入会误导。' +
        '用户只是纠正措辞或更新事实时用 memory_update，不要删除；没有明确要求时不要自行删除记忆。',
      parameters: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '要删除的记忆 id。' },
          hard: {
            type: 'boolean',
            description: '可选：true 为物理删除（不可恢复）；缺省软删除，保留历史与审计。',
          },
        },
        required: ['id'],
      },
      output: { schema: OBJECT_OUTPUT, render: (_a, v) => textBlock(v) },
      execute: async (args = {}) => {
        const id = requireString(args.id, 'id')
        return deps.forget(id, normalizeFlag(args.hard, 'hard'))
      },
    },
  // 宿主契约用 execute；handler 保留为内部别名（命令层与测试仍在用）
  ].map((tool) => ({ ...tool, handler: tool.execute }))
}
