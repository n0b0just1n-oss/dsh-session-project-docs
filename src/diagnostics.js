import fs from 'node:fs'
import path from 'node:path'

/**
 * Small append-only operational log in the plugin's own data directory. It
 * records lifecycle/status metadata only: never prompts, replies, or tool data.
 */
export function createDiagnostics(dataDir) {
  const file = path.join(dataDir, 'diagnostics.log')
  return function diagnose(event) {
    try {
      fs.mkdirSync(dataDir, { recursive: true })
      fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event })}\n`, 'utf8')
    } catch {
      // Diagnostics are best-effort and never alter document delivery.
    }
  }
}
