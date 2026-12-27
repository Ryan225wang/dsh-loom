// 嵌入后端选择器：调用方唯一的建入口。
//
// 设计目标（PLAN §2 L0）：插件不能被 2.27 GB 的模型绑死。
//   - 默认 `embedBackend='off'` → createEmbedder() 返回 null，调用方直接走 M1 词法通路；
//     这不是"忘了配"，而是**默认且正常**的运行形态。
//   - 只有显式打开 cpu/dml 才构造 embedder；构造阶段仍然不 import 任何可选依赖
//     （onnxruntime-node / @huggingface/transformers 只在第一次 load() 时懒加载）。
//   - createEmbedder 本身不抛错：模型缺失、依赖没装、设备不可用，全都留到 load()/embed()
//     上抛，由调用方按 K.EMBED_TIMEOUT_MS 超时后降级（PLAN §2 L0 的降级链）。

import { createOnnxBge, normalizeBackend } from './onnx-bge.js'
import { createNullEmbedder } from './fallback.js'
import { createStubEmbedder } from './stub.js'

/**
 * Embedder 形状（调用方按此接线）：
 * @typedef {object} Embedder
 * @property {string} id                 'bge-m3-onnx'
 * @property {number} dim                1024（与 store/db.js VEC_DIM 对齐）
 * @property {() => boolean} ready
 * @property {(signal?: AbortSignal) => Promise<void>} load   幂等单飞；失败置 failed 并抛
 * @property {(texts: string[], signal?: AbortSignal) => Promise<Array<{dense: Float32Array, sparse?: Array<[number, number]>}>>} embed
 * @property {() => void} release        释放会话/显存，回到 idle
 */

/**
 * 按 config 构造 embedder；不启用时返回 null（调用方立刻走词法）。
 * @param {{ embedBackend?: 'off'|'cpu'|'dml', embedModelPath?: string, embedDim?: number }} [config]
 * @returns {Embedder | null}
 */
export function createEmbedder(config = {}) {
  // 测试专用：不加载任何模型，验证三通道接线。生产配置不会出现 'stub'。
  if (config?.embedBackend === 'stub') return createStubEmbedder()

  const backend = normalizeBackend(config?.embedBackend)
  // null = 未知取值：按不启用处理（不因为一个拼错的配置把插件打成异常）。
  // 可读原因由 fallback.embedUnavailableReason 统一给出。
  if (!backend || backend === 'off') return createNullEmbedder()
  return createOnnxBge(config)
}