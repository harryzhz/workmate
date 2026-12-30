import type { BridgeDatabase } from './database.js'
import { readTopicWork, type TopicKey } from './topic-evidence.js'

/** Shared by the two pending-row deletion paths on a single connection. */
export class RecalledTopics {
  private readonly changed = new Map<string, TopicKey>()
  onChange?: (topic: TopicKey) => void

  constructor(private readonly db: BridgeDatabase) {}

  remove(ids: readonly string[], remove: () => void): void {
    const affected = this.db.transaction(() => {
      // Resolve aliases before the DELETE cascades to the original admissions.
      const topics = this.onChange ? readTopicWork(this.db, undefined, { turnIds: ids }) : []
      remove()
      return topics
    })
    for (const topic of affected) this.changed.set(JSON.stringify([topic.chatId, topic.topicAnchor]), topic)
  }

  // Runs outside the retry scope, after the queue has retired successful entries.
  publish(): void {
    if (!this.changed.size) return
    const changes = [...this.changed.values()]
    this.changed.clear()
    for (const topic of changes) this.onChange?.(topic)
  }

  close(): void {
    this.onChange = undefined
    this.changed.clear()
  }
}
