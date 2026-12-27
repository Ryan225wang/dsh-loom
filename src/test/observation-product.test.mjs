// observation 层的产品侧行为：事件日期口径 + 阈值过滤 + 游标推进。
//
// 这一层的收益已被实测证明（同批题 F1 0.3824 → 0.5539），
// 但有两条口径错了就白搭：
//   ① 事件日期必须同时进 embedding 输入**和正文**——只进 embedding 时 reader 看不到日期，
//      时序类从 0.278 掉到 0.045（真机踩过）。
//   ② 正文里的日期要与 created_at 区分：created_at 是入库时间，不是事情发生的时间。
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-obs-'))
process.env.DSH_HOME = home

const { apply } = await import('../lib/index.js')
const { K } = await import('../lib/core.js')

let calls = 0
function fakeLlm(reply) {
  return {
    stream: async function* () {
      calls++
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
}

function boot(opts = {}) {
  const tools = new Map()
  const commands = new Map()
  const hooks = new Map()
  const disposers = []
  apply(
    {
      logger: { info() {}, warn() {} },
      tools: { register: (d) => (tools.set(d.name, d), () => {}) },
      commands: { register: (d) => (commands.set(d.name, d), () => {}) },
      on: (e, f) => (hooks.set(e, f), () => {}),
      effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
      llm: fakeLlm(opts.reply ?? '{}'),
    },
    { enabled: true, embedBackend: 'off', autoInject: false, observeProvider: 'fake', observeModel: 'm', ...opts },
  )
  return { tools, commands, hooks, disposers }
}

const msg = (role, text) => ({ role, content: [{ type: 'text', text }] })

// --- 1. 抽取出来的观察：正文带事件日期，且与 embedding 输入一致 ---
{
  const { commands, hooks, disposers } = boot({
    // 一条过程性知识（高分）+ 一条寒暄（低分）
    reply: '{"user": [["部署时必须先跑 migrate，否则 schema 版本对不上会直接拒启","c1"], ["嗯嗯","c2"]]}',
  })
  const messages = [
    msg('user', '部署脚本要不要先跑 migrate'),
    msg('assistant', '要，schema 版本对不上会拒启'),
    msg('user', '那写进文档'),
    msg('assistant', '已写'),
  ]
  await hooks.get('agent/pre-step')(
    { agent: { id: 'sess-obs' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )

  const out = await commands.get('memory').handler('capture')
  assert.ok(/已消费 4 轮/.test(out), `capture 应消费 4 轮，实际：${out}`)
  assert.ok(/写入 1 条/.test(out), `低价值项应被丢弃，实际：${out}`)

  const hits = await commands.get('memory').handler('search 部署 migrate')
  assert.ok(hits.length >= 1, '写入的观察必须可检索')

  // L0：原始对话必须同时写进 append-only 文件，并登记行锚定的 chunk
  {
    const { DatabaseSync } = await import('node:sqlite')
    const dbf = new DatabaseSync(path.join(home, 'memory', 'loom.db'), { readOnly: true })
    const doc = dbf.prepare("SELECT id, path FROM doc WHERE kind='session'").get()
    assert.ok(doc, '捕获时必须创建会话文件（文件是唯一真相）')
    const chunk = dbf.prepare('SELECT start_line, end_line, title, summary FROM chunk WHERE doc_id = ?').get(doc.id)
    dbf.close()
    assert.ok(chunk, '文件必须有行锚定的 chunk')
    assert.ok(Number(chunk.start_line) >= 1 && Number(chunk.end_line) >= Number(chunk.start_line),
      `行号区间必须合法：${chunk.start_line}–${chunk.end_line}`)
    const abs = path.join(home, 'memory', doc.path)
    assert.ok(fs.existsSync(abs), `文件必须真的落在磁盘上：${abs}`)
    const raw = fs.readFileSync(abs, 'utf8')
    const body = raw.split('\n').slice(Number(chunk.start_line) - 1, Number(chunk.end_line)).join('\n')
    assert.ok(body.includes('部署脚本要不要先跑 migrate'), '行锚定读出来的必须是原始对话内容')
    // 节摘要：作为索引键写入（可能异步，这里等一拍再读一次）
    await new Promise((r) => setTimeout(r, 50))
    const dbf2 = new DatabaseSync(path.join(home, 'memory', 'loom.db'), { readOnly: true })
    const c2 = dbf2.prepare('SELECT summary FROM chunk WHERE doc_id = ?').get(doc.id)
    dbf2.close()
    assert.ok(c2 && c2.summary, '节必须有摘要（索引键）')
  }

  // 直接读库校验日期口径
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(path.join(home, 'memory', 'loom.db'), { readOnly: true })
  const row = db.prepare("SELECT text, embed_text, kind, evidence_dia FROM memory WHERE kind='observation'").get()
  db.close()

  assert.equal(row.kind, 'observation')
  const iso = /^\d{4}-\d{2}-\d{2}: /
  assert.ok(iso.test(row.text), `正文必须以事件日期开头，实际：${String(row.text).slice(0, 40)}`)
  // embedding 输入用 ". " 分隔（LoCoMo 的 --use-date 口径），正文用 ": "——只要求都以日期开头
  assert.ok(/^\d{4}-\d{2}-\d{2}[.:] /.test(String(row.embed_text)),
    `embedding 输入必须同样带日期，实际：${String(row.embed_text).slice(0, 40)}`)
  assert.equal(String(row.text).slice(0, 10), String(row.embed_text).slice(0, 10), '两处日期必须一致')
  assert.ok(row.evidence_dia, '必须保留来源对话轮，便于溯源')

  for (const d of disposers) d()
}

// --- 2. 未配置模型：明确告诉用户，而不是静默成功 ---
{
  const before = calls
  const { commands, disposers } = boot({ observeProvider: '', observeModel: '' })
  const out = await commands.get('memory').handler('capture')
  assert.ok(/未配置抽取模型/.test(out), `应提示未配置，实际：${out}`)
  assert.equal(calls, before, '未配置时不得调用模型')
  for (const d of disposers) d()
}

// --- 3. 增量不足门槛：说清还差多少 ---
{
  const { commands, hooks, disposers } = boot({ reply: '{"user": []}' })
  const messages = [msg('user', '你好'), msg('assistant', '你好')]
  await hooks.get('agent/pre-step')(
    { agent: { id: 'sess-small' }, messages, turn: 1, step: 1 },
    async () => ({ kind: 'enter', messages }),
  )
  const out = await commands.get('memory').handler('capture')
  assert.ok(/不够大/.test(out) && new RegExp(String(K.CAPTURE_MIN_TURNS)).test(out),
    `应说明门槛与当前轮数，实际：${out}`)
  for (const d of disposers) d()
}

try { fs.rmSync(home, { recursive: true, force: true }) } catch {}
console.log('observation-product.test OK')