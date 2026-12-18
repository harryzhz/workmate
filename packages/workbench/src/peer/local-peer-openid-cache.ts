import { buildGroupKey } from '@workmate/channel-lark'
import { isPlaceholderLocalOpenId } from './helpers.js'

export const MAX_LOCAL_PEER_OPENID_CACHE_ENTRIES = 2_000

/**
 * Bounded LRU in-memory cache mapping `(viewerBotId, chatId)` to
 * `Record<targetBotId, appScopedOpenId>`.
 *
 * Strictly stores real app-scoped Feishu `open_id`s (never `local:*` placeholders)
 * and cleans up entries deterministically when bots or group configs are deleted.
 */
export class LocalPeerOpenIdCache {
  private readonly entries = new Map<string, Record<string, string>>()

  constructor(private readonly maxEntries = MAX_LOCAL_PEER_OPENID_CACHE_ENTRIES) {}

  get size(): number {
    return this.entries.size
  }

  get(viewerBotId: string, chatId: string): Readonly<Record<string, string>> | undefined {
    const key = buildGroupKey(viewerBotId, chatId)
    const existing = this.entries.get(key)
    if (!existing) return undefined
    // Refresh LRU recency.
    this.entries.delete(key)
    this.entries.set(key, existing)
    return existing
  }

  merge(
    viewerBotId: string,
    chatId: string,
    resolved: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> | undefined {
    const cleanViewerId = viewerBotId.trim()
    const cleanChatId = chatId.trim()
    if (!cleanViewerId || !cleanChatId) return undefined

    const key = buildGroupKey(cleanViewerId, cleanChatId)
    const prev = this.entries.get(key)
    let next: Record<string, string> | undefined
    for (const [rawTargetId, rawOpenId] of Object.entries(resolved)) {
      const targetId = rawTargetId.trim()
      const openId = rawOpenId.trim()
      if (!targetId || targetId === cleanViewerId || isPlaceholderLocalOpenId(openId)) {
        continue
      }
      if (!next) next = { ...(prev ?? {}) }
      next[targetId] = openId
    }
    if (!next) return prev

    this.entries.delete(key)
    this.entries.set(key, next)
    this.evictOverflow()
    return next
  }

  deleteGroup(botId: string, chatId: string): void {
    const cleanBotId = botId.trim()
    const cleanChatId = chatId.trim()
    if (!cleanBotId || !cleanChatId) return
    this.entries.delete(buildGroupKey(cleanBotId, cleanChatId))
  }

  deleteBot(botId: string): void {
    const cleanBotId = botId.trim()
    if (!cleanBotId) return
    const prefix = `${cleanBotId}:`
    for (const [key, map] of this.entries) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key)
        continue
      }
      if (Object.prototype.hasOwnProperty.call(map, cleanBotId)) {
        const next = { ...map }
        delete next[cleanBotId]
        if (Object.keys(next).length === 0) {
          this.entries.delete(key)
        } else {
          this.entries.set(key, next)
        }
      }
    }
  }

  clear(): void {
    this.entries.clear()
  }

  private evictOverflow(): void {
    while (this.entries.size > this.maxEntries) {
      const oldestKey = this.entries.keys().next().value
      if (oldestKey === undefined) break
      this.entries.delete(oldestKey)
    }
  }
}
