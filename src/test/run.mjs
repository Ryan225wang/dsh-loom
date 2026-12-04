// 测试编排：依次运行 test/*.test.mjs，任一失败即整体失败。
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const files = readdirSync(here).filter((f) => f.endsWith('.test.mjs')).sort()

if (!files.length) {
  console.error('no test files found')
  process.exit(1)
}

let failed = 0
for (const f of files) {
  const t0 = Date.now()
  const r = spawnSync(process.execPath, ['--experimental-sqlite', path.join(here, f)], {
    stdio: 'pipe',
    encoding: 'utf8',
    env: { ...process.env, NODE_NO_WARNINGS: '1' },
  })
  const ms = Date.now() - t0
  if (r.status === 0) {
    console.log(`✓ ${f}  (${ms} ms)`)
  } else {
    failed++
    console.log(`✗ ${f}  (${ms} ms, exit ${r.status})`)
    const out = `${r.stdout || ''}${r.stderr || ''}`.trim()
    if (out) console.log(out.split('\n').slice(-25).map((l) => `    ${l}`).join('\n'))
  }
}

console.log(failed ? `\n${failed} suite(s) failed` : '\nall suites passed')
process.exit(failed ? 1 : 0)