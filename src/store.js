import { createHash, randomBytes } from 'node:crypto'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'

/**
 * File-system boundary for generated documents and their recovery state.
 * State is a derived cache; the Markdown file is the user-facing deliverable.
 */
export class ProjectDocStore {
  constructor({ outputDir, dataDir, fsImpl = fs, now = Date.now }) {
    if (!outputDir || !dataDir) throw new TypeError('ProjectDocStore requires outputDir and dataDir')
    this.outputDir = path.resolve(outputDir)
    this.dataDir = path.resolve(dataDir)
    this.sessionsDir = path.join(this.dataDir, 'sessions')
    this.pendingDir = path.join(this.dataDir, 'pending')
    this.recoveryDir = path.join(this.dataDir, 'recovery')
    this.fs = fsImpl
    this.now = now
  }

  static safeKey(sessionId) {
    const value = String(sessionId)
    if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,160}$/.test(value)) return value
    return `sha256-${createHash('sha256').update(value).digest('hex').slice(0, 32)}`
  }

  documentFileName(sessionId) {
    return `dsh-project-${ProjectDocStore.safeKey(sessionId)}.md`
  }

  documentPath(sessionId) {
    return path.join(this.outputDir, this.documentFileName(sessionId))
  }

  statePath(sessionId) {
    return path.join(this.sessionsDir, `${ProjectDocStore.safeKey(sessionId)}.json`)
  }

  pendingPath(sessionId, endSeq) {
    return path.join(this.pendingDir, `${ProjectDocStore.safeKey(sessionId)}-${endSeq}.json`)
  }

  async loadState(sessionId) {
    const file = this.statePath(sessionId)
    let text
    try {
      text = await this.fs.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    try {
      const parsed = JSON.parse(text)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('state is not an object')
      if (parsed.sessionId !== String(sessionId)) throw new Error('state belongs to another session')
      if (parsed.schemaVersion !== 1) throw new Error(`unsupported state schema ${String(parsed.schemaVersion)}`)
      return parsed
    } catch {
      // Preserve the corrupt state for inspection and rebuild from the next
      // completed turn instead of trusting or overwriting it silently.
      const quarantine = `${file}.corrupt-${this.now()}`
      try {
        await this.fs.rename(file, quarantine)
      } catch {
        // A failed quarantine still returns a clean "no usable state" result.
      }
      return null
    }
  }

  async atomicWrite(target, content) {
    const directory = path.dirname(target)
    await this.fs.mkdir(directory, { recursive: true })
    const temporary = path.join(directory, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      await this.fs.writeFile(temporary, content, { encoding: 'utf8', flag: 'wx' })
      await this.fs.rename(temporary, target)
    } catch (error) {
      try {
        await this.fs.rm(temporary, { force: true })
      } catch {
        // Preserve the original write error.
      }
      throw error
    }
  }

  async saveState(state) {
    await this.atomicWrite(this.statePath(state.sessionId), `${JSON.stringify(state, null, 2)}\n`)
  }

  async writeDocument(sessionId, markdown) {
    const target = this.documentPath(sessionId)
    await this.atomicWrite(target, markdown)
    return target
  }

  async readDocument(sessionId) {
    try {
      return await this.fs.readFile(this.documentPath(sessionId), 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
  }

  async removeDocument(sessionId) {
    await this.fs.rm(this.documentPath(sessionId), { force: true })
  }

  /**
   * Move an existing document out of the output directory before rebuilding
   * from a missing/corrupt state, so old knowledge remains recoverable.
   */
  async quarantineDocument(sessionId) {
    const source = this.documentPath(sessionId)
    try {
      await this.fs.access(source)
    } catch (error) {
      if (error?.code === 'ENOENT') return null
      throw error
    }
    await this.fs.mkdir(this.recoveryDir, { recursive: true })
    const backup = path.join(
      this.recoveryDir,
      `${this.documentFileName(sessionId)}.${this.now()}-${randomBytes(3).toString('hex')}.md`,
    )
    try {
      await this.fs.rename(source, backup)
    } catch (error) {
      if (error?.code !== 'EXDEV') throw error
      await this.fs.copyFile(source, backup)
      await this.fs.rm(source, { force: true })
    }
    return backup
  }

  /** Durable queue entry written before a completed turn is processed. */
  savePendingSync(job) {
    const target = this.pendingPath(job.sessionId, job.endSeq)
    fsSync.mkdirSync(this.pendingDir, { recursive: true })
    const temporary = path.join(this.pendingDir, `.${path.basename(target)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      fsSync.writeFileSync(temporary, `${JSON.stringify(job)}\n`, { encoding: 'utf8', flag: 'wx' })
      fsSync.renameSync(temporary, target)
    } catch (error) {
      try { fsSync.rmSync(temporary, { force: true }) } catch { /* keep the original failure */ }
      throw error
    }
  }

  removePendingSync(sessionId, endSeq) {
    try {
      fsSync.rmSync(this.pendingPath(sessionId, endSeq), { force: true })
    } catch {
      // A stale queue entry is harmless: replay is idempotent by endSeq.
    }
  }

  /** Recover jobs left by an abrupt exit, timeout, or interrupted profile update. */
  listPendingSync() {
    let names
    try {
      names = fsSync.readdirSync(this.pendingDir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const jobs = []
    for (const name of names) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue
      const file = path.join(this.pendingDir, name)
      try {
        const job = JSON.parse(fsSync.readFileSync(file, 'utf8'))
        if (!job || typeof job.sessionId !== 'string' || !Number.isInteger(job.turn)
          || !Number.isInteger(job.endSeq) || !job.transcript || typeof job.transcript !== 'object') {
          throw new Error('invalid pending job shape')
        }
        jobs.push(job)
      } catch {
        try { fsSync.renameSync(file, `${file}.corrupt-${this.now()}`) } catch { /* ignore */ }
      }
    }
    return jobs.sort((left, right) => (left.at ?? 0) - (right.at ?? 0) || left.endSeq - right.endSeq)
  }
}
