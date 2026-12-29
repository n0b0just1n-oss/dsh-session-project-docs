import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPrompt, SYSTEM_PROMPT } from '../src/prompt.js'
import { jobFor, validDocument } from './helpers.js'

test('prompt carries previous document, pending turns, and new turn in order', () => {
  const pending = jobFor('session-p', 1, 9, '旧请求PENDING', '旧回复PENDING').transcript
  const current = jobFor('session-p', 2, 19, '新请求CURRENT', '新回复CURRENT').transcript
  const state = {
    document: validDocument(),
    degraded: false,
    pendingTurns: [pending],
  }
  const prompt = buildPrompt({ state, transcript: current, session: { id: 'session-p', title: '标题', cwd: 'D:\\repo' } }, 48_000)
  assert.equal(prompt.system, SYSTEM_PROMPT)
  assert.match(prompt.system, /会话项目文档/u)
  assert.match(prompt.system, /工具调用流水账/u)
  assert.match(prompt.user, /previousDocument/u)
  assert.match(prompt.user, /建立并验证了示例项目的第一版能力/u)
  assert.ok(prompt.user.indexOf('旧请求PENDING') < prompt.user.indexOf('新请求CURRENT'))
  assert.match(prompt.user, /"degraded": false/u)
  assert.match(prompt.user, /session-p/u)
})

test('prompt payload respects maxInputChars even with oversized previous content and transcripts', () => {
  const huge = validDocument({
    summary: '概览'.repeat(3_000),
    knowledge: Array.from({ length: 24 }, (_, index) => ({ topic: `T${index}`, detail: 'D'.repeat(4_000), evidence: 'E'.repeat(2_000) })),
  })
  const transcript = jobFor('session-big', 2, 19, '请求'.repeat(20_000), '回复'.repeat(40_000)).transcript
  const state = { document: huge, degraded: true, pendingTurns: [jobFor('session-big', 1, 9, '旧'.repeat(20_000), '旧回复'.repeat(30_000)).transcript] }
  for (const limit of [2_000, 4_000, 12_000, 48_000]) {
    const prompt = buildPrompt({ state, transcript, session: { id: 'session-big', title: '大文档', cwd: 'D:\\repo' } }, limit)
    assert.equal(prompt.user.length <= limit, true, `limit ${limit}: got ${prompt.user.length}`)
    assert.match(prompt.user, /session-big/u)
  }
})

test('a degraded skeleton is marked so the model knows to backfill pending turns', () => {
  const transcript = jobFor('session-d', 2, 19, '继续', '新的交付').transcript
  const state = {
    degraded: true,
    document: { title: 'T', summary: '', knowledge: [], completed: [], decisions: [], openItems: [], files: [] },
    pendingTurns: [jobFor('session-d', 1, 9, '之前的失败轮次', '原始回复').transcript],
  }
  const prompt = buildPrompt({ state, transcript, session: { id: 'session-d' } }, 48_000)
  assert.match(prompt.user, /"degraded": true/u)
  assert.match(prompt.user, /之前的失败轮次/u)
  assert.match(prompt.user, /继续/u)
})

test('tiny budgets keep valid JSON, report only turns actually included, and never claim a lossy previous document', () => {
  const pending = Array.from({ length: 4 }, (_, index) => {
    const item = jobFor('session-budget', index + 1, 9 + index * 10, `旧请求-${index + 1}-` + '甲'.repeat(1_200), `旧回复-${index + 1}-` + '乙'.repeat(2_000))
    return item.transcript
  })
  const current = jobFor('session-budget', 5, 59, '当前请求CURRENT-' + '丙'.repeat(1_200), '当前回复CURRENT-' + '丁'.repeat(2_000)).transcript
  const fits = buildPrompt({ state: { document: null, degraded: false, pendingTurns: pending }, transcript: current, session: { id: 'session-budget', title: '预算', cwd: 'D:\\repo' } }, 2_000)
  assert.equal(fits.usable, true)
  assert.equal(fits.user.length <= 2_000, true)
  assert.equal(fits.includedEndSeqs.includes(59), true)
  assert.equal(fits.includedEndSeqs.length < 5, true)
  assert.equal(fits.includedEndSeqs.includes(9), true, 'oldest pending turn must be recovered first')
  const body = fits.user.slice(fits.user.indexOf('\n\n') + 2)
  const shifted = fits.user.slice(fits.user.indexOf('{\n  "previousDocument"'))
  const parsed = JSON.parse(shifted.startsWith('{') ? shifted : body)
  assert.deepEqual(parsed.turns.map(turn => turn.endSeq), fits.includedEndSeqs)

  const hugePrevious = validDocument({
    summary: '旧概览'.repeat(500),
    knowledge: Array.from({ length: 24 }, (_, index) => ({ topic: `旧知识${index}`, detail: '旧细节'.repeat(300), evidence: '旧依据'.repeat(100) })),
  })
  const over = buildPrompt({ state: { document: hugePrevious, degraded: false, pendingTurns: [] }, transcript: current, session: { id: 'session-budget', title: '预算' } }, 2_000)
  assert.equal(over.user.length <= 2_000, true)
  assert.equal(over.usable, false)
  assert.match(over.user, /previousDocument/u)
})

test('maximum-sized valid previous document is never silently truncated to claim a usable prompt', () => {
  const previous = validDocument({
    summary: '概'.repeat(1_480) + 'SUMMARY_END',
    knowledge: Array.from({ length: 24 }, (_, index) => ({
      topic: `知识主题${index}`,
      detail: '知'.repeat(980) + `DETAIL_END_${index}`,
      evidence: '证'.repeat(630) + `EVIDENCE_END_${index}`,
    })),
    completed: Array.from({ length: 30 }, (_, index) => ({ item: '成果'.repeat(160) + `ITEM_END_${index}`, evidence: '据'.repeat(620) + `COMP_END_${index}` })),
    decisions: Array.from({ length: 20 }, (_, index) => ({ decision: '决策'.repeat(160) + `DEC_END_${index}`, reason: '因'.repeat(680) + `REASON_END_${index}` })),
    openItems: Array.from({ length: 20 }, (_, index) => ({ item: '待办'.repeat(160) + `OPEN_END_${index}`, nextStep: '续'.repeat(630) + `NEXT_END_${index}` })),
  })
  const snapshot = structuredClone(previous)
  const current = jobFor('session-max-doc', 2, 19, '本轮新请求' + '甲'.repeat(10_000), '本轮新回复' + '乙'.repeat(20_000)).transcript
  const prompt = buildPrompt({ state: { document: previous, degraded: false, pendingTurns: [] }, transcript: current, session: { id: 'session-max-doc', title: '大文档' } }, 48_000)
  assert.equal(prompt.user.length <= 48_000, true)
  assert.equal(prompt.usable, false)
  assert.deepEqual(previous, snapshot, 'buildPrompt must never mutate the caller-owned previous document')
  assert.equal(prompt.user.includes('DETAIL_END_0'), false, 'an unusable prompt must not present a truncated old document as the merge base')
  assert.equal(prompt.user.includes('previousDocument'), true)
})
