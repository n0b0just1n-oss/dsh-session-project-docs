import { ProjectDocsError, failureCode, failureMessage } from './errors.js'
import { renderMarkdown } from './markdown.js'
import { parseModelResult } from './parse.js'
import { buildPrompt } from './prompt.js'
import { excerpt } from './transcript.js'

const MAX_PENDING_TURNS = 12
const MAX_PROCESSED_SEQS = 1_000
// DSH's retry-choice provider failures plus our transient stream/parse errors.
// Authentication, routing, schema/size, refusal, and truncation failures are
// deterministic and fall through to the recoverable draft without extra calls.
const RETRYABLE = new Set([
  'EMPTY_RESPONSE', 'INVALID_TOOL_ARGUMENTS', 'MALFORMED_RESPONSE', 'RATE_LIMIT', 'SERVER',
  'STREAM_CLOSED', 'TIMEOUT', 'TRANSPORT',
  'EMPTY_OUTPUT', 'INCOMPLETE_STREAM', 'INVALID_JSON', 'INVALID_SHAPE', 'GENERATION_FAILED',
])

function clipMiddle(text, maxChars) {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  if (maxChars < 8) return value.slice(0, maxChars)
  const head = Math.floor(maxChars * 0.65)
  const tail = Math.max(1, maxChars - head - 1)
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

function transcriptForStorage(transcript) {
  return {
    version: 1,
    turn: transcript.turn,
    startSeq: transcript.startSeq,
    endSeq: transcript.endSeq,
    at: transcript.at,
    requests: (transcript.requests ?? []).map(item => ({ ...item, text: clipMiddle(item.text, 6_000) })),
    assistantTexts: (transcript.assistantTexts ?? []).slice(-6).map(item => ({ ...item, text: clipMiddle(item.text, 8_000) })),
    tools: transcript.tools ?? [],
    files: transcript.files ?? [],
    modelSources: transcript.modelSources ?? [],
  }
}

function trimPendingTurns(turns, maxChars) {
  const kept = []
  let used = 2
  for (let index = turns.length - 1; index >= 0 && kept.length < MAX_PENDING_TURNS; index--) {
    const turn = turns[index]
    const size = JSON.stringify(turn).length + 1
    if (kept.length > 0 && used + size > maxChars) break
    kept.unshift(turn)
    used += size
  }
  return kept
}

function emptyDocument(title) {
  return {
    title,
    summary: '',
    knowledge: [],
    completed: [],
    decisions: [],
    openItems: [],
    files: [],
  }
}

function fallbackTitle(job, state) {
  const fromSession = excerpt(job.sessionTitle ?? state.sessionTitle ?? '', 60)
  if (fromSession) return fromSession
  const firstRequest = job.transcript.requests?.[0]?.text ?? ''
  const fromRequest = excerpt(firstRequest, 44)
  return fromRequest || '未命名会话'
}

function fallbackTurn(job, previousTurn = null) {
  if (previousTurn) return previousTurn
  const request = job.transcript.requests?.map(item => item.text).join(' ') ?? ''
  const final = job.transcript.finalText || job.transcript.assistantTexts?.at(-1)?.text || ''
  return {
    request: excerpt(request, 320) || '（本轮没有可记录的用户文本）',
    outcome: excerpt(final, 360) || '（本轮没有可见的助手文本）',
  }
}

function upsertChangelog(changelog, entry) {
  const index = changelog.findIndex(item => item.endSeq === entry.endSeq)
  if (index >= 0) changelog[index] = entry
  else changelog.push(entry)
  changelog.sort((left, right) => left.endSeq - right.endSeq)
}

function sleepWithSignal(delay, signal) {
  if (delay <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ProjectDocsError('ABORTED', 'document generation was cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delay)
    function onAbort() {
      clearTimeout(timer)
      reject(new ProjectDocsError('ABORTED', 'document generation was cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function guardedComplete(complete, request, timeoutMs, parentSignal) {
  if (parentSignal?.aborted) throw new ProjectDocsError('ABORTED', 'document generation was cancelled')
  const local = new AbortController()
  let rejectGuard
  const guard = new Promise((_, reject) => { rejectGuard = reject })
  const onParentAbort = () => {
    const error = new ProjectDocsError('ABORTED', 'document generation was cancelled')
    local.abort(error)
    rejectGuard(error)
  }
  parentSignal?.addEventListener('abort', onParentAbort, { once: true })
  const timer = setTimeout(() => {
    const error = new ProjectDocsError('TIMEOUT', `document generation exceeded ${timeoutMs} ms`)
    local.abort(error)
    rejectGuard(error)
  }, timeoutMs)
  try {
    const work = Promise.resolve().then(() => complete({ ...request, signal: local.signal }))
    return await Promise.race([work, guard])
  } finally {
    clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

function normalizeState(raw, job, now) {
  const state = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw
    : {
        schemaVersion: 1,
        sessionId: job.sessionId,
        title: '',
        cwd: job.cwd ?? '',
        createdAt: job.createdAt ?? job.at ?? now,
        updatedAt: job.at ?? now,
        lastTurn: 0,
        lastSeq: null,
        document: null,
        changelog: [],
        processedSeqs: [],
        pendingTurns: [],
        degraded: false,
        lastError: null,
        lastRoute: null,
      }
  state.changelog = Array.isArray(state.changelog) ? state.changelog : []
  state.processedSeqs = Array.isArray(state.processedSeqs) ? state.processedSeqs : []
  state.pendingTurns = Array.isArray(state.pendingTurns) ? state.pendingTurns : []
  // Older drafts may contain path hints for read-only tools and one model
  // attribution per step. Keep only useful change hints and the last route.
  state.pendingTurns = state.pendingTurns.map(turn => ({
    ...turn,
    files: Array.isArray(turn.files) ? turn.files.filter(file => file?.change && file.change !== '读取') : [],
    modelSources: Array.isArray(turn.modelSources) ? turn.modelSources.slice(-1) : [],
  }))
  state.degraded = state.degraded === true
  state.lastError = state.lastError ?? null
  state.cwd = job.cwd || state.cwd || ''
  state.createdAt = state.createdAt || job.createdAt || job.at || now
  if (typeof state.title !== 'string') state.title = ''
  return state
}

/**
 * Incrementally updates one session's document. Callers must serialize calls
 * for a given session; the Cordis coordinator in index.js enforces that.
 */
export class ProjectDocGenerator {
  constructor({ config, store, complete, now = Date.now, sleep = sleepWithSignal, retryDelayMs = 800, onEvent = null }) {
    this.config = config
    this.store = store
    this.complete = complete
    this.now = now
    this.sleep = sleep
    this.retryDelayMs = retryDelayMs
    this.onEvent = onEvent
  }

  async processTurn(job, signal) {
    if (!job?.sessionId || !Number.isInteger(job.turn) || !Number.isInteger(job.endSeq) || !job.transcript) {
      throw new TypeError('ProjectDocGenerator.processTurn requires a captured transcript and turn identity')
    }
    const loaded = await this.store.loadState(job.sessionId)
    const priorDocumentBackup = loaded === null ? await this.store.quarantineDocument(job.sessionId) : null
    if (priorDocumentBackup !== null) {
      try {
        this.onEvent?.({ type: 'prior-document-quarantined', sessionId: job.sessionId, turn: job.turn, path: priorDocumentBackup })
      } catch {
        // Backup already succeeded; observability must not abort rebuilding.
      }
    }
    let state = normalizeState(loaded, job, this.now())
    if (priorDocumentBackup !== null) state.priorDocumentBackup = priorDocumentBackup
    if (state.processedSeqs.includes(job.endSeq)) {
      return { status: 'skipped', path: this.store.documentPath(job.sessionId), state }
    }
    if (signal?.aborted) throw new ProjectDocsError('ABORTED', 'document generation was cancelled')

    state.sessionTitle = job.sessionTitle || state.sessionTitle || ''
    const explicitRoute = this.config.provider ? { provider: this.config.provider, model: this.config.model } : null
    const capturedRoute = job.route?.provider && job.route?.model
      ? { provider: job.route.provider, model: job.route.model }
      : null
    const route = explicitRoute ?? capturedRoute ?? state.lastRoute ?? null
    const previousDocument = state.document
      ? { degraded: state.degraded, document: state.document }
      : null
    const prompt = buildPrompt({
      state: {
        ...state,
        document: previousDocument?.document ?? null,
        degraded: previousDocument?.degraded ?? false,
      },
      transcript: job.transcript,
      session: { id: job.sessionId, title: job.sessionTitle || state.sessionTitle, cwd: state.cwd },
    }, this.config.maxInputChars)
    const allowedPaths = new Set([
      ...(job.transcript.files ?? []).map(item => item.path),
      ...(state.document?.files ?? []).map(item => item.path),
    ])
    const previousTurn = state.changelog.find(item => item.endSeq === job.endSeq) ?? null
    const attempts = 1 + this.config.maxRetries
    let normalized = null
    let lastFailure = null

    if (!prompt.usable) {
      lastFailure = new ProjectDocsError('INPUT_BUDGET_TOO_SMALL', 'previous document cannot fit in maxInputChars without dropping items')
    } else {
      for (let attempt = 0; attempt < attempts; attempt++) {
        try {
          const response = await guardedComplete(this.complete, {
            route,
            system: prompt.system,
            user: prompt.user,
            maxOutputTokens: this.config.maxOutputTokens,
            sessionId: job.sessionId,
          }, this.config.timeoutMs, signal)
          const text = typeof response === 'string' ? response : response?.text
          normalized = parseModelResult(text, {
            previous: state.document,
            fallbackTitle: fallbackTitle(job, state),
            allowedPaths,
            fallbackTurn: fallbackTurn(job, previousTurn),
            previousTurn,
          })
          break
        } catch (error) {
          if (signal?.aborted) throw new ProjectDocsError('ABORTED', 'document generation was cancelled', { cause: error })
          lastFailure = error
          if (attempt + 1 >= attempts || !RETRYABLE.has(failureCode(error))) break
          const delay = Math.min(5_000, this.retryDelayMs * (2 ** attempt))
          await this.sleep(delay, signal)
        }
      }
    }
    if (signal?.aborted) throw new ProjectDocsError('ABORTED', 'document generation was cancelled')

    const updatedAt = this.now()
    state.updatedAt = updatedAt
    state.lastTurn = job.turn
    state.lastSeq = job.endSeq
    if (!state.processedSeqs.includes(job.endSeq)) state.processedSeqs.push(job.endSeq)
    if (state.processedSeqs.length > MAX_PROCESSED_SEQS) state.processedSeqs = state.processedSeqs.slice(-MAX_PROCESSED_SEQS)

    if (normalized !== null) {
      state.document = normalized.document
      state.title = normalized.document.title
      if (route) state.lastRoute = route
      const includedSeqs = new Set(prompt.includedEndSeqs ?? [job.endSeq])
      const recoveredSeqs = new Set(state.pendingTurns
        .filter(item => includedSeqs.has(item.endSeq))
        .map(item => item.endSeq))
      for (const entry of state.changelog) {
        if (entry.mode === 'fallback' && recoveredSeqs.has(entry.endSeq)) entry.mode = 'recovered'
      }
      upsertChangelog(state.changelog, {
        turn: job.turn,
        startSeq: job.transcript.startSeq,
        endSeq: job.endSeq,
        at: job.at,
        mode: 'ai',
        ...normalized.turn,
      })
      state.pendingTurns = state.pendingTurns.filter(item => !includedSeqs.has(item.endSeq))
      if (state.pendingTurns.length > 0) {
        state.degraded = true
        state.lastError = {
          code: 'PENDING_OMITTED',
          message: `${state.pendingTurns.length} earlier pending turn(s) did not fit in the extraction budget`,
          at: updatedAt,
        }
      } else {
        state.degraded = false
        state.lastError = null
      }
    } else {
      const failure = lastFailure ?? new ProjectDocsError('GENERATION_FAILED', 'unknown generation failure')
      const error = { code: failureCode(failure), message: failureMessage(failure), at: updatedAt }
      if (!state.document) state.document = emptyDocument(fallbackTitle(job, state))
      state.title = state.document.title
      state.degraded = true
      state.lastError = error
      const fallback = fallbackTurn(job)
      upsertChangelog(state.changelog, {
        turn: job.turn,
        startSeq: job.transcript.startSeq,
        endSeq: job.endSeq,
        at: job.at,
        mode: 'fallback',
        request: fallback.request,
        outcome: fallback.outcome,
        knowledge: [],
        completed: [],
        errorCode: error.code,
      })
      const pending = [...state.pendingTurns]
      if (!pending.some(item => item.endSeq === job.endSeq)) pending.push(transcriptForStorage(job.transcript))
      const storageBudget = Math.max(32_000, Math.floor(this.config.maxInputChars * 1.5))
      state.pendingTurns = trimPendingTurns(pending.map(transcriptForStorage), storageBudget)
    }

    const markdown = renderMarkdown(state)
    const previousMarkdown = await this.store.readDocument(job.sessionId)
    let path
    try {
      path = await this.store.writeDocument(job.sessionId, markdown)
      await this.store.saveState(state)
    } catch (error) {
      // The Markdown and state are separate atomic files. If the second half
      // fails, restore the previous visible deliverable; the durable pending
      // job will regenerate this turn after restart/reload.
      try {
        if (previousMarkdown === null) await this.store.removeDocument(job.sessionId)
        else await this.store.writeDocument(job.sessionId, previousMarkdown)
      } catch {
        // Preserve the original commit error.
      }
      throw error
    }
    const status = normalized !== null ? 'updated' : 'degraded'
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent({ type: status, sessionId: job.sessionId, turn: job.turn, path, error: state.lastError })
      } catch {
        // Observability hooks must never change delivery semantics.
      }
    }
    return { status, path, state }
  }
}
