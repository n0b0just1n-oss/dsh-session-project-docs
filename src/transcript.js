/**
 * Deterministic transcript projection for one completed turn.
 *
 * Only visible conversation text, tool names, and file-operation paths leave
 * this module. Reasoning blocks, tool arguments, tool results, and raw model
 * replay state are never copied into a summary request or a state file.
 */

const FILE_TOOLS = new Map([
  ['write', '写入'],
  ['edit', '修改'],
  ['apply_patch', '修改'],
])
const REQUEST_SOURCES = new Set(['user', 'goal'])

function textBlocks(content, includeAttachments = false) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (includeAttachments && block.type === 'file' && block.attachment?.name) {
      parts.push(`[附件：${block.attachment.name}]`)
    } else if (includeAttachments && block.type === 'image' && block.attachment?.name) {
      parts.push(`[图片：${block.attachment.name}]`)
    }
  }
  return parts.join('\n').trim()
}

function parsedArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  if (typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function cleanPath(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/^[`'"]|[`'"]$/g, '').slice(0, 400)
}

/** Collect path hints only; never retain or forward a tool's raw arguments. */
function collectFileOperations(name, rawArguments) {
  const result = []
  if (!FILE_TOOLS.has(name)) return result
  const args = parsedArguments(rawArguments)
  const preferredKeys = ['file_path', 'filePath', 'path', 'target_file']
  for (const key of preferredKeys) {
    const value = cleanPath(args?.[key])
    if (value !== '') {
      result.push({ path: value, change: FILE_TOOLS.get(name) })
      break
    }
  }
  if (name !== 'apply_patch') return result

  const patchText = typeof rawArguments === 'string'
    ? rawArguments
    : typeof args?.input === 'string'
      ? args.input
      : typeof args?.patch === 'string'
        ? args.patch
        : ''
  const decoded = parsedArguments(patchText)
  const patchBody = typeof decoded?.input === 'string'
    ? decoded.input
    : typeof decoded?.patch === 'string'
      ? decoded.patch
      : patchText
  for (const match of patchBody.matchAll(/^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/gm)) {
    result.push({
      path: cleanPath(match[2]),
      change: match[1] === 'Add' ? '新增' : match[1] === 'Delete' ? '删除' : '修改',
    })
  }
  for (const match of patchBody.matchAll(/^\*\*\* Move to:\s*(.+?)\s*$/gm)) {
    result.push({ path: cleanPath(match[1]), change: '移动至' })
  }
  return result.filter(item => item.path !== '')
}

function mergeFiles(target, entries) {
  for (const entry of entries) {
    if (!entry?.path) continue
    const existing = target.find(item => item.path.toLowerCase() === entry.path.toLowerCase())
    if (existing) {
      const labels = existing.change.split('、')
      if (!labels.includes(entry.change)) labels.push(entry.change)
      existing.change = labels.join('、')
    } else {
      target.push({ path: entry.path, change: entry.change })
    }
  }
}

/**
 * @param {readonly any[]} events a session's committed events in seq order
 * @param {number} turn the durable turn number from `turn/end`
 * @param {number} endSeq inclusive closing event seq, normally `turn/end.seq`
 */
export function buildTurnTranscript(events, turn, endSeq) {
  const ordered = [...events].filter(event => event && event.seq <= endSeq).sort((a, b) => a.seq - b.seq)
  let startIndex = -1
  for (let index = ordered.length - 1; index >= 0; index--) {
    const event = ordered[index]
    if (event.type === 'turn/start' && event.data?.turn === turn) {
      startIndex = index
      break
    }
  }
  if (startIndex < 0) return null

  const slice = ordered.slice(startIndex).filter(event => event.seq <= endSeq)
  const requests = []
  const assistantTexts = []
  const files = []
  const toolCounts = new Map()
  let latestModelSource = null
  const failedCalls = new Set()
  let pendingOperations = []
  let at = slice.at(-1)?.time ?? 0

  for (const event of slice) {
    const data = event.data ?? {}
    if (event.type === 'user/message') {
      if (!REQUEST_SOURCES.has(data.source?.kind)) continue
      const text = textBlocks(data.content, true)
      if (text !== '') requests.push({ seq: event.seq, time: event.time ?? 0, text })
    } else if (event.type === 'assistant/message') {
      if (data.interrupted === true) continue
      const text = textBlocks(data.message?.content)
      if (text !== '') assistantTexts.push({ seq: event.seq, time: event.time ?? 0, text })
      const source = data.message?.source
      if (typeof source?.provider === 'string' && typeof source?.model === 'string') {
        latestModelSource = { provider: source.provider, model: source.model }
      }
    } else if (event.type === 'tool/call') {
      const name = typeof data.name === 'string' && data.name !== '' ? data.name : 'unknown'
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1)
      pendingOperations.push({
        callId: data.callId,
        files: collectFileOperations(name, data.arguments),
      })
    } else if (event.type === 'tool/result') {
      const callId = data.message?.toolCallId ?? data.message?.source?.callId
      if ((data.error !== undefined || data.message?.isError === true) && callId !== undefined) {
        failedCalls.add(callId)
      }
    }
  }
  for (const pending of pendingOperations) {
    if (!failedCalls.has(pending.callId)) mergeFiles(files, pending.files)
  }

  return {
    version: 1,
    turn,
    startSeq: slice[0].seq,
    endSeq,
    at,
    requests,
    assistantTexts,
    tools: [...toolCounts].map(([name, count]) => ({ name, count })),
    files,
    modelSources: latestModelSource === null ? [] : [latestModelSource],
    finalText: assistantTexts.at(-1)?.text ?? '',
    hasVisibleContent: requests.length > 0 || assistantTexts.length > 0,
  }
}

/** One-line excerpt for deterministic change-log fallback and UI labels. */
export function excerpt(text, maxChars = 360) {
  const normalized = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxChars) return normalized
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`
}
