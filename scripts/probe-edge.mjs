// 边角探测：导入非法输入、低分过滤、并发写、信任门。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../dist/dsh-loom/lib/index.js'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-edge-'))
process.env.DSH_HOME = home
const tools = new Map(); const hooks = new Map(); const cmds = new Map(); const dis = []; const warns = []
apply({
  logger: { info() {}, warn: (m) => warns.push(String(m).slice(0, 150)) },
  tools: { register: (d) => (tools.set(d.name, d), () => {}) },
  commands: { register: (d) => (cmds.set(d.name, d), () => {}) },
  on: (n, f) => { if (!hooks.has(n)) hooks.set(n, []); hooks.get(n).push(f); return () => {} },
  effect: (f) => { const d = f(); if (typeof d === 'function') dis.push(d) },
  get: () => undefined,
}, { enabled: true, embedBackend: 'off', autoInject: true, sessionWriteCap: 100 })

const bad = []
const check = (ok, msg) => { if (!ok) bad.push(msg) }
const cmd = (a) => cmds.get('memory').handler(a)

// ① 导入非法输入
for (const [label, arg] of [
  ['非 JSON', 'import not-json-at-all'],
  ['JSON 但缺字段', 'import {"foo":1}'],
  ['数组', 'import [1,2,3]'],
  ['空行', 'import \\n\\n'],
]) {
  try {
    const out = String(await cmd(arg))
    console.log(`${label} → ${out.slice(0, 80)}`)
    check(!/undefined|NaN|\[object Object\]/.test(out), `${label} 返回可疑文案`)
  } catch (err) {
    console.log(`${label} → THROW: ${String(err?.message).slice(0, 70)}`)
    bad.push(`${label} 抛异常而非友好提示`)
  }
}

// ② 低分过滤（score < 0.30 应被丢弃）
const low = await tools.get('memory_remember').handler({ category: 'fact', title: '低分', text: '这条分数很低，按规则应被丢弃，正文长度足够过最小长度阈值。', score: 0.1 })
console.log('低分写入 →', JSON.stringify(low).slice(0, 110))
check(low.action !== 'create', 'score=0.1 竟然被写入（应在 0.30 以下丢弃）')

const high = await tools.get('memory_remember').handler({ category: 'fact', title: '高分', text: '这条分数很高，应当正常写入，正文长度足够过最小长度阈值。', score: 0.9 })
console.log('高分写入 →', JSON.stringify(high).slice(0, 90))

// ③ 并发写 10 条（检查有没有重复 id / 写坏）
const results = await Promise.all(Array.from({ length: 10 }, (_, i) => tools.get('memory_remember').handler({
  category: 'fact', title: `并发 ${i}`, text: `第 ${i} 条并发写入的记忆，正文互不相同以免被合并，长度足够。`, score: 0.7,
})))
const ids = results.map((r) => r?.id).filter(Boolean)
console.log(`并发写入 ${ids.length} 条，唯一 id ${new Set(ids).size} 个`)
check(ids.length === new Set(ids).size, '并发写产生了重复 id')

// ④ 信任门：有数据但未信任 → 不应注入
const preStep = (hooks.get('agent/pre-step') ?? [])[0]
const msgs = [{ role: 'user', content: [{ type: 'text', text: '并发写入的记忆是什么' }] }]
const d = await preStep({ agent: { id: 'sess-trust' }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
const tail = (d?.messages ?? []).slice(-1)[0]
const injected = Array.isArray(tail?.content) ? tail.content.map((b) => b?.text ?? '').join('') : ''
console.log(`未信任时的注入长度：${injected.length}（应为 0）`)
check(injected.length === 0, '未确认来源的库仍然注入了内容（信任门失效）')

const out = String(await cmd('trust'))
console.log('trust →', out.slice(0, 60))
const d2 = await preStep({ agent: { id: 'sess-trust' }, messages: msgs }, async () => ({ kind: 'enter', messages: msgs }))
const tail2 = (d2?.messages ?? []).slice(-1)[0]
const injected2 = Array.isArray(tail2?.content) ? tail2.content.map((b) => b?.text ?? '').join('') : ''
console.log(`信任后的注入长度：${injected2.length}`)

console.log('\n告警:', warns.length ? warns.join(' | ') : '（无）')
console.log(bad.length ? `\n发现 ${bad.length} 项：\n` + bad.map((x) => `  ✗ ${x}`).join('\n') : '\n全部通过')

for (const f of dis) { try { f() } catch {} }
try { fs.rmSync(home, { recursive: true, force: true }) } catch {}