import { ProjectDocsError } from './errors.js'

/**
 * Assemble visible text from DSH's raw `ctx.llm.stream()` chunks. Reasoning,
 * tool calls, and adapter-private replay state are intentionally discarded.
 */
export async function collectTextStream(stream, { signal } = {}) {
  if (!stream || typeof stream[Symbol.asyncIterator] !== 'function') {
    throw new ProjectDocsError('LLM_UNAVAILABLE', 'LLM stream is not available')
  }
  const blocks = new Map()
  let finish
  let sawFinish = false
  for await (const chunk of stream) {
    if (signal?.aborted) throw new ProjectDocsError('ABORTED', 'document generation was cancelled')
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
      const block = blocks.get(chunk.index) ?? { text: '', sawDelta: false }
      block.text += chunk.text
      block.sawDelta = true
      blocks.set(chunk.index, block)
    } else if (chunk.type === 'block-end') {
      const block = blocks.get(chunk.index) ?? { text: '', sawDelta: false }
      if (!block.sawDelta && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
        block.text = chunk.block.text
      }
      blocks.set(chunk.index, block)
    } else if (chunk.type === 'finish') {
      finish = chunk.reason
      sawFinish = true
    }
  }
  if (signal?.aborted) throw new ProjectDocsError('ABORTED', 'document generation was cancelled')
  if (!sawFinish) throw new ProjectDocsError('INCOMPLETE_STREAM', 'model stream ended without a terminal finish chunk')
  switch (finish?.kind) {
    case 'stop':
      break
    case 'tool-calls':
      throw new ProjectDocsError('UNEXPECTED_TOOL_CALL', 'document model returned tool calls instead of text')
    case 'max-tokens':
      throw new ProjectDocsError('TRUNCATED_OUTPUT', 'document model reached its output token limit')
    case 'error':
      throw new ProjectDocsError(finish.failure?.code ?? 'LLM_ERROR', finish.failure?.message ?? 'model request failed')
    case 'aborted':
      throw new ProjectDocsError(finish.failure?.code ?? 'LLM_ABORTED', finish.failure?.message ?? 'model request was aborted')
    default:
      throw new ProjectDocsError('INVALID_FINISH', `unsupported model finish reason: ${String(finish?.kind)}`)
  }
  const text = [...blocks.entries()].sort(([left], [right]) => left - right).map(([, block]) => block.text).join('').trim()
  if (text === '') throw new ProjectDocsError('EMPTY_OUTPUT', 'document model produced no visible text')
  return text
}

/** Production adapter over DSH's provider-neutral LLM service. */
export function createLlmComplete(ctx) {
  return async function complete({ route, system, user, maxOutputTokens, sessionId, signal }) {
    if (!route?.provider || !route?.model) {
      throw new ProjectDocsError('NO_MODEL_ROUTE', 'no provider/model route is available for the document model')
    }
    const llm = ctx.get?.('llm') ?? ctx.llm
    if (!llm || (typeof llm.stream !== 'function' && typeof llm.prepareCall !== 'function')) {
      throw new ProjectDocsError('LLM_UNAVAILABLE', 'DSH LLM service is not available')
    }
    const messages = [{ role: 'user', content: [{ type: 'text', text: user }] }]
    let stream
    if (typeof llm.prepareCall === 'function') {
      // Auxiliary synthesis should not burn the whole cap on reasoning. Match
      // DSH's own auxiliary title calls: capture this route generation, then
      // explicitly choose its least reasoning effort before dispatch.
      const call = await llm.prepareCall({
        provider: route.provider,
        model: route.model,
        maxTokens: maxOutputTokens,
      }, signal, (controls, model) => {
        const effort = model.reasoning?.efforts?.[0]?.id
        return effort === undefined ? controls : { ...controls, reasoningEffort: effort }
      })
      stream = call.stream({
        ...call.config,
        messages,
        system,
        sessionId,
        purpose: 'project-doc',
        signal,
      })
    } else {
      // Minimal fake LLM faces used by embedders/tests may expose only stream.
      stream = llm.stream({
        provider: route.provider,
        model: route.model,
        messages,
        system,
        maxTokens: maxOutputTokens,
        sessionId,
        purpose: 'project-doc',
        signal,
      })
    }
    return { text: await collectTextStream(stream, { signal }) }
  }
}
