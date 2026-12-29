import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { apply, inject } from '../index.js'
import { ProjectDocStore } from '../src/store.js'
import { documentResult, temporaryWorkspace, validDocument } from './helpers.js'

function fakeContext(llm, { cwd = 'D:\\demo\\project' } = {}) {
  const handlers = new Map()
  const warnings = []
  let cleanup = null
  const ctx = {
    llm,
    logger: { warn: message => warnings.push(message), error: () => {} },
    get(name) {
      if (name === 'llm') return llm
      if (name === 'workingDirectory') return { get: () => cwd }
      if (name === 'sessionTitle') return { get: () => ({ title: '真实会话标题' }) }
      return undefined
    },
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    effect(factory) {
      cleanup = factory()
    },
  }
  return { ctx, handlers, warnings, dispose: () => cleanup?.() }
}

function sessionAndEvent(id, turn, request, reply) {
  const events = [
    { seq: 0, type: 'turn/start', time: 1, data: { turn } },
    { seq: 1, type: 'user/message', time: 2, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: request }] } },
    {
      seq: 2, type: 'assistant/message', time: 3,
      data: {
        turn, step: 1,
        message: {
          role: 'assistant',
          source: { kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' },
          content: [{ type: 'text', text: reply }],
        },
      },
    },
    { seq: 3, type: 'turn/end', time: 4, data: { turn, reason: { kind: 'completed' } } },
  ]
  return {
    session: {
      id,
      header: { createdAt: 1_798_534_000_000, cwd: 'D:\\demo\\project' },
      snapshotEvents: () => events,
      requestHeader: () => ({ config: { provider: 'deepseek-account', model: 'deepseek-flash' } }),
    },
    event: events.at(-1),
  }
}

function successLlm(onCall = () => {}) {
  let calls = 0
  return {
    async prepareCall(config, signal, configure) {
      calls += 1
      onCall(calls, signal)
      const effective = configure({ ...config }, { reasoning: { efforts: [{ id: 'low' }] } })
      return {
        config: effective,
        stream: async function* () {
          const value = documentResult(validDocument({ title: '真实端到端文档' }), {
            request: '真实请求', outcome: '真实交付', knowledge: ['真实知识'], completed: ['真实完成'],
          })
          yield { type: 'text-delta', index: 0, text: JSON.stringify(value) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      }
    },
  }
}

async function waitFor(predicate, timeoutMs = 2_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return false
}

test('Cordis entry declares llm injection, captures a completed turn, writes, and removes its pending job', async (t) => {
  assert.deepEqual(inject, ['llm'])
  const root = await temporaryWorkspace('dsh-project-docs-index-')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const outputDir = path.join(root, 'notes')
  const dataDir = path.join(root, 'data')
  const llm = successLlm()
  const fake = fakeContext(llm)
  apply(fake.ctx, { outputDir, dataDir, maxRetries: 0, drainTimeoutMs: 1_000 })
  const { session, event } = sessionAndEvent('session-index-success', 1, '请解释事件驱动', '事件驱动是这样工作的。')
  fake.handlers.get('session/event')(session, event)
  const store = new ProjectDocStore({ outputDir, dataDir })
  assert.equal(await waitFor(async () => await store.readDocument(session.id) !== null), true)
  const markdown = await store.readDocument(session.id)
  assert.match(markdown, /# 真实端到端文档/u)
  assert.match(markdown, /真实知识/u)
  const state = await store.loadState(session.id)
  assert.equal(state.degraded, false)
  assert.equal(state.lastRoute.provider, 'deepseek-account')
  assert.deepEqual(await fs.readdir(store.pendingDir), [])
  assert.equal(fake.handlers.has('session/event'), true)
  await fake.dispose()
})

test('drain timeout leaves a durable pending job that the next activation replays exactly once', async (t) => {
  const root = await temporaryWorkspace('dsh-project-docs-recover-')
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const outputDir = path.join(root, 'notes')
  const dataDir = path.join(root, 'data')
  const store = new ProjectDocStore({ outputDir, dataDir })
  let hangingSignal = null
  const hanging = {
    async prepareCall(config, signal, configure) {
      hangingSignal = signal
      return {
        config: configure({ ...config }, {}),
        stream: async function* () {
          await new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true })
          })
        },
      }
    },
  }
  const first = fakeContext(hanging)
  apply(first.ctx, { outputDir, dataDir, maxRetries: 0, drainTimeoutMs: 15 })
  const { session, event } = sessionAndEvent('session-index-recover', 1, '请解释幂等性', '幂等性是重复执行结果一致。')
  first.handlers.get('session/event')(session, event)
  const jobFile = store.pendingPath(session.id, 3)
  assert.equal((await fs.readdir(store.pendingDir)).length, 1)
  await first.dispose()
  await waitFor(() => hangingSignal?.aborted === true)
  assert.equal(hangingSignal.aborted, true)
  assert.equal(await store.readDocument(session.id), null)
  assert.equal((await fs.readdir(store.pendingDir)).includes(path.basename(jobFile)), true)
  const diagnosticLines = async () => (await fs.readFile(path.join(dataDir, 'diagnostics.log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).type)
  assert.equal((await diagnosticLines()).includes('disposed'), true)

  const second = fakeContext(successLlm())
  apply(second.ctx, { outputDir, dataDir, maxRetries: 0, drainTimeoutMs: 1_000 })
  assert.equal(await waitFor(async () => await store.readDocument(session.id) !== null), true)
  assert.match(await store.readDocument(session.id), /真实知识/u)
  assert.deepEqual((await store.loadState(session.id)).processedSeqs, [3])
  assert.deepEqual(await fs.readdir(store.pendingDir), [])
  const types = await diagnosticLines()
  assert.equal(types.filter(type => type === 'generation-updated').length, 1)
  assert.equal(types.includes('pending-recovered'), true)
  await second.dispose()
})
