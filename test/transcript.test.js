import assert from 'node:assert/strict'
import test from 'node:test'
import { buildTurnTranscript, excerpt } from '../src/transcript.js'

function event(seq, type, data, time = seq) {
  return { seq, type, data, time }
}

const events = [
  event(0, 'turn/start', { turn: 1 }),
  event(1, 'user/message', {
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '请修复登录' }, { type: 'file', attachment: { name: 'auth.js' } }],
  }),
  event(2, 'assistant/message', {
    turn: 1,
    step: 1,
    message: {
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek-account', model: 'model-old' },
      content: [{ type: 'reasoning', text: 'SECRET_REASONING' }, { type: 'text', text: '先检查实现。' }],
    },
  }),
  event(3, 'tool/call', { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: 'src/auth.js' }) }),
  event(4, 'tool/result', {
    turn: 1, step: 1,
    message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'SECRET_TOOL_OUTPUT' }] },
  }),
  event(5, 'tool/call', {
    turn: 1, step: 1, callId: 'c2', name: 'apply_patch',
    arguments: JSON.stringify({ input: '*** Begin Patch\n*** Update File: src/auth.js\n@@\n-a\n+b\n*** Add File: test/auth.test.js\n+ok\n*** Delete File: old-auth.js\n*** End Patch' }),
  }),
  event(6, 'tool/result', { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [] } }),
  event(7, 'tool/call', { turn: 1, step: 1, callId: 'c3', name: 'edit', arguments: JSON.stringify({ file_path: 'failed.js' }) }),
  event(8, 'tool/result', { turn: 1, step: 1, error: { code: 'NO' }, message: { role: 'tool', toolCallId: 'c3', isError: true, content: [] } }),
  event(9, 'user/message', { role: 'user', source: { kind: 'plugin-context' }, content: [{ type: 'text', text: 'INJECTED_CONTEXT' }] }),
  event(10, 'assistant/message', {
    turn: 1, step: 2,
    message: {
      role: 'assistant',
      source: { kind: 'model', provider: 'deepseek-account', model: 'model-new' },
      content: [{ type: 'tool-call', name: 'read' }, { type: 'text', text: '修复完成，并补充了测试。' }],
    },
  }),
  event(11, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  event(12, 'turn/start', { turn: 2 }),
  event(13, 'user/message', { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮' }] }),
  event(14, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
]

test('extracts only one completed turn, including visible text and safe file hints', () => {
  const result = buildTurnTranscript(events, 1, 11)
  assert.equal(result.startSeq, 0)
  assert.equal(result.endSeq, 11)
  assert.equal(result.requests.length, 1)
  assert.match(result.requests[0].text, /请修复登录/u)
  assert.match(result.requests[0].text, /\[附件：auth\.js\]/u)
  assert.doesNotMatch(result.requests[0].text, /INJECTED_CONTEXT/u)
  assert.deepEqual(result.assistantTexts.map(item => item.text), ['先检查实现。', '修复完成，并补充了测试。'])
  assert.equal(result.finalText, '修复完成，并补充了测试。')
  assert.deepEqual(result.modelSources.at(-1), { provider: 'deepseek-account', model: 'model-new' })
  assert.deepEqual(result.tools, [{ name: 'read', count: 1 }, { name: 'apply_patch', count: 1 }, { name: 'edit', count: 1 }])
  assert.deepEqual(result.files, [
    { path: 'src/auth.js', change: '修改' },
    { path: 'test/auth.test.js', change: '新增' },
    { path: 'old-auth.js', change: '删除' },
  ])
  const serialized = JSON.stringify(result)
  assert.doesNotMatch(serialized, /SECRET_REASONING|SECRET_TOOL_OUTPUT|INJECTED_CONTEXT/u)
  assert.doesNotMatch(serialized, /failed\.js/u)
  assert.equal(result.hasVisibleContent, true)
})

test('isolates later turns and returns null when no turn start exists', () => {
  const second = buildTurnTranscript(events, 2, 14)
  assert.equal(second.startSeq, 12)
  assert.deepEqual(second.requests.map(item => item.text), ['第二轮'])
  assert.equal(second.finalText, '')
  assert.equal(second.tools.length, 0)
  assert.equal(buildTurnTranscript(events, 99, 14), null)
})

test('ignores interrupted assistant messages and failed file operations', () => {
  const result = buildTurnTranscript([
    event(0, 'turn/start', { turn: 1 }),
    event(1, 'assistant/message', {
      turn: 1, step: 1, interrupted: true,
      message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: 'partial' }] },
    }),
    event(2, 'tool/call', { callId: 'c1', name: 'write', arguments: JSON.stringify({ path: 'x.txt' }) }),
    event(3, 'tool/result', { error: { code: 'E' }, message: { role: 'tool', toolCallId: 'c1', content: [] } }),
    event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ], 1, 4)
  assert.equal(result.assistantTexts.length, 0)
  assert.equal(result.files.length, 0)
  assert.equal(result.hasVisibleContent, false)
})

test('excerpt normalizes whitespace and bounds length', () => {
  assert.equal(excerpt(' a\n\t b  '), 'a b')
  assert.equal(excerpt('123456', 4), '123…')
  assert.equal(excerpt(null), '')
})

test('goal-driven user requests are retained while context injections stay excluded', () => {
  const result = buildTurnTranscript([
    event(0, 'turn/start', { turn: 1 }),
    event(1, 'user/message', { role: 'user', source: { kind: 'goal' }, content: [{ type: 'text', text: '<goal_round>继续完成目标</goal_round>' }] }),
    event(2, 'user/message', { role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'time injection' }] }),
    event(3, 'assistant/message', {
      turn: 1, step: 1,
      message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '本轮结果' }] },
    }),
    event(4, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
  ], 1, 4)
  assert.deepEqual(result.requests.map(item => item.text), ['<goal_round>继续完成目标</goal_round>'])
  assert.equal(result.hasVisibleContent, true)
})
