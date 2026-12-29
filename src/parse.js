import { ProjectDocsError } from './errors.js'

const LIMITS = Object.freeze({
  title: 120,
  summary: 1_500,
  topic: 140,
  detail: 1_000,
  evidence: 650,
  item: 350,
  nextStep: 650,
  decision: 350,
  reason: 700,
  path: 500,
  change: 400,
  turnRequest: 320,
  turnOutcome: 360,
  turnLabel: 180,
})

function oneLine(value, max) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

/**
 * Accept a bare JSON object, a fenced JSON block, or one JSON object embedded
 * in short prose. Any other shape rejects the whole update so a malformed
 * response never erases a previously good document.
 */
export function extractJsonObject(text) {
  let source = typeof text === 'string' ? text.replace(/^\ufeff/, '').trim() : ''
  if (source === '') throw new ProjectDocsError('EMPTY_OUTPUT', 'model returned no document JSON')
  const fenced = /^```(?:json|JSON)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/u.exec(source)
  if (fenced) source = fenced[1].trim()
  try {
    const value = JSON.parse(source)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // Fall through to one balanced-object extraction.
  }

  let start = source.indexOf('{')
  let firstCandidate = true
  while (start >= 0) {
    let depth = 0
    let inString = false
    let escaped = false
    let closed = false
    for (let index = start; index < source.length; index++) {
      const char = source[index]
      if (inString) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') inString = false
        continue
      }
      if (char === '"') inString = true
      else if (char === '{') depth += 1
      else if (char === '}') {
        depth -= 1
        if (depth === 0) {
          closed = true
          try {
            const value = JSON.parse(source.slice(start, index + 1))
            if (value && typeof value === 'object' && !Array.isArray(value)) return value
          } catch {
            // Try a later object start if any.
          }
          break
        }
      }
    }
    // A truncated model response can contain a smaller, valid nested object.
    // Never recover that fragment as if it were the complete top-level result.
    if (firstCandidate && !closed) break
    firstCandidate = false
    start = source.indexOf('{', start + 1)
  }
  throw new ProjectDocsError('INVALID_JSON', 'model output did not contain one valid JSON object')
}

function normalizeList(raw, previous, maxItems, map) {
  if (!Array.isArray(raw)) return Array.isArray(previous) ? previous.map(item => ({ ...item })) : []
  const output = []
  for (const candidate of raw.slice(0, maxItems * 2)) {
    if (output.length >= maxItems) break
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const item = map(candidate)
    if (item !== null) output.push(item)
  }
  return output
}

function normalizeTurn(rawTurn, fallback, previous) {
  const turn = rawTurn && typeof rawTurn === 'object' && !Array.isArray(rawTurn) ? rawTurn : {}
  const strings = (value) => Array.isArray(value)
    ? [...new Set(value.map(entry => oneLine(entry, LIMITS.turnLabel)).filter(Boolean))].slice(0, 12)
    : []
  return {
    request: oneLine(turn.request, LIMITS.turnRequest)
      || oneLine(fallback?.request, LIMITS.turnRequest)
      || oneLine(previous?.request, LIMITS.turnRequest)
      || '（本轮没有可记录的用户文本）',
    outcome: oneLine(turn.outcome, LIMITS.turnOutcome)
      || oneLine(fallback?.outcome, LIMITS.turnOutcome)
      || oneLine(previous?.outcome, LIMITS.turnOutcome)
      || '（本轮没有可见的助手文本）',
    knowledge: strings(turn.knowledge),
    completed: strings(turn.completed),
  }
}

/**
 * Validate, bound, and merge one parsed model result into the previous state.
 * Missing sections preserve old content; an explicit empty array clears that
 * section (important for openItems that became resolved).
 */
export function normalizeModelResult(raw, { previous = null, fallbackTitle = '', allowedPaths = new Set(), fallbackTurn = null, previousTurn = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ProjectDocsError('INVALID_SHAPE', 'model output must be a JSON object')
  }
  const source = raw.document
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new ProjectDocsError('INVALID_SHAPE', 'model output is missing the document object')
  }
  const allowed = new Set([...allowedPaths].map(value => String(value).toLowerCase()))
  for (const file of previous?.files ?? []) allowed.add(String(file.path).toLowerCase())

  const document = {
    title: oneLine(source.title, LIMITS.title) || oneLine(previous?.title, LIMITS.title) || oneLine(fallbackTitle, LIMITS.title) || '未命名会话',
    summary: oneLine(source.summary, LIMITS.summary) || oneLine(previous?.summary, LIMITS.summary) || '',
    knowledge: normalizeList(source.knowledge, previous?.knowledge, 24, candidate => {
      const topic = oneLine(candidate.topic, LIMITS.topic)
      const detail = oneLine(candidate.detail, LIMITS.detail)
      if (!topic || !detail) return null
      return { topic, detail, evidence: oneLine(candidate.evidence, LIMITS.evidence) }
    }),
    completed: normalizeList(source.completed, previous?.completed, 30, candidate => {
      const item = oneLine(candidate.item, LIMITS.item)
      if (!item) return null
      return { item, evidence: oneLine(candidate.evidence, LIMITS.evidence) }
    }),
    decisions: normalizeList(source.decisions, previous?.decisions, 20, candidate => {
      const decision = oneLine(candidate.decision, LIMITS.decision)
      if (!decision) return null
      return { decision, reason: oneLine(candidate.reason, LIMITS.reason) }
    }),
    openItems: normalizeList(source.openItems, previous?.openItems, 20, candidate => {
      const item = oneLine(candidate.item, LIMITS.item)
      if (!item) return null
      return { item, nextStep: oneLine(candidate.nextStep, LIMITS.nextStep) }
    }),
    files: normalizeList(source.files, previous?.files, 40, candidate => {
      const path = oneLine(candidate.path, LIMITS.path).replace(/^[`'"]|[`'"]$/g, '')
      if (!path || !allowed.has(path.toLowerCase())) return null
      return { path, change: oneLine(candidate.change, LIMITS.change) || '涉及' }
    }),
  }

  // Missing fields may inherit old content, but a model response carrying only
  // a title/files (or an otherwise empty turn) must not be recorded as a
  // successful extraction or clear a previous degraded/recovery state.
  const rawMeaningful = oneLine(source.summary, LIMITS.summary) !== ''
    || ['knowledge', 'completed', 'decisions', 'openItems']
      .some(key => Array.isArray(source[key]) && document[key].length > 0)
  if (!rawMeaningful) {
    throw new ProjectDocsError('INVALID_SHAPE', 'model returned no substantive summary, knowledge, completion, decision, or open-item content')
  }
  return {
    document,
    turn: normalizeTurn(raw.turn, fallbackTurn, previousTurn),
  }
}

export function parseModelResult(text, options) {
  return normalizeModelResult(extractJsonObject(text), options)
}
