import type { BridgeDatabase } from '../storage/database.js'

const RETRY_MS = [250, 1000, 5000]
const pending = new WeakMap<BridgeDatabase, RemovalQueue>()

// Keep only IDs of rows still in this database, never a payload. The answer
// table is capped at 1000 rows. A replacement service shares outstanding work.
export function answerRemoval(db: BridgeDatabase) {
  let queue = pending.get(db)
  if (!queue) {
    queue = new RemovalQueue(db)
    pending.set(db, queue)
  }
  return queue
}

class RemovalQueue {
  private readonly ids = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private retries = 0

  constructor(private readonly db: BridgeDatabase) {}

  has(id: string) { return this.ids.has(id) }

  remove(ids: readonly string[]) {
    for (const id of ids) this.ids.add(id)
    this.flush()
  }

  // Also retry on demand after the bounded background attempts have ended.
  flush() {
    if (!this.ids.size || !this.db.isOpen) return
    try {
      this.db.prepare('DELETE FROM live_answers WHERE id IN (SELECT value FROM json_each(?))')
        .run(JSON.stringify([...this.ids]))
      this.ids.clear()
      clearTimeout(this.timer)
      this.timer = undefined
      this.retries = 0
    } catch {
      if (this.timer || this.retries >= RETRY_MS.length) return
      if (!this.retries) process.emitWarning('交互页撤回清理暂未写入，已拒绝访问并安排补删')
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, RETRY_MS[this.retries++])
      this.timer.unref?.()
    }
  }
}
