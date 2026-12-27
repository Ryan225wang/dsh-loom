// 评测隔离守卫：所有 benchmark 脚本在开库前必须走这里。
//
// 背景：评测（LoCoMo 等）会用大量合成数据灌库。这些数据绝不能进用户真实的
// `~/.dsh/memory/loom.db`，否则会污染检索、影响遗忘统计、并把评测语料
// 混进真实上下文。
//
// 规则很简单：**评测库的路径必须落在系统临时目录下**。
// 任何指向 DSH_HOME/memory 的路径直接抛错，不给自己留后门。
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const REAL_MARK = path.join('.dsh', 'memory')

/** 真实记忆库目录（用户环境）。 */
export function realMemoryDir() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'memory')
}

/**
 * 断言这个路径是评测临时库，不是用户真实库。
 * @param {string} file 数据库文件路径
 * @returns {string} 原样返回，便于链式使用
 */
export function assertEvalDb(file) {
  const resolved = path.resolve(file)
  const real = path.resolve(realMemoryDir())
  if (resolved === real || resolved.startsWith(real + path.sep)) {
    throw new Error(
      `[eval-guard] 拒绝在真实记忆库上跑评测：${resolved}\n` +
      `评测必须写到系统临时目录（os.tmpdir()），不要把合成数据写进 ${real}`,
    )
  }
  // 再挡一层：路径里出现 .dsh/memory 也拒绝（DSH_HOME 可能没设而路径是硬编码的）
  if (resolved.includes(REAL_MARK)) {
    throw new Error(`[eval-guard] 路径看起来像真实库：${resolved}`)
  }
  return file
}

/** 建一个隔离的评测库：临时目录 + 断言。 */
export function makeEvalDb(name = 'loom-eval') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`))
  const file = assertEvalDb(path.join(dir, 'loom.db'))
  return { dir, file }
}