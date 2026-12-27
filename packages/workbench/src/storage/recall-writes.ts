import type { BridgeDatabase } from './database.js'

const RETRY_MS = [250, 1000, 5000]
const queries = {
  live_answers: 'DELETE FROM live_answers WHERE id IN (SELECT value FROM json_each(?))',
  pending_turns: 'DELETE FROM pending_turns WHERE id IN (SELECT value FROM json_each(?))',
  // Natural questions may still receive an ordinary reply. Persist the
  // restriction without deleting the question until its answer is known.
  source: `UPDATE pending_turns SET inbound_msg_json = json_set(inbound_msg_json, '$.pageSourceRecalled', json('true'))
    WHERE id IN (SELECT value FROM json_each(?)) AND json_valid(inbound_msg_json)`,
}
type Operation = keyof typeof queries
const queues = new WeakMap<BridgeDatabase, Record<Operation, RecallWriteQueue>>()

// Share unfinished recall writes across hot swaps on this connection. Keep only
// IDs of existing rows, never a message history or a copy of the payload.
export function recallWrites(db: BridgeDatabase) {
  let writes = queues.get(db)
  if (!writes) {
    writes = {
      live_answers: new RecallWriteQueue(db, 'live_answers'),
      pending_turns: new RecallWriteQueue(db, 'pending_turns'),
      source: new RecallWriteQueue(db, 'source'),
    }
    queues.set(db, writes)
  }
  return writes
}

class RecallWriteQueue {
  private readonly ids = new Set<string>()
  private timer?: ReturnType<typeof setTimeout>
  private retries = 0

  constructor(private readonly db: BridgeDatabase, private readonly operation: Operation) {}

  close() {
    this.flush()
    clearTimeout(this.timer)
    this.timer = undefined
  }

  has(id: string) { return this.ids.has(id) }

  apply(ids: readonly string[]) {
    for (const id of ids) this.ids.add(id)
    this.flush()
  }

  // Also retry on demand after the bounded background attempts have ended.
  flush() {
    if (!this.ids.size || !this.db.isOpen) return
    try {
      this.db.prepare(queries[this.operation]).run(JSON.stringify([...this.ids]))
      this.ids.clear()
      clearTimeout(this.timer)
      this.timer = undefined
      this.retries = 0
    } catch {
      if (this.timer || this.retries >= RETRY_MS.length) return
      if (!this.retries) process.emitWarning('交互页撤回清理暂未写入，已保留撤回决定并安排重试')
      this.timer = setTimeout(() => {
        this.timer = undefined
        this.flush()
      }, RETRY_MS[this.retries++])
      this.timer.unref?.()
    }
  }
}
