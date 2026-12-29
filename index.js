import { resolveConfig } from './src/config.js'
import { createDiagnostics } from './src/diagnostics.js'
import { ProjectDocGenerator } from './src/generator.js'
import { createLlmComplete } from './src/llm.js'
import { ProjectDocStore } from './src/store.js'
import { buildTurnTranscript } from './src/transcript.js'

export const name = 'session-project-docs'
export const inject = ['llm']

function captureRoute(session, transcript, ctx) {
  const recorded = transcript.modelSources.at(-1)
  if (recorded?.provider && recorded?.model) return recorded
  try {
    const requestHeader = session.requestHeader?.()
    if (requestHeader?.config?.provider && requestHeader?.config?.model) {
      return { provider: requestHeader.config.provider, model: requestHeader.config.model }
    }
  } catch {
    // Route discovery is best-effort; the generator can also use a prior route.
  }
  try {
    const agent = ctx.get?.('agents')?.get?.(session.id)
    const selected = agent?.model?.current?.()
    if (selected?.provider && selected?.model) return { provider: selected.provider, model: selected.model }
  } catch {
    // A missing live Agent must not prevent a captured turn from being documented.
  }
  return null
}

/**
 * DSH Host plugin entry. It observes durable completed turns, queues one
 * incremental update per session, and returns immediately from the event feed.
 */
export function apply(ctx, rawConfig = {}) {
  let config
  try {
    config = resolveConfig(rawConfig)
  } catch (error) {
    ctx.logger?.error?.(`[session-project-docs] ${error.message}`)
    throw error
  }
  if (!config.enabled) return

  const store = new ProjectDocStore({ outputDir: config.outputDir, dataDir: config.dataDir })
  const diagnose = createDiagnostics(config.dataDir)
  diagnose({ type: 'activated', outputDir: config.outputDir, provider: config.provider || 'captured', includeSubagents: config.includeSubagents })
  const controller = new AbortController()
  const queues = new Map()
  const writer = new ProjectDocGenerator({
    config,
    store,
    complete: createLlmComplete(ctx),
    onEvent(event) {
      const type = event.type === 'prior-document-quarantined' ? event.type : `generation-${event.type}`
      diagnose({ type, sessionId: event.sessionId, turn: event.turn, path: event.path, errorCode: event.error?.code })
      if (event.type === 'degraded') {
        ctx.logger?.warn?.(`[session-project-docs] AI refinement unavailable for ${event.sessionId}; saved a recoverable draft at ${event.path} (${event.error?.code ?? 'GENERATION_FAILED'})`)
      }
    },
  })

  function enqueue(job, { recovered = false } = {}) {
    if (!recovered) {
      try {
        // Durable before execution: a crash, forced exit, or timeout leaves a
        // replayable job file under dataDir/pending instead of losing a turn.
        store.savePendingSync(job)
      } catch (error) {
        diagnose({ type: 'pending-save-failed', sessionId: job.sessionId, turn: job.turn, message: String(error?.message ?? error).slice(0, 200) })
      }
    }
    const previous = queues.get(job.sessionId) ?? Promise.resolve()
    let current
    current = previous
      .catch(() => {})
      .then(async () => {
        if (controller.signal.aborted) return null
        const result = await writer.processTurn(job, controller.signal)
        if (result?.status) store.removePendingSync(job.sessionId, job.endSeq)
        return result
      })
      .catch((error) => {
        if (controller.signal.aborted || error?.code === 'ABORTED') return null
        diagnose({ type: 'generation-failed', sessionId: job.sessionId, turn: job.turn, errorCode: error?.code ?? 'GENERATION_FAILED', message: String(error?.message ?? error).slice(0, 300) })
        ctx.logger?.warn?.(`[session-project-docs] failed to update ${job.sessionId}: ${error?.message ?? String(error)}`)
        return null
      })
      .finally(() => {
        if (queues.get(job.sessionId) === current) queues.delete(job.sessionId)
      })
    queues.set(job.sessionId, current)
    return current
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (controller.signal.aborted) return
      if (event?.type !== 'turn/end') return
      diagnose({ type: 'turn-end-observed', sessionId: String(session.id), seq: event.seq, turn: event.data?.turn, reason: event.data?.reason?.kind, origin: session.header?.origin ?? '' })
      if (event.data?.reason?.kind !== 'completed') return
      if (config.includeSubagents === false && session.header?.origin === 'subagent') {
        diagnose({ type: 'turn-skipped', sessionId: String(session.id), turn: event.data?.turn, reason: 'subagent' })
        return
      }
      const turn = event.data.turn
      const transcripts = buildTurnTranscript(session.snapshotEvents(), turn, event.seq)
      if (!transcripts?.hasVisibleContent) {
        diagnose({ type: 'turn-skipped', sessionId: String(session.id), turn, reason: 'no-visible-content' })
        return
      }
      let cwd = session.header?.cwd ?? ''
      try {
        cwd = ctx.get?.('workingDirectory')?.get?.(session) ?? cwd
      } catch {
        // The recorded session directory remains a valid fallback.
      }
      let sessionTitle = ''
      try {
        sessionTitle = ctx.get?.('sessionTitle')?.get?.(session)?.title ?? ''
      } catch {
        // A missing title only affects the fallback H1.
      }
      const job = {
        sessionId: String(session.id),
        turn,
        endSeq: event.seq,
        at: Number.isFinite(event.time) && event.time > 0 ? event.time : Date.now(),
        createdAt: session.header?.createdAt,
        cwd,
        sessionTitle,
        route: captureRoute(session, transcripts, ctx),
        transcript: transcripts,
      }
      void enqueue(job)
      diagnose({ type: 'turn-enqueued', sessionId: job.sessionId, turn, seq: event.seq, route: job.route ? `${job.route.provider}/${job.route.model}` : null, requests: transcripts.requests.length, replies: transcripts.assistantTexts.length })
    } catch (error) {
      diagnose({ type: 'capture-failed', message: String(error?.message ?? error).slice(0, 300) })
      ctx.logger?.warn?.(`[session-project-docs] could not capture completed turn: ${error?.message ?? String(error)}`)
    }
  })

  ctx.effect(() => async () => {
    const pending = [...queues.values()]
    diagnose({ type: 'draining', pending: pending.length, drainTimeoutMs: config.drainTimeoutMs })
    if (pending.length > 0 && config.drainTimeoutMs > 0) {
      let timer
      const drained = Promise.allSettled(pending)
      const timeout = new Promise(resolve => { timer = setTimeout(resolve, config.drainTimeoutMs) })
      await Promise.race([drained, timeout])
      clearTimeout(timer)
    }
    diagnose({ type: 'disposed', pending: queues.size })
    controller.abort()
    queues.clear()
  })

  // Replay durable jobs left by an abrupt exit, a drain timeout, or a profile
  // update. Already-committed jobs are idempotently skipped by endSeq.
  async function recoverPendingJobs() {
    // In a fresh process the LLM adapters exist before account sign-in and
    // provider readiness settle. Wait for the Loader exactly as DSH's own
    // runners do, then replay; otherwise an immediate account call can fail
    // transiently with ACCOUNT_SIGN_IN_REQUIRED before the first real turn.
    try {
      await ctx.get?.('loader')?.await?.()
    } catch (error) {
      diagnose({ type: 'recovery-loader-wait-failed', message: String(error?.message ?? error).slice(0, 200) })
    }
    await new Promise(resolve => setTimeout(resolve, 0))
    if (controller.signal.aborted) return
    try {
      const recovered = store.listPendingSync()
      for (const job of recovered) {
        diagnose({ type: 'pending-recovered', sessionId: job.sessionId, turn: job.turn, seq: job.endSeq })
        void enqueue(job, { recovered: true })
      }
    } catch (error) {
      diagnose({ type: 'pending-recovery-failed', message: String(error?.message ?? error).slice(0, 200) })
    }
  }
  queueMicrotask(() => { void recoverPendingJobs() })
}
