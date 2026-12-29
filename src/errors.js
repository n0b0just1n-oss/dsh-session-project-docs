/** Error type and safe diagnostics shared by the generator and LLM adapter. */

export class ProjectDocsError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.name = 'ProjectDocsError'
    this.code = code
  }
}

export function failureCode(error) {
  if (typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(error.code)) return error.code
  return 'GENERATION_FAILED'
}

export function failureMessage(error) {
  const message = typeof error?.message === 'string' ? error.message : String(error ?? '')
  return message.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 400) || 'unknown error'
}
