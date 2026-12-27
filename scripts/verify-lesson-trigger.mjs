// 验收：教训强触发通道 vs 纯检索。
//
// 关键设计：15 条真实教训，每条配一句"用户要做的事"，
// 这句话**不出现教训里的关键名词**（否则就是在测关键词匹配，不是测通道）。
// 对比两种通道能否把对的那条送上去：
//   A 强触发（弱相关 + 价值，本功能）
//   B 纯检索（FTS 词法，改造前的实际路径）
import { openDb } from '../src/lib/store/db.js'
import * as repo from '../src/lib/store/repo.js'
import { writeMemory } from '../src/lib/lifecycle/write.js'
import { rankLessons, renderLessons, looksLikeActionIntent, selectLessons } from '../src/lib/lifecycle/lesson.js'
import { buildQuery } from '../src/lib/retrieve/query.js'
import { searchStrong, searchWeak } from '../src/lib/index/exact.js'

// 15 条：教训 → 用户那句"要动手"的话（不含教训里的名词）
const CASES = [
  ['中文全文检索必须做 bigram，别用单字切分', '给这个库加个按意思查东西的功能', '查东西'],
  ['一次实验给出完全相同的数字时先怀疑装置', '我准备再跑一次对照看看有没有提升', '跑对照'],
  ['仓库里的列白名单会静默丢字段，加列要三处同步', '我想给记忆加个新属性存起来', '加属性'],
  ['Node 的 zstd 只能解第一帧，多帧日志要按魔数切分', '把那些压缩过的旧记录读出来看看', '读旧记录'],
  ['模型会先吃掉输出预算导致正文为空', '让模型总结一下这段内容', '总结'],
  ['插件工具的 render 必须返回内容块数组而不是字符串', '给插件添个新命令出去', '新命令'],
  ['SQLite 改不了 CHECK 约束，加枚举值必须重建表', '我想把一个新状态加进记忆', '加状态'],
  ['小样本结论不能外推到全量，预算怎么分这种一阶参数尤其危险', '把上次那个结果放大到全部数据上验证', '放大验证'],
  ['session 日志是多帧 zstd，老实现只解出 212 字节头', '分析一下上次那批对话记录', '分析记录'],
  ['npm 装依赖绝不能 omit optional，否则向量通道静默消失', '在这台机器上把依赖重新装一遍', '重装依赖'],
  ['hash 相同不代表内容新鲜，去重要按 hash+时间', '把重复的那批清理一下', '清理重复'],
  ['推理模型把思考 token 也算进输出配额', '换个模型再试一次这个任务', '换模型'],
  ['端口转发要先确认 TCP 连通性再谈 SNI 匹配', '帮我把家里那个服务对外开一下', '对外开'],
  ['DSH 插件重启必须 remove 再 install，set_bundle 不重载', '把这个插件更新到最新版', '更新插件'],
  ['中文路径在 MSYS 下传给 Python 要用 cygpath 转', '跑一下那个脚本看看输出', '跑脚本'],
]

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
console.log(`已写入 ${CASES.length} 条教训\n`)

const pool = selectLessons(db, { max: 100, minScore: 0 })

let hitA = 0, hitB = 0
const rows = []
for (let i = 0; i < CASES.length; i++) {
  const [, request] = CASES[i]
  const want = ids[i]

  // A：强触发通道（动作意图 → 最多 3 条）
  const actionish = looksLikeActionIntent(request)
  const a = rankLessons(pool, request, { max: actionish ? 3 : 1 })
  const okA = a.some((x) => x.id === want)

  // B：纯检索（词法，top-3）
  const q = buildQuery([{ role: 'user', content: request }])
  let okB = false
  if (q.ftsQuery) {
    const hits = [...searchStrong(db, q.ftsQuery, 10), ...searchWeak(db, q.ftsQuery, 10)]
    const top = hits.slice(0, 3).map((h) => h.id ?? h.memory_id)
    okB = top.includes(want)
  }

  if (okA) hitA++
  if (okB) hitB++
  rows.push({ i, request, okA, okB, actionish, top: a.map((x) => x.title).slice(0, 2) })
}

console.log('题号  动作  强触发  纯检索  请求')
for (const r of rows) {
  console.log(`  ${String(r.i + 1).padStart(2)}   ${r.actionish ? '是' : '否'}     ${r.okA ? '✓' : '✗'}      ${r.okB ? '✓' : '✗'}    ${r.request}`)
}
console.log(`\n强触发命中 ${hitA}/${CASES.length} = ${(100 * hitA / CASES.length).toFixed(0)}%`)
console.log(`纯检索命中 ${hitB}/${CASES.length} = ${(100 * hitB / CASES.length).toFixed(0)}%`)

// 注入成本
const sample = renderLessons(rankLessons(pool, CASES[0][1], { max: 3 }), 360)
console.log(`\n注入块示例（${sample.length} 字符）：${sample.replace(/\n/g, ' | ').slice(0, 200)}`)
db.close()