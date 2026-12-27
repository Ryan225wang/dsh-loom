// dsh-loom 配置 schema（唯一入口，8 项封顶）。
// 依据：design/01-SRS.md §3（FR-02/03/04/05a/05b/06/07/23 的上层开关）、design/04-IMPL.md §19。
// 约束：可在 DSH 设置里热更的字段用 .volatile()；数值默认值尽量从 core.K 取。

import z from '@deepseek-ai/schemastery'

import { K } from './core.js'

/**
 * 与 Config 各字段默认值一致，供 index.js 兜底与测试断言使用。
 * 注意：`enabled` 是 volatile 字段，DSH 解析后拿到的是 getter 包装（`.get()`），
 * 需要普通对象请用 `readConfig()` 或 `valueOf()`。
 */
export const DEFAULTS = Object.freeze({
  enabled: true,
  injectMaxItems: K.L2_MAX_ITEMS,
  autoInject: true,
  injectMode: 'auto',
  directInject: false,
  // ★ 默认 cpu 而不是 dml：实测（本机、bge-m3-sparse、1024 维）
  //   dml 加载 6.2s / 20 条 3.45s（172ms/条）
  //   cpu 加载 5.7s / 20 条 1.57s（ 78ms/条）→ CPU 快 2.2 倍
  //   DML 在这台机器上没有体现出加速，反而慢；需要 GPU 的机器可自行改回 dml。
  embedBackend: 'cpu',
  embedModelPath: '',
  sessionWriteCap: K.SESSION_WRITE_CAP,
  // observation 抽取：默认关闭。开启需要显式给出 provider/model（插件不猜路由）。
  observeOnCompaction: false,
  observeProvider: '',
  observeModel: '',
  observeReasoningEffort: '',

  // ---- 读时重判（实验特性，默认关）----
  rejudge: false,
  rejudgeProvider: '',
  rejudgeModel: '',
  rejudgeMax: 12,
})

/** 记忆作用域：both=全局库+项目库，两者物理分离（FR-22）。 */
export const SCOPES = ['both', 'global', 'project']

/** 向量后端：M1 只做词法通路，恒为 off；M2 在此追加（如 'bge-m3'）。 */
export const EMBED_BACKENDS = ['off', 'cpu', 'dml']

/**
 * 标记热更字段（DSH 设置里投影为 x-cordis.volatile，表示改了不用重载插件）。
 * schemastery 3.19 提供 .volatile()，3.18 只有等价的 .extra('volatile', true)，这里兼容两者：
 * package.json 写的是 ^3.18.1，直接链 .volatile() 在 3.18 上会 TypeError。
 */
function hotReloadable(schema) {
  if (typeof schema.volatile === 'function') return schema.volatile()
  return schema.extra('volatile', true)
}

export const Config = z.object({
  enabled: hotReloadable(
    z.boolean()
      .default(DEFAULTS.enabled)
      .description('总开关。关闭后不再写入、检索与注入记忆；改动立即生效，无需重载插件。'),
  ),

  injectMaxItems: z.natural()
    .min(1)
    .max(20)
    .default(DEFAULTS.injectMaxItems)
    .description('自动注入的记忆条数上限（L2 条件注入层）。过大将挤占对话上下文。'),

  autoInject: z.boolean()
    .default(DEFAULTS.autoInject)
    .description('是否在每步对话前自动检索并注入记忆。关闭后只能通过 memory_search 手动检索。'),

  injectMode: z.union(['auto', 'on_demand'])
    .default(DEFAULTS.injectMode)
    .description('记忆注入模式：auto=每轮自动展开命中记忆；on_demand=只给一行“有 N 条可能相关”的提示，是否调 memory_search 由模型决定（偏好/教训/索引仍常驻）。'),
  directInject: z.boolean()
    .default(DEFAULTS.directInject)
    .description('on_demand 下直接注入 top1 的标题+300字摘录（实验显示比 hint-only 更有用）；默认 false，可在 config.json 开启实验。'),

  embedBackend: z.union(EMBED_BACKENDS)
    .default(DEFAULTS.embedBackend)
    .description(
      '向量检索后端。off=纯词法（不加载模型）；cpu=ONNX on CPU（默认，实测比 dml 快 2.2 倍）；' +
        'dml=DirectML（Windows GPU，失败自动回落 cpu）。启用后首次检索才懒加载模型。',
    ),

  embedModelPath: z.string()
    .default('')
    .description('BGE-M3 ONNX 模型目录（含 model.onnx 与 model.onnx.data）。留空则用 LOOM_MODEL_DIR 或 ~/.dsh/memory/models/bge-m3。'),

  sessionWriteCap: z.natural()
    .min(1)
    .max(500)
    .default(DEFAULTS.sessionWriteCap)
    .description('单个会话的写入条数上限，防止一次长会话把记忆库刷爆；达到上限后写入会被拒绝。'),

  // ---- observation 抽取（实验特性，默认全关）----
  observeOnCompaction: z.boolean().default(DEFAULTS.observeOnCompaction).description(
    '压缩时抽取 observation（实验特性）。需要同时填好 provider 与 model 才会生效，否则静默跳过。',
  ),
  observeProvider: z.string().default(DEFAULTS.observeProvider).description(
    '抽取使用的 provider 路由，例如 qwen-token-plan-cn。留空即关闭抽取。',
  ),
  observeModel: z.string().default(DEFAULTS.observeModel).description(
    '抽取使用的模型 id，例如 deepseek-v4.1-flash。留空即关闭抽取。',
  ),
  observeReasoningEffort: z.union(['', 'off', 'low', 'medium', 'high', 'xhigh']).default(DEFAULTS.observeReasoningEffort).description(
    '抽取/摘要的思考强度（原样传给模型）。留空 = 模型默认；本地 qwen 推荐 low。',
  ),

  // ---- 读时重判（对候选批量判"要不要用 / 是否已过时"）----
  rejudge: hotReloadable(
    z.boolean().default(DEFAULTS.rejudge).description(
      '读时重判：每次检索后对前 N 个候选批量问两个问题（要不要用 / 是否已过时），' +
      '再按概率调整排序。**每轮多一次模型调用**（最多 12 条候选、4 秒超时），失败静默回落。' +
      '需要同时填好 provider 与 model 才会生效。',
    ),
  ),
  rejudgeProvider: z.string().default(DEFAULTS.rejudgeProvider).description(
    '重判使用的 provider 路由；留空则回退到 observeProvider。',
  ),
  rejudgeModel: z.string().default(DEFAULTS.rejudgeModel).description(
    '重判使用的模型 id；留空则回退到 observeModel。建议用便宜快模型。',
  ),
  rejudgeMax: z.natural().min(1).max(32).default(DEFAULTS.rejudgeMax).description(
    '单次重判的候选条数上限。越大越准，也越贵；超过 32 条时模型容易漏判。',
  ),
})

/** volatile 字段在 DSH 里是 getter 包装，统一取当前值。 */
export function valueOf(config, key) {
  const raw = config?.[key]
  const value = raw && typeof raw.get === 'function' ? raw.get() : raw
  return value === undefined || value === null ? DEFAULTS[key] : value
}

/**
 * 把 `apply(ctx, config)` 收到的配置摊平成普通对象，缺失项补 DEFAULTS。
 * 只读不改：不会写回 volatile 包装。
 */
export function readConfig(config = {}) {
  const out = {}
  for (const key of Object.keys(DEFAULTS)) out[key] = valueOf(config, key)
  return out
}
