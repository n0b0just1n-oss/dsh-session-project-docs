import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import test from 'node:test'
import { ProjectDocStore } from '../src/store.js'
import { temporaryWorkspace } from './helpers.js'

async function makeStore(t, now = 123) {
  const root = await temporaryWorkspace()
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const store = new ProjectDocStore({ outputDir: path.join(root, 'out'), dataDir: path.join(root, 'data'), now: () => now })
  return { root, store }
}

test('maps safe session ids to deterministic one-to-one file paths', async (t) => {
  const { store } = await makeStore(t)
  assert.equal(store.documentFileName('session-abc_123'), 'dsh-project-session-abc_123.md')
  assert.equal(store.documentFileName('session-abc_123'), store.documentFileName('session-abc_123'))
  assert.notEqual(store.documentFileName('session-a'), store.documentFileName('session-b'))
  for (const id of ['../../escape', 'a/b', 'a\\b', '', '..', 'nul\u0000byte', 'x'.repeat(500)]) {
    const name = store.documentFileName(id)
    assert.match(name, /^dsh-project-(?:sha256-[a-f0-9]{32}|[A-Za-z0-9._-]+)\.md$/u)
    assert.equal(path.dirname(path.resolve(store.outputDir, name)), store.outputDir)
  }
  assert.notEqual(store.documentFileName('../../a'), store.documentFileName('../../b'))
})

test('writes and reads state/document atomically without leaving temp files', async (t) => {
  const { store } = await makeStore(t)
  assert.equal(await store.loadState('session-write'), null)
  assert.equal(await store.readDocument('session-write'), null)
  const state = { schemaVersion: 1, sessionId: 'session-write', value: '一' }
  await store.saveState(state)
  assert.deepEqual(await store.loadState('session-write'), state)
  await store.saveState({ ...state, value: '二' })
  assert.equal((await store.loadState('session-write')).value, '二')
  const target = await store.writeDocument('session-write', '# 一\n')
  assert.equal(target, store.documentPath('session-write'))
  assert.equal(await store.readDocument('session-write'), '# 一\n')
  await store.writeDocument('session-write', '# 二\n')
  assert.equal(await store.readDocument('session-write'), '# 二\n')
  assert.deepEqual(await fs.readdir(store.outputDir), ['dsh-project-session-write.md'])
  assert.deepEqual(await fs.readdir(store.sessionsDir), ['session-write.json'])
})

test('corrupt state is quarantined rather than trusted', async (t) => {
  const { store } = await makeStore(t, 456)
  const file = store.statePath('session-corrupt')
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, '{ not valid JSON', 'utf8')
  assert.equal(await store.loadState('session-corrupt'), null)
  assert.equal(await fs.readFile(`${file}.corrupt-456`, 'utf8'), '{ not valid JSON')
})

test('state from another session or an unknown schema is not accepted', async (t) => {
  const { store } = await makeStore(t, 789)
  await store.saveState({ schemaVersion: 1, sessionId: 'other', value: 1 })
  await fs.copyFile(store.statePath('other'), store.statePath('expected'))
  assert.equal(await store.loadState('expected'), null)
  await store.saveState({ schemaVersion: 99, sessionId: 'future', value: 1 })
  assert.equal(await store.loadState('future'), null)
})

test('existing Markdown is quarantined before rebuilding from missing or corrupt state', async (t) => {
  const { store } = await makeStore(t, 321)
  assert.equal(await store.quarantineDocument('session-none'), null)
  await store.writeDocument('session-rebuild', '# 旧知识\n')
  const backup = await store.quarantineDocument('session-rebuild')
  assert.ok(backup.startsWith(store.recoveryDir))
  assert.equal(await store.readDocument('session-rebuild'), null)
  assert.equal(await fs.readFile(backup, 'utf8'), '# 旧知识\n')
})

test('durable pending queue keeps replayable jobs outside the ima output directory', async (t) => {
  const { store } = await makeStore(t)
  const job = (sessionId, endSeq, at) => ({ sessionId, turn: endSeq, endSeq, at, transcript: { version: 1, endSeq } })
  store.savePendingSync(job('session-later', 19, 20))
  store.savePendingSync(job('session-first', 9, 10))
  assert.deepEqual(store.listPendingSync().map(item => item.endSeq), [9, 19])
  await assert.rejects(() => fs.access(store.outputDir))
  store.removePendingSync('session-first', 9)
  assert.deepEqual(store.listPendingSync().map(item => item.endSeq), [19])
  await fs.writeFile(path.join(store.pendingDir, 'broken.json'), '{oops', 'utf8')
  assert.deepEqual(store.listPendingSync().map(item => item.endSeq), [19])
  assert.equal((await fs.readdir(store.pendingDir)).some(name => name.startsWith('broken.json.corrupt-123')), true)
})
