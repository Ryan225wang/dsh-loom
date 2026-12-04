// 嵌入运行时独立测试（不依赖真实模型、不需要 --experimental-sqlite）。
//
//   node test/embed.test.mjs
//
// 覆盖：
//   - off/未知 backend 不构造 embedder；构造阶段不加载可选依赖
//   - embedUnavailableReason 的四种文案（off / 未知 / 模型缺失 / 依赖缺失）
//   - L2 归一化、sparse 散射累加、SPARSE_DOC_TERMS 截断、SPARSE_MIN_W 剪枝
//   - 假 backend 跑通 load/embed：单飞幂等、batch 切分、dense 无 sparse 头
//   - 降级链：dml→cpu、MODEL_MISSING、DEP_MISSING、维度不符、abort、release
//
// 失败即抛错退出非零；全部通过最后打印 `embed.test OK`。

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { K } from '../lib/core.js'
import { createEmbedder } from '../lib/embed/provider.js'
import { createNullEmbedder, embedUnavailableReason } from '../lib/embed/fallback.js'
import {
  DEFAULT_DIM,
  DEFAULT_MODEL_DIR,
  EMBED_ID,
  MODEL_DATA_FILE,
  MODEL_FILE,
  createOnnxBge,
  inspectModelDir,
  l2norm,
  normalizeBackend,
  probeDependencies,
  pruneSparse,
  resolveModelDir,
  scatterSparse,
} from '../lib/embed/onnx-bge.js'

// --- 临时模型目录（只有文件名，不加载真模型） -----------------------------

const TMP = mkdtempSync(path.join(tmpdir(), 'dsh-loom-embed-'))
const MODEL_DIR = path.join(TMP, 'bge-m3')
const EMPTY_DIR = path.join(TMP, 'empty')
const MISSING_DIR = path.join(TMP, 'no-such-dir')
mkdirSync(MODEL_DIR, { recursive: true })
mkdirSync(EMPTY_DIR, { recursive: true })
writeFileSync(path.join(MODEL_DIR, MODEL_FILE), '')
writeFileSync(path.join(MODEL_DIR, MODEL_DATA_FILE), '')

const OLD_LOOM_MODEL_DIR = process.env.LOOM_MODEL_DIR
delete process.env.LOOM_MODEL_DIR

// --- 极小测试骨架 ---------------------------------------------------------

const failures = []
let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`✓ ${name}`)
  } catch (e) {
    failures.push({ name, e })
    console.log(`✗ ${name}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function close(actual, expected, tol = 1e-6) {
  const a = Number(actual)
  assert.ok(Math.abs(a - expected) <= tol, `期望 ${expected}，实际 ${a}（容差 ${tol}）`)
}

function normOf(vec) {
  let s = 0
  for (const v of vec) s += v * v
  return Math.sqrt(s)
}

// --- 假 backend -----------------------------------------------------------
// 只实现我们实际用到的那点形状：AutoTokenizer 可调用、session.run(feeds) 返回
// {dense_vecs, sparse_vecs}。它按 tokenizer 产出的 input_ids/attention_mask 生成结果，
// 因此能真正验证 decodeBatch 里的批维偏移与 mask 过滤。

function makeFakeRuntime(opts = {}) {
  const dim = opts.dim ?? 4
  const spec = opts.spec ?? {}
  const calls = { create: 0, createOpts: [], tokenize: 0, run: 0, release: 0 }
  let rows = []

  const InferenceSession = {
    async create(file, options) {
      calls.create += 1
      calls.createOpts.push({ file, options })
      if (opts.createDelayMs) await sleep(opts.createDelayMs)
      if (opts.dmlFails && options?.executionProviders?.[0] === 'dml') {
        throw new Error('no available backend found. ERR: (dml)')
      }
      return {
        inputNames: ['input_ids', 'attention_mask'],
        async run(feeds) {
          calls.run += 1
          return fakeRun(feeds, rows, dim, opts.sparseOutput !== false)
        },
        async release() {
          calls.release += 1
        },
      }
    },
  }

  async function tokenizer(texts) {
    calls.tokenize += 1
    const list = Array.isArray(texts) ? texts : [texts]
    rows = list.map((t) => spec[t] ?? { ids: [0], weights: [0], dense: [] })
    const B = rows.length
    const S = Math.max(1, ...rows.map((r) => r.ids?.length ?? r.weights?.length ?? 0))
    const ids = new BigInt64Array(B * S)
    const mask = new BigInt64Array(B * S)
    for (let b = 0; b < B; b++) {
      const row = rows[b]
      const rowIds = row.ids ?? []
      for (let s = 0; s < S; s++) {
        const at = b * S + s
        ids[at] = BigInt(rowIds[s] ?? 1)
        mask[at] = BigInt(row.mask ? (row.mask[s] ?? 0) : s < rowIds.length ? 1 : 0)
      }
    }
    return {
      input_ids: { dims: [B, S], data: ids, type: 'int64' },
      attention_mask: { dims: [B, S], data: mask, type: 'int64' },
    }
  }

  tokenizer.all_special_ids = opts.specialIds ?? []

  return {
    calls,
    tokenizer,
    InferenceSession,
    AutoTokenizer: { from_pretrained: async () => tokenizer },
    env: {},
  }
}

function fakeRun(feeds, rows, dim, withSparse) {
  const B = feeds.input_ids.dims[0]
  const S = feeds.input_ids.dims[1]
  const dense = new Float32Array(B * dim)
  const sparse = withSparse ? new Float32Array(B * S) : null
  for (let b = 0; b < B; b++) {
    const row = rows[b] ?? {}
    for (let d = 0; d < dim; d++) dense[b * dim + d] = Number(row.dense?.[d] ?? 0)
    if (sparse) for (let s = 0; s < S; s++) sparse[b * S + s] = Number(row.weights?.[s] ?? 0)
  }
  const out = { dense_vecs: { dims: [B, dim], data: dense, type: 'float32' } }
  if (sparse) out.sparse_vecs = { dims: [B, S, 1], data: sparse, type: 'float32' }
  return out
}

function embedderFor(runtime, over = {}, depsOver = {}) {
  return createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MODEL_DIR, embedDim: 4, ...over },
    { loadRuntime: async () => runtime, warmup: false, ...depsOver },
  )
}

/** 把 [[id, w], ...] 摊平成 Map<id, w>，断言失败时能打印原值。 */
function sparseMap(pairs) {
  return new Map(pairs)
}

// --- 1. 后端选择 ----------------------------------------------------------

await test('off 返回 null（默认配置 = 纯词法）', () => {
  assert.equal(createEmbedder(), null)
  assert.equal(createEmbedder({}), null)
  assert.equal(createEmbedder({ embedBackend: 'off' }), null)
  assert.equal(createNullEmbedder(), null)
})

await test('未知 backend 不抛错，按不启用处理', () => {
  assert.equal(createEmbedder({ embedBackend: 'cuda' }), null)
  assert.equal(normalizeBackend('GPU'), null)
  assert.equal(normalizeBackend(' DML '), 'dml')
})

await test('cpu/dml 构造 Embedder，且构造阶段不加载依赖', () => {
  const a = createEmbedder({ embedBackend: 'cpu', embedModelPath: MODEL_DIR })
  assert.equal(a.id, EMBED_ID)
  assert.equal(a.id, 'bge-m3-onnx')
  assert.equal(a.dim, DEFAULT_DIM)
  assert.equal(a.dim, 1024)
  assert.equal(a.ready(), false)
  assert.equal(typeof a.load, 'function')
  assert.equal(typeof a.embed, 'function')
  assert.equal(typeof a.release, 'function')
  a.release() // 未加载时 release 也必须安全

  const b = createEmbedder({ embedBackend: 'dml', embedModelPath: MODEL_DIR, embedDim: 4 })
  assert.equal(b.dim, 4)
  assert.equal(b.device, 'dml')
})

await test('模型目录优先级：embedModelPath > LOOM_MODEL_DIR > ~/.dsh', () => {
  delete process.env.LOOM_MODEL_DIR
  assert.equal(resolveModelDir({}), DEFAULT_MODEL_DIR)
  assert.ok(DEFAULT_MODEL_DIR.endsWith(path.join('.dsh', 'memory', 'models', 'bge-m3')))
  assert.ok(resolveModelDir({ embedModelPath: '~/loom-models/bge-m3' }).startsWith(path.resolve(osHome())))
  process.env.LOOM_MODEL_DIR = MODEL_DIR
  try {
    assert.equal(resolveModelDir({}), MODEL_DIR)
    assert.equal(resolveModelDir({ embedModelPath: path.join(TMP, 'x') }), path.join(TMP, 'x'))
  } finally {
    delete process.env.LOOM_MODEL_DIR
  }
})

function osHome() {
  return path.resolve(process.env.USERPROFILE ?? process.env.HOME ?? '~')
}

// --- 2. 不可用原因 --------------------------------------------------------

await test('embedUnavailableReason：off / 未知 / 缺模型 / 缺依赖 文案互不相同', () => {
  const off = embedUnavailableReason({ embedBackend: 'off' })
  assert.match(off, /^EMBED_OFF: /)
  assert.match(off, /词法/)

  const unknown = embedUnavailableReason({ embedBackend: 'cuda' })
  assert.match(unknown, /^BACKEND_UNKNOWN: /)

  const missing = embedUnavailableReason({ embedBackend: 'cpu', embedModelPath: MISSING_DIR })
  assert.match(missing, /^MODEL_MISSING: /)
  assert.ok(missing.includes(MISSING_DIR))
  assert.ok(missing.includes(MODEL_FILE))
  assert.ok(missing.includes(MODEL_DATA_FILE))

  const empty = embedUnavailableReason({ embedBackend: 'cpu', embedModelPath: EMPTY_DIR })
  assert.match(empty, /^MODEL_MISSING: /)

  const deps = probeDependencies()
  const ok = embedUnavailableReason({ embedBackend: 'cpu', embedModelPath: MODEL_DIR })
  if (deps.ok) {
    // 依赖已装：前置条件齐全（结构上可尝试 load）
    assert.equal(ok, null)
  } else {
    assert.match(ok, /^DEP_MISSING: /)
    for (const id of deps.missing) assert.ok(ok.includes(id), `文案应提到缺失依赖 ${id}：${ok}`)
  }

  // 默认目录若还没下模型，off 之外的 backend 必须明确报 MODEL_MISSING（而不是静默失败）
  const defaultReason = embedUnavailableReason({ embedBackend: 'cpu' })
  if (!existsSync(DEFAULT_MODEL_DIR)) assert.match(defaultReason, /^MODEL_MISSING: /)

  const texts = [off, unknown, missing, empty, ok ?? 'READY']
  assert.equal(new Set(texts).size, texts.length, '四种降级文案必须可区分')
})

await test('inspectModelDir / probeDependencies 形状', () => {
  assert.deepEqual(inspectModelDir(MODEL_DIR), { ok: true, dir: MODEL_DIR, missing: [] })
  const empty = inspectModelDir(EMPTY_DIR)
  assert.equal(empty.ok, false)
  assert.deepEqual(empty.missing, [MODEL_FILE, MODEL_DATA_FILE])
  const deps = probeDependencies()
  assert.equal(typeof deps.ok, 'boolean')
  assert.ok(Array.isArray(deps.missing))
})

// --- 3. 纯函数 ------------------------------------------------------------

await test('l2norm：单位化、支持偏移、零向量不产生 NaN', () => {
  const v = l2norm([3, 4, 0, 0])
  assert.ok(v instanceof Float32Array)
  close(v[0], 0.6)
  close(v[1], 0.8)
  close(normOf(v), 1)

  const z = l2norm([0, 0, 0])
  assert.deepEqual([...z], [0, 0, 0])

  const sub = l2norm([9, 9, 3, 4], 2, 2)
  close(sub[0], 0.6)
  close(sub[1], 0.8)
})

await test('scatterSparse：同 id 累加、mask 位丢弃、两级门限各司其职', () => {
  const raw = scatterSparse([5, 5, 7, 9], [0.4, 0.3, 0.2, 0.01])
  const agg = sparseMap(raw)
  close(agg.get(5), 0.7)
  close(agg.get(7), 0.2)
  close(agg.get(9), 0.01, 1e-9) // 散射只挡 1e-6 噪声位，0.01 要留到剪枝阶段
  assert.equal(sparseMap(pruneSparse(raw)).has(9), false, 'pruneSparse 必须丢弃 < SPARSE_MIN_W 的项')

  const masked = sparseMap(scatterSparse([5, 5, 7, 9], [0.4, 0.3, 0.2, 0.9], [1, 1, 0, 0]))
  close(masked.get(5), 0.7)
  assert.equal(masked.has(7), false, 'attention_mask=0 的填充位必须丢弃')
  assert.equal(masked.has(9), false)

  assert.deepEqual(scatterSparse([3], [-0.5]), [], '负权重不计')

  // 特殊词元（<s>/</s> 等）恒定出现，必须排除，否则会给每次匹配加常数偏置
  const skipped = sparseMap(scatterSparse([0, 5, 2, 7], [0.3, 0.4, 0.2, 0.25], null, new Set([0, 2])))
  assert.deepEqual([...skipped.keys()], [5, 7])
  close(skipped.get(7), 0.25)
})

await test('pruneSparse：按 SPARSE_DOC_TERMS 截断、丢弃 < SPARSE_MIN_W、权重降序', () => {
  const pairs = []
  for (let i = 0; i < K.SPARSE_DOC_TERMS + 50; i++) pairs.push([1000 + i, 1 - i * 0.001])
  const kept = pruneSparse(pairs)
  assert.equal(kept.length, K.SPARSE_DOC_TERMS)
  assert.equal(kept[0][0], 1000)
  assert.equal(kept.at(-1)[0], 1000 + K.SPARSE_DOC_TERMS - 1)
  for (let i = 1; i < kept.length; i++) assert.ok(kept[i - 1][1] >= kept[i][1])

  const edge = pruneSparse([
    [1, K.SPARSE_MIN_W - 0.001],
    [2, K.SPARSE_MIN_W],
    [3, 0.9],
  ])
  assert.deepEqual(edge.map(([id]) => id), [3, 2], '等于阈值保留，低于阈值丢弃')

  // 同权重按 tokenId 升序，保证跨运行可复现
  assert.deepEqual(pruneSparse([[9, 0.5], [3, 0.5]]).map(([id]) => id), [3, 9])
})

// --- 4. 假 backend：load / embed -----------------------------------------

await test('load() 幂等：重复调用只初始化一次', async () => {
  const rt = makeFakeRuntime()
  const emb = embedderFor(rt)
  await emb.load()
  await emb.load()
  assert.equal(emb.ready(), true)
  assert.equal(rt.calls.create, 1)
  assert.equal(rt.calls.createOpts[0].file, path.join(MODEL_DIR, MODEL_FILE))
  assert.equal(rt.calls.createOpts[0].options.executionProviders[0], 'cpu')

  assert.deepEqual(await emb.embed([]), [], '空输入直接返回，不触发推理')
  assert.equal(rt.calls.run, 0)
  assert.equal(rt.calls.tokenize, 0)
})

await test('load() 单飞：并发三次只初始化一次', async () => {
  const rt = makeFakeRuntime({ createDelayMs: 10 })
  let loaderCalls = 0
  const emb = createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MODEL_DIR, embedDim: 4 },
    {
      loadRuntime: async () => {
        loaderCalls += 1
        return rt
      },
    },
  )
  await Promise.all([emb.load(), emb.load(), emb.load()])
  assert.equal(loaderCalls, 1)
  assert.equal(rt.calls.create, 1)
  assert.equal(emb.ready(), true)
})

await test('embed()：dense L2 归一化 + sparse 散射累加', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    spec: {
      'alpha beta': { ids: [5, 5, 7, 9], weights: [0.4, 0.3, 0.2, 0.01], dense: [3, 4, 0, 0] },
    },
  })
  const emb = embedderFor(rt)
  const [out] = await emb.embed(['alpha beta'])
  close(normOf(out.dense), 1)
  close(out.dense[0], 0.6)
  close(out.dense[1], 0.8)
  assert.equal(out.dense.length, 4)

  assert.deepEqual(out.sparse.map(([id]) => id), [5, 7])
  close(out.sparse[0][1], 0.7)
  close(out.sparse[1][1], 0.2)
  assert.equal(rt.calls.run, 1)
  assert.equal(rt.calls.tokenize, 1)
})

await test('embed()：attention_mask=0 的填充位不进入 sparse', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    spec: {
      p: { ids: [5, 5, 7, 9], mask: [1, 1, 0, 0], weights: [0.4, 0.3, 0.2, 0.9], dense: [1, 0, 0, 0] },
    },
  })
  const emb = embedderFor(rt)
  const [out] = await emb.embed(['p'])
  assert.deepEqual(out.sparse.map(([id]) => id), [5])
  close(out.sparse[0][1], 0.7)
})

await test('embed()：sparse 超过 SPARSE_DOC_TERMS 被截断且保持降序', async () => {
  const ids = []
  const weights = []
  for (let i = 0; i < 300; i++) {
    ids.push(100 + i)
    weights.push(1 - i * 0.001)
  }
  const rt = makeFakeRuntime({ dim: 4, spec: { big: { ids, weights, dense: [1, 0, 0, 0] } } })
  const emb = embedderFor(rt)
  const [out] = await emb.embed(['big'])
  assert.equal(out.sparse.length, K.SPARSE_DOC_TERMS)
  assert.equal(out.sparse[0][0], 100)
  assert.ok(out.sparse.every(([, w]) => w >= K.SPARSE_MIN_W))
  for (let i = 1; i < out.sparse.length; i++) assert.ok(out.sparse[i - 1][1] >= out.sparse[i][1])
})

await test('embed()：批处理按行切分 dense/sparse（含 batch 内 padding）', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    spec: {
      a: { ids: [5], weights: [0.5], dense: [3, 4, 0, 0] },
      b: { ids: [7, 7], weights: [0.3, 0.2], dense: [0, 3, 4, 0] },
    },
  })
  const emb = embedderFor(rt, {}, { batchSize: 2 })
  const out = await emb.embed(['a', 'b'])
  assert.equal(out.length, 2)
  assert.equal(rt.calls.run, 1, '两条文本应合成一次推理')

  close(normOf(out[0].dense), 1)
  close(out[0].dense[0], 0.6)
  close(out[1].dense[1], 0.6)
  close(out[1].dense[2], 0.8)

  assert.deepEqual(out[0].sparse.map(([id]) => id), [5])
  close(out[0].sparse[0][1], 0.5)
  assert.deepEqual(out[1].sparse.map(([id]) => id), [7])
  close(out[1].sparse[0][1], 0.5)
})

await test('embed()：特殊词元不进入 sparse（tokenizer.all_special_ids）', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    specialIds: [0, 2],
    spec: { s: { ids: [0, 5, 2, 7], weights: [0.3, 0.4, 0.2, 0.25], dense: [1, 0, 0, 0] } },
  })
  const emb = embedderFor(rt)
  const [out] = await emb.embed(['s'])
  assert.deepEqual(out.sparse.map(([id]) => id), [5, 7], '<s>/</s> 的权重不能进倒排')
  close(out.sparse[0][1], 0.4)
  close(out.sparse[1][1], 0.25)
  assert.deepEqual([...emb.specialIds], [0, 2])
})

await test('embed()：模型无 sparse_vecs 时 dense 仍可用', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    sparseOutput: false,
    spec: { x: { ids: [1], weights: [0], dense: [0, 5, 0, 0] } },
  })
  const emb = embedderFor(rt)
  const [out] = await emb.embed(['x'])
  close(out.dense[1], 1)
  assert.equal(out.sparse, undefined)
})

// --- 5. 降级与失败 --------------------------------------------------------

await test('load()：模型缺失抛 MODEL_MISSING，且 failed 后重抛同一错误', async () => {
  const rt = makeFakeRuntime()
  let loaderCalls = 0
  const emb = createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MISSING_DIR, embedDim: 4 },
    {
      loadRuntime: async () => {
        loaderCalls += 1
        return rt
      },
    },
  )
  assert.equal(emb.ready(), false)
  const e1 = await emb.load().then(
    () => null,
    (e) => e,
  )
  assert.ok(e1, 'load() 必须抛错')
  assert.equal(e1.code, 'MODEL_MISSING')
  assert.ok(e1.message.startsWith('MODEL_MISSING: '))
  assert.ok(e1.message.includes(MISSING_DIR), '报错里要有期望路径')
  assert.ok(e1.message.includes('LOOM_MODEL_DIR'))
  assert.equal(loaderCalls, 0, '模型都没齐，不应 import 重包')

  const e2 = await emb.load().then(
    () => null,
    (e) => e,
  )
  assert.equal(e2, e1, 'failed 后不重试，重抛同一个错误')
  assert.equal(emb.lastError, e1)
  assert.equal(emb.ready(), false)
})

await test('load()：依赖缺失抛 DEP_MISSING 并置 failed', async () => {
  const depErr = new Error('DEP_MISSING: 缺少可选依赖 onnxruntime-node')
  depErr.code = 'DEP_MISSING'
  const emb = createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MODEL_DIR, embedDim: 4 },
    {
      loadRuntime: async () => {
        throw depErr
      },
    },
  )
  await assert.rejects(() => emb.load(), /DEP_MISSING/)
  assert.equal(emb.ready(), false)
  assert.equal(emb.lastError.code, 'DEP_MISSING')
})

await test('dml 不可用时自动回落 cpu（并记录原因）', async () => {
  const rt = makeFakeRuntime({ dim: 4, dmlFails: true })
  const emb = createOnnxBge(
    { embedBackend: 'dml', embedModelPath: MODEL_DIR, embedDim: 4 },
    { loadRuntime: async () => rt },
  )
  await emb.load()
  assert.equal(emb.ready(), true)
  assert.equal(emb.activeProvider, 'cpu')
  assert.match(emb.fallbackReason, /dml/i)
  assert.deepEqual(
    rt.calls.createOpts.map((o) => o.options.executionProviders),
    [['dml'], ['cpu']],
  )
})

await test('dml 可用时直接使用 dml', async () => {
  const rt = makeFakeRuntime({ dim: 4 })
  const emb = createOnnxBge(
    { embedBackend: 'dml', embedModelPath: MODEL_DIR, embedDim: 4 },
    { loadRuntime: async () => rt },
  )
  await emb.load()
  assert.equal(emb.activeProvider, 'dml')
  assert.equal(emb.fallbackReason, null)
  assert.deepEqual(rt.calls.createOpts[0].options.executionProviders, ['dml'])
})

await test('embed()：dense 维度不符抛 EMBED_DIM_MISMATCH', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    spec: { x: { ids: [5], weights: [0.5], dense: [1, 0, 0, 0] } },
  })
  const emb = createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MODEL_DIR, embedDim: 8 },
    { loadRuntime: async () => rt },
  )
  await assert.rejects(
    () => emb.embed(['x']),
    (e) => e.code === 'EMBED_DIM_MISMATCH',
  )
})

await test('已 abort 的 signal：load 立刻抛 AbortError 且不初始化', async () => {
  const rt = makeFakeRuntime()
  const emb = embedderFor(rt)
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => emb.load(ac.signal),
    (e) => e.name === 'AbortError',
  )
  assert.equal(rt.calls.create, 0)
  await emb.load() // 不 abort 就能正常加载（abort 不是永久失败）
  assert.equal(emb.ready(), true)
})

await test('embed()：已 abort 的 signal 抛 AbortError', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    spec: { x: { ids: [5], weights: [0.5], dense: [1, 0, 0, 0] } },
  })
  const emb = embedderFor(rt)
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(
    () => emb.embed(['x'], ac.signal),
    (e) => e.name === 'AbortError',
  )
  assert.equal(rt.calls.tokenize, 0)
})

await test('release()：幂等释放，之后可重新懒加载', async () => {
  const rt = makeFakeRuntime({
    dim: 4,
    spec: { x: { ids: [5], weights: [0.5], dense: [1, 0, 0, 0] } },
  })
  const emb = embedderFor(rt)
  await emb.load()
  await emb.embed(['x'])
  emb.release()
  assert.equal(emb.ready(), false)
  assert.equal(rt.calls.release, 1)
  emb.release()
  assert.equal(rt.calls.release, 1, 'release 必须幂等')

  await emb.load()
  assert.equal(emb.ready(), true)
  assert.equal(rt.calls.create, 2, 'release 后重新加载应新建会话')
})

await test('load() 预热：默认跑一次推理（DML 冷启超预算），可显式关闭', async () => {
  const rt = makeFakeRuntime({ dim: 4 })
  const emb = createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MODEL_DIR, embedDim: 4 },
    { loadRuntime: async () => rt },
  )
  await emb.load()
  assert.equal(rt.calls.run, 1, '默认应在 load 里预热一次')
  assert.equal(rt.calls.tokenize, 1)

  const rt2 = makeFakeRuntime({ dim: 4 })
  const emb2 = createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MODEL_DIR, embedDim: 4 },
    { loadRuntime: async () => rt2, warmup: false },
  )
  await emb2.load()
  assert.equal(rt2.calls.run, 0, 'deps.warmup=false 时不预热')
})

await test('构造阶段不加载可选依赖（懒加载）', async () => {
  let loaderCalls = 0
  const emb = createOnnxBge(
    { embedBackend: 'cpu', embedModelPath: MODEL_DIR, embedDim: 4 },
    {
      loadRuntime: async () => {
        loaderCalls += 1
        return makeFakeRuntime()
      },
    },
  )
  assert.equal(loaderCalls, 0)
  assert.equal(emb.ready(), false)
  await emb.load()
  assert.equal(loaderCalls, 1)
})

// --- 收尾 ----------------------------------------------------------------

rmSync(TMP, { recursive: true, force: true })
if (OLD_LOOM_MODEL_DIR !== undefined) process.env.LOOM_MODEL_DIR = OLD_LOOM_MODEL_DIR

if (failures.length) {
  for (const { name, e } of failures) {
    console.error(`\n✗ ${name}\n${e?.stack ?? e}`)
  }
  console.error(`\n${failures.length} of ${passed + failures.length} checks failed`)
  process.exit(1)
}

console.log(`\nembed.test OK (${passed} checks)`)