// 诊断 embedder：到底能不能加载、要多久、失败原因是什么。
import path from 'node:path'
import os from 'node:os'

const { createEmbedder } = await import('../src/lib/embed/provider.js')

const MODEL = process.env.LOOM_MODEL_DIR
  || path.join(os.homedir(), '.dsh', 'memory', 'models', 'bge-m3')

for (const backend of ['dml', 'cpu']) {
  const t0 = Date.now()
  let e
  try {
    e = createEmbedder({ embedBackend: backend, embedModelPath: MODEL })
  } catch (err) {
    console.log(`[${backend}] createEmbedder 抛错: ${err?.message ?? err}`)
    continue
  }
  const created = Date.now() - t0
  console.log(`[${backend}] 创建 ${created}ms · ready=${e?.ready?.()} · modelDir=${MODEL}`)

  const t1 = Date.now()
  try {
    if (typeof e.load === 'function') await e.load()
    await e.ready?.()
  } catch (err) {
    console.log(`[${backend}] load 抛错: ${err?.message ?? err}`)
  }
  const loaded = Date.now() - t1
  console.log(`[${backend}] 加载 ${loaded}ms · ready=${e?.ready?.()}`)

  if (e?.ready?.()) {
    const t2 = Date.now()
    try {
      const out = await e.embed(['hello world', '测试一下'])
      console.log(`[${backend}] 编码 ${Date.now() - t2}ms · dense=${out?.[0]?.dense?.length} sparse=${out?.[0]?.sparse?.length}`)
    } catch (err) {
      console.log(`[${backend}] embed 抛错: ${err?.message ?? err}`)
    }
  } else {
    const why = e?.unavailableReason?.() ?? e?.reason ?? '(没有给出原因)'
    console.log(`[${backend}] 未就绪，原因: ${why}`)
  }
}