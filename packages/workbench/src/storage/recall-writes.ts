import { RecalledTopics } from './recalled-topics.js'
import type { BridgeDatabase } from './database.js'
import { RecallWriteRetry } from './recall-write-retry.js'
import { PreviewReceiptWrites } from './preview-receipts.js'

const queries = {
  apps_answers: 'DELETE FROM apps_answers WHERE id IN (SELECT value FROM json_each(?))',
  pending_turns: 'DELETE FROM pending_turns WHERE id IN (SELECT value FROM json_each(?))',
  // Natural questions may still receive an ordinary reply. Persist the
  // restriction without deleting the question until its answer is known.
  source: `UPDATE pending_turns SET inbound_msg_json = json_set(inbound_msg_json, '$.appsSourceRecalled', json('true'))
    WHERE id IN (SELECT value FROM json_each(?)) AND json_valid(inbound_msg_json)`,
}
type Operation = keyof typeof queries
const queues = new WeakMap<BridgeDatabase, Record<Operation, RecallWriteQueue> & { previews: PreviewReceiptWrites; topics: RecalledTopics }>()

// Share unfinished recall writes across hot swaps on this connection. Keep only
// IDs of existing rows, never a message history or a copy of the payload.
export function recallWrites(db: BridgeDatabase) {
  let writes = queues.get(db)
  if (!writes) {
    const topics = new RecalledTopics(db)
    writes = {
      topics,
      apps_answers: new RecallWriteQueue(db, 'apps_answers'),
      pending_turns: new RecallWriteQueue(db, 'pending_turns', topics),
      source: new RecallWriteQueue(db, 'source'),
      previews: new PreviewReceiptWrites(db, topics),
    }
    queues.set(db, writes)
  }
  return writes
}

class RecallWriteQueue {
  private readonly ids = new Set<string>()
  private readonly retry: RecallWriteRetry

  constructor(db: BridgeDatabase, operation: Operation, topics?: RecalledTopics) {
    this.retry = new RecallWriteRetry(() => {
      if (!this.ids.size || !db.isOpen) return
      const ids = [...this.ids]
      const encoded = JSON.stringify(ids)
      const write = () => db.prepare(queries[operation]).run(encoded)
      if (topics) {
        topics.remove(ids, () => {
          const { changes } = write()
          if (Number(changes) < ids.length && db.prepare(
            'SELECT 1 FROM pending_turns WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1',
          ).get(encoded)) throw Error('Apps 撤回尚有未删除的回合')
        })
      } else write()
      this.ids.clear()
    }, 'Apps撤回清理暂未写入，已保留撤回决定并安排重试', undefined, () => topics?.publish())
  }

  close() { this.retry.close() }
  flush() { if (this.ids.size) this.retry.flush() }
  has(id: string) { return this.ids.has(id) }

  apply(ids: readonly string[]) {
    for (const id of ids) this.ids.add(id)
    this.flush()
  }
}
