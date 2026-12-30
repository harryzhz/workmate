import type { BridgeDatabase } from './database.js'

const RETRY_MS = [250, 1000, 5000]

// A confirmed platform receipt must not time out waiting for the SQLite writer.
// Only synchronous writebacks use this scope. Restore the caller's own timeout.
export function writeWithoutWaiting(db: BridgeDatabase, write: () => void) {
  const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout)
  if (!timeout) return write()
  db.exec('PRAGMA busy_timeout = 0')
  try {
    write()
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`)
  }
}

// A row-specific refusal must not prevent other confirmations from reaching disk.
export function flushRecallEntries<T>(entries: Map<string, T>, write: (id: string, entry: T) => void) {
  let failure: unknown
  for (const [id, entry] of entries) {
    try {
      write(id, entry)
      entries.delete(id)
    } catch (error) {
      failure = error
    }
  }
  if (entries.size) throw failure
}

export class RecallWriteRetry {
  private timer?: ReturnType<typeof setTimeout>
  private retries = 0

  constructor(private readonly write: () => void, private readonly warning: string,
    private readonly nonBlockingDb?: BridgeDatabase, private readonly afterFlush?: () => void) {}

  close() {
    this.flush()
    this.reset()
  }

  reset() {
    clearTimeout(this.timer)
    this.timer = undefined
    this.retries = 0
  }

  // Reads and orderly shutdown can still flush after the bounded timer retries.
  flush() {
    if (this.nonBlockingDb && !this.nonBlockingDb.isOpen) return
    try {
      if (this.nonBlockingDb) writeWithoutWaiting(this.nonBlockingDb, this.write)
      else this.write()
      this.reset()
    } catch {
      if (this.timer || this.retries >= RETRY_MS.length) return
      if (!this.retries) process.emitWarning(this.warning)
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, RETRY_MS[this.retries++])
      this.timer.unref?.()
    } finally {
      // Successful entries may coexist with failed entries in a single flush.
      this.afterFlush?.()
    }
  }
}
