const RECALLED_MESSAGE_TTL_MS = 10 * 60_000
const MAX_RECALLED_MESSAGES = 2_000

// Shared by inbound cancellation and the Live receipt check. A recall can
// precede the send acknowledgement, before there is a durable reply to delete.
export class MessageRecalls {
  private readonly entries = new Map<string, number>()

  private recallKey(botId: string, messageId: string): string {
    return JSON.stringify([botId, messageId.trim()])
  }

  has(botId: string, messageId: string, nowMs = Date.now()): boolean {
    const key = this.recallKey(botId, messageId)
    const ts = this.entries.get(key)
    if (ts === undefined) return false
    if (nowMs - ts > RECALLED_MESSAGE_TTL_MS) {
      this.entries.delete(key)
      return false
    }
    return true
  }

  mark(botId: string, messageId: string, nowMs = Date.now()): boolean {
    const key = this.recallKey(botId, messageId)
    const existing = this.entries.get(key)
    if (existing !== undefined && nowMs - existing <= RECALLED_MESSAGE_TTL_MS) {
      return false
    }
    this.entries.set(key, nowMs)
    if (this.entries.size > MAX_RECALLED_MESSAGES) {
      for (const [k, ts] of this.entries) {
        if (nowMs - ts > RECALLED_MESSAGE_TTL_MS) {
          this.entries.delete(k)
        }
      }
      while (this.entries.size > MAX_RECALLED_MESSAGES) {
        const oldest = this.entries.keys().next().value
        if (!oldest) break
        this.entries.delete(oldest)
      }
    }
    return true
  }
}
