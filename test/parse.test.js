import assert from 'node:assert/strict'
import test from 'node:test'
import { extractJsonObject, normalizeModelResult, parseModelResult } from '../src/parse.js'
import { validDocument } from './helpers.js'

const allowedPaths = new Set(['src/app.js', 'src/新文件.js'])

test('extracts a bare object, a fenced JSON block, and one object embedded in prose', () => {
  const payload = { document: validDocument() }
  assert.deepEqual(extractJsonObject(JSON.stringify(payload)), payload)
  assert.deepEqual(extractJsonObject('```json\n' + JSON.stringify(payload, null, 2) + '\n```'), payload)
  assert.deepEqual(extractJsonObject('说明文字 before\n' + JSON.stringify(payload) + '\n说明文字 after'), payload)
  assert.deepEqual(extractJsonObject('\ufeff' + JSON.stringify(payload)), payload)
})

test('invalid or unbalanced model output rejects with INVALID_JSON', () => {
  for (const text of ['', '   ', 'not json', '{"document": {"title": "broken"}', '[1,2,3]']) {
    assert.throws(() => extractJsonObject(text), error => ['EMPTY_OUTPUT', 'INVALID_JSON'].includes(error.code))
  }
})

test('fenced first-turn response normalizes and filters files to path evidence', () => {
  const raw = {
    document: validDocument({
      title: '  项目\n标题  ',
      files: [
        { path: 'src/app.js', change: '修改' },
        { path: 'invented/path.ts', change: '编造' },
        { path: 'src/新文件.js', change: '新增' },
      ],
    }),
    turn: { request: '  实现功能 ', outcome: '完成并测试', knowledge: ['事件驱动', '事件驱动', ''], completed: ['完成第一版'] },
  }
  const result = parseModelResult('```json\n' + JSON.stringify(raw) + '\n```', { allowedPaths, fallbackTitle: '备用标题' })
  assert.equal(result.document.title, '项目 标题')
  assert.deepEqual(result.document.files, [
    { path: 'src/app.js', change: '修改' },
    { path: 'src/新文件.js', change: '新增' },
  ])
  assert.deepEqual(result.turn.knowledge, ['事件驱动'])
  assert.equal(result.turn.request, '实现功能')
  assert.equal(result.turn.outcome, '完成并测试')
})

test('bounds oversized fields and skips incomplete items', () => {
  const raw = {
    document: validDocument({
      summary: 'S'.repeat(2_000),
      knowledge: [
        { topic: 'T'.repeat(200), detail: 'D'.repeat(1_200), evidence: 'E'.repeat(900) },
        { topic: '', detail: 'missing topic' },
        { topic: 'missing detail', detail: '' },
      ],
      completed: Array.from({ length: 50 }, (_, index) => ({ item: `成果 ${index}`, evidence: '证据' })),
      openItems: [{ item: '待验证' }],
    }),
  }
  const result = normalizeModelResult(raw, { allowedPaths })
  assert.equal(result.document.summary.length, 1_500)
  assert.equal(result.document.knowledge.length, 1)
  assert.equal(result.document.knowledge[0].topic.length, 140)
  assert.equal(result.document.knowledge[0].detail.length, 1_000)
  assert.equal(result.document.knowledge[0].evidence.length, 650)
  assert.equal(result.document.completed.length, 30)
  assert.deepEqual(result.document.openItems, [{ item: '待验证', nextStep: '' }])
  assert.equal(result.turn.request, '（本轮没有可记录的用户文本）')
  assert.equal(result.turn.outcome, '（本轮没有可见的助手文本）')
})

test('missing sections preserve previous content while explicit empty arrays clear it', () => {
  const previous = validDocument()
  const raw = {
    document: {
      title: '更新后的标题',
      summary: '更新后的概览。',
      openItems: [],
    },
    turn: {},
  }
  const result = normalizeModelResult(raw, {
    previous,
    allowedPaths,
    fallbackTurn: { request: '回退请求', outcome: '回退结果' },
    fallbackTitle: '备用标题',
  })
  assert.equal(result.document.title, '更新后的标题')
  assert.equal(result.document.summary, '更新后的概览。')
  assert.deepEqual(result.document.knowledge, previous.knowledge)
  assert.deepEqual(result.document.completed, previous.completed)
  assert.deepEqual(result.document.decisions, previous.decisions)
  assert.deepEqual(result.document.files, previous.files)
  assert.deepEqual(result.document.openItems, [])
  assert.equal(result.turn.request, '回退请求')
  assert.equal(result.turn.outcome, '回退结果')
})

test('rejects a missing document or an empty first document', () => {
  assert.throws(() => normalizeModelResult({ turn: {} }, { allowedPaths }), error => error.code === 'INVALID_SHAPE')
  assert.throws(() => normalizeModelResult({ document: { title: 'x', summary: '', knowledge: [], completed: [], decisions: [], openItems: [], files: [] } }, { allowedPaths }), error => error.code === 'INVALID_SHAPE')
  assert.throws(() => normalizeModelResult(null, { allowedPaths }), error => error.code === 'INVALID_SHAPE')
})

test('previous files remain allowed when the current model repeats them', () => {
  const previous = validDocument({ files: [{ path: 'legacy/old.js', change: '修改' }] })
  const result = normalizeModelResult({ document: { title: 'x', summary: 'y', files: [{ path: 'legacy/old.js', change: '继续修改' }] } }, {
    previous,
    allowedPaths: new Set(),
  })
  assert.deepEqual(result.document.files, [{ path: 'legacy/old.js', change: '继续修改' }])
})

test('title-only output never counts as a successful extraction over an existing document', () => {
  const previous = validDocument()
  for (const document of [
    { title: '只有标题' },
    { title: '有概览但不实质', summary: '   ' },
    { title: '只有文件', files: [{ path: 'src/app.js', change: '修改' }] },
  ]) {
    assert.throws(
      () => normalizeModelResult({ document, turn: { request: '新请求', outcome: '新结果' } }, { previous, allowedPaths }),
      error => error.code === 'INVALID_SHAPE',
    )
  }
})
