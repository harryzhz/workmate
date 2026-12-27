const RECALLED_MESSAGE_TTL_MS = 10 * 60_000
const MAX_RECALLED_MESSAGES = 2_000

// Each index is bounded independently. An unrelated chat with the same
// message ID must neither replace nor inherit a previous recall.
class RecentIds {
  private readonly entries = new Map<string, number>()

  has(key: string, now: number) {
    const at = this.entries.get(key)
    if (at === undefined) return false
    if (now - at <= RECALLED_MESSAGE_TTL_MS) return true
    this.entries.delete(key)
    return false
  }

  add(key: string, now: number) {
    this.entries.delete(key)
    this.entries.set(key, now)
    if (this.entries.size > MAX_RECALLED_MESSAGES) this.entries.delete(this.entries.keys().next().value!)
  }
}

// A new manager on the same database must not re-authorize an old draft.
// Its ordinary first-seen decisions still belong to that manager alone.
const pageIndexes = new WeakMap<object, RecentIds>()

export class MessageRecalls {
  private readonly received = new RecentIds()
  private readonly scoped = new RecentIds()
  private readonly pages: RecentIds

  constructor(database?: object) {
    this.pages = (database && pageIndexes.get(database)) ?? new RecentIds()
    if (database) pageIndexes.set(database, this.pages)
  }

  // Ordinary inbound deduplication stays local to the receiving partner.
  has(botId: string, messageId: string, now = Date.now(), chatId?: string): boolean {
    const id = messageId.trim()
    if (!chatId) return this.received.has(JSON.stringify([botId, id]), now)
    return this.scoped.has(JSON.stringify([botId, id, chatId]), now) ||
      this.scoped.has(JSON.stringify([botId, id, null]), now)
  }

  hasForPage(bot: string, chat: string, group: boolean, message: string, now = Date.now()) {
    const id = message.trim()
    return this.pages.has(JSON.stringify([bot, null, id]), now) ||
      this.pages.has(JSON.stringify([group && chat ? null : bot, chat, id]), now)
  }

  mark(botId: string, messageId: string, now = Date.now(), chatId?: string): boolean {
    const id = messageId.trim()
    if (!id) return false
    const chat = chatId?.trim() || undefined
    const first = !this.has(botId, id, now, chat)
    if (chat) this.pages.add(JSON.stringify([null, chat, id]), now)
    this.pages.add(JSON.stringify([botId, chat, id]), now)
    if (first) {
      this.received.add(JSON.stringify([botId, id]), now)
      this.scoped.add(JSON.stringify([botId, id, chat]), now)
    }
    return first
  }
}
