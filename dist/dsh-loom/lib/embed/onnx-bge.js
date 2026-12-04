// ONNX BGE-M3 嵌入后端：dense（1024）+ sparse（逐词元权重）。
//
// 实测依据（design/PLAN.md §2 L0、eval/bench/m0/REPORT.md）：
//   - 模型 `aapot/bge-m3-onnx`，fp32，权重 ≈2.27 GB；目录内是 model.onnx + model.onnx.data（外置权重）。
//   - 图输入 input_ids / attention_mask；图输出 dense_vecs / sparse_vecs / colbert_vecs。
//   - `sparse_vecs` 形状是 [B,S,1]，**每个词元一个权重**，不是 [B,vocab]。
//     所以必须用 input_ids 做散射累加（同 id 相加）才得到 {token_id: weight}；
//     它只给输入里实际出现的词元打分（不是 SPLADE，没有词表扩展）。
//   - 执行设备 DirectML 11.8 ms、CPU 56.1 ms（M0）；dml 不可用时回落 cpu。
//
// 三条硬约束（对应 M2 分工）：
//   1) 可选依赖懒加载：onnxruntime-node / @huggingface/transformers 只在 load() 里 await import，
//      装不上抛 DEP_MISSING；package.json 不新增依赖。
//   2) 不自己设超时：K.EMBED_TIMEOUT_MS 由调用方给 signal。加载是**单飞**的：某个调用方
//      超时/abort 不会打断共享的加载，加载仍可在后台完成（PLAN §2 L0），后续调用直接用。
//   3) 失败不静默：状态机 idle → loading → ready / failed；failed 后 load() 重抛同一错误，
//      要重试必须显式 release()（避免每个请求都去碰一次 2.27 GB 的加载）。

import { createRequire } from 'node:module'
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

import { K } from '../core.js'

/** embedder.id：也是 meta.embed_provider 的取值。 */
export const EMBED_ID = 'bge-m3-onnx'
/** 与 store/db.js 的 VEC_DIM 对齐；embedDim 只用于换模型/测试。 */
export const DEFAULT_DIM = 1024
/** aapot 导出的图与外置权重。 */
export const MODEL_FILE = 'model.onnx'
export const MODEL_DATA_FILE = 'model.onnx.data'
/** 默认模型目录：~/.dsh/memory/models/bge-m3。 */
export const DEFAULT_MODEL_DIR = path.join(homedir(), '.dsh', 'memory', 'models', 'bge-m3')
/** tokenizer 走 HF Hub（M0 实测用的就是这个仓库）；模型目录里若有 tokenizer.json 则优先本地。 */
export const DEFAULT_TOKENIZER_ID = 'Xenova/bge-m3'
/** 受支持的执行设备；off 表示不构造 embedder（见 provider.js）。 */
export const BACKENDS = Object.freeze(['off', 'cpu', 'dml'])

const OPTIONAL_DEPS = ['onnxruntime-node', '@huggingface/transformers']
/** 累加前的噪声门限；最终剪枝阈值是 K.SPARSE_MIN_W。 */
const SPARSE_EPS = 1e-6
/** 单条文本截断长度。BGE-M3 支持 8192，但注意力是二次的；512 覆盖标题+正文首段，延迟可控。 */
const DEFAULT_MAX_TOKENS = 512
/** 默认逐条编码。批维能否动态化没有在 M0 验证过，先保守取 1（可用 embedBatchSize 显式打开）。 */
const DEFAULT_BATCH = 1
/**
 * 预热文本：DirectML 首次推理要编译 kernel（实测冷启 232 ms > K.EMBED_TIMEOUT_MS=200），
 * 稳态 13 ms。加载本来就要 1.7~2.3 s，在 load() 里顺带跑一次，能让 ready 之后的第一次
 * 真实调用就落在预算内。deps.warmup=false / config.embedWarmup=false 可关闭。
 */
const WARMUP_TEXT = 'warmup'

// --- 配置与路径 -----------------------------------------------------------

/** schemastery 的 volatile 字段是 getter 包装，取当前值。 */
function rawValue(value) {
  if (value && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

/** 'off' | 'cpu' | 'dml'；未知值返回 null（调用方按不启用处理，并给出可读原因）。 */
export function normalizeBackend(value) {
  const v = rawValue(value)
  if (v === undefined || v === null || v === '') return 'off'
  const s = String(v).trim().toLowerCase()
  return BACKENDS.includes(s) ? s : null
}

/** 维度必须是正整数；缺失/非法时回落到 1024。 */
export function normalizeDim(value, fallback = DEFAULT_DIM) {
  const n = Number(rawValue(value))
  return Number.isInteger(n) && n > 0 ? n : fallback
}

function positiveInt(value) {
  const n = Number(rawValue(value))
  return Number.isInteger(n) && n > 0 ? n : null
}

function expandHome(p) {
  if (p === '~') return homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(homedir(), p.slice(2))
  return p
}

/** 模型目录：config.embedModelPath > LOOM_MODEL_DIR > ~/.dsh/memory/models/bge-m3。 */
export function resolveModelDir(config = {}) {
  const picked = rawValue(config?.embedModelPath) || process.env.LOOM_MODEL_DIR || DEFAULT_MODEL_DIR
  return path.resolve(expandHome(String(picked)))
}

function isFile(p) {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** 同步检查模型目录（不加载依赖，供 /memory stats 与 load() 前置校验共用）。 */
export function inspectModelDir(dir) {
  const target = String(dir)
  const missing = []
  for (const name of [MODEL_FILE, MODEL_DATA_FILE]) {
    if (!isFile(path.join(target, name))) missing.push(name)
  }
  return { ok: missing.length === 0, dir: target, missing }
}

export function modelMissingMessage(dir, missing) {
  const files = missing?.length ? missing.join(' + ') : `${MODEL_FILE} + ${MODEL_DATA_FILE}`
  return (
    `MODEL_MISSING: 模型目录 ${dir} 缺少 ${files}；期望 ${path.join(dir, MODEL_FILE)} 与 ` +
    `${path.join(dir, MODEL_DATA_FILE)}。请把 aapot/bge-m3-onnx 的导出放到该目录，` +
    `或用 embedModelPath / 环境变量 LOOM_MODEL_DIR 指定模型目录。`
  )
}

// --- 可选依赖（懒加载） ---------------------------------------------------

const requirePeek = createRequire(import.meta.url)

/** 同步探测可选依赖是否可解析（只 resolve，不 import，不加载 wasm/native）。 */
export function probeDependencies() {
  const missing = []
  for (const id of OPTIONAL_DEPS) {
    try {
      requirePeek.resolve(id)
    } catch {
      missing.push(id)
    }
  }
  return { ok: missing.length === 0, missing }
}

export function depMissingMessage(missing) {
  const list = (missing ?? []).join('、')
  return (
    `DEP_MISSING: 缺少可选依赖 ${list}（npm i ${(missing ?? []).join(' ')}）。` +
    '向量通道需要这两个包；未安装期间后端不可用，应回落到纯词法检索。'
  )
}

/** 默认运行时加载器：只有真正 load() 时才 import 这两个重包。 */
async function defaultLoadRuntime() {
  let ort
  let hf
  try {
    ort = await import('onnxruntime-node')
  } catch (e) {
    throw createError('DEP_MISSING', depMissingMessage(['onnxruntime-node']), e)
  }
  try {
    hf = await import('@huggingface/transformers')
  } catch (e) {
    throw createError('DEP_MISSING', depMissingMessage(['@huggingface/transformers']), e)
  }
  return {
    InferenceSession: ort.InferenceSession,
    Tensor: ort.Tensor,
    AutoTokenizer: hf.AutoTokenizer,
    env: hf.env,
  }
}

async function createTokenizer(runtime, modelDir) {
  const { AutoTokenizer, env } = runtime ?? {}
  if (!AutoTokenizer || typeof AutoTokenizer.from_pretrained !== 'function') {
    throw new Error('@huggingface/transformers 没有导出 AutoTokenizer.from_pretrained')
  }
  // 镜像只在用户显式设置时生效，不替用户改 transformers.js 的全局网络配置。
  const mirror = process.env.LOOM_HF_MIRROR
  if (mirror && env) env.remoteHost = mirror
  const localTokenizer = path.join(modelDir, 'tokenizer.json')
  const source = isFile(localTokenizer)
    ? modelDir
    : process.env.LOOM_TOKENIZER_ID || DEFAULT_TOKENIZER_ID
  return AutoTokenizer.from_pretrained(source)
}

async function createSession(runtime, modelFile, device, warn) {
  const { InferenceSession } = runtime ?? {}
  if (!InferenceSession || typeof InferenceSession.create !== 'function') {
    throw new Error('onnxruntime-node 没有导出 InferenceSession.create')
  }
  const base = { graphOptimizationLevel: 'all' }
  if (device === 'dml') {
    try {
      const session = await InferenceSession.create(modelFile, {
        ...base,
        executionProviders: ['dml'],
      })
      return { session, provider: 'dml', fallbackReason: null }
    } catch (e) {
      const reason = `DirectML(dml) 不可用，已回落 cpu：${e?.message ?? e}`
      warn?.(`[loom] ${reason}`)
      const session = await InferenceSession.create(modelFile, {
        ...base,
        executionProviders: ['cpu'],
      })
      return { session, provider: 'cpu', fallbackReason: reason }
    }
  }
  const session = await InferenceSession.create(modelFile, {
    ...base,
    executionProviders: ['cpu'],
  })
  return { session, provider: 'cpu', fallbackReason: null }
}

// --- 向量后处理（纯函数，测试可单独调用） ---------------------------------

/**
 * L2 归一化（返回新的 Float32Array）。全零/非有限输入原样保留零向量，不产生 NaN。
 * @param {ArrayLike<number>} vec
 * @param {number} [offset]
 * @param {number} [length]
 * @returns {Float32Array}
 */
export function l2norm(vec, offset = 0, length = (vec?.length ?? 0) - offset) {
  const out = new Float32Array(Math.max(0, length))
  let sum = 0
  for (let i = 0; i < out.length; i++) {
    const v = Number(vec[offset + i])
    if (!Number.isFinite(v)) continue
    out[i] = v
    sum += v * v
  }
  const norm = Math.sqrt(sum)
  if (!(norm > 0) || !Number.isFinite(norm)) return out
  for (let i = 0; i < out.length; i++) out[i] /= norm
  return out
}

/**
 * 用 input_ids 把逐词元权重散射累加成 [tokenId, weight]（同 id 相加）。
 * attention_mask 为 0 的填充位丢弃；权重 <= 1e-6 的位丢弃（含零权特殊符）；
 * skipIds 里的特殊词元（<s>/</s>/<pad>/<unk>/<mask>）一律丢弃：
 * 它们在所有文档里恒定出现且权重不低（实测 </s>=0.19），留在倒排里等于给每次匹配加常数偏置。
 * @param {ArrayLike<number>} ids
 * @param {ArrayLike<number>} weights
 * @param {ArrayLike<number>|null} [mask]
 * @param {Set<number>|null} [skipIds]
 * @returns {Array<[number, number]>} 未排序、未剪枝
 */
export function scatterSparse(ids, weights, mask = null, skipIds = null) {
  const n = Math.min(ids?.length ?? 0, weights?.length ?? 0)
  const agg = new Map()
  for (let i = 0; i < n; i++) {
    if (mask && Number(mask[i]) === 0) continue
    const w = Number(weights[i])
    if (!(w > SPARSE_EPS)) continue
    const id = Number(ids[i])
    if (!Number.isInteger(id) || id < 0) continue
    if (skipIds?.has(id)) continue
    agg.set(id, (agg.get(id) ?? 0) + w)
  }
  return [...agg.entries()]
}

/**
 * 剪枝：丢 < minW，按权重降序取前 maxTerms（同权重按 tokenId 升序，保证跨运行可复现）。
 * @param {Array<[number, number]>} pairs
 * @param {{maxTerms?: number, minW?: number}} [opts]
 */
export function pruneSparse(pairs, opts = {}) {
  const maxTerms = opts.maxTerms ?? K.SPARSE_DOC_TERMS
  const minW = opts.minW ?? K.SPARSE_MIN_W
  const kept = []
  for (const [id, weight] of pairs ?? []) {
    const w = Number(weight)
    if (!Number.isFinite(w) || w < minW) continue
    kept.push([id, w])
  }
  kept.sort((a, b) => b[1] - a[1] || a[0] - b[0])
  return kept.length > maxTerms ? kept.slice(0, maxTerms) : kept
}

// --- 错误 ----------------------------------------------------------------

function createError(code, message, cause) {
  const err = cause === undefined ? new Error(message) : new Error(message, { cause })
  err.code = code
  return err
}

function abortError(signal) {
  const err = createError('ABORTED', 'ABORTED: 嵌入调用被调用方取消（超时由调用方控制）')
  err.name = 'AbortError'
  if (signal && 'reason' in signal && signal.reason !== undefined) err.cause = signal.reason
  return err
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal)
}

/** tokenizer.all_special_ids → Set<number>（拿不到就当空集，不硬编码 XLM-R 的 0/1/2/3）。 */
function toIdSet(value) {
  try {
    const list = Array.isArray(value) ? value : []
    return new Set(list.map(Number).filter((n) => Number.isInteger(n) && n >= 0))
  } catch {
    return new Set()
  }
}

function releaseQuietly(session) {
  if (!session) return
  const fn = typeof session.release === 'function' ? session.release : session.dispose
  if (typeof fn !== 'function') return
  try {
    const r = fn.call(session)
    if (r && typeof r.catch === 'function') r.catch(() => {})
  } catch {
    /* 释放失败不改状态：下次 release() 还能再试 */
  }
}

// --- 批量解码 ------------------------------------------------------------

function buildFeeds(session, enc) {
  const names = session?.inputNames
  const feeds = {}
  if (Array.isArray(names) && names.length) {
    for (const name of names) if (enc?.[name]) feeds[name] = enc[name]
    return feeds
  }
  feeds.input_ids = enc.input_ids
  if (enc.attention_mask) feeds.attention_mask = enc.attention_mask
  return feeds
}

/**
 * 把一次 session.run 的结果拆成逐条 { dense, sparse }。
 * 模型可能有也可能没有 sparse 头：没有就只返回 dense（调用方按可选处理）。
 */
function decodeBatch(result, enc, batchSize, dim, skipIds = null) {
  const dense = result?.dense_vecs
  if (!dense || !dense.data) {
    throw createError(
      'EMBED_OUTPUT_MISSING',
      `EMBED_OUTPUT_MISSING: 模型没有输出 dense_vecs（实际输出：${
        Object.keys(result ?? {}).join(', ') || '空'
      }）`,
    )
  }
  const denseDims = Array.isArray(dense.dims) ? dense.dims : []
  const outBatch = denseDims.length >= 2 ? denseDims[0] : 1
  if (outBatch !== batchSize) {
    throw createError(
      'EMBED_BATCH_SHAPE',
      `EMBED_BATCH_SHAPE: dense_vecs 批维是 ${outBatch}，请求的是 ${batchSize}；` +
        '这个导出可能是固定 batch=1，请把 embedBatchSize 设成 1。',
    )
  }
  const outDim = denseDims.length ? denseDims[denseDims.length - 1] : dense.data.length / batchSize
  if (outDim !== dim) {
    throw createError(
      'EMBED_DIM_MISMATCH',
      `EMBED_DIM_MISMATCH: 模型 dense 维度是 ${outDim}，期望 ${dim}；` +
        '检查 embedDim 是否与 store 的 VEC_DIM 一致（bge-m3 应为 1024）。',
    )
  }

  const out = []
  for (let b = 0; b < batchSize; b++) {
    out.push({ dense: l2norm(dense.data, b * dim, dim), sparse: undefined })
  }

  const sparse = result?.sparse_vecs
  if (!sparse || !sparse.data) return out // 没有 sparse 头：只返回 dense

  const dims = Array.isArray(sparse.dims) ? sparse.dims : []
  const spBatch = dims.length >= 2 ? dims[0] : 1
  const spSeq = dims.length >= 2 ? dims[1] : dims[0]
  const stride = dims.length === 3 ? dims[2] : 1
  if (spBatch !== batchSize) {
    throw createError(
      'EMBED_BATCH_SHAPE',
      `EMBED_BATCH_SHAPE: sparse_vecs 批维是 ${spBatch}，请求的是 ${batchSize}。`,
    )
  }
  if (stride !== 1) {
    throw createError(
      'EMBED_SPARSE_SHAPE',
      `EMBED_SPARSE_SHAPE: sparse_vecs 形状 [${dims.join(',')}] 不是逐词元权重（期望 [B,S,1]），` +
        '拒绝猜测布局，避免把错误权重写进倒排表。',
    )
  }
  if (spSeq * batchSize > sparse.data.length) {
    throw createError(
      'EMBED_SPARSE_SHAPE',
      `EMBED_SPARSE_SHAPE: sparse_vecs 数据长度 ${sparse.data.length} < ${batchSize}×${spSeq}。`,
    )
  }

  const idsAll = enc?.input_ids?.data
  if (!idsAll) {
    throw createError('EMBED_OUTPUT_MISSING', 'EMBED_OUTPUT_MISSING: 缺少 input_ids，无法构造 sparse。')
  }
  const maskAll = enc?.attention_mask?.data ?? null
  for (let b = 0; b < batchSize; b++) {
    const ids = new Array(spSeq)
    const weights = new Array(spSeq)
    const mask = maskAll ? new Array(spSeq) : null
    for (let s = 0; s < spSeq; s++) {
      const at = b * spSeq + s
      ids[s] = Number(idsAll[at])
      weights[s] = Number(sparse.data[at])
      if (mask) mask[s] = Number(maskAll[at])
    }
    out[b].sparse = pruneSparse(scatterSparse(ids, weights, mask, skipIds))
  }
  return out
}

// --- Embedder ------------------------------------------------------------

class OnnxBgeEmbedder {
  #deps
  #state = 'idle' // idle | loading | ready | failed
  #loading = null
  #error = null
  #gen = 0 // release() 代际：loading 期间被 release 时丢弃这次加载结果
  #runtime = null
  #session = null
  #tokenizer = null
  #encode = null
  #activeProvider = null
  #fallbackReason = null

  /**
   * @param {object} [config] { embedBackend, embedModelPath, embedDim, embedMaxTokens, embedBatchSize }
   * @param {object} [deps] 仅供测试/接线注入：{ loadRuntime, batchSize, onWarn }
   */
  constructor(config = {}, deps = {}) {
    const backend = normalizeBackend(config?.embedBackend)
    this.id = EMBED_ID
    this.dim = normalizeDim(config?.embedDim)
    this.device = backend === 'dml' ? 'dml' : 'cpu'
    this.modelDir = resolveModelDir(config)
    this.batchSize = positiveInt(deps.batchSize ?? config?.embedBatchSize) ?? DEFAULT_BATCH
    this.maxTokens = positiveInt(config?.embedMaxTokens) ?? DEFAULT_MAX_TOKENS
    this.warmup = deps.warmup !== false && config?.embedWarmup !== false
    /** 加载后由 tokenizer.all_special_ids 填充；sparse 散射时丢弃这些词元。 */
    this.specialIds = null
    this.#deps = deps
  }

  /** 实际生效的执行设备（'dml' | 'cpu' | null）：dml 失败回落 cpu 后这里能看到。 */
  get activeProvider() {
    return this.#activeProvider
  }

  /** dml 回落原因（可展示在 /memory stats），正常为 null。 */
  get fallbackReason() {
    return this.#fallbackReason
  }

  /** 最近一次加载失败的错误（failed 状态时非空）。 */
  get lastError() {
    return this.#error
  }

  ready() {
    return this.#state === 'ready'
  }

  /**
   * 懒加载（单飞）。已 ready 直接返回；failed 重抛同一错误；加载中共享同一个 promise。
   * signal 只影响**本次等待**：加载本身不会被取消（PLAN §2 L0：交互超时后加载继续在后台）。
   * @param {AbortSignal} [signal]
   */
  async load(signal) {
    if (this.#state === 'ready') return
    if (this.#state === 'failed') throw this.#error
    if (this.#loading) {
      if (signal?.aborted) throw abortError(signal)
      return this.#loading
    }
    throwIfAborted(signal)

    this.#state = 'loading'
    const gen = this.#gen
    const p = this.#runLoad(gen)
      .then(() => {
        if (gen === this.#gen) this.#state = 'ready'
      })
      .catch((e) => {
        if (gen === this.#gen) {
          this.#state = 'failed'
          this.#error = e
        }
        throw e
      })
      .finally(() => {
        if (this.#loading === p) this.#loading = null
      })
    this.#loading = p
    // 有人会被自己的超时 race 抛下这个 promise：这里兜底，避免 unhandledRejection。
    p.catch(() => {})
    return p
  }

  async #runLoad(gen) {
    const dir = this.modelDir
    const probe = inspectModelDir(dir)
    if (!probe.ok) throw createError('MODEL_MISSING', modelMissingMessage(dir, probe.missing))

    const runtime = await (this.#deps.loadRuntime ?? defaultLoadRuntime)()

    let opened
    try {
      opened = await createSession(runtime, path.join(dir, MODEL_FILE), this.device, this.#deps.onWarn)
    } catch (e) {
      throw createError('SESSION_FAILED', `SESSION_FAILED: 创建 ONNX 会话失败：${e?.message ?? e}`, e)
    }

    let tokenizer
    try {
      tokenizer = await createTokenizer(runtime, dir)
    } catch (e) {
      releaseQuietly(opened.session) // tokenizer 失败就别占着 1.5 GB
      throw createError(
        'TOKENIZER_FAILED',
        `TOKENIZER_FAILED: 加载 tokenizer 失败：${e?.message ?? e}；` +
          '可把 tokenizer.json 放进模型目录，或用 LOOM_HF_MIRROR 指向镜像站。',
        e,
      )
    }

    // transformers.js 的 tokenizer 是 Callable：typeof 是 'function'，但原型链绕过了
    // Function.prototype（见 utils/generic.js 的 Callable），所以 **不能 .bind**。
    // 用箭头函数包一层，保持调用语义（内部 closure 会把 this 指回 tokenizer 自身）。
    const encode =
      typeof tokenizer === 'function'
        ? (texts, opts) => tokenizer(texts, opts)
        : typeof tokenizer?.__call__ === 'function'
          ? (texts, opts) => tokenizer.__call__(texts, opts)
          : null
    if (!encode) {
      releaseQuietly(opened.session)
      throw createError('TOKENIZER_FAILED', 'TOKENIZER_FAILED: tokenizer 不可调用。')
    }

    if (gen !== this.#gen) {
      // 加载期间被 release()：丢弃这次结果，状态留在 idle，下次 embed 再加载。
      releaseQuietly(opened.session)
      return
    }

    this.#runtime = runtime
    this.#session = opened.session
    this.#tokenizer = tokenizer
    this.#encode = encode
    this.specialIds = toIdSet(this.#deps.specialTokenIds ?? tokenizer.all_special_ids)
    this.#activeProvider = opened.provider
    this.#fallbackReason = opened.fallbackReason

    if (this.warmup) {
      try {
        const enc = await encode([WARMUP_TEXT], {
          padding: true,
          truncation: true,
          max_length: this.maxTokens,
        })
        await opened.session.run(buildFeeds(opened.session, enc))
      } catch (e) {
        // 预热失败不拦加载：真正的错误会在 embed() 上以真实输入复现。
        this.#deps.onWarn?.(`[loom] 预热失败（不影响加载）：${e?.message ?? e}`)
      }
    }
  }

  /**
   * 编码一批文本。空数组不触发加载。
   * @param {string[]} texts
   * @param {AbortSignal} [signal] 调用方控制 K.EMBED_TIMEOUT_MS
   * @returns {Promise<Array<{dense: Float32Array, sparse?: Array<[number, number]>}>>}
   */
  async embed(texts, signal) {
    if (!Array.isArray(texts)) throw new TypeError('embed(texts): texts 必须是字符串数组')
    if (texts.length === 0) return []
    if (!this.ready()) await this.load(signal)

    // 取本地引用：release() 与 embed() 并发时（空闲释放计时器）至少不会空指针，
    // 已释放的会话会由 ORT 抛自己的错，由调用方按失败降级。
    const session = this.#session
    const encode = this.#encode
    const skipIds = this.specialIds
    if (!session || !encode) {
      throw createError('EMBED_NOT_READY', 'EMBED_NOT_READY: 会话已释放，本次编码按失败处理。')
    }

    const out = []
    for (let i = 0; i < texts.length; i += this.batchSize) {
      throwIfAborted(signal)
      const batch = texts.slice(i, i + this.batchSize).map((t) => String(t ?? ''))
      const enc = await encode(batch, {
        padding: true,
        truncation: true,
        max_length: this.maxTokens,
      })
      throwIfAborted(signal)
      const result = await session.run(buildFeeds(session, enc))
      out.push(...decodeBatch(result, enc, batch.length, this.dim, skipIds))
    }
    return out
  }

  /** 释放会话/显存并回到 idle（幂等）。下次 embed 会重新懒加载。 */
  release() {
    const session = this.#session
    const tokenizer = this.#tokenizer
    this.#gen += 1
    this.#runtime = null
    this.#session = null
    this.#tokenizer = null
    this.#encode = null
    this.specialIds = null
    this.#loading = null
    this.#error = null
    this.#state = 'idle'
    this.#activeProvider = null
    this.#fallbackReason = null
    releaseQuietly(session)
    if (tokenizer && typeof tokenizer.dispose === 'function') {
      try {
        const r = tokenizer.dispose()
        if (r && typeof r.catch === 'function') r.catch(() => {})
      } catch {
        /* 与 session 同理：释放失败不改变已回到 idle 的状态 */
      }
    }
  }
}

/**
 * 构造 BGE-M3 ONNX embedder（构造阶段不碰任何可选依赖）。
 * @param {object} [config]
 * @param {object} [deps]
 * @returns {OnnxBgeEmbedder}
 */
export function createOnnxBge(config = {}, deps = {}) {
  return new OnnxBgeEmbedder(config, deps)
}