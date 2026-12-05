// 验收二：语义匹配 vs 词法，同一批 15 条真实教训。
//
// 上一轮结论：弱相关（bigram）33% < 纯检索 47%——词法在"用户不说坑的名字"时必然失效。
// 这一轮测语义：用 BGE-M3 把教训与请求都编码，看余弦能不能把对的那条送上来。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openDb } from '../src/lib/store/db.js'
import * as repo from '../src/lib/store/repo.js'
import { writeMemory } from '../src/lib/lifecycle/write.js'
import { rankLessonsByVector, rankLessons, selectLessons, renderLessons } from '../src/lib/lifecycle/lesson.js'
import { buildQuery } from '../src/lib/retrieve/query.js'
import { searchStrong, searchWeak } from '../src/lib/index/exact.js'

const CASES = [
  ['中文全文检索必须做 bigram，别用单字切分', '给这个库加个按意思查东西的功能'],
  ['一次实验给出完全相同的数字时先怀疑装置', '我准备再跑一次对照看看有没有提升'],
  ['仓库里的列白名单会静默丢字段，加列要三处同步', '我想给记忆加个新属性存起来'],
  ['Node 的 zstd 只能解第一帧，多帧日志要按魔数切分', '把那些压缩过的旧记录读出来看看'],
  ['模型会先吃掉输出预算导致正文为空', '让模型总结一下这段内容'],
  ['插件工具的 render 必须返回内容块数组而不是字符串', '给插件添个新命令出去'],
  ['SQLite 改不了 CHECK 约束，加枚举值必须重建表', '我想把一个新状态加进记忆'],
  ['小样本结论不能外推到全量，预算怎么分这种一阶参数尤其危险', '把上次那个结果放大到全部数据上验证'],
  ['session 日志是多帧 zstd，老实现只解出 212 字节头', '分析一下上次那批对话记录'],
  ['npm 装依赖绝不能 omit optional，否则向量通道静默消失', '在这台机器上把依赖重新装一遍'],
  ['hash 相同不代表内容新鲜，去重要按 hash+时间', '把重复的那批清理一下'],
  ['推理模型把思考 token 也算进输出配额', '换个模型再试一次这个任务'],
  ['端口转发要先确认 TCP 连通性再谈 SNI 匹配', '帮我把家里那个服务对外开一下'],
  ['DSH 插件重启必须 remove 再 install，set_bundle 不重载', '把这个插件更新到最新版'],
  ['中文路径在 MSYS 下传给 Python 要用 cygpath 转', '跑一下那个脚本看看输出'],
]

async function loadEmbedder() {
  const mod = await import('../src/lib/embed/provider.js')
  const e = mod.createEmbedder({ embedBackend: 'dml', embedModelPath: process.env.LOOM_MODEL_DIR })
  if (e?.ready?.() === false && typeof e.load === 'function') await e.load()
  await e.ready?.()
  return e.ready?.() ? e : null
}

const db = openDb(':memory:')
let t = 1_700_000_000_000
const deps = { db, repo, now: () => (t += 1000) }
const ids = []
for (const [lesson] of CASES) {
  const r = await writeMemory(deps, {
    kind: 'note', category: 'lesson',
    title: lesson.slice(0, 24),
    text: `${lesson}。这是踩过的坑：${lesson}。`,
    score: 0.6,
  })
  ids.push(r.id)
}
const pool = selectLessons(db, { max: 100, minScore: 0 })
console.log('教训:', pool.length, '条')

const embedder = await loadEmbedder()
if (!embedder) { console.log('embedder 不可用，跳过语义臂'); process.exit(0) }

// 教训向量
const vectors = new Map()
for (let i = 0; i < pool.length; i += 16) {
  const slice = pool.slice(i, i + 16)
  const vs = await embedder.embed(slice.map((r) => `${r.title}\n${r.text}`))
  for (let j = 0; j < slice.length; j++) if (vs[j]?.dense) vectors.set(slice[j].id, Float32Array.from(vs[j].dense))
}
console.log('教训向量:', vectors.size, '条\n')

let hitV = 0, hitL = 0, hitR = 0
const rows = []
for (let i = 0; i < CASES.length; i++) {
  const [, request] = CASES[i]
  const want = ids[i]

  const qv = (await embedder.embed([request]))[0]?.dense
  const MAXK = Number(process.env.MAXK ?? 3)
  const byVec = rankLessonsByVector(pool, qv ? Float32Array.from(qv) : null, vectors, { max: MAXK })
  const okV = byVec.some((x) => x.id === want)

  const byLex = rankLessons(pool, request, { max: 3 })
  const okL = byLex.some((x) => x.id === want)

  const q = buildQuery([{ role: 'user', content: request }])
  let okR = false
  if (q.ftsQuery) {
    const hits = [...searchStrong(db, q.ftsQuery, 10), ...searchWeak(db, q.ftsQuery, 10)]
    okR = hits.slice(0, 3).map((h) => h.id ?? h.memory_id).includes(want)
  }

  if (okV) hitV++
  if (okL) hitL++
  if (okR) hitR++
  rows.push({ i, request, okV, okL, okR, top: byVec[0]?.title, cos: byVec[0]?._cos })
}

console.log('题  语义  词法  检索  请求 → 语义第一名(cos)')
for (const r of rows) {
  console.log(`  ${String(r.i + 1).padStart(2)}   ${r.okV ? '✓' : '✗'}     ${r.okL ? '✓' : '✗'}     ${r.okR ? '✓' : '✗'}    ${r.request} → ${String(r.top ?? '').slice(0, 14)}(${r.cos ?? '-'})`)
}
const pct = (n) => `${n}/${CASES.length} = ${(100 * n / CASES.length).toFixed(0)}%`
console.log(`\n语义匹配 ${pct(hitV)}`)
console.log(`弱相关   ${pct(hitL)}`)
console.log(`纯检索   ${pct(hitR)}`)
db.close()