const RECALLED_MESSAGE_TTL_MS = 10 * 60_000
const MAX_RECALLED_MESSAGES = 2_000

// Shared by inbound cancellation and the Live receipt check. A recall can
// precede the send acknowledgement, before there is a durable reply to delete.
export class MessageRecalls {
  private readonly entries = new Map<string, { at: number; chatId?: string }>()

  private recallKey(botId: string, messageId: string): string {
    return JSON.stringify([botId, messageId.trim()])
  }

  has(botId: string, messageId: string, nowMs = Date.now(), chatId?: string): boolean {
    const key = this.recallKey(botId, messageId)
    const entry = this.entries.get(key)
    if (!entry) return false
    if (nowMs - entry.at > RECALLED_MESSAGE_TTL_MS) {
      this.entries.delete(key)
      return false
    }
    return !chatId || !entry.chatId || entry.chatId === chatId
  }

  mark(botId: string, messageId: string, nowMs = Date.now(), chatId?: string): boolean {
    const key = this.recallKey(botId, messageId)
    if (this.has(botId, messageId, nowMs, chatId)) return false
    this.entries.set(key, { at: nowMs, chatId })
    if (this.entries.size > MAX_RECALLED_MESSAGES) {
      for (const [k, { at }] of this.entries) {
        if (nowMs - at > RECALLED_MESSAGE_TTL_MS) {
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
