// 评测计量：耗时 + token。
//
// 为什么必须做：之前所有结论都只报分数，不报成本。
// 结果就是"非对抗 +6.1"和"召回 −20.6"看起来一样重，但前者可能只花了几万 token，
// 后者花了几百万 —— 没有成本维度，就没法判断一个改动值不值得做。
//
// 用法：
//   import { startRun } from './usage.mjs'
//   const run = startRun('reader-soft')
//   run.record(json.usage)        // 每拿到一个 chat/completions 响应就记一次
//   run.tick(q)                   // 可选：按题推进，统计每题耗时
//   await run.finish({ n: 186 })  // 落盘到 runs/<ts>-<name>.json
import fs from 'node:fs'
import path from 'node:path'

const RUNS_DIR = path.join(import.meta.dirname, 'runs')

export function startRun(name, meta = {}) {
  const t0 = Date.now()
  const acc = {
    name,
    startedAt: new Date(t0).toISOString(),
    calls: 0,
    failedCalls: 0,
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    llmMs: 0,
    models: {},
    // 上下文用量：注入给模型的上下文有多大（不是 token 计费，而是"用了多少上下文"）
    ctxChars: 0,
    ctxPromptChars: 0,
    ctxSamples: 0,
    ctxMaxChars: 0,
  }
  let lastTick = t0
  const tickGaps = []

  return {
    /** 记录一次 chat/completions 的 usage（OpenAI 兼容格式）。 */
    record(usage, { model = '', ms = 0, failed = false } = {}) {
      if (failed) { acc.failedCalls++; return }
      acc.calls++
      if (usage) {
        acc.promptTokens += Number(usage.prompt_tokens ?? 0)
        acc.completionTokens += Number(usage.completion_tokens ?? 0)
        acc.totalTokens += Number(usage.total_tokens ?? 0)
        acc.reasoningTokens += Number(usage.completion_tokens_details?.reasoning_tokens ?? 0)
      }
      acc.llmMs += Number(ms ?? 0)
      if (model) acc.models[model] = (acc.models[model] ?? 0) + 1
    },
    /** 标记一件事完成（用于算每题耗时）。 */
    tick() {
      const now = Date.now()
      tickGaps.push(now - lastTick)
      lastTick = now
    },
    /**
     * 记录一次注入的上下文用量。
     * @param {number} ctxChars 注入的记忆/原文部分字符数
     * @param {number} [promptChars] 整段 prompt 字符数（含问题与规则）
     */
    context(ctxChars, promptChars = 0) {
      const c = Math.max(0, Number(ctxChars) || 0)
      acc.ctxChars += c
      acc.ctxPromptChars += Math.max(0, Number(promptChars) || 0)
      if (c > acc.ctxMaxChars) acc.ctxMaxChars = c
      acc.ctxSamples++
    },
    /** 只记时间（纯 CPU/embedding 阶段）。 */
    mark(ms) { acc.llmMs += Number(ms ?? 0) },
    async finish(extra = {}) {
      const elapsedMs = Date.now() - t0
      const out = {
        ...acc,
        ...extra,
        elapsedMs,
        elapsedSec: +(elapsedMs / 1000).toFixed(1),
        llmMs: Math.round(acc.llmMs),
        avgMsPerItem: tickGaps.length ? Math.round(tickGaps.reduce((a, b) => a + b, 0) / tickGaps.length) : null,
        avgTokensPerItem: extra.n ? Math.round(acc.totalTokens / extra.n) : null,
        // 上下文：平均/最大注入字符数，以及按 3.5 字符/token 的估算（中英混排的经验值）
        avgContextChars: acc.ctxSamples ? Math.round(acc.ctxChars / acc.ctxSamples) : null,
        avgContextTokens: acc.ctxSamples ? Math.round(acc.ctxChars / acc.ctxSamples / 3.5) : null,
        maxContextChars: acc.ctxMaxChars || null,
        avgPromptChars: acc.ctxSamples ? Math.round(acc.ctxPromptChars / acc.ctxSamples) : null,
      }
      try {
        fs.mkdirSync(RUNS_DIR, { recursive: true })
        const file = path.join(RUNS_DIR, `${new Date(t0).toISOString().replace(/[:.]/g, '-')}-${name}.json`)
        fs.writeFileSync(file, JSON.stringify(out, null, 2))
        out.file = file
      } catch { /* 落盘失败不影响主流程 */ }
      console.log(`\n[用量] ${name}: ${out.elapsedSec}s | ${acc.calls} 次调用 | ` +
        `in ${acc.promptTokens} + out ${acc.completionTokens} = ${acc.totalTokens} tokens` +
        (out.avgTokensPerItem ? ` | 每题 ${out.avgTokensPerItem} tokens / ${out.avgMsPerItem}ms` : '') +
        (out.avgContextTokens ? ` | 上下文 均 ${out.avgContextTokens} tok（峰值 ${Math.round((out.maxContextChars ?? 0) / 3.5)}）` : ''))
      return out
    },
  }
}

/** 从 OpenAI 兼容响应里取 usage 与耗时，包一层 fetch，避免每个脚本各写一遍。 */
export async function timedFetch(url, init, { model = '' } = {}) {
  const t0 = Date.now()
  const res = await fetch(url, init)
  const json = await res.json()
  return { json, ms: Date.now() - t0, model }
}