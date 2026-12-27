// 最小 asar 读取器：从 app.asar 里取出 dsh-doc 技能文档。
// （原生工具在 asar 上会失败，但 off 是普通文件，按 asar 头解析即可。）
import fs from 'node:fs'
import path from 'node:path'

const ASAR = 'C:/Users/<user>/AppData/Local/Programs/DeepSeek Harness/resources/app.asar'
const buf = fs.readFileSync(ASAR)

const headerSize = buf.readUInt32LE(4)
// 实测布局：u32@0=4, u32@4=headerPickleSize, u32@8=jsonLen, 再 4 字节, JSON 从 16 开始
const jsonStart = buf.indexOf('{"files"', 8)
const baseOffset = 8 + headerSize
const jsonText = buf.toString('utf8', jsonStart, baseOffset).replace(/\u0000+$/g, '')
const json = JSON.parse(jsonText)

function walk(node, prefix, out) {
  for (const [name, child] of Object.entries(node.files ?? {})) {
    const p = prefix ? `${prefix}/${name}` : name
    if (child.files) walk(child, p, out)
    else if (child.offset !== undefined) out.set(p, child)
  }
  return out
}
const files = walk(json, '', new Map())
console.log('asar 内文件数:', files.size)

const want = process.argv.slice(2)
const outDir = path.join(import.meta.dirname, 'asar-dump')
fs.mkdirSync(outDir, { recursive: true })

for (const w of want) {
  const hits = [...files.keys()].filter((k) => k.includes(w))
  if (!hits.length) { console.log('未找到:', w); continue }
  for (const key of hits.slice(0, 3)) {
    const entry = files.get(key)
    const start = baseOffset + Number(entry.offset)
    const text = buf.toString('utf8', start, start + Number(entry.size))
    const name = key.split('/').pop()
    fs.writeFileSync(path.join(outDir, name), text)
    console.log(`导出 ${key} (${Number(entry.size)} B) → ${name}`)
  }
}