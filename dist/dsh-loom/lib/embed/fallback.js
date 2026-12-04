// 降级表达：显式 null + 可读原因。
//
// 调用方两种用法，共用同一套判定，避免"能开但说不清为什么没开"：
//   const embedder = createEmbedder(config)        // null = 不启用
//   const reason   = embedUnavailableReason(config) // /memory stats 用
//
// 判定顺序：backend 取值 → 模型目录/文件 → 可选依赖。
// 模型目录先于依赖检查，是因为"2.27 GB 的权重没下"通常比"npm 包没装"更常见，
// 也更需要把期望路径直接写进报错里（MODEL_MISSING 的文案见 onnx-bge.js）。
//
// 注意：这里返回 null 只代表**前置条件看起来齐了**，不代表 2.27 GB 已经加载成功；
// 真正的失败仍以 load()/embed() 抛出的错误为准（状态机在 onnx-bge.js）。

import {
  inspectModelDir,
  modelMissingMessage,
  normalizeBackend,
  probeDependencies,
  depMissingMessage,
  resolveModelDir,
} from './onnx-bge.js'

/**
 * 显式表达"不启用嵌入"：返回 null，而不是一个空实现的 embedder。
 * 让调用方只有一种判据：`if (!embedder) 走词法`。
 * @returns {null}
 */
export function createNullEmbedder() {
  return null
}

/**
 * 为什么向量通道没开（null = 前置条件齐全，可以尝试 load）。
 * @param {{ embedBackend?: 'off'|'cpu'|'dml', embedModelPath?: string, embedDim?: number }} [config]
 * @returns {string | null}
 */
export function embedUnavailableReason(config = {}) {
  const backend = normalizeBackend(config?.embedBackend)
  // 'stub' 是测试专用后端（lib/embed/stub.js），它有独立语义，不该被报成"未知"。
  if (config?.embedBackend === 'stub') return null
  if (backend === null) {
    const got = config?.embedBackend
    return (
      `BACKEND_UNKNOWN: 未知的 embedBackend=${String(got)}（支持 off|cpu|dml）；` +
      '按 off 处理，检索走纯词法。'
    )
  }
  if (backend === 'off') {
    return 'EMBED_OFF: embedBackend=off，未启用向量后端；检索走纯词法（FTS5），不加载任何模型。'
  }

  const dir = resolveModelDir(config)
  const model = inspectModelDir(dir)
  if (!model.ok) {
    return `${modelMissingMessage(dir, model.missing)} 缺失期间向量通道关闭，检索走纯词法。`
  }

  const deps = probeDependencies()
  if (!deps.ok) {
    return `${depMissingMessage(deps.missing)} 缺失期间向量通道关闭，检索走纯词法。`
  }

  return null
}