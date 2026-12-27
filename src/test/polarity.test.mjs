// 极性判断：识别"同一件事被说反了"。
//
// 现状问题（真机数据）：schema 里有 contradicts 边，但代码里**从未写过一次**。
// 结果是"部署前必须跑 migrate" 和 "部署前不要跑 migrate" 会作为两条无关记忆共存，
// 检索时同等权重——这是真实的记忆质量问题，不是分数问题。
import assert from 'node:assert/strict'
import { polarityOf, detectContradiction } from '../lib/lifecycle/polarity.js'

// --- 1. 极性识别 ---
{
  assert.equal(polarityOf('部署前不要跑 migrate').negated, true)
  assert.equal(polarityOf('部署前必须跑 migrate').negated, false)
  assert.equal(polarityOf('never run migrate in prod').negated, true)
  assert.equal(polarityOf('must run migrate before deploy').negated, false)
  // 否定 + 肯定同时出现时不算"纯否定"（避免"不要忘记必须做"这类被误判）
  const both = polarityOf('不要忘记必须先备份')
  assert.equal(both.negated, true)
  assert.equal(both.asserted, true)
}

// --- 2. 数字冲突 ---
{
  const a = polarityOf('默认端口是 8080')
  const b = polarityOf('默认端口是 3000')
  assert.deepEqual(a.numbers.sort(), ['8080'])
  assert.deepEqual(b.numbers.sort(), ['3000'])
}

// --- 3. 互斥判定：极性相反 ---
{
  const a = { category: 'fact', title: '部署前要跑 migrate', text: '部署前必须跑 migrate' }
  const b = { category: 'fact', title: '部署前要跑 migrate', text: '部署前不要跑 migrate' }
  const r = detectContradiction(a, b, 0.7)
  assert.equal(r.contradicts, true, `极性相反应判互斥，实际 ${JSON.stringify(r)}`)
  assert.equal(r.reason, 'polarity')
}

// --- 4. 不误判的三种情况 ---
{
  // ① 相似度太低 = 无关，不是矛盾
  const a = { category: 'fact', title: 'A', text: '部署前必须跑 migrate' }
  const b = { category: 'fact', title: 'B', text: '部署前不要跑 migrate' }
  assert.equal(detectContradiction(a, b, 0.3).contradicts, false, '低相似度不得判互斥')
  // ② 相似度太高 = 同一句话（会被归并，不该写矛盾边）
  assert.equal(detectContradiction(a, b, 0.95).contradicts, false, '高相似度归并处理，不写矛盾边')
  // ③ 类别不同 = 不是同一件事
  const c = { category: 'user', title: 'A', text: '部署前不要跑 migrate' }
  assert.equal(detectContradiction(a, c, 0.7).contradicts, false, '类别不同不得判互斥')
}

// --- 5. 互斥判定：数字冲突 ---
{
  const a = { category: 'fact', title: '网关端口', text: '网关默认端口是 8080，改配置即可' }
  const b = { category: 'fact', title: '网关端口', text: '网关默认端口是 3000，注意别写错' }
  const r = detectContradiction(a, b, 0.7)
  assert.equal(r.contradicts, true, `数字不同应判互斥，实际 ${JSON.stringify(r)}`)
  assert.equal(r.reason, 'numeric-conflict')
  // 数字有重叠则不算冲突（同一件事的补充说明）
  const c = { category: 'fact', title: '网关端口', text: '网关默认端口是 8080，超时 30 秒' }
  assert.equal(detectContradiction(a, c, 0.7).contradicts, false, '数字有重叠不得判互斥')
}

// --- 6. 不是矛盾的相似记忆 ---
{
  const a = { category: 'fact', title: '打包依赖', text: '用 npm install --omit=dev 装依赖' }
  const b = { category: 'fact', title: '打包依赖', text: '用 pnpm install --prod 装依赖' }
  const r = detectContradiction(a, b, 0.7)
  // 两边都没有否定词、也没有数字 → 不判互斥（宁漏勿误）
  assert.equal(r.contradicts, false)
}

// --- 7. 空输入 ---
{
  assert.equal(detectContradiction(null, null, 0.7).contradicts, false)
  assert.equal(detectContradiction({}, {}, 0.7).contradicts, false)
  assert.equal(polarityOf('').negated, false)
}

console.log('polarity.test OK')