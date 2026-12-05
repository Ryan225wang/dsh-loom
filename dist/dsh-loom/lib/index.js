// dsh-loom 插件入口。
//
// 契约来源（实测自 DSH profile 里的插件）：
//   export const name / inject / Config / apply(ctx, config)
//   cordis.patch.yml 里 entry 的 id 必须与 settings 命名空间一致（见 ./cordis.patch.yml）
//
// 事件契约（cordis_inspect_query 实证）：
//   agent/pre-step 是 waterfall，next() 保留原消息；
//   返回值必须是 { kind:'enter', messages } 或 { kind:'reject' }。

import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'

import { Config, readConfig, DEFAULTS } from './config.js'
import { openDb, vecEnabled } from './store/db.js'
import * as repo from './store/repo.js'
import {
  ensureDoc, appendSection, outline, readLines, renderIndex,
  chunksNeedingSummary, setChunkSummary, chunkText,
} from './store/files.js'
import { planSessionFiles } from './lifecycle/segment.js'
import { buildQuery } from './retrieve/query.js'
import { searchStrong, searchWeak } from './index/exact.js'
import { searchVectors, upsertVector } from './index/dense.js'
import { searchSparse, upsertSparse } from './index/sparse.js'
import { rrf } from './retrieve/fuse.js'
import { recordEvent, strengthsFor, sweepDormant } from './lifecycle/events.js'
import { linkEntities, queryEntities, searchByEntity } from './index/entity.js'
import {
  upsertChunkFts, removeChunkFts, upsertChunkVector,
  searchChunksFts, searchChunksVector, pendingChunks, chunkFtsText,
} from './index/chunk.js'
import { expand } from './retrieve/expand.js'
import { rank, admit, mmr, pruneWeakSparse } from './retrieve/rank.js'
import { tier, budgetFor } from './assemble/budget.js'
import { buildJudgePrompt, parseJudgeResponse, applyJudgements } from './retrieve/rejudge.js'
import { selectPreferences, renderPreferences } from './lifecycle/preference.js'
import { looksLikeActionIntent, rankLessons, rankLessonsByVector, renderLessons, selectLessons } from './lifecycle/lesson.js'
import { historyTextFor } from './lifecycle/values.js'
import { render } from './assemble/render.js'
import { writeMemory } from './lifecycle/write.js'
import { sweep } from './lifecycle/decay.js'
import { exportJsonl, importJsonl } from './lifecycle/port.js'
import { ingestDigest } from './lifecycle/digest.js'
import { extractObservations, observationRows } from './lifecycle/observe.js'
import { withOverlay, writeOverlay, coerceValue, readOverlay, overlayPath } from './config-overlay.js'
import { clampScore, heuristicScore } from './lifecycle/score.js'
import { trustState, writeOrigin, trust as trustDir, boundaryText } from './governance/trust.js'
import { rejectReason } from './governance/redact.js'
import * as audit from './governance/audit.js'
import { createTools } from './surface/tools.js'
import { createCommands } from './surface/commands.js'
import { createEmbedder } from './embed/provider.js'
import { embedUnavailableReason } from './embed/fallback.js'
import { K, toBrief, embedInputFor, makeRow, jsonSafe } from './core.js'

export const name = 'dsh-loom'
export const inject = ['tools', 'commands']
export { Config }

function dbPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dir = path.join(home, 'memory')
  fs.mkdirSync(dir, { recursive: true })
  return path.join(dir, 'loom.db')
}

const newSession = () => ({ seen: new Set(), writes: 0, l1Done: false })

export function apply(ctx, rawConfig) {
  // 向 settings seam 声明"本实例要自动生成配置页"。
  // 不做这一步，宿主不会为这个命名空间产出表单，设置页只能显示一个空壳
  // （实测：slot 拿到 view='page' 但 form=undefined，面板无法修改）。
  try {
    const settings = ctx.get?.('settings') ?? ctx.settings
    if (settings && typeof settings.configure === 'function') {
      ctx.effect(() => settings.configure({ auto: true }))
    }
  } catch (err) {
    ctx.logger?.warn?.(`[loom] settings.configure failed: ${err?.message ?? err}`)
  }

  // schemastery 的 volatile 字段是包装对象，不能直接比较；readConfig 负责摊平。
  // （有效的 config 在拿到 memoryDir 之后由 withOverlay 合并出来，见下方。）
  const file = dbPath()
  const memoryDir = path.dirname(file)

  // 配置来源：宿主 loader config 打底，~/.dsh/memory/config.json 覆盖。
  // 覆盖层存在的原因见 lib/config-overlay.js 顶部注释
  // （bundle 安装的插件拿不到宿主设置表单，需要一个确定的写入落点）。
  const merged = withOverlay(readConfig(rawConfig), memoryDir)
  const config = merged.config
  if (config.enabled === false) {
    ctx.logger?.info?.('[loom] disabled by config')
    return
  }

  const db = openDb(file)

  // ---- 信任门（横切 A）：决定这个库里的记忆能不能注入 ----
  // 空库 → 视为本机新建，写 .origin；已有内容但来源不明 → 不注入（可能是别人仓库/别的机器拷来的）
  let trusted = true
  const ts = trustState(memoryDir)
  if (ts === 'trusted') {
    trusted = true
  } else if (ts === 'untrusted') {
    if (repo.countMemories(db, null) === 0) {
      try { writeOrigin(memoryDir) } catch { /* 写不了也不阻塞 */ }
      trusted = true
    } else {
      trusted = false
    }
  } else {
    trusted = false   // 'foreign'：来源设备不是本机
  }
  if (!trusted) {
    ctx.logger?.warn?.(
      `[loom] 记忆库来源未确认（${memoryDir}）：暂停注入，只允许浏览。执行 /memory trust 后生效。`,
    )
  }

  ctx.logger?.info?.(`[loom] db=${file} vec=${vecEnabled(db)} trusted=${trusted}`)
  ctx.effect?.(() => () => { try { db.close() } catch {} })

  // ---- 嵌入运行时（懒加载）----
  const embedder = createEmbedder(config)
  let loading = null
  /** 触发一次加载（幂等、不等待）。 */
  const ensureModel = (budgetMs = 0) => {
    if (!embedder || embedder.ready()) return null
    if (!loading) {
      loading = embedder.load().catch((err) => {
        ctx.logger?.warn?.(`[loom] embed load failed: ${err?.message ?? err}`)
      }).finally(() => { loading = null })
    }
    // budgetMs > 0 时最多等这么久：显式查询可以等，pre-step 不等。
    if (budgetMs <= 0) return null
    return Promise.race([loading, sleep(budgetMs)])
  }

  // 插件加载即后台预热：首个查询不必再吃 5~6 秒的模型加载。
  // 用 setTimeout(0) 让出加载阶段，不拖慢插件启动。
  setTimeout(() => { try { ensureModel(0) } catch { /* 预热失败不影响使用 */ } }, 0).unref?.()

  /** 交互路径：能等就等一小会儿，等不到就用当前状态（词法）。 */
  async function readyEmbedder(budgetMs = K.EMBED_TIMEOUT_MS) {
    if (!embedder) return false
    if (embedder.ready()) return true
    await ensureModel(budgetMs)
    return embedder.ready()
  }

  const states = new Map()
  const stateOf = (agent) => {
    const id = String(agent?.id ?? 'default')
    if (!states.has(id)) states.set(id, newSession())
    return states.get(id)
  }

  // ---- 写入后补索引（失败只记日志：记忆本身已落库）----
  async function indexRow(row) {
    if (!embedder) return
    // 写入是显式动作，等一下模型可接受；等不到就留 pending，M2 的 backfill 会补。
    await readyEmbedder(5000)
    if (!embedder.ready()) {
      db.prepare("UPDATE memory SET embed_state = 'pending' WHERE id = ?").run(row.id)
      return
    }
    try {
      const e = await embed1(embedder, embedInputFor(row), 5000)
      if (!e) return
      upsertVector(db, row.id, e.dense)
      if (e.sparse?.length) upsertSparse(db, row.id, e.sparse)
      db.prepare("UPDATE memory SET embed_state = 'ok' WHERE id = ?").run(row.id)
    } catch (err) {
      ctx.logger?.warn?.(`[loom] index failed for ${row.id}: ${err?.message ?? err}`)
    }
  }

  /**
   * 把 chunk 命中加载成可直接注入的原文块。
   *
   * 为什么按行号读而不是存一份正文：文件是唯一真相，chunk 只存锚点。
   * 日期从文件名 sessions/YYYY-MM-DD-... 里取——块头必须带日期，
   * 否则时序题（"什么时候"）在读端看不到时间（实测 0.278→0.045）。
   */
  function loadBlocks(chunkHits) {
    const out = []
    // 会话扩展模式：命中块 → 回取整个文件（会话）。预算更大、条数更少。
    // 依据：LoCoMo 非对抗 +7.2；LongMemEval S 档 +38。
    const expand = K.SESSION_EXPAND
    // 只卡总预算，不卡会话数：会话按命中顺序依次塞，直到总字数用完。
    // （硬上限 4 个会话在全量上是 15 分回退，见 core.js 的注释）
    let budget = expand ? K.INJECT_TOTAL_CHARS : K.INJECT_BLOCK_CHARS
    const maxItems = expand ? K.INJECT_SESSION_MAX : K.INJECT_BLOCK_MAX
    for (const h of chunkHits ?? []) {
      if (out.length >= maxItems || budget <= 0) break
      try {
        const row = db.prepare(
          `SELECT c.id, c.title, c.start_line, c.end_line, c.summary, d.path
             FROM chunk c JOIN doc d ON d.id = c.doc_id WHERE c.id = ?`,
        ).get(Number(h.id))
        if (!row) continue
        // 扩展模式读整篇（从第 1 行），否则只读命中那节
        const seg = expand
          ? readLines(memoryDir, row.path, 1, Number(row.end_line) + 40)
          : readLines(memoryDir, row.path, Number(row.start_line), Number(row.end_line))
        const text = String(seg.text ?? '').trim()
        if (!text) continue
        if (expand && out.some((x) => x.path === row.path)) continue
        const m = String(row.path).match(/(\d{4}-\d{2}-\d{2})/)
        out.push({
          id: `chunk:${row.id}`,
          path: row.path,
          startLine: Number(row.start_line),
          endLine: Number(row.end_line),
          title: row.title || row.summary || '',
          date: m ? m[1] : '',
          text: text.slice(0, Math.min(budget, expand ? K.INJECT_SESSION_CHARS : budget)),
        })
        budget -= Math.min(budget, text.length)
      } catch { /* 单块失败不影响其他 */ }
    }
    return out
  }

  /**
   * 读时重判：一次模型调用，对候批量给出 needed / superseded 两个概率。
   * 任何一步失败都返回 null（调用方保持原排序）——判分不能拖垮检索。
   */
  async function rejudgeCandidates(query, cands) {
    const llm = ctx.get?.('llm') ?? ctx.llm
    if (!llm || typeof llm.stream !== 'function') return null
    // provider/model：先看重判专用配置，留空回退到抽取配置（同一个便宜模型即可）
    const provider = config.rejudgeProvider || config.observeProvider
    const model = config.rejudgeModel || config.observeModel
    if (!provider || !model) return null   // 不猜路由：没配就跳过

    const req = buildJudgePrompt(query, cands.map((c) => ({
      title: c.row?.title,
      text: c.row?.text,
    })), { max: cands.length, itemChars: 300 })

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), K.REJUDGE_TIMEOUT_MS)
    timer.unref?.()
    const parts = []
    try {
      for await (const chunk of llm.stream({
        provider, model,
        system: req.system,
        messages: [{ role: 'user', content: [{ type: 'text', text: req.user }] }],
        temperature: 0,
        maxTokens: 1200,
        purpose: 'loom-rejudge',
        signal: ac.signal,
      })) {
        if (chunk?.type === 'text-delta') parts.push(chunk.text)
      }
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
    const judgements = parseJudgeResponse(parts.join(''), req.count)
    // 一条都没判出来就当失败
    if (!judgements.some(Boolean)) return null
    return applyJudgements(cands, judgements, {
      wNeeded: K.REJUDGE_W_NEEDED,
      wSuperseded: K.REJUDGE_W_SUPERSEDED,
    })
  }

  // ---- 三通道召回 → RRF → 边扩展 → 过滤排序 ----
  async function retrieve(q, { includeSuperseded = false, seen = new Set(), limit = K.L2_MAX_ITEMS } = {}) {
    const exactHits = dedupeById([
      ...searchStrong(db, q.ftsQuery, K.OVERSAMPLE.exact),
      ...searchWeak(db, q.ftsQuery, K.OVERSAMPLE.exact),
    ])
    const channels = [{ name: 'exact', hits: exactHits }]

    if (embedder?.ready()) {
      try {
        const e = await embed1(embedder, q.text, K.EMBED_TIMEOUT_MS)
        if (e) {
          channels.push({ name: 'dense', hits: searchVectors(db, e.dense, K.OVERSAMPLE.dense) })
          if (e.sparse?.length) {
            // 两层护栏：绝对下限挡"均匀弱命中"，相对比例挡"尺度整体缩放"。
            // 只用相对比例时，一组彼此接近的噪声分会全部通过（M4 三臂实测：误注入 1/8 → 6/8）。
            const raw = searchSparse(db, e.sparse, K.OVERSAMPLE.sparse, { withScore: true })
              .filter((h) => Number(h.score) >= K.SPARSE_ABS_FLOOR)
            const kept = pruneWeakSparse(raw)
            if (kept.length) channels.push({ name: 'sparse', hits: kept.map((h, i) => ({ id: h.id, rank: i + 1 })) })
          }
        }
      } catch (err) {
        ctx.logger?.warn?.(`[loom] query embed failed: ${err?.message ?? err}`)
      }
    }

    // 实体锚定通道：**默认关闭**（K.ENTITY_CHANNEL=false）。
    // 关闭依据：A/B 实测 −2.7，等上下文下仍 −1.4，且证据覆盖完全相同；
    // 它每次检索要跑 7 条 SQL，收益却是负的。二跳分支（HOP2_DECAY=0）一并删除。
    // 写入侧的实体关联保留，将来做实体消解/线索归并还能用。
    if (K.ENTITY_CHANNEL) {
      try {
        const eids = queryEntities(db, q.text)
        if (eids.length) {
          const raw = searchByEntity(db, eids, K.OVERSAMPLE.entity)
          const hits = raw.slice(0, K.ENTITY_MAX_HITS)
          if (hits.length) {
            channels.push({ name: 'entity', hits: hits.map((h, i) => ({ id: h.id, rank: i + 1 })) })
          }
        }
      } catch { /* 实体通道失败不影响其他通道 */ }
    }

    // chunk 通道：**不进 RRF**。
    // 原因：rank() 只认 memory 行，chunk:<id> 会被当成脏索引丢掉——
    // 早期版本把 chunk 混进 RRF，结果这条通道永远是死的。
    // 现在单独取，作为"原文块"直接进注入（机制 A：块负责覆盖，事实负责精度）。
    let chunkHits = []
    try {
      if (typeof searchChunksFts === 'function') {
        chunkHits = searchChunksFts(db, q.ftsQuery, K.CHUNK_OVERSAMPLE)
      }
    } catch { /* 失败就当没有原文通道 */ }

    const fused = rrf(channels)
    const expanded = expand(db, fused, { max: K.HOP_MAX }).slice(0, fused.length + K.HOP_MAX)
    const ranked = rank({
      db,
      candidates: expanded,
      scope: 'global',
      includeSuperseded,
      seen,
      now: Date.now(),
    })
    // ---- 读时重判（可选，默认关闭）----
    // 写入时的 supersede 只判"那一刻"；一条记录是否过时、是否与当前问题相关，
    // 取决于现在问的是什么。这里对前 N 个候选批量问两个问题（要不要用 / 是否已过时），
    // **一次调用**，超时或失败都用原始排序。
    let rankedFinal = ranked
    const rejudgeOn = config.rejudge ?? K.REJUDGE
    const rejudgeMax = Math.max(1, Math.min(Number(config.rejudgeMax ?? K.REJUDGE_MAX) || K.REJUDGE_MAX, 32))
    if (rejudgeOn && ranked.length >= K.REJUDGE_MIN_CANDIDATES) {
      try {
        const judged = await rejudgeCandidates(q.text, ranked.slice(0, rejudgeMax))
        if (judged) {
          rankedFinal = [...judged, ...ranked.slice(rejudgeMax)]
          rankedFinal.sort((a, b) => Number(b.final ?? b.score ?? 0) - Number(a.final ?? a.score ?? 0))
        }
      } catch (err) {
        ctx.logger?.warn?.(`[loom] rejudge failed: ${err?.message ?? err}`)
      }
    }
    return {
      ranked: rankedFinal,
      admitted: admit(rankedFinal, searchStrong(db, q.ftsQuery, 1).length),
      picked: mmr(rankedFinal, Math.max(1, Math.min(limit, K.L2_MAX_ITEMS))),
      blocks: loadBlocks(chunkHits),
    }
  }

  const quota = { count: 0 }
  /**
   * 相似探针。
   *
   * ★ 关键：similarity 必须是**真实余弦**，不能是 1/(1+rank)。
   *   旧实现返回的伪相似度上限只有 0.5，而归并阈值是 0.80/0.88/0.95 ——
   *   **数学上永远不可能触发**，所以生产库里 97 条记忆、0 条边、0 条历史。
   *   这不是"数据没走到"，是这一环根本不可能成立。
   *
   * 有 embedder 时用向量距离换算余弦（vec0 返回 L2：cos = 1 - d²/2）；
   * 没有 embedder 时退化为词法，此时 similarity 偏低 → classify 只会判 create（安全）。
   */
  const probe = async (input, limit = 3) => {
    const q = buildQuery([{ role: 'user', content: `${input.title} ${input.text}` }])
    if (!q.ftsQuery) return []

    // ① 向量通道：真实余弦
    if (embedder?.ready()) {
      try {
        const e = await embed1(embedder, q.text, K.EMBED_TIMEOUT_MS)
        if (e) {
          const hits = searchVectors(db, e.dense, Math.max(limit * 8, 24))
          if (hits.length) {
            return hits
              .map((h) => {
                const row = repo.getMemory(db, h.id)
                if (!row) return null
                const d = Number(h.distance ?? 0)
                const cos = Math.max(0, Math.min(1, 1 - (d * d) / 2))
                return { ...row, similarity: Number(cos.toFixed(4)) }
              })
              .filter(Boolean)
              .sort((a, b) => b.similarity - a.similarity)
              .slice(0, limit)
          }
        }
      } catch { /* 退化为词法 */ }
    }

    // ② 词法兜底：相似度按名词法分归一化，量级偏低但有意义（只影响 create 判定）
    const hits = dedupeById([
      ...searchStrong(db, q.ftsQuery, limit),
      ...searchWeak(db, q.ftsQuery, limit),
    ]).slice(0, limit)
    return hits
      .map((h, i) => {
        const row = repo.getMemory(db, h.id)
        return row ? { ...row, similarity: Number((0.5 * (1 - i / Math.max(1, hits.length))).toFixed(4)) } : null
      })
      .filter(Boolean)
  }

  // 线索向量缓存（进程内）：key=mem_id, value=Float32Array(dense)
  const threadCache = new Map()

  // ---- 能力对象 ----
  const deps = {
    doctor: () => doctor(),
    archived: (limit = 20) => repo.listArchived(db, limit),
    restore: (id) => repo.restoreArchived(db, id),
    restoreAll: () => repo.restoreAllArchived(db),
    remember: async (input) => {
      // 先补增量：把"上次写入到现在"的对话抽成记忆（未配模型时自动跳过）。
      // 放在前面是因为它要消费游标，失败也只记日志，不挡住本次写入。
      let captured = null
      try {
        captured = await captureDelta()
      } catch (err) {
        ctx.logger?.warn?.(`[loom] capture failed: ${err?.message ?? err}`)
        captured = { skipped: 'error', reason: String(err?.message ?? err).slice(0, 120) }
      }

      // 价值分：agent 显式给分优先，缺省走启发式兜底。
      // 低于阈值的直接丢弃——这是"噪声不进库"的第一道闸。
      const explicit = clampScore(input?.score)
      const score = explicit === null ? heuristicScore(input) : explicit
      if (score < K.SCORE_THRESHOLD) {
        return {
          ok: false,
          reason: `low_value: 价值分 ${score} 低于阈值 ${K.SCORE_THRESHOLD}，未写入`,
          score,
        }
      }
      const scored = { ...input, score, score_source: explicit === null ? 'heuristic' : 'agent' }

      // 敏感信息拒写：密钥/凭证/证件一律不进库，并给模型一个可读理由
      const reason = rejectReason(`${input?.title ?? ''}\n${input?.text ?? ''}`)
      if (reason) {
        try { audit.record(db, { event: 'redact', detail: { reason: reason.slice(0, 200) } }) } catch {}
        return { ok: false, reason }
      }
      const out = await writeMemory(
        { db, repo, now: Date.now(), scope: 'global', sessionId: null, probe, sessionWrites: quota, cap: config.sessionWriteCap },
        scored,
      )
      if (out.action !== 'noop') {
        const row = repo.getMemory(db, out.id)
        if (row) await indexRow(row)
        // 实体层：写入即建关联（零 LLM，失败不影响主流程）
        // 双强度：编码事件（存储强度的唯一来源是事件日志）
        try { recordEvent(db, row.id, 'encode', Date.now()) } catch {}
        try {
          if (row) linkEntities(db, row.id, `${row.title}\n${row.text}`)
        } catch (err) {
          ctx.logger?.warn?.(`[loom] entity link failed: ${err?.message ?? err}`)
        }
        try { audit.record(db, { event: 'write', memoryId: out.id, detail: { action: out.action } }) } catch {}
      }
      // 始终回传捕获状态：跳过原因（no-model / no-session / too-small / error）
      // 也要可见，否则"捕获不触发"在真机上完全是个黑盒。
      if (captured) out.captured = captured
      return out
    },
    update: (id, patch) => {
      const out = repo.updateMemory(db, id, patch, Date.now())
      const row = repo.getMemory(db, id)
      if (row) indexRow(row)          // 后台补索引，不阻塞返回
      return out
    },
    search: async (query, opts = {}) => {
      // 显式检索允许等模型就绪（用户主动发起，等一下可接受）
      await readyEmbedder(5000)
      const q = buildQuery([{ role: 'user', content: query }])
      if (!q.ftsQuery) return []
      const { ranked } = await retrieve(q, {
        includeSuperseded: !!opts.includeSuperseded,
        seen: new Set(),
        limit: Math.max(1, Math.min(opts.limit ?? 5, 20)),
      })
      const filtered = opts.category ? ranked.filter((c) => c.row.category === opts.category) : ranked
      return mmr(filtered, Math.max(1, Math.min(opts.limit ?? 5, 20))).map((c) => ({
        ...toBrief(c.row),
        score: +c.final.toFixed(4),
      }))
    },
    /**
     * 线索检索：只在「线索：」池里按向量排序，再按时间排。
     * 为什么单独一条路径：memory_search 是混类检索，问"讲一下过程"时会被
     * 具体事实条目挤掉线索（实测抓到的全是首页/电费这类无关线索）。
     */
    threads: async (query, opts = {}) => {
      await readyEmbedder(5000)
      const limit = Math.max(1, Math.min(opts.limit ?? 8, 20))
      const rows = db
        .prepare("SELECT id, title, text, created_at FROM memory WHERE title LIKE '线索：%' AND status = 'active'")
        .all()
      if (!rows.length) return { total: 0, threads: [] }
      // ★ 线索向量必须缓存：358 条每次重算要 45 秒（实测），而线索正文几乎不变。
      // 缓存键用 id+长度，写库时 bump 一个版本号即可失效。
      // 失效策略：线索数量变了就清缓存（写入/取代都会改变数量或内容）
      if (threadCache.size && threadCache.count !== rows.length) { threadCache.clear() }
      threadCache.count = rows.length
      let scored = []
      try {
        const e = await embed1(embedder, String(query), K.EMBED_TIMEOUT_MS)
        if (e?.dense) {
          const missing = rows.filter((r) => !threadCache.has(r.id))
          for (let i = 0; i < missing.length; i += 32) {
            const slice = missing.slice(i, i + 32)
            const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
            for (let j = 0; j < slice.length; j++) {
              const v = vecs[j]?.dense
              if (v) threadCache.set(slice[j].id, Float32Array.from(v))
            }
          }
          const cand = []
          for (const r of rows) {
            const v = threadCache.get(r.id)
            if (!v) continue
            let dot = 0
            for (let k = 0; k < e.dense.length; k++) dot += e.dense[k] * v[k]
            cand.push({ r, s: dot })
          }
          scored = cand.sort((a, b) => b.s - a.s)
        }
      } catch { /* 向量不可用时退化为时间序 */ }
      if (!scored.length) scored = rows.map((r) => ({ r, s: 0 }))

      // ★ 相邻节点扩展：命中的线索若属于某个项目，就把同项目的兄弟线索一起带上。
      // 依据：碎片孤立注入是噪声的主要来源（10 条散句 0.23 vs 连续 3 段 0.568）；
      // 同项目线索天然是"同一件事"的连续片段，补进来等于给上下文，不是加噪声。
      // 只在没凑够 limit 时补，且不重复。
      const expand = opts.expand !== false
      if (expand) {
        const chosen = new Set(scored.slice(0, limit).map((x) => x.r.id))
        const projects = new Set()
        for (const id of [...chosen]) {
          try {
            const p = db.prepare("SELECT dst FROM edge WHERE relation = 'part_of' AND src = ? LIMIT 1").get(id)
            if (p?.dst) projects.add(p.dst)
          } catch {}
        }
        const extra = []
        for (const pid of projects) {
          let sibs = []
          try {
            sibs = db.prepare("SELECT src FROM edge WHERE relation = 'part_of' AND dst = ?").all(pid).map((r) => r.src)
          } catch {}
          for (const sid of sibs) {
            if (chosen.has(sid)) continue
            chosen.add(sid)
            extra.push({ r: rows.find((r) => r.id === sid) ?? { id: sid }, s: 0 })
          }
        }
        const filled = [...scored.slice(0, limit), ...extra.filter((x) => x.r?.text)]
        scored = filled.length > scored.length ? filled : scored
      }

      const picked = scored.slice(0, limit).map(({ r, s }) => {
        const m = String(r.text).match(/时间：(\d{4}-\d{2}-\d{2})?\s*→\s*(\d{4}-\d{2}-\d{2})?/)
        const status = (String(r.text).match(/状态：([^\n]+)/)?.[1] ?? '').trim()
        return {
          id: r.id,
          title: r.title,
          when: m?.[1] || m?.[2] || '',
          status,
          text: r.text,
          score: +Number(s).toFixed(4),
        }
      })
      // 过程要顺序：按起始时间升序，无时间的排后面
      picked.sort((a, b) => {
        if (a.when && b.when) return a.when.localeCompare(b.when)
        if (a.when) return -1
        if (b.when) return 1
        return 0
      })
      return { total: rows.length, threads: picked }
    },
    /**
     * 项目全景：列出"我有几摊事、各自到哪一步了"。
     * 数据来源是 part_of 边（线索 → 项目），不新增表。
     */
    projects: async (query, opts = {}) => {
      const limit = Math.max(1, Math.min(opts.limit ?? 12, 40))
      const rows = db
        .prepare("SELECT id, title, text FROM memory WHERE title LIKE '项目：%' AND status = 'active'")
        .all()
      const parse = (text) => {
        const status = String(text).match(/状态：([^\n]+)/)?.[1]?.trim() ?? ''
        const when = String(text).match(/时间：(\d{4}-\d{2}-\d{2})?\s*→\s*(\d{4}-\d{2}-\d{2})?/)
        const todo = String(text).match(/待办：([^\n]+)/)?.[1]?.trim() ?? ''
        return { status, start: when?.[1] || '', end: when?.[2] || '', todo }
      }
      const list = []
      for (const p of rows) {
        let members = []
        try {
          members = db
            .prepare("SELECT m.id, m.title, m.text FROM edge e JOIN memory m ON m.id = e.src WHERE e.relation = 'part_of' AND e.dst = ?")
            .all(p.id)
        } catch {}
        const parsed = members.map((m) => ({ title: m.title.replace(/^线索：/, ''), ...parse(m.text) }))
        const count = { ongoing: 0, done: 0, blocked: 0, abandoned: 0 }
        for (const m of parsed) if (count[m.status] !== undefined) count[m.status]++
        const dates = parsed.map((m) => m.end || m.start).filter(Boolean).sort()
        const todos = parsed.map((m) => m.todo).filter(Boolean).slice(0, 3)
        list.push({
          id: p.id,
          title: p.title.replace(/^项目：/, ''),
          threads: parsed.length,
          status: count,
          last: dates[dates.length - 1] ?? '',
          first: dates[0] ?? '',
          todos,
          members: parsed.slice(0, 12).map((m) => `${m.title}${m.status ? ` [${m.status}]` : ''}`),
          text: p.text,
        })
      }
      // 只保留真的有线索的项目：没有成员的"项目"是空壳
      let out = list.filter((p) => p.threads > 0)
      if (query) {
        const terms = String(query).toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z]{3,}/gu) ?? []
        const hit = out.filter((p) => terms.some((t) => (p.title + p.text).toLowerCase().includes(t)))
        if (hit.length) out = hit
      }
      // 进行中的排前面，其次按最近活动时间
      const rank = (p) => (p.status.ongoing + p.status.blocked > 0 ? 0 : 1)
      out.sort((a, b) => rank(a) - rank(b) || String(b.last).localeCompare(String(a.last)))
      return { total: out.length, projects: out.slice(0, limit) }
    },
    read: (id, opts = {}) => jsonSafe({
      row: repo.getMemory(db, id),
      edges: repo.edgesOf(db, id, ['related', 'refines', 'contradicts', 'part_of']),
      history: opts.withHistory
        ? (repo.historyOf?.(db, id) ?? db.prepare(
            'select title, text, replaced_at, reason from memory_history where memory_id=? order by replaced_at desc',
          ).all(id))
        : undefined,
    }),
    forget: (id, hard) => {
      if (!repo.getMemory(db, id)) return { ok: false, reason: 'not_found' }
      const out = hard
        ? { ok: true, hard: true, ...repo.hardDelete(db, id) }
        : (repo.setStatus(db, id, 'deleted', Date.now()), { ok: true, hard: false, cascaded: 0 })
      try { audit.record(db, { event: 'delete', memoryId: id, detail: { hard: !!hard } }) } catch {}
      return out
    },
    stats: () => {
      const dbBytes = (() => { try { return fs.statSync(file).size } catch { return 0 } })()
      const hitsRow = db.prepare('select coalesce(sum(hits),0) as h from memory').get()
      const counts = db.prepare(`
        select
          sum(case when kind='digest' then 1 else 0 end) as digests,
          sum(case when status='active' then 1 else 0 end) as active,
          sum(case when status='superseded' then 1 else 0 end) as superseded,
          sum(case when status='expired' then 1 else 0 end) as expired,
          sum(case when status='deleted' then 1 else 0 end) as deleted
        from memory`).get()
      return {
        count: repo.countMemories(db, 'global'),
        active: counts.active ?? 0,
        digests: counts.digests ?? 0,
        superseded: counts.superseded ?? 0,
        expired: counts.expired ?? 0,
        deleted: counts.deleted ?? 0,
        hits: Number(hitsRow?.h ?? 0),
        sizeMB: +(dbBytes / 1048576).toFixed(2),
        // 注入 token 目前不单独计量（由宿主 tokenMeter 负责），保留字段以免破坏调用方。
        injectedTokens: 0,
        vec: vecEnabled(db),
        embedder: embedder ? (embedder.ready() ? 'ready' : 'idle') : 'off',
        embedProvider: embedder?.activeProvider ?? null,
        embedFallback: embedder?.fallbackReason ?? null,
        embedError: embedder?.lastError?.message ?? null,
        trust: trusted ? 'trusted' : 'untrusted',
        observations: Number(db.prepare("SELECT count(*) n FROM memory WHERE kind='observation'").get()?.n ?? 0),
      }
    },
    list: (opts = {}) => repo.listRecent(db, 'global', opts.limit ?? 10),
    export: () => exportJsonl(db),
    import: (text) => importJsonl(db, repo, text, { scope: 'global' }),
    // 配置读写：bundle 插件在设置页拿不到宿主表单，这里是唯一的写入入口
    config: {
      get: () => ({ ...config }),
      set: (key, value) => {
        const v = coerceValue(key, value, DEFAULTS)
        writeOverlay(memoryDir, { ...readOverlay(memoryDir), [key]: v })
        return { ok: true, key, value: v, path: overlayPath(memoryDir) }
      },
      reset: (key) => {
        const current = readOverlay(memoryDir)
        if (key) delete current[key]
        else for (const k of Object.keys(current)) delete current[k]
        writeOverlay(memoryDir, current)
        return { ok: true, removed: Object.keys(current).length }
      },
    },
    observe: (items, opts) => writeObservations(items, opts),
    capture: () => captureDelta(),
    backfillEntities: (limit) => backfillEntities(limit),
    summarize: (limit) => summarizePendingSections(limit),
    // 文件层：agent 按需展开用
    outline: (idOrPath) => {
      const byId = outline(db, idOrPath)
      if (byId) return byId
      const row = db.prepare('SELECT id FROM doc WHERE path = ?').get(String(idOrPath).replace(/\\/g, '/'))
      return row ? outline(db, row.id) : null
    },
    readLines: (relPath, from, to) => readLines(memoryDir, relPath, from, to),
    listDocs: (limit = 10) => db.prepare(
      'SELECT id, path, kind, title, line_count, updated_at FROM doc ORDER BY updated_at DESC LIMIT ?',
    ).all(limit),
    trust: () => {
      trustDir(memoryDir)
      trusted = true
      try { audit.record(db, { event: 'trust', detail: { dir: memoryDir } }) } catch {}
      return { ok: true, dir: memoryDir }
    },
  }

  for (const tool of createTools(deps)) ctx.tools.register(tool)
  ctx.commands.register(createCommands(deps))

  // ---- M3：压缩事件 → digest 入库；压缩后让 L1 重新注入 ----
  // 当前活跃会话：工具调用拿不到 session 上下文，靠 pre-step/created 记住。
  let activeSessionId = null

  // ---- observation 抽取（实验特性，默认关） ----
  const OBSERVE_MAX_CHARS = 12000

  /** 记住本会话最近的消息，供压缩时抽取用（只留尾部，按字符封顶）。 */
  function rememberTranscript(st, messages) {
    if (!Array.isArray(messages) || !messages.length) return
    const turns = st.transcript ?? (st.transcript = [])
    for (const m of messages) {
      if (m?.role !== 'user' && m?.role !== 'assistant') continue
      const text = (Array.isArray(m.content) ? m.content : [])
        .map((b) => (b?.type === 'text' ? b.text : ''))
        .join(' ')
        .trim()
      if (!text) continue
      const last = turns[turns.length - 1]
      // 同一条消息在多次 pre-step 里会重复出现，按"角色+正文"去重尾部
      if (last && last.speaker === m.role && last.text === text) continue
      turns.push({ speaker: m.role === 'user' ? 'user' : 'assistant', text, at: Date.now() })
    }
    let total = 0
    for (const t of turns) total += t.text.length
    while (total > OBSERVE_MAX_CHARS && turns.length > 1) total -= turns.shift().text.length
    if (turns.length > 200) turns.splice(0, turns.length - 200)
  }

  /** 调模型：只在显式配置了 provider/model 且宿主有 llm 服务时可用。 */
  async function callObserveModel(system, user) {
    // 必须用可选访问：插件 inject 只有 tools/commands，直接写 ctx.llm 会拿到 undefined，
    // 于是 captureDelta 在 try/catch 里静默失败——真机上表现为"捕获永远不触发"。
    const llm = ctx.get?.('llm') ?? ctx.llm
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('llm service unavailable（插件需要宿主提供 llm.stream）')
    }
    const answers = []
    for await (const chunk of llm.stream({
      provider: config.observeProvider,
      model: config.observeModel,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0,
      maxTokens: 2048,
      purpose: 'loom-observe',
    })) {
      if (chunk?.type === 'text-delta') answers.push(chunk.text)
    }
    return answers.join('')
  }

  /** 写入一批 observation（供 deps 与压缩路径共用）。 */
  async function writeObservations(items, opts = {}) {
    const rows = observationRows(items, {
      when: opts.when ?? '',
      sessionId: opts.sessionId ?? null,
      now: Date.now(),
    }).map((r, i) => ({
      ...r,
      date: String(opts.when ?? '').trim(),
      score: items[i]?.score,
      scoreSource: items[i]?.scoreSource,
    }))
    let inserted = 0
    for (const r of rows) {
      const row = makeRow(
        {
          kind: 'observation',
          title: r.title,
          // 正文前缀事件日期：注入渲染只显示 created_at（入库时间），
          // 而回答"什么时候"需要的是事件时间。embed_text 也带同一日期。
          text: r.date ? `${r.date}: ${r.text}` : r.text,
          speaker: r.speaker,
          evidence_dia: r.evidenceDia,
          embed_text: r.embedText,
          score: r.score ?? null,
          score_source: r.scoreSource ?? null,
        },
        { scope: 'global', sessionId: r.sessionId, now: r.createdAt ?? Date.now() },
      )
      const out = repo.insertMemory(db, row)
      if (!out.inserted) continue
      await indexRow(row)
      inserted++
      // 观察也要进实体层：否则实体通道永远看不到捕获产生的内容。
      // 注意用已插入的 row（它带 id），不是还没落库的 r。
      try {
        linkEntities(db, row.id, `${row.title}\n${row.text}`)
      } catch {}
    }
    return { inserted, total: rows.length }
  }

  /**
   * 增量捕获（"增备"语义）：把**上次捕获之后**新增的对话抽成记忆。
   *
   * 与 compaction 抽取的区别：那条是"压缩时补一次"，这条是"每次写入前补一段"。
   * 游标存 session_cursor.last_capture_n（消费到第几条 transcript），
   * 所以不会重复消费，也不会漏掉两次写入之间的内容。
   *
   * 没配模型时直接跳过——不猜路由、不偷偷花钱。
   */
  /**
   * L0：把增量对话写进 append-only 会话文件 + chunk 索引（**不需要模型**）。
   * 返回写入的节数。这是"会话扩展 +7.2"的原料，之前因为没有模型就整段跳过。
   */
  async function writeSessionLayer(turns, from, sessionId, { summarize = true } = {}) {
    const delta = turns.slice(from)
    if (!delta.length) return { sections: 0 }
    try {
      const plan = planSessionFiles(delta, { sessionId })
      let sections = 0
      for (const f of plan.files) {
        const head = ensureDoc(db, memoryDir, {
          relPath: f.relPath, kind: 'session', title: `会话 ${f.day}`, sessionId, now: Date.now(),
        })
        const docId = head.id
        for (const sec of f.sections) {
          const out = appendSection(db, memoryDir, docId, { title: sec.title, body: sec.body, now: Date.now() })
          sections++
          try {
            upsertChunkFts(db, { id: out.chunkId, title: sec.title, summary: null, body: sec.body })
            if (embedder?.ready()) {
              embedder.embed([`${sec.title}\n${sec.body.slice(0, 1200)}`])
                .then((v) => { if (v?.[0]?.dense) upsertChunkVector(db, out.chunkId, v[0].dense) })
                .catch?.(() => {})
            }
          } catch (err) {
            ctx.logger?.warn?.(`[loom] chunk index failed: ${err?.message ?? err}`)
          }
        }
      }
      renderIndex(db, memoryDir)
      return { sections }
    } catch (err) {
      ctx.logger?.warn?.(`[loom] L0 write failed: ${err?.message ?? err}`)
      return { sections: 0, error: String(err?.message ?? err) }
    }
  }

  async function captureDelta() {
    const sid = activeSessionId
    const hasModel = Boolean(config.observeProvider && config.observeModel)
    // 两个条件同时不满足时，优先报"未配置模型"——那是用户唯一能动手修的事。
    if (!sid) return { skipped: hasModel ? 'no-session' : 'no-model' }
    const turns = states.get(sid)?.transcript ?? []
    const cur = db.prepare('SELECT last_capture_n, last_l0_n FROM session_cursor WHERE session_id = ?').get(sid)
    const from = Number(cur?.last_capture_n ?? 0)
    const l0From = Number(cur?.last_l0_n ?? 0)

    // ---- L0（不需要模型）：只要能凑够最小轮数就写 ----
    let l0 = { sections: 0 }
    if (turns.length - l0From >= K.CAPTURE_MIN_TURNS) {
      l0 = await writeSessionLayer(turns, l0From, sid)
      try {
        db.prepare(
          `INSERT INTO session_cursor(session_id, last_capture_at, last_capture_n, last_l0_n, updated_at)
           VALUES(?,?,?,?,?)
           ON CONFLICT(session_id) DO UPDATE SET
             last_capture_at = excluded.last_capture_at,
             last_l0_n       = excluded.last_l0_n,
             updated_at      = excluded.updated_at`,
        ).run(sid, Date.now(), from, turns.length, Date.now())
      } catch (err) {
        ctx.logger?.warn?.(`[loom] L0 cursor failed: ${err?.message ?? err}`)
      }
    }

    // ---- observation（需要模型）：没配就只报告 L0 的结果 ----
    if (!hasModel) {
      return { skipped: 'no-model', l0: l0.sections ?? 0 }
    }
    if (turns.length - from < K.CAPTURE_MIN_TURNS) {
      return { skipped: 'too-small', pending: turns.length - from, l0: l0.sections ?? 0 }
    }
    const delta = turns.slice(from)
    // 事件日期取增量首条消息的时间（first-seen 近似）。
    // 必须同时进 embedding 与正文：只进 embedding 时 reader 看不到日期，时序题会崩（实测 0.278→0.045）。
    const when = delta[0]?.at ? new Date(delta[0].at).toISOString().slice(0, 10) : ''
    const session = {
      when,
      turns: delta.map((t, i) => ({ diaId: `c${from + i + 1}`, speaker: t.speaker, text: t.text })),
    }
    // 补节摘要（索引键）：放在这里而不是 writeSessionLayer 里——
    // chunk 可能是 pre-step 的轮中刷新写的（那时不调模型），
    // 摘要必须由 capture 统一补，否则那些节永远没有索引键。
    summarizePendingSections(10).catch?.(() => {})

    const res = await extractObservations(callObserveModel, session)
    if (!res.ok) return { skipped: res.reason }

    const accepted = []
    for (const item of res.items) {
      const base = heuristicScore({ category: 'fact', title: String(item.fact).slice(0, 40), text: item.fact })
      // 多来源聚合加权：合并了 N 轮信息的观察，信息密度更高（实测非对抗 +6.1）。
      // 幅度小（每多一源 +0.02，上限 +0.10），与归并抬权同理。
      const sources = Math.max(1, Number(item.diaCount ?? String(item.dia ?? '').split(',').filter(Boolean).length) || 1)
      const score = Math.min(1, base + 0.02 * Math.min(5, sources - 1))
      if (score < K.SCORE_THRESHOLD) continue
      accepted.push({ ...item, score, scoreSource: 'heuristic' })
    }
    if (accepted.length) await writeObservations(accepted, { sessionId: sid, when })

    db.prepare(
      `INSERT INTO session_cursor(session_id, last_capture_at, last_capture_n, updated_at)
       VALUES(?,?,?,?)
       ON CONFLICT(session_id) DO UPDATE SET
         last_capture_at = excluded.last_capture_at,
         last_capture_n  = excluded.last_capture_n,
         updated_at      = excluded.updated_at`,
    ).run(sid, Date.now(), turns.length, Date.now())

    return { consumed: delta.length, written: accepted.length, dropped: res.items.length - accepted.length, l0: l0.sections ?? 0 }
  }

  /**
   * 给节补摘要（索引键）。
   *
   * 用途：让这一节"更容易被检索到"。**不注入摘要本身**——
   * LongMemEval 实测：把原文换成摘要当检索键，recall 掉 13.4pp；
   * 而把摘要拼进索引键，recall +2.6pp、QA +4.4pp。所以摘要只做键。
   *
   * 没配模型时直接跳过（不猜路由、不偷偷花钱）。
   */
  async function summarizePendingSections(limit = 20) {
    if (!config.observeProvider || !config.observeModel) return { skipped: 'no-model' }
    const rows = chunksNeedingSummary(db, limit)
    if (!rows.length) return { summarized: 0, pending: 0 }
    let done = 0
    for (const row of rows) {
      const t = chunkText(memoryDir, db, row.id)
      if (!t || !t.body.trim()) { setChunkSummary(db, row.id, '(空)'); continue }
      try {
        const reply = await callObserveModel(
          'Summarize the following section of a work log in ONE sentence (≤60 Chinese chars or ≤25 words). ' +
            'Keep concrete specifics: names, commands, paths, numbers, dates. Output only the sentence.',
          `标题：${t.title}\n\n正文：\n${t.body.slice(0, 4000)}`,
        )
        const line = String(reply ?? '').trim().split('\n').filter(Boolean).pop() ?? ''
        setChunkSummary(db, row.id, line || t.title)
        done++
      } catch (err) {
        ctx.logger?.warn?.(`[loom] summarize failed for chunk ${row.id}: ${err?.message ?? err}`)
      }
    }
    return { summarized: done, pending: Math.max(0, rows.length - done) }
  }

  function maybeObserve(sessionId, summaryText = '') {
    if (!config.observeOnCompaction) return
    if (!config.observeProvider || !config.observeModel) return
    const llm = ctx.get?.('llm') ?? ctx.llm
    if (!llm || typeof llm.stream !== 'function') return
    const st = states.get(sessionId)
    const turns = st?.transcript ?? []
    // 回退：transcript 为空（刚重启、或压缩发生在 pre-step 之前）时，
    // 用压缩摘要本身当唯一一轮对话。压缩摘要就是"被浓缩的会话内容"，
    // 拿它抽 observation 比直接放弃更合理——真机上已经发生过"压缩0 条观察"。
    const fallback = String(summaryText ?? '').trim()
    if (turns.length < 2 && fallback.length >= 80) {
      const whenFb = new Date().toISOString().slice(0, 10)
      const sessionFb = {
        when: whenFb,
        turns: [{ diaId: 'compact', speaker: 'user', text: fallback.slice(0, 4000) }],
      }
      Promise.resolve()
        .then(() => extractObservations(callObserveModel, sessionFb))
        .then((res) => (res.ok ? writeObservations(res.items, { sessionId, when: whenFb }) : null))
        .then((out) => {
          if (out?.inserted) ctx.logger?.info?.(`[loom] observed ${out.inserted} 条（来自压缩摘要）`)
          else ctx.logger?.info?.('[loom] observe: 压缩摘要未产出观察')
        })
        .catch((err) => ctx.logger?.warn?.(`[loom] observe(summary) failed: ${err?.message ?? err}`))
      return
    }
    if (turns.length < 2) return
    const when = turns[0]?.at ? new Date(turns[0].at).toISOString().slice(0, 10) : ''
    const session = {
      when,
      turns: turns.map((t, i) => ({ diaId: `s${i + 1}`, speaker: t.speaker, text: t.text })),
    }
    Promise.resolve()
      .then(() => extractObservations(callObserveModel, session))
      .then((res) => (res.ok ? writeObservations(res.items, { sessionId, when: session.when }) : null))
      .then((out) => {
        if (out?.inserted) ctx.logger?.info?.(`[loom] observed ${out.inserted} 条（session=${sessionId}）`)
      })
      .catch((err) => ctx.logger?.warn?.(`[loom] observe failed: ${err?.message ?? err}`))
  }

  // compaction/* 是 SessionEvent（不是 Host 事件），必须走 session/event 过滤。
  const digestDeps = {
    db,
    repo,
    now: () => Date.now(),
    scope: 'global',
    onIndexed: (row) => indexRow(row),
  }

  ctx.on('session/event', (session, event) => {
    if (!event || typeof event.type !== 'string') return
    const sessionId = String(session?.id ?? '')
    if (event.type === 'compaction/summary') {
      // 事件里没有 summarySeq（那是 CompactionResult 字段，等于 summary 事件自身的 seq），
      // 用 event.seq 补上，保证 digest 的 source_seq 是真实序号。
      const payload = { ...event.data, summarySeq: event.seq }
      Promise.resolve(ingestDigest(digestDeps, payload, sessionId)).catch((err) =>
        ctx.logger?.warn?.(`[loom] digest failed: ${err?.message ?? err}`),
      )
      // 压缩是"抽取 observation"的天然时机：这一刻正在丢弃历史，且不需要额外触发点。
      // 默认关闭；开启必须显式给出 provider/model（插件不猜路由），且宿主提供 llm 服务。
      // 把摘要正文取出来，供 transcript 为空时回退使用
      const summaryText = (() => {
        const blocks = Array.isArray(event.data?.summary) ? event.data.summary : []
        return blocks.filter((b) => b?.type === 'text').map((b) => b.text).join('\n').trim()
      })()
      maybeObserve(sessionId, summaryText)
      return
    }
    if (event.type === 'compaction/end') {
      // 压缩把旧消息压掉了：下一个 pre-step 必须重新注入 L1，否则"压缩即失忆"
      const st = states.get(sessionId)
      if (st) st.l1Done = false
    }
  })

  // ---- 新会话：清配额与 seen ----
  ctx.on('agent/created', async ({ agent }) => {
    activeSessionId = String(agent?.id ?? '') || null
    const st = stateOf(agent)
    st.l1Done = false
    st.seen.clear()
    quota.count = 0
    ensureModel()        // 后台预热，不阻塞
    // M3：廉价维护在会话开始跑一次（过期/裁剪/GC），失败不影响对话
    sweep({ db, repo, now: Date.now() }).catch?.((err) =>
      ctx.logger?.warn?.(`[loom] sweep failed: ${err?.message ?? err}`),
    )
    // 回填：模型就绪前写入的行只标了 pending，这里补编码。
    // 不阻塞会话；失败只记日志，下次会话再试。
    // 链路健康度监控：归并/取代/建边这些"应该会发生但可能永远不发生"的动作。
    // 连续为 0 就说明写入路径被绕过了（我们真机上就发生过：80/97 条走的是扫描脚本）。
    try {
      const before = db.prepare(
        `SELECT (SELECT count(*) FROM edge) AS edges,
                (SELECT count(*) FROM memory_history) AS hist,
                (SELECT count(*) FROM memory WHERE status = 'superseded') AS sup`,
      ).get()
      setTimeout(() => {
        try {
          const after = db.prepare(
            `SELECT (SELECT count(*) FROM edge) AS edges,
                    (SELECT count(*) FROM memory_history) AS hist,
                    (SELECT count(*) FROM memory WHERE status = 'superseded') AS sup`,
          ).get()
          const d = {
            edges: Number(after.edges) - Number(before.edges),
            history: Number(after.hist) - Number(before.hist),
            superseded: Number(after.sup) - Number(before.sup),
          }
          ctx.logger?.info?.(`[loom] pipeline delta: ${JSON.stringify(d)}`)
          if (d.edges === 0 && d.history === 0 && Number(before.edges) === 0) {
            ctx.logger?.warn?.('[loom] 归并/取代链路从未触发过 —— 检查写入是否都走了 writeMemory')
          }
        } catch { /* 监控失败不影响主流程 */ }
      }, 2000)
    } catch { /* 忽略 */ }

    try { sweepDormant(db, { limit: 300 }) } catch (err) {
      ctx.logger?.warn?.(`[loom] dormant sweep failed: ${err?.message ?? err}`)
    }
    drainBackfill().catch?.((err) =>
      ctx.logger?.warn?.(`[loom] backfill failed: ${err?.message ?? err}`),
    )
    // 实体层自愈：历史/导入的行没有 memory_entity，这里补
    try {
      const r = backfillEntities()
      if (r.linked) ctx.logger?.info?.(`[loom] entity backfill: ${r.linked}/${r.scanned}`)
    } catch (err) {
      ctx.logger?.warn?.(`[loom] entity backfill failed: ${err?.message ?? err}`)
    }
  })

  /**
   * 实体层自愈：给"还没有实体关联"的记忆补建关联。
   *
   * 为什么需要：历史数据（以及批量导入/扫描脚本写入的行）绕过了 deps.remember，
   * 那条路径上才会建实体。没有自愈，老记忆永远不进实体通道。
   */
  function backfillEntities(limit = 300) {
    const rows = db.prepare(
      `SELECT m.id, m.title, m.text FROM memory m
        WHERE m.status = 'active'
          AND NOT EXISTS (SELECT 1 FROM memory_entity me WHERE me.memory_id = m.id)
        LIMIT ?`,
    ).all(limit)
    let linked = 0
    for (const row of rows) {
      try {
        if (linkEntities(db, row.id, `${row.title}\n${row.text}`) > 0) linked++
      } catch (err) {
        ctx.logger?.warn?.(`[loom] entity backfill failed for ${row.id}: ${err?.message ?? err}`)
      }
    }
    return { scanned: rows.length, linked }
  }

  /**
   * 把 embed_state='pending' 的行补上向量/稀疏。
   *
   * 为什么需要：写入时模型可能还没加载完（或当时后端是 off），此时只留 pending。
   * 以前只有注释说"backfill 会补"，实际没有实现，导致开着后端也永远检索不到老记忆。
   */
  async function backfillPending(limit = 50) {
    if (!embedder) return { indexed: 0, reason: 'no-embedder' }
    // 回填是后台任务，可以等很久：DML 首次加载实测 4.1s，而原来的 5s 预算
    // 在冷启动 + 其他初始化并行时经常踩线，于是整轮被跳过（表现为"开了后端也检索不到老记忆"）。
    const budget = Number(process.env.LOOM_EMBED_LOAD_TIMEOUT_MS ?? 0) > 0
      ? Number(process.env.LOOM_EMBED_LOAD_TIMEOUT_MS)
      : 20_000
    await readyEmbedder(budget)
    if (!embedder.ready()) {
      const why = embedUnavailableReason(config)
      ctx.logger?.warn?.(`[loom] backfill 跳过：embedder 未就绪（等 ${budget}ms；原因 ${why}）`)
      return { indexed: 0, reason: 'not-ready', why }
    }
    const rows = db
      .prepare("SELECT * FROM memory WHERE embed_state = 'pending' AND status = 'active' LIMIT ?")
      .all(limit)
    let indexed = 0
    for (const row of rows) {
      try {
        const e = await embed1(embedder, embedInputFor(row), 5000)
        if (!e) continue
        upsertVector(db, row.id, e.dense)
        if (e.sparse?.length) upsertSparse(db, row.id, e.sparse)
        db.prepare("UPDATE memory SET embed_state = 'ok' WHERE id = ?").run(row.id)
        indexed++
      } catch (err) {
        ctx.logger?.warn?.(`[loom] backfill row ${row.id} failed: ${err?.message ?? err}`)
      }
    }
    if (indexed) ctx.logger?.info?.(`[loom] backfilled ${indexed} 条向量`)
    // 顺手预热线索向量缓存：冷启动时第一次 memory_threads 要 45 秒，
    // 在这里后台算完，用户就不会撞上那次卡顿。
    ;(async () => {
      try {
        const rows = db
          .prepare("SELECT id, title, text FROM memory WHERE title LIKE '线索：%' AND status = 'active'")
          .all()
        for (let i = 0; i < rows.length; i += 32) {
          const slice = rows.slice(i, i + 32)
          const vecs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
          for (let j = 0; j < slice.length; j++) {
            const v = vecs[j]?.dense
            if (v) threadCache.set(slice[j].id, Float32Array.from(v))
          }
        }
        threadCache.count = rows.length
        if (rows.length) ctx.logger?.info?.(`[loom] 预热线索向量 ${rows.length} 条`)
      } catch { /* 预热失败不影响主流程 */ }
    })()
    return { indexed }
  }

  /**
   * 后台回填循环：把 embed_state='pending' 的行一次性补完。
   *
   * 为什么需要：回填原本只在 agent/created 触发一次（且单轮上限 50），
   * 于是"插件启动时库里已有数据"或"积压超过 50 条"的场景永远补不完，
   * 表现为向量通道静默失效——而用户看到的只是"检索不准"。
   */
  async function drainBackfill(maxRounds = 40, perRound = 50) {
    let total = 0
    for (let i = 0; i < maxRounds; i++) {
      let r
      try {
        r = await backfillPending(perRound)
      } catch (err) {
        ctx.logger?.warn?.(`[loom] drainBackfill 失败: ${err?.message ?? err}`)
        break
      }
      if (!r || r.reason) break           // 没 embedder / 未就绪：直接放弃，不空转
      total += r.indexed ?? 0
      if ((r.indexed ?? 0) < perRound) break
      await sleep(50)
    }
    if (total) ctx.logger?.info?.(`[loom] 启动回填完成：${total} 条`)
    return { indexed: total }
  }

  // 启动即回填：不依赖"新开一个会话"这个时机。
  // 注意是后台跑（setTimeout 0），不阻塞插件加载。
  setTimeout(() => {
    drainBackfill().catch?.((err) => ctx.logger?.warn?.(`[loom] 启动回填异常: ${err?.message ?? err}`))
  }, 0).unref?.()

  /** 体检：把"向量通道到底在不在工作"变成可查询的事实。 */
  function doctor() {
    const count = (sql, ...args) => {
      try { return Number(db.prepare(sql).get(...args)?.c ?? 0) } catch { return -1 }
    }
    return {
      embedBackend: config.embedBackend,
      embedModelPath: config.embedModelPath || '(default)',
      ready: !!embedder?.ready?.(),
      reason: embedder?.ready?.() ? null : embedUnavailableReason(config),
      vecTable: vecEnabled(db),
      memories: count("SELECT count(*) c FROM memory WHERE status = 'active'"),
      pending: count("SELECT count(*) c FROM memory WHERE embed_state = 'pending' AND status = 'active'"),
      vectors: count('SELECT count(*) c FROM memory_vec'),
      sparse: count('SELECT count(DISTINCT memory_id) c FROM sparse_term'),
    }
  }

  // ---- 首轮 L1 + 条件 L2 ----
  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, messages } = payload
    activeSessionId = String(agent?.id ?? '') || null
    const st = stateOf(agent)
    const decision = await next()
    if (decision?.kind === 'enter') rememberTranscript(st, decision.messages)
    // ★ 会话进行中就落盘：以前 L0 只在 memory_remember / /memory capture 时写，
    //   于是"用户从不调 remember"的会话，原文永远不会写进文件层（chunk 也就永远为空）。
    //   这里按轮数节流触发（够 CAPTURE_MIN_TURNS 才写），不阻塞当前轮。
    if (activeSessionId) {
      try {
        const turns = st.transcript ?? []
        if (turns.length >= K.CAPTURE_MIN_TURNS) {
          const cur = db.prepare('SELECT last_l0_n, last_capture_n FROM session_cursor WHERE session_id = ?').get(activeSessionId)
          const done = Number(cur?.last_l0_n ?? 0)
          if (turns.length - done >= K.CAPTURE_MIN_TURNS && !st.l0Busy) {
            st.l0Busy = true
            try {
              // 同步等它完成：只写本地文件 + FTS，不调模型（summarize:false），
              // 等待的代价远小于"异步竞态让行为不可复现"。
              const r = await writeSessionLayer(turns, done, activeSessionId, { summarize: false })
              if (r?.sections) {
                db.prepare(
                  `INSERT INTO session_cursor(session_id, last_capture_at, last_capture_n, last_l0_n, updated_at)
                   VALUES(?,?,?,?,?)
                   ON CONFLICT(session_id) DO UPDATE SET last_l0_n = excluded.last_l0_n, updated_at = excluded.updated_at`,
                ).run(activeSessionId, Date.now(), Number(cur?.last_capture_n ?? 0), turns.length, Date.now())
              }
            } catch (err) {
              ctx.logger?.warn?.(`[loom] L0 flush failed: ${err?.message ?? err}`)
            } finally {
              st.l0Busy = false
            }
          }
        }
      } catch { /* 落盘失败不影响本轮对话 */ }
    }
    if (!config.autoInject) return decision
    if (!trusted) return decision          // 信任门：来源未确认的库不注入
    if (!decision || decision.kind !== 'enter') return decision

    let l1 = []
    if (!st.l1Done) {
      l1 = deps.list({ limit: K.L1_MAX_ITEMS })
        .filter((r) => r.pinned || r.category === 'user')
        .slice(0, K.L1_MAX_ITEMS)
        .map(toBrief)
      st.l1Done = true
    }

    let l2 = []
    let blocks = []
    const q = buildQuery((messages || []).map((m) => ({ role: m.role, content: m.content })))
    if (q.ftsQuery) {
      await readyEmbedder(K.EMBED_TIMEOUT_MS)   // 交互路径最多等 200ms，等不到走词法
      const res = await retrieve(q, {
        includeSuperseded: q.wantsHistory,
        seen: st.seen,
        limit: config.injectMaxItems,
      })
      const { admitted, picked } = res
      blocks = admitted ? (res.blocks ?? []) : []
      if (admitted && picked.length) {
        // picked 是排序候选（{id, final, row}），必须取 .row 才能拿到 title/text
        l2 = picked.map((c) => toBrief(c.row))
        for (const it of l2) st.seen.add(it.id)
        repo.touchHits(db, l2.map((x) => x.id), Date.now())
        // 双强度：成功注入 = 一次提取练习。这是 S 增长的主要来源之一，
        // 也是"越用越牢"的机制（只是被检索到但没进上下文的不算）。
        for (const x of l2) { try { recordEvent(db, x.id, 'retrieve_ok', Date.now()) } catch {} }
      }
    }

    // 独立偏好层：偏好不参与打分竞争，单独一块常驻（固定小预算）。
    // 理由：问"推荐个酒店"时，"用户喜欢高层"在词法上完全匹配不上——
    // 靠检索命中偏好是撞运气，常驻才是设计。
    let prefText = ''
    try {
      const prefs = selectPreferences(db, { max: K.PREF_MAX_ITEMS })
      prefText = renderPreferences(prefs, K.PREF_CHARS)
    } catch { /* 偏好取不到不影响其他 */ }

    // 教训强触发：不靠检索命中，靠"用户是不是要动手"。
    // 事实是"问到了才需要"，教训是"做之前就该看到"——上一次踩过的坑，
    // 这次往往不会用坑的名字来提问。
    let lessonText = ''
    try {
      const lastUser = [...(messages || [])].reverse().find((m) => m?.role === 'user')
      const said = typeof lastUser?.content === 'string'
        ? lastUser.content
        : (Array.isArray(lastUser?.content) ? lastUser.content.map((b) => b?.text ?? '').join(' ') : '')
      const actionish = looksLikeActionIntent(said)
      const want = actionish ? K.LESSON_MAX_ITEMS_ACTION : K.LESSON_MAX_ITEMS
      const pool = selectLessons(db, { max: 60, minScore: K.LESSON_MIN_SCORE })
      // 首选语义匹配（用户不说坑的名字时，词法必然失效——实测 33% vs 47%）；
      // 拿不到向量就退回"弱相关 + 价值"。
      let lessons = []
      try {
        if (embedder?.ready() && said) {
          const e = await embed1(embedder, said, K.EMBED_TIMEOUT_MS)
          if (e?.dense) {
            const missing = pool.filter((r) => !lessonCache.has(r.id))
            for (let i = 0; i < missing.length; i += 32) {
              const slice = missing.slice(i, i + 32)
              const vecs = await embedder.embed(slice.map((r) => `${r.title ?? ''}\n${r.text ?? ''}`))
              for (let j = 0; j < slice.length; j++) {
                const v = vecs[j]?.dense
                if (v) lessonCache.set(slice[j].id, Float32Array.from(v))
              }
            }
            lessons = rankLessonsByVector(pool, e.dense, lessonCache, { max: want })
          }
        }
      } catch { /* 语义匹配失败就走下面的兜底 */ }
      if (!lessons.length) lessons = rankLessons(pool, said, { max: want })
      lessonText = renderLessons(lessons, K.LESSON_CHARS)
    } catch { /* 教训取不到不影响其他 */ }

    // 值历史：回答"以前是多少、什么时候变的"——只有 valid_to 答不出来。
    let historyText = ''
    try {
      const lines = []
      const seenKeys = new Set()
      for (const it of l2) {
        const row = repo.getMemory?.(db, it.id)
        const key = row?.value_key
        // 同一属性线只渲染一次：两条命中行往往属于同一条线，
        // 不去重就会把同一条历史重复贴两遍（实测出现过）。
        if (key && seenKeys.has(key)) continue
        const h = row ? historyTextFor(db, row, K.VALUE_HISTORY_MAX, K.VALUE_HISTORY_CHARS) : ''
        if (h) { if (key) seenKeys.add(key); lines.push(`· ${h}`) }
      }
      historyText = lines.join('\n')
    } catch { /* 值历史失败不影响注入 */ }

    if (!l1.length && !l2.length && !blocks.length && !prefText && !lessonText) return decision

    const budget = budgetFor(tier(0.4))
    let text = render({ l1, l2, budget, conflicts: [] })
    // 注入块始终以【记忆】开头（既有契约，别的地方按这个贴标签）。
    // 偏好是"背景"，放在记忆行之前；值历史是"补充"，放在之后。
    const memoryHeader = '【记忆】'
    if (text.startsWith(memoryHeader)) {
      const body = text.slice(memoryHeader.length)
      // 顺序：偏好（背景）→ 教训（防错）→ 事实（证据）。教训在事实之前，
      // 因为它的作用是"动手前先看一眼"，不是"回答时的补充材料"。
      text = `${memoryHeader}${prefText ? `\n（偏好）${prefText}` : ''}${lessonText ? `\n（教训·动手前先看）${lessonText}` : ''}${body}`
    } else if (prefText) {
      text = `${memoryHeader}\n（偏好）${prefText}${text ? `\n\n${text}` : ''}`
    }
    if (historyText) text += `\n\n【值历史】\n${historyText}`
    // 原文块：给 reader 补上事实层削掉的指代、时间、跨话题桥接。
    // 块按行号读回，带文件名里的绝对日期；总字符有硬上限（多给反而降分）。
    if (blocks.length) {
      const lines = blocks.map((b) => {
        const head = `· ${b.path} L${b.startLine}-${b.endLine}${b.date ? ` (${b.date})` : ''}`
        return `${head}\n${b.text}`
      })
      text += `${text ? '\n\n' : ''}【相关原文】\n${lines.join('\n\n')}`
    }
    // 追加到批次尾部（与 dsh-ops 的 step-tail 一致），而不是插到最新 user 消息之前
    return { kind: 'enter', messages: [...decision.messages, await memoryMessage(text)] }
  })
}

/** 编码请求的超时闸：模型卡住时不要让检索/写入一直挂着。 */
function embedSignal(ms) {
  const ac = new AbortController()
  const t = setTimeout(() => ac.abort(), ms)
  t.unref?.()
  return { signal: ac.signal, done: () => clearTimeout(t) }
}

async function embed1(embedder, text, ms = K.EMBED_TIMEOUT_MS) {
  const { signal, done } = embedSignal(ms)
  try {
    const out = await embedder.embed([text], signal)
    return out?.[0] ?? null
  } finally {
    done()
  }
}

function dedupeById(hits) {
  const seen = new Set()
  return hits.filter((h) => (seen.has(h.id) ? false : seen.add(h.id)))
}

/** 可被 unref 的 sleep：否则竞速超时会让进程多挂 budgetMs 才退出。 */
function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    t.unref?.()
  })
}

/**
 * 构造注入用的 user 消息。
 *
 * 对齐已发布插件（dsh-ops 的 registerStepTailProvider）的做法：
 *   - 用宿主工厂 `@deepseek-ai/dsh-llm` 的 `createUserMessage({source, content})`，
 *     由宿主补 id/role，而不是自己拼一个"看起来像"的对象；
 *   - `source.kind` 用插件自有命名空间（'dsh-loom:memory'），让消费方能识别这不是用户说的；
 *   - **追加到批次尾部**（框架语义是"accepted nonempty user-message batch"）。
 *
 * 宿主模块只在真正注入时才 import：测试环境没有 `@deepseek-ai/*`，走 fallback 形状。
 */
let hostFactory
async function hostCreateUserMessage() {
  if (hostFactory !== undefined) return hostFactory
  try {
    const llm = await import('@deepseek-ai/dsh-llm')
    hostFactory = typeof llm.createUserMessage === 'function' ? llm.createUserMessage : null
  } catch {
    hostFactory = null
  }
  return hostFactory
}

async function memoryMessage(text) {
  const source = { kind: 'dsh-loom:memory' }
  const content = [{ type: 'text', text }]
  const make = await hostCreateUserMessage()
  if (make) {
    try { return make({ source, content }) } catch { /* 宿主拒绝时退回最小形状 */ }
  }
  // 兜底形状必须自带稳定 id：`user/message` 事件打开时按 `data` 当消息体校验
  // （dsh-session assertMessageEventShape 要求 id 非空字符串、role 与类型一致），
  // 缺 id 虽然能写入，却会让整份日志在下次 open 时被判为损坏、历史加载失败。
  return { id: randomUUID(), role: 'user', content, source }
}