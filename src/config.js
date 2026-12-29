import os from 'node:os'
import path from 'node:path'

/**
 * Defaults are deliberately portable: the only user-specific values are the
 * default output and state directories, both resolved at activation time.
 */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  outputDir: '',
  dataDir: '',
  provider: '',
  model: '',
  includeSubagents: false,
  maxInputChars: 48_000,
  maxOutputTokens: 8_192,
  maxRetries: 2,
  timeoutMs: 180_000,
  drainTimeoutMs: 30_000,
})

const INTEGER_RANGES = Object.freeze({
  maxInputChars: [2_000, 200_000],
  maxOutputTokens: [256, 16_000],
  maxRetries: [0, 6],
  timeoutMs: [5_000, 900_000],
  drainTimeoutMs: [0, 300_000],
})

function expandHome(value, home) {
  if (value === '~') return home
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2))
  return value
}

function directory(value, fallback, home) {
  const effective = typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
  return path.resolve(home, expandHome(effective, home))
}

/**
 * Validate and resolve the bundle's row configuration. Plain JavaScript keeps
 * the bundle dependency-free; invalid values fail activation with a precise
 * message instead of silently changing where private notes are written.
 */
export function resolveConfig(raw, env = process.env, home = os.homedir()) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TypeError('session-project-docs: config must be an object')
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) {
      throw new TypeError(`session-project-docs: unknown config field "${key}"`)
    }
  }

  const merged = { ...DEFAULT_CONFIG, ...raw }
  for (const key of ['enabled', 'includeSubagents']) {
    if (typeof merged[key] !== 'boolean') {
      throw new TypeError(`session-project-docs: ${key} must be true or false`)
    }
  }
  for (const key of ['outputDir', 'dataDir', 'provider', 'model']) {
    if (typeof merged[key] !== 'string') {
      throw new TypeError(`session-project-docs: ${key} must be a string`)
    }
  }
  for (const [key, [min, max]] of Object.entries(INTEGER_RANGES)) {
    if (!Number.isInteger(merged[key]) || merged[key] < min || merged[key] > max) {
      throw new RangeError(`session-project-docs: ${key} must be an integer from ${min} to ${max}`)
    }
  }
  const provider = merged.provider.trim()
  const model = merged.model.trim()
  if ((provider === '') !== (model === '')) {
    throw new RangeError('session-project-docs: provider and model must be configured together')
  }

  const dshHome = typeof env.DSH_HOME === 'string' && env.DSH_HOME.trim() !== ''
    ? path.resolve(expandHome(env.DSH_HOME.trim(), home))
    : path.join(home, '.dsh')
  const outputDir = directory(merged.outputDir, path.join(home, 'Documents', 'DSH-ima-notes'), home)
  const dataDir = directory(merged.dataDir, path.join(dshHome, 'project-docs'), home)
  if (outputDir === dataDir) {
    throw new RangeError('session-project-docs: outputDir and dataDir must be different directories')
  }
  return Object.freeze({
    ...merged,
    provider,
    model,
    outputDir,
    dataDir,
  })
}
