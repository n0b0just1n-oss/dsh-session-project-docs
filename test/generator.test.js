import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { ProjectDocsError } from '../src/errors.js'
import { ProjectDocGenerator } from '../src/generator.js'
import { ProjectDocStore } from '../src/store.js'
import { documentResult, jobFor, temporaryWorkspace, testConfig, validDocument } from './helpers.js'

function scripted(outputs, calls) {
  let index = 0
  return async function complete(request) {
    calls.push(request)
    const next = outputs[Math.min(index++, outputs.length - 1)]
    const value = typeof next === 'function' ? await next(request) : next
    if (value instanceof Error) throw value
    return { text: typeof value === 'string' ? value : JSON.stringify(value) }
  }
}

async function setup(t, options = {}) {
  const root = await temporaryWorkspace()
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const rawOverrides = { ...(options.config ?? {}) }
  const fastTimeout = rawOverrides.timeoutMs !== undefined && rawOverrides.timeoutMs < 5_000 ? rawOverrides.timeoutMs : null
  if (fastTimeout !== null) delete rawOverrides.timeoutMs
  const config = { ...testConfig(root, rawOverrides), ...(fastTimeout === null ? {} : { timeoutMs: fastTimeout }) }
  const store = new ProjectDocStore({ outputDir: config.outputDir, dataDir: config.dataDir })
  const calls = []
  let clock = Date.UTC(2026, 11, 29, 8, 0)
  const generator = new ProjectDocGenerator({
    config,
    store,
    complete: options.complete ?? scripted(options.outputs ?? [], calls),
    now: () => ++clock,
    sleep: async () => {},
    retryDelayMs: 0,
  })
  return { root, config, store, calls, generator }
}

test('first completed turn creates one durable Markdown document with distilled knowledge', async (t) => {
  const result = documentResult(validDocument(), {
    request: '实现第一版', outcome: '完成第一版实现并补充测试', knowledge: ['事件驱动'], completed: ['完成第一版实现'],
  })
  const { store, calls, generator } = await setup(t, { outputs: [result] })
  const sessionId = 'session-aaaa-1111'
  const job = jobFor(sessionId, 1, 9, '请实现第一版', '已经实现第一版。')
  const outcome = await generator.processTurn(job)
  assert.equal(outcome.status, 'updated')
  assert.equal(outcome.path, path.join(store.outputDir, 'dsh-project-session-aaaa-1111.md'))
  assert.deepEqual(await fs.readdir(store.outputDir), ['dsh-project-session-aaaa-1111.md'])
  const markdown = await fs.readFile(outcome.path, 'utf8')
  assert.match(markdown, /# 会话项目文档/u)
  assert.match(markdown, /项目实际用到的知识|### 1\. 事件驱动/u)
  assert.match(markdown, /完成第一版实现/u)
  assert.match(markdown, /尚未在真实 DSH 中验证/u)
  assert.match(markdown, /\*\*本轮交付：\*\* 完成第一版实现并补充测试/u)
  assert.match(markdown, /事件 #3–#9（turn 1）/u)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].route, { provider: 'deepseek-account', model: 'deepseek-flash' })
  assert.equal(calls[0].sessionId, sessionId)
  assert.equal(calls[0].maxOutputTokens, 8_192)
  assert.match(calls[0].user, /请实现第一版/u)
  assert.match(calls[0].user, /previousDocument": null/u)
  const state = await store.loadState(sessionId)
  assert.equal(state.degraded, false)
  assert.equal(state.document.title, '会话项目文档')
  assert.deepEqual(state.processedSeqs, [9])
  assert.deepEqual(state.pendingTurns, [])
  assert.equal(state.lastRoute.model, 'deepseek-flash')
  assert.equal(state.updatedAt > state.createdAt, true)
})

test('later turns update the same session file cumulatively, preserving resolved status and history', async (t) => {
  const first = documentResult(validDocument(), { request: '实现第一版', outcome: '完成初版', knowledge: ['事件驱动'], completed: ['完成第一版'] })
  const secondDoc = validDocument({
    summary: '第一版已经完成并在真实 DSH 中验证通过，当前没有已知阻塞。',
    knowledge: [
      { topic: '事件驱动', detail: '通过持久化事件驱动增量投影，保证状态可重放。', evidence: '第一轮与第二轮' },
      { topic: '端到端验证', detail: '通过真实运行结果验证插件链路。', evidence: '第二轮测试通过' },
    ],
    completed: [
      { item: '完成第一版实现', evidence: '第一轮交付' },
      { item: '完成真实 DSH 端到端验证', evidence: '第二轮最终回复报告测试通过' },
    ],
    openItems: [],
    files: [{ path: 'src/app.js', change: '修改' }, { path: 'test/e2e.test.js', change: '新增' }],
  })
  const second = documentResult(secondDoc, { request: '继续修复并验证', outcome: '修复问题并验证通过', knowledge: ['端到端验证'], completed: ['完成真实 DSH 端到端验证'] })
  const { store, calls, generator } = await setup(t, { outputs: [first, second] })
  const sessionId = 'session-update-2222'
  const job1 = jobFor(sessionId, 1, 9, '第一轮唯一需求', '第一轮交付内容')
  const job2 = jobFor(sessionId, 2, 19, '第二轮继续修改', '现在已经通过全部测试。', {
    files: [{ path: 'src/app.js', change: '修改' }, { path: 'test/e2e.test.js', change: '新增' }],
    route: { provider: 'other-provider', model: 'other-model' },
  })
  const firstOutcome = await generator.processTurn(job1)
  const secondOutcome = await generator.processTurn(job2)
  assert.equal(firstOutcome.path, secondOutcome.path)
  assert.deepEqual(await fs.readdir(store.outputDir), ['dsh-project-session-update-2222.md'])
  assert.equal(calls.length, 2)
  assert.match(calls[1].user, /建立并验证了示例项目的第一版能力/u)
  assert.match(calls[1].user, /第二轮继续修改/u)
  assert.doesNotMatch(calls[1].user, /第一轮唯一需求/u)
  assert.deepEqual(calls[1].route, { provider: 'other-provider', model: 'other-model' })
  const markdown = await fs.readFile(secondOutcome.path, 'utf8')
  assert.match(markdown, /当前没有已知阻塞/u)
  assert.match(markdown, /完成真实 DSH 端到端验证/u)
  assert.doesNotMatch(markdown, /尚未在真实 DSH 中验证/u)
  assert.match(markdown, /`test\/e2e\.test\.js` — 新增/u)
  assert.equal((markdown.match(/^### 第 /gmu) ?? []).length, 2)
  assert.ok(markdown.indexOf('### 第 2 轮') < markdown.indexOf('### 第 1 轮'))
  const state = await store.loadState(sessionId)
  assert.equal(state.degraded, false)
  assert.deepEqual(state.processedSeqs, [9, 19])
  assert.equal(state.document.openItems.length, 0)
  assert.equal(state.document.knowledge.length, 2)
  assert.equal(state.changelog.length, 2)
  assert.equal(state.lastRoute.model, 'other-model')
})

test('a replayed turn event is idempotent and does not duplicate changelog entries or model calls', async (t) => {
  const { store, calls, generator } = await setup(t, { outputs: [documentResult(validDocument())] })
  const job = jobFor('session-idem', 1, 9, '实现功能', '已完成')
  await generator.processTurn(job)
  const before = await fs.readFile(store.documentPath(job.sessionId), 'utf8')
  const skips = []
  generator.onEvent = event => skips.push(event)
  const replay = await generator.processTurn(job)
  assert.equal(replay.status, 'skipped')
  assert.equal(calls.length, 1)
  assert.deepEqual(skips, [])
  assert.equal(await fs.readFile(store.documentPath(job.sessionId), 'utf8'), before)
  assert.equal((await store.loadState(job.sessionId)).changelog.length, 1)
})

test('different sessions get different files and isolated state', async (t) => {
  const { store, generator } = await setup(t, { outputs: [documentResult(validDocument())] })
  const a = jobFor('session-A', 1, 9, '会话 A', '完成 A')
  const b = jobFor('session-B', 1, 9, '会话 B', '完成 B')
  const first = await generator.processTurn(a)
  const second = await generator.processTurn(b)
  assert.notEqual(first.path, second.path)
  assert.equal((await fs.readdir(store.outputDir)).length, 2)
  assert.match(first.path, /dsh-project-session-A\.md$/u)
  assert.match(second.path, /dsh-project-session-B\.md$/u)
  assert.deepEqual((await store.loadState('session-A')).processedSeqs, [9])
  assert.deepEqual((await store.loadState('session-B')).processedSeqs, [9])
})

test('model failures exhaust retries, save a recoverable draft, and the next success backfills it', async (t) => {
  const failure = Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' })
  const success = documentResult(validDocument({
    summary: '两轮需求均已完成，初版实现和修复都已交付。',
    knowledge: [
      { topic: '事件驱动', detail: '监听持久化事件并维护派生状态。', evidence: '第一轮与第二轮' },
      { topic: '幂等恢复', detail: '失败后保留轮次并在下次补齐。', evidence: '第二轮成功恢复' },
    ],
    completed: [{ item: '第一轮和第三轮均已处理', evidence: '补全的 turns 覆盖两轮。' }],
    openItems: [],
  }), { request: '继续补充', outcome: '恢复补全完成', knowledge: ['幂等恢复'], completed: ['第一轮和第三轮均已处理'] })
  const { store, calls, generator } = await setup(t, { config: { maxRetries: 1 }, outputs: [failure, failure, success] })
  const sessionId = 'session-recover'
  const job1 = jobFor(sessionId, 1, 9, '第一轮需求ALPHA', '第一轮原始交付ALPHA')
  const degraded = await generator.processTurn(job1)
  assert.equal(degraded.status, 'degraded')
  assert.equal(calls.length, 2)
  let state = await store.loadState(sessionId)
  assert.equal(state.degraded, true)
  assert.equal(state.lastError.code, 'RATE_LIMIT')
  assert.equal(state.document.knowledge.length, 0)
  assert.equal(state.pendingTurns.length, 1)
  assert.equal(state.changelog[0].mode, 'fallback')
  let markdown = await fs.readFile(degraded.path, 'utf8')
  assert.match(markdown, /提炼状态：待补全/u)
  assert.match(markdown, /错误代码：RATE\\_LIMIT/u)
  assert.match(markdown, /第一轮需求ALPHA/u)
  assert.match(markdown, /第一轮原始交付ALPHA/u)
  assert.match(markdown, /当前显示的是原文摘录，不是 AI 知识提炼/u)

  const job2 = jobFor(sessionId, 2, 19, '第二轮新需求BETA', '第二轮交付BETA')
  const recovered = await generator.processTurn(job2)
  assert.equal(recovered.status, 'updated')
  assert.equal(calls.length, 3)
  assert.match(calls[2].user, /"degraded": true/u)
  assert.match(calls[2].user, /第一轮需求ALPHA/u)
  assert.match(calls[2].user, /第二轮新需求BETA/u)
  state = await store.loadState(sessionId)
  assert.equal(state.degraded, false)
  assert.equal(state.lastError, null)
  assert.deepEqual(state.pendingTurns, [])
  assert.deepEqual(state.changelog.map(entry => entry.mode), ['recovered', 'ai'])
  assert.match(state.document.summary, /两轮需求均已完成/u)
  markdown = await fs.readFile(recovered.path, 'utf8')
  assert.doesNotMatch(markdown, /提炼状态：待补全/u)
  assert.match(markdown, /两轮需求均已完成/u)
  assert.match(markdown, /已补全概览/u)
  assert.match(markdown, /第一轮需求ALPHA/u)
})

test('a later failure keeps the last good synthesis while appending the current raw fallback', async (t) => {
  const expired = Object.assign(new Error('expired'), { code: 'AUTH' })
  const { store, generator } = await setup(t, { config: { maxRetries: 0 }, outputs: [documentResult(validDocument()), expired] })
  const sessionId = 'session-keep-good'
  await generator.processTurn(jobFor(sessionId, 1, 9, '第一轮', '初版完成'))
  const fallback = await generator.processTurn(jobFor(sessionId, 2, 19, '第二轮新需求DELTA', '第二轮回复DELTA'))
  assert.equal(fallback.status, 'degraded')
  const markdown = await fs.readFile(fallback.path, 'utf8')
  assert.match(markdown, /建立并验证了示例项目的第一版能力/u)
  assert.match(markdown, /### 1\. 事件驱动/u)
  assert.match(markdown, /第二轮新需求DELTA/u)
  assert.match(markdown, /提炼状态：待补全/u)
  const state = await store.loadState(sessionId)
  assert.equal(state.document.knowledge.length, 1)
  assert.equal(state.degraded, true)
  assert.deepEqual(state.processedSeqs, [9, 19])
  assert.equal(state.pendingTurns.length, 1)
})

test('malformed JSON is retried and never replaces a good document', async (t) => {
  const valid = documentResult(validDocument(), { request: '正式请求', outcome: '正式结果' })
  const { store, calls, generator } = await setup(t, { config: { maxRetries: 1 }, outputs: ['这不是 JSON', valid] })
  const outcome = await generator.processTurn(jobFor('session-retry-json', 1, 9, '原始请求', '原始结果'))
  assert.equal(outcome.status, 'updated')
  assert.equal(calls.length, 2)
  const state = await store.loadState('session-retry-json')
  assert.equal(state.degraded, false)
  assert.equal(state.changelog.length, 1)
  assert.equal(state.changelog[0].request, '正式请求')
  assert.equal(state.pendingTurns.length, 0)
})

test('invalid JSON on every attempt yields a fallback with a stable error code', async (t) => {
  const { store, generator } = await setup(t, { config: { maxRetries: 1 }, outputs: ['not json'] })
  const outcome = await generator.processTurn(jobFor('session-bad-json', 1, 9, '做一件事', '已经完成'))
  assert.equal(outcome.status, 'degraded')
  const state = await store.loadState('session-bad-json')
  assert.equal(state.lastError.code, 'INVALID_JSON')
  assert.equal(state.degraded, true)
  assert.equal(state.document.summary, '')
})

test('explicit provider/model configuration overrides the captured answering route', async (t) => {
  const { calls, generator } = await setup(t, {
    config: { provider: 'configured-provider', model: 'cheap-writer' },
    outputs: [documentResult(validDocument())],
  })
  await generator.processTurn(jobFor('session-config-route', 1, 9, '实现', '完成', { route: { provider: 'captured', model: 'main' } }))
  assert.deepEqual(calls[0].route, { provider: 'configured-provider', model: 'cheap-writer' })
})

test('missing route produces a degraded draft with NO_MODEL_ROUTE', async (t) => {
  const complete = async (request) => {
    assert.equal(request.route, null)
    throw new ProjectDocsError('NO_MODEL_ROUTE', 'no route')
  }
  const { store, generator } = await setup(t, { config: { maxRetries: 0 }, complete })
  const outcome = await generator.processTurn(jobFor('session-no-route', 1, 9, '实现', '完成', { route: null }))
  assert.equal(outcome.status, 'degraded')
  assert.equal((await store.loadState('session-no-route')).lastError.code, 'NO_MODEL_ROUTE')
})

test('a hanging model request is bounded by timeoutMs and produces a fallback', async (t) => {
  const { generator, store } = await setup(t, {
    config: { timeoutMs: 20, maxRetries: 0 },
    complete: () => new Promise(() => {}),
  })
  const outcome = await generator.processTurn(jobFor('session-timeout', 1, 9, '实现', '完成'))
  assert.equal(outcome.status, 'degraded')
  assert.equal((await store.loadState('session-timeout')).lastError.code, 'TIMEOUT')
})

test('an aborted plugin run writes neither fallback nor state', async (t) => {
  const { generator, store } = await setup(t, { outputs: [documentResult(validDocument())], config: { maxRetries: 0 } })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => generator.processTurn(jobFor('session-abort', 1, 9, '实现', '完成'), controller.signal), error => error.code === 'ABORTED')
  assert.equal(await store.loadState('session-abort'), null)
  await assert.rejects(() => fs.access(store.documentPath('session-abort')))
})

test('a deterministic truncation is not retried and uses the low effort configured route', async (t) => {
  const truncated = () => { throw new ProjectDocsError('TRUNCATED_OUTPUT', 'cap reached') }
  const { generator, calls, store } = await setup(t, { config: { maxRetries: 3 }, outputs: [truncated] })
  const result = await generator.processTurn(jobFor('session-truncated', 1, 9, '实现', '完成'))
  assert.equal(result.status, 'degraded')
  assert.equal(calls.length, 1)
  assert.equal((await store.loadState('session-truncated')).lastError.code, 'TRUNCATED_OUTPUT')
})

test('deterministic DSH route errors are not retried', async (t) => {
  for (const code of ['NO_ADAPTER', 'UNKNOWN_MODEL', 'ACCOUNT_SIGN_IN_REQUIRED', 'CONTEXT_WINDOW_EXCEEDED', 'INVALID_REQUEST', 'AUTH']) {
    const failure = () => { throw new ProjectDocsError(code, `deterministic ${code}`) }
    const { generator, calls } = await setup(t, { config: { maxRetries: 4 }, outputs: [failure] })
    const result = await generator.processTurn(jobFor(`session-${code}`, 1, 9, '实现', '完成'))
    assert.equal(result.status, 'degraded')
    assert.equal(calls.length, 1, `${code} must not spend another request`)
    assert.equal(result.state.lastError.code, code)
  }
})

test('a title-only model response cannot clear an earlier degraded state or pending turns', async (t) => {
  const bad = documentResult({ title: '只有标题' }, { request: '新请求', outcome: '新结果' })
  const { generator, store } = await setup(t, { config: { maxRetries: 0 }, outputs: [documentResult(validDocument()), bad] })
  const sessionId = 'session-incomplete'
  await generator.processTurn(jobFor(sessionId, 1, 9, '首轮', '首轮结果'))
  const outcome = await generator.processTurn(jobFor(sessionId, 2, 19, '次轮未提炼', '次轮结果'))
  assert.equal(outcome.status, 'degraded')
  const state = await store.loadState(sessionId)
  assert.equal(state.lastError.code, 'INVALID_SHAPE')
  assert.equal(state.degraded, true)
  assert.equal(state.processedSeqs.at(-1), 19)
  assert.equal(state.document.knowledge.length, 1)
  assert.equal(state.changelog.find(entry => entry.endSeq === 19).mode, 'fallback')
  assert.deepEqual(state.pendingTurns.map(item => item.endSeq), [19])
})

test('missing/corrupt state never overwrites the previous Markdown without a recovery copy', async (t) => {
  const { store, generator } = await setup(t, { outputs: [documentResult(validDocument({ summary: '新一代概览' }))] })
  const sessionId = 'session-corrupt-doc'
  const old = '# 旧知识\n\n## 用到的知识\n\n旧内容不能丢。\n'
  await store.writeDocument(sessionId, old)
  await fs.mkdir(path.dirname(store.statePath(sessionId)), { recursive: true })
  await fs.writeFile(store.statePath(sessionId), '{truncated', 'utf8')
  const outcome = await generator.processTurn(jobFor(sessionId, 2, 19, '新问题', '新回答'))
  assert.equal(outcome.status, 'updated')
  const backup = outcome.state.priorDocumentBackup
  assert.ok(backup.startsWith(store.recoveryDir))
  assert.equal(await fs.readFile(backup, 'utf8'), old)
  assert.match(await store.readDocument(sessionId), /新一代概览/u)
  assert.equal(outcome.state.priorDocumentBackup, backup)
})

test('a state-save failure rolls back the new Markdown and the pending turn remains replayable', async (t) => {
  const firstDoc = validDocument({ summary: '第一轮成功状态' })
  const secondDoc = validDocument({ summary: '第二轮不应半提交' })
  const { store, generator } = await setup(t, { outputs: [documentResult(firstDoc), documentResult(secondDoc), documentResult(secondDoc)] })
  const sessionId = 'session-transaction'
  const firstJob = jobFor(sessionId, 1, 9, '第一轮', '第一轮结果')
  const secondJob = jobFor(sessionId, 2, 19, '第二轮', '第二轮结果')
  await generator.processTurn(firstJob)
  const beforeDoc = await store.readDocument(sessionId)
  const beforeState = await store.loadState(sessionId)
  const realSave = store.saveState.bind(store)
  store.saveState = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }) }
  await assert.rejects(() => generator.processTurn(secondJob), /disk full/u)
  assert.equal(await store.readDocument(sessionId), beforeDoc)
  assert.deepEqual(await store.loadState(sessionId), beforeState)
  // Once the storage fault is gone, replaying the same captured job commits exactly once.
  store.saveState = realSave
  const replay = await generator.processTurn(secondJob)
  assert.equal(replay.status, 'updated')
  assert.match(await store.readDocument(sessionId), /第二轮不应半提交/u)
  assert.deepEqual((await store.loadState(sessionId)).processedSeqs, [9, 19])
})

test('an unusable input budget leaves the old document untouched and reports INPUT_BUDGET_TOO_SMALL without a model call', async (t) => {
  const { store, generator, calls } = await setup(t, { config: { maxInputChars: 2_000, maxRetries: 2 }, outputs: [documentResult(validDocument())] })
  const sessionId = 'session-budget-small'
  const huge = validDocument({
    summary: '旧概览'.repeat(500),
    knowledge: Array.from({ length: 24 }, (_, index) => ({ topic: `旧知识${index}`, detail: '旧细节'.repeat(300), evidence: '旧依据'.repeat(100) })),
  })
  const fake = jobFor(sessionId, 1, 9, '旧', '旧')
  await store.saveState({
    schemaVersion: 1, sessionId, title: huge.title, cwd: fake.cwd, createdAt: fake.createdAt, updatedAt: fake.at,
    lastTurn: 1, lastSeq: 9, document: huge, changelog: [], processedSeqs: [9], pendingTurns: [],
    degraded: false, lastError: null, lastRoute: fake.route,
  })
  await store.writeDocument(sessionId, '# 旧文档\n')
  const outcome = await generator.processTurn(jobFor(sessionId, 2, 19, '新请求', '新结果'))
  assert.equal(outcome.status, 'degraded')
  assert.equal(calls.length, 0)
  const state = await store.loadState(sessionId)
  assert.equal(state.lastError.code, 'INPUT_BUDGET_TOO_SMALL')
  assert.deepEqual(state.document.knowledge, huge.knowledge)
  assert.equal(state.degraded, true)
  assert.deepEqual(state.pendingTurns.map(item => item.endSeq), [19])
})

test('only pending turns actually included in a successful prompt are marked recovered', async (t) => {
  const sessionId = 'session-partial-recovery'
  const pendingJobs = Array.from({ length: 4 }, (_, index) => jobFor(
    sessionId, index + 1, 9 + index * 10,
    `旧待补请求-${index + 1}-` + '甲'.repeat(1_200),
    `旧待补回复-${index + 1}-` + '乙'.repeat(2_000),
  ))
  const currentJob = jobFor(sessionId, 5, 59, '当前请求-' + '丙'.repeat(1_200), '当前回复-' + '丁'.repeat(2_000))
  let seenRequest
  const success = async request => {
    seenRequest = request
    return { text: JSON.stringify(documentResult(validDocument({ title: '预算恢复测试', summary: '已处理能放入预算的轮次。', files: [] }), {
      request: '当前请求', outcome: '当前结果', knowledge: ['预算内恢复'], completed: ['处理当前轮'],
    })) }
  }
  const { store, generator } = await setup(t, { config: { maxInputChars: 2_000, maxRetries: 0 }, complete: success })
  await store.saveState({
    schemaVersion: 1, sessionId, title: '待补全', cwd: pendingJobs[0].cwd, createdAt: pendingJobs[0].createdAt,
    updatedAt: pendingJobs[0].at, lastTurn: 4, lastSeq: 39, document: { title: '待补全', summary: '', knowledge: [], completed: [], decisions: [], openItems: [], files: [] },
    changelog: pendingJobs.map((item, index) => ({
      turn: item.turn, startSeq: item.transcript.startSeq, endSeq: item.endSeq, at: item.at, mode: 'fallback',
      request: `旧待补请求-${index + 1}`, outcome: `旧待补回复-${index + 1}`, knowledge: [], completed: [],
    })),
    processedSeqs: pendingJobs.map(item => item.endSeq),
    pendingTurns: pendingJobs.map(item => item.transcript),
    degraded: true, lastError: { code: 'RATE_LIMIT', message: 'limited', at: pendingJobs[0].at }, lastRoute: pendingJobs[0].route,
  })
  const outcome = await generator.processTurn(currentJob)
  assert.equal(outcome.status, 'updated')
  assert.ok(seenRequest)
  const state = await store.loadState(sessionId)
  assert.equal(state.degraded, true)
  assert.equal(state.lastError.code, 'PENDING_OMITTED')
  assert.ok(state.pendingTurns.length > 0)
  assert.equal(state.pendingTurns.some(item => item.endSeq === 9), false, 'the included oldest pending turn was consumed')
  assert.equal(state.pendingTurns.some(item => item.endSeq === 39), true, 'omitted newer pending turns are kept')
  assert.equal(state.changelog.find(entry => entry.endSeq === 9).mode, 'recovered')
  assert.equal(state.changelog.find(entry => entry.endSeq === 39).mode, 'fallback')
  assert.equal(state.changelog.find(entry => entry.endSeq === 59).mode, 'ai')
})
