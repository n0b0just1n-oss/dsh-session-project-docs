import assert from 'node:assert/strict'
import path from 'node:path'
import test from 'node:test'
import { resolveConfig } from '../src/config.js'

test('resolves portable default output and data directories', () => {
  const home = path.resolve('C:/Users/example')
  const config = resolveConfig({}, { DSH_HOME: path.join(home, 'custom-dsh') }, home)
  assert.equal(config.enabled, true)
  assert.equal(config.outputDir, path.join(home, 'Documents', 'DSH-ima-notes'))
  assert.equal(config.dataDir, path.join(home, 'custom-dsh', 'project-docs'))
  assert.equal(config.maxRetries, 2)
  assert.equal(config.maxOutputTokens, 8_192)
  assert.equal(config.drainTimeoutMs, 30_000)
  assert.equal(config.outputDir === config.dataDir, false)
  assert.equal(Object.isFrozen(config), true)
})

test('expands tilde and resolves relative directories from the home directory', () => {
  const home = path.resolve('C:/Users/example')
  const tilde = resolveConfig({ outputDir: '~/ima-notes', dataDir: '~/state' }, {}, home)
  assert.equal(tilde.outputDir, path.join(home, 'ima-notes'))
  assert.equal(tilde.dataDir, path.join(home, 'state'))
  const relative = resolveConfig({ outputDir: 'notes', dataDir: 'state' }, {}, home)
  assert.equal(relative.outputDir, path.join(home, 'notes'))
  assert.equal(relative.dataDir, path.join(home, 'state'))
})

test('trims an explicit provider/model pair and accepts disabled activation', () => {
  const config = resolveConfig({ enabled: false, provider: ' local ', model: ' writer ', maxInputChars: 2_000, maxOutputTokens: 256, maxRetries: 0, timeoutMs: 5_000, drainTimeoutMs: 0 })
  assert.equal(config.enabled, false)
  assert.deepEqual([config.provider, config.model], ['local', 'writer'])
  assert.equal(config.maxRetries, 0)
  assert.equal(config.drainTimeoutMs, 0)
})

test('rejects unknown keys and invalid field types', () => {
  assert.throws(() => resolveConfig({ unknown: true }), /unknown config field/u)
  assert.throws(() => resolveConfig([]), /must be an object/u)
  assert.throws(() => resolveConfig({ enabled: 'yes' }), /must be true or false/u)
  assert.throws(() => resolveConfig({ outputDir: 1 }), /must be a string/u)
  assert.throws(() => resolveConfig({ maxRetries: 1.5 }), /integer from 0 to 6/u)
  assert.throws(() => resolveConfig({ maxInputChars: 100 }), /integer from 2000 to 200000/u)
})

test('rejects half-configured routes and colliding output/data directories', () => {
  assert.throws(() => resolveConfig({ provider: 'only-provider' }), /configured together/u)
  assert.throws(() => resolveConfig({ model: 'only-model' }), /configured together/u)
  assert.throws(() => resolveConfig({ outputDir: './same', dataDir: './same' }), /must be different/u)
})
