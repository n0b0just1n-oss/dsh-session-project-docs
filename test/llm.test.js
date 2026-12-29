import assert from 'node:assert/strict'
import test from 'node:test'
import { collectTextStream, createLlmComplete } from '../src/llm.js'

async function* chunks(...items) {
  for (const item of items) yield item
}

test('collects visible text deltas in block order while dropping reasoning and tool calls', async () => {
  const text = await collectTextStream(chunks(
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'SECRET_REASONING' },
    { type: 'block-start', index: 1, blockType: 'text' },
    { type: 'text-delta', index: 1, text: '{"document":' },
    { type: 'block-end', index: 1, block: { type: 'text', text: '{"document":' } },
    { type: 'block-end', index: 2, block: { type: 'text', text: '{}' } },
    { type: 'block-end', index: 1, block: { type: 'text', text: 'DUPLICATE_END' } },
    { type: 'text-delta', index: 3, text: '"ok"}' },
    { type: 'finish', reason: { kind: 'stop' } },
  ))
  assert.equal(text, '{"document":{}"ok"}')
  assert.doesNotMatch(text, /SECRET_REASONING|DUPLICATE_END/u)
})

test('uses block-end text when an adapter sends no text delta', async () => {
  const text = await collectTextStream(chunks(
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'block-end', index: 0, block: { type: 'text', text: '  {"ok":true}  ' } },
    { type: 'finish', reason: { kind: 'stop' } },
  ))
  assert.equal(text, '{"ok":true}')
})

test('rejects missing finish, truncation, tool calls, provider errors, and empty text', async () => {
  const cases = [
    [[{ type: 'text-delta', index: 0, text: '{}' }], 'INCOMPLETE_STREAM'],
    [[{ type: 'text-delta', index: 0, text: '{}' }, { type: 'finish', reason: { kind: 'max-tokens' } }], 'TRUNCATED_OUTPUT'],
    [[{ type: 'finish', reason: { kind: 'tool-calls' } }], 'UNEXPECTED_TOOL_CALL'],
    [[{ type: 'finish', reason: { kind: 'stop' } }], 'EMPTY_OUTPUT'],
    [[{ type: 'text-delta', index: 0, text: 'partial' }, { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } }], 'RATE_LIMIT'],
    [[{ type: 'finish', reason: { kind: 'aborted', failure: { code: 'CANCELLED', message: 'gone' } } }], 'CANCELLED'],
  ]
  for (const [items, code] of cases) {
    await assert.rejects(() => collectTextStream(chunks(...items)), error => error.code === code)
  }
})

test('cancellation is checked before and after consuming the stream', async () => {
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => collectTextStream(chunks({ type: 'finish', reason: { kind: 'stop' } }), { signal: controller.signal }), error => error.code === 'ABORTED')
  await assert.rejects(() => collectTextStream(null), error => error.code === 'LLM_UNAVAILABLE')
})

test('production adapter prepares the captured route with least reasoning effort', async () => {
  const observed = {}
  const preparedConfig = { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 512, reasoningEffort: 'low' }
  const llm = {
    async prepareCall(config, signal, configure) {
      observed.preparedInput = config
      observed.signal = signal
      observed.selected = configure({ ...config }, { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } })
      return {
        config: preparedConfig,
        stream(options) {
          observed.streamOptions = options
          return chunks(
            { type: 'text-delta', index: 0, text: '{"ok":true}' },
            { type: 'finish', reason: { kind: 'stop' } },
          )
        },
      }
    },
  }
  const complete = createLlmComplete({ get: name => name === 'llm' ? llm : undefined })
  const signal = new AbortController().signal
  const result = await complete({
    route: { provider: 'deepseek-account', model: 'deepseek-flash' },
    system: 'system', user: 'user', maxOutputTokens: 512, sessionId: 'session-x', signal,
  })
  assert.deepEqual(result, { text: '{"ok":true}' })
  assert.deepEqual(observed.preparedInput, { provider: 'deepseek-account', model: 'deepseek-flash', maxTokens: 512 })
  assert.equal(observed.selected.reasoningEffort, 'low')
  assert.equal(observed.signal, signal)
  assert.deepEqual(observed.streamOptions, {
    ...preparedConfig,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'user' }] }],
    system: 'system',
    sessionId: 'session-x',
    purpose: 'project-doc',
    signal,
  })
})

test('production adapter handles routes without reasoning metadata and missing routes', async () => {
  let called = false
  const llm = {
    async prepareCall(config, _signal, configure) {
      called = true
      assert.equal(configure({ ...config }, {}).reasoningEffort, undefined)
      return {
        config: { ...config, maxTokens: 256, reasoningEffort: 'none' },
        stream: () => chunks({ type: 'text-delta', index: 0, text: '{}' }, { type: 'finish', reason: { kind: 'stop' } }),
      }
    },
  }
  const complete = createLlmComplete({ get: name => name === 'llm' ? llm : undefined })
  await complete({ route: { provider: 'p', model: 'm' }, system: 's', user: 'u', maxOutputTokens: 256, sessionId: 's' })
  assert.equal(called, true)
  await assert.rejects(() => complete({ route: null, system: 's', user: 'u', maxOutputTokens: 256, sessionId: 's' }), error => error.code === 'NO_MODEL_ROUTE')
  await assert.rejects(() => createLlmComplete({ get: () => undefined })({ route: { provider: 'p', model: 'm' }, system: 's', user: 'u', maxOutputTokens: 256, sessionId: 's' }), error => error.code === 'LLM_UNAVAILABLE')
})
