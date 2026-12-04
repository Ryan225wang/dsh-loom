// dsh-loom M3 压缩摘要（digest）入库 —— 独立测试。
//
//   node --experimental-sqlite test/digest.test.mjs
//
// 覆盖：ContentBlock 拼文本 / seq_from·seq_to 取 shadowedSeqs（含 start > end 的位置跨度坑）/
//       幂等（同事件两次只落 1 条）/ 空摘要与坏 payload / 失败不外抛。
// 用真库（openDb + 临时目录 + repo），不用假对象。失败即抛错退出非零。

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { openDb } from '../lib/store/db.js'
import * as repo from '../lib/store/repo.js'
import { compactionKey, digestFromEvent, ingestDigest } from '../lib/lifecycle/digest.js'

const T0 = 1_767_225_600_000 // 固定时间戳，测试不依赖真实时钟

const dir = mkdtempSync(path.join(tmpdir(), 'dsh-loom-digest-'))
const dbPath = path.join(dir, 'loom.db')

const EXPECTED_TEXT = [
  '用户在做 dsh-loom M3 的压缩入库。',
  '坑：shadowedRange 是 surface 位置跨度。',
  '结论：取 shadowedSeqs 的首尾。',
].join('\n')

/**
 * 造一个 compaction/summary 载荷。
 * 关键：shadowedRange.start(42) > shadowedRange.end(7)，且两个数都与 shadowedSeqs 无关 ——
 * 如果实现读了 range，seq_from/seq_to 会变成 42/7 而立刻暴露。
 */
function makeEvent(over = {}) {
  return {
    summary: [
      { type: 'text', text: '用户在做 dsh-loom M3 的压缩入库。' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo' } },
      { type: 'text', text: '坑：shadowedRange 是 surface 位置跨度。' },
      { type: 'text', text: '结论：取 shadowedSeqs 的首尾。' },
    ],
    rawOutput: [{ type: 'text', text: 'raw output' }],
    llmStreamCall: true,
    shadowedRange: { start: 42, end: 7 }, // start > end：surface 位置跨度，不是区间
    shadowedSeqs: [11, 23, 9],            // surface 顺序（也不是 11/23/9 的数值大小顺序）
    shadowedTokenCount: 4096,
    provider: 'deepseek',
    model: 'deepseek-v4.1-flash',
    maxTokens: 8192,
    usage: { input: 12000, output: 400 },
    ...over,
  }
}

/** 带幂等键的完整载荷（compaction 事件本身没有 summarySeq，接线时补上事件 seq）。 */
const event99 = { ...makeEvent(), summarySeq: 99 }

let db = null

function digestCount() {
  return Number(db.prepare("SELECT COUNT(*) AS n FROM memory WHERE kind = 'digest'").get().n)
}

async function step(label, fn) {
  await fn()
  console.log(`  ✓ ${label}`)
}

try {
  db = openDb(dbPath)

  await step('compactionKey：事件没有 compactionId，键 = `${sessionId}:${summarySeq}`', () => {
    assert.equal(compactionKey('sess-alpha', 99), 'sess-alpha:99')
    assert.equal(compactionKey('sess-alpha', 0), 'sess-alpha:0')
  })

  await step('ContentBlock → text：只拼 type=text，顺序不变；image block 被忽略', () => {
    const row = digestFromEvent(event99, 'sess-alpha', { now: T0, scope: 'global' })
    assert.ok(row, 'digestFromEvent 不应返回 null')
    assert.equal(row.text, EXPECTED_TEXT)
    assert.ok(!row.text.includes('iVBORw0KGgo'), 'image block 不能进正文')
    assert.ok(!row.text.includes('raw output'), 'rawOutput 不能进正文（那是模型原始输出）')
    assert.equal(row.title, '用户在做 dsh-loom M3 的压缩入库。')
    assert.equal(row.kind, 'digest')
    assert.equal(row.category, null) // digest 无 category（DDL CHECK）
    assert.equal(row.scope, 'global')
    assert.equal(row.session_id, 'sess-alpha')
    assert.equal(row.summary_seq, 99)
    assert.equal(row.compaction_id, 'sess-alpha:99')
    assert.equal(row.token_count, 4096)
    assert.equal(row.source_kind, 'compaction')
    assert.equal(row.source_session, 'sess-alpha')
    assert.equal(row.source_seq, 99)
    assert.equal(row.confidence, 0.9) // 有 provider/model 信封
    assert.equal(row.importance, 0.5) // digest 默认
    assert.equal(row.status, 'active')
    assert.equal(row.valid_to, null)
    assert.equal(row.embed_state, 'pending')
    assert.equal(row.created_at, T0)
    assert.ok(row.id)
  })

  await step('start > end 的坑：seq_from/seq_to 取 shadowedSeqs 首尾，不读 shadowedRange', () => {
    const row = digestFromEvent(event99, 'sess-alpha', { now: T0 })
    // shadowedRange 是 {start: 42, end: 7}
    assert.notEqual(row.seq_from, 42)
    assert.notEqual(row.seq_to, 7)
    assert.equal(row.seq_from, 11, 'seq_from 必须是 shadowedSeqs[0]')
    assert.equal(row.seq_to, 9, 'seq_to 必须是 shadowedSeqs[last]')
    assert.ok(row.seq_from > row.seq_to, 'surface 顺序允许首 > 尾，这不是错误')

    // 换一组：range 看起来“正常”，但 seq 与它无关；依然只信 shadowedSeqs
    const other = makeEvent({
      shadowedRange: { start: 1, end: 2 },
      shadowedSeqs: [31, 8, 20, 4],
    })
    const row2 = digestFromEvent({ ...other, summarySeq: 100 }, 'sess-alpha', { now: T0 })
    assert.equal(row2.seq_from, 31)
    assert.equal(row2.seq_to, 4)

    // 单元素：首尾相同
    const one = digestFromEvent(
      { ...makeEvent({ shadowedSeqs: [55] }), summarySeq: 101 },
      'sess-alpha',
      { now: T0 },
    )
    assert.equal(one.seq_from, 55)
    assert.equal(one.seq_to, 55)
  })

  await step('confidence：无 provider/model 信封 → 0.7（稳定值）', () => {
    const row = digestFromEvent(
      { ...makeEvent({ provider: undefined, model: undefined }), summarySeq: 102 },
      'sess-alpha',
      { now: T0 },
    )
    assert.equal(row.confidence, 0.7)
  })

  await step('无 summarySeq 时退回 compactionId 建键（事件 data 的真实形态）', () => {
    const row = digestFromEvent(makeEvent({ compactionId: 'cmp-7f3a' }), 'sess-beta', { now: T0 })
    assert.ok(row)
    assert.equal(row.compaction_id, 'sess-beta:cmp-7f3a')
    assert.equal(row.summary_seq, null) // 没有 seq 就不编造
    assert.equal(row.source_seq, null)
  })

  await step('接线形态兼容：整个 SessionEvent / CompactionResult 都能建出正确键', () => {
    // 形态 A：整个 SessionEvent（data + seq）——summarySeq 由事件自身 seq 提供
    const evt = {
      type: 'compaction/summary',
      seq: 4242,
      data: {
        compactionId: 'cmp-x',
        summary: [{ type: 'text', text: '整事件形态的摘要。' }],
        shadowedRange: { start: 30, end: 5 },
        shadowedSeqs: [12, 7],
        shadowedTokenCount: 128,
        provider: 'deepseek',
        model: 'm',
      },
    }
    const a = digestFromEvent(evt, 'sess-ev', { now: T0 })
    assert.ok(a)
    assert.equal(a.compaction_id, 'sess-ev:4242')
    assert.equal(a.summary_seq, 4242)
    assert.equal(a.source_seq, 4242)
    assert.equal(a.seq_from, 12) // 不是 shadowedRange.start(30)
    assert.equal(a.seq_to, 7)    // 不是 shadowedRange.end(5)

    // 形态 B：CompactionResult（自带 summarySeq）
    const b = digestFromEvent(
      {
        compactionId: 'cmp-y',
        startSeq: 10,
        summarySeq: 555,
        summary: [{ type: 'text', text: 'CompactionResult 形态。' }],
        shadowedRange: { start: 51, end: 3 },
        shadowedSeqs: [21, 19],
        shadowedTokenCount: 64,
      },
      'sess-r',
      { now: T0 },
    )
    assert.equal(b.compaction_id, 'sess-r:555')
    assert.equal(b.summary_seq, 555)
    assert.equal(b.seq_from, 21)
    assert.equal(b.seq_to, 19)
  })

  await step('空摘要 / 坏 payload → null，且不抛', () => {
    const bads = [
      null,
      undefined,
      'not-an-object',
      [],
      {}, // 什么都没有
      makeEvent({ summary: [] }), // 空数组
      makeEvent({ summary: [{ type: 'image', data: 'x' }] }), // 没有 text 块
      makeEvent({ summary: [{ type: 'text', text: '   \n\t ' }] }), // 只有空白
      makeEvent({ summary: [{ type: 'text', text: '有文本但缺幂等键' }] }), // 无 summarySeq/compactionId
      { ...makeEvent({ shadowedSeqs: 'nope' }), summarySeq: 5 }, // 区间集合类型错
      { ...makeEvent({ shadowedSeqs: [{}] }), summarySeq: 6 },   // 集合里没有合法 seq
    ]
    for (const bad of bads) {
      assert.equal(digestFromEvent(bad, 'sess-x'), null, `应返回 null: ${JSON.stringify(bad)}`)
    }
    // sessionId 为空同样不合法
    assert.equal(digestFromEvent(event99, ''), null)
    assert.equal(digestFromEvent(event99, null), null)
  })

  await step('幂等：同一事件 ingest 两次，库里 1 条，第二次 noop', async () => {
    const before = digestCount()
    const indexed = []
    const deps = {
      db,
      repo,
      now: () => T0,
      scope: 'global',
      onIndexed: async (row) => {
        indexed.push(row)
      },
    }

    const first = await ingestDigest(deps, event99, 'sess-alpha')
    assert.equal(first.action, 'created')
    assert.equal(digestCount(), before + 1)

    const second = await ingestDigest(deps, event99, 'sess-alpha')
    assert.equal(second.action, 'noop')
    assert.equal(second.id, first.id, '重复投递必须命中同一条')
    assert.equal(digestCount(), before + 1, '库里仍然只有 1 条')
    assert.equal(indexed.length, 1, 'onIndexed 只在真正落库时调用一次')
    assert.equal(indexed[0].id, first.id)

    // 落库后的真实行：seq 区间仍然来自 shadowedSeqs
    const stored = repo.findByCompactionId(db, 'sess-alpha:99')
    assert.ok(stored)
    assert.equal(stored.id, first.id)
    assert.equal(stored.kind, 'digest')
    assert.equal(stored.category, null)
    assert.equal(stored.seq_from, 11)
    assert.equal(stored.seq_to, 9)
    assert.equal(stored.summary_seq, 99)
    assert.equal(stored.token_count, 4096)
    assert.equal(stored.compaction_id, 'sess-alpha:99')
    assert.equal(stored.source_kind, 'compaction')
    assert.equal(stored.source_session, 'sess-alpha')
    assert.equal(stored.source_seq, 99)
    assert.equal(stored.confidence, 0.9)
    assert.equal(stored.importance, 0.5)
    assert.equal(stored.status, 'active')
    assert.equal(stored.embed_state, 'pending')
    assert.equal(stored.text, EXPECTED_TEXT)
  })

  await step('空摘要 / 坏 payload ingest → failed（不抛、不入库）', async () => {
    const before = digestCount()
    const deps = { db, repo, now: () => T0 }
    const cases = [
      [makeEvent({ summary: [] }), 'sess-empty'],
      [null, 'sess-empty'],
      [{}, 'sess-empty'],
      [makeEvent(), ''], // 缺 sessionId
    ]
    for (const [payload, sid] of cases) {
      const res = await ingestDigest(deps, payload, sid)
      assert.equal(res.action, 'failed', `应 failed: ${JSON.stringify(payload)}`)
      assert.ok(res.error instanceof Error, 'failed 必须带 error')
    }
    assert.equal(digestCount(), before, '失败不应落库')
  })

  await step('deps 缺失 / repo 抛错：failed，不抛给调用方', async () => {
    const noDeps = await ingestDigest({}, event99, 'sess-y')
    assert.equal(noDeps.action, 'failed')
    assert.ok(noDeps.error)

    const boom = await ingestDigest(
      {
        db,
        repo: {
          findByCompactionId() {
            throw new Error('boom')
          },
        },
        now: () => T0,
      },
      { ...makeEvent(), summarySeq: 103 },
      'sess-y',
    )
    assert.equal(boom.action, 'failed')
    assert.match(String(boom.error?.message), /boom/)

    const insertBoom = await ingestDigest(
      {
        db,
        repo: {
          findByCompactionId: () => null,
          insertMemory() {
            throw new Error('disk full')
          },
        },
        now: () => T0,
      },
      { ...makeEvent(), summarySeq: 104 },
      'sess-y',
    )
    assert.equal(insertBoom.action, 'failed')
    assert.match(String(insertBoom.error?.message), /disk full/)
  })

  await step('onIndexed 失败不影响落库：created + indexError，不抛', async () => {
    const before = digestCount()
    const ev = {
      ...makeEvent({
        summary: [{ type: 'text', text: '向量索引挂了的压缩摘要。' }],
        shadowedSeqs: [201, 202],
        shadowedRange: { start: 202, end: 201 },
      }),
      summarySeq: 777,
    }
    const res = await ingestDigest(
      {
        db,
        repo,
        now: () => T0,
        onIndexed: async () => {
          throw new Error('embed down')
        },
      },
      ev,
      'sess-index',
    )
    assert.equal(res.action, 'created')
    assert.ok(res.indexError)
    assert.match(String(res.indexError?.message), /embed down/)
    assert.equal(digestCount(), before + 1, '索引失败不应回滚已落库的行')
    const stored = repo.findByCompactionId(db, 'sess-index:777')
    assert.ok(stored)
    assert.equal(stored.id, res.id)
    assert.equal(stored.seq_from, 201)
    assert.equal(stored.seq_to, 202)
  })

  await step('不同压缩事件互不干扰：各自一条 digest', async () => {
    const before = digestCount()
    const ev1 = { ...makeEvent({ summary: [{ type: 'text', text: '第一个压缩摘要。' }] }), summarySeq: 301 }
    const ev2 = { ...makeEvent({ summary: [{ type: 'text', text: '第二个压缩摘要。' }] }), summarySeq: 302 }
    const a = await ingestDigest({ db, repo, now: () => T0 }, ev1, 'sess-multi')
    const b = await ingestDigest({ db, repo, now: () => T0 }, ev2, 'sess-multi')
    assert.equal(a.action, 'created')
    assert.equal(b.action, 'created')
    assert.notEqual(a.id, b.id)
    assert.equal(digestCount(), before + 2)
    assert.equal(repo.findByCompactionId(db, 'sess-multi:301').seq_from, 11)
    assert.equal(repo.findByCompactionId(db, 'sess-multi:302').seq_from, 11)
  })
} finally {
  try {
    db?.close()
  } catch {
    // 关闭失败不影响结论
  }
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    // 临时目录清理失败忽略
  }
}

console.log('digest.test OK')