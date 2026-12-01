const MAX_TRACKED_THREADS = 500
const THREAD_TTL_MS = 6 * 60 * 60_000

interface PeerHopEntry {
  count: number
  updatedAtMs: number
}

/**
 * Bounded in-memory tracker for consecutive peer-collab bot hops per
 * `(botId, chatId, threadAnchor)`. Any human (`senderType === 'user'`) message
 * in the same thread resets the hop counter back to zero.
 */
export class PeerHopTracker {
  private readonly entries = new Map<string, PeerHopEntry>()

  constructor(
    private readonly maxEntries = MAX_TRACKED_THREADS,
    private readonly ttlMs = THREAD_TTL_MS,
  ) {}

  private keyOf(botId: string, chatId: string, threadAnchor: string): string {
    return `${botId}:${chatId}:${threadAnchor}`
  }

  getHopCount(botId: string, chatId: string, threadAnchor: string, nowMs = Date.now()): number {
    const key = this.keyOf(botId, chatId, threadAnchor)
    const entry = this.entries.get(key)
    if (!entry) return 0
    if (nowMs - entry.updatedAtMs > this.ttlMs) {
      this.entries.delete(key)
      return 0
    }
    return entry.count
  }

  recordPeerHop(
    botId: string,
    chatId: string,
    threadAnchor: string,
    nowMs = Date.now(),
    minPriorCount = 0,
  ): number {
    const key = this.keyOf(botId, chatId, threadAnchor)
    const prev = Math.max(
      this.getHopCount(botId, chatId, threadAnchor, nowMs),
      Math.max(0, Math.floor(minPriorCount)),
    )
    const next = prev + 1
    this.entries.delete(key)
    this.entries.set(key, { count: next, updatedAtMs: nowMs })
    this.prune(nowMs)
    return next
  }

  resetThread(botId: string, chatId: string, threadAnchor: string): boolean {
    return this.entries.delete(this.keyOf(botId, chatId, threadAnchor))
  }

  /**
   * Resets all known anchors associated with an inbound human message
   * (`rootId`, `threadId`, and `messageId`) so topic-promotion aliases stay aligned.
   */
  recordHumanMessage(
    botId: string,
    chatId: string,
    anchors: {
      readonly messageId?: string
      readonly rootId?: string
      readonly threadId?: string
    },
  ): void {
    const candidates = new Set<string>()
    if (anchors.rootId?.trim()) candidates.add(anchors.rootId.trim())
    if (anchors.threadId?.trim()) candidates.add(anchors.threadId.trim())
    if (anchors.messageId?.trim()) candidates.add(anchors.messageId.trim())
    for (const anchor of candidates) {
      this.resetThread(botId, chatId, anchor)
    }
  }

  private prune(nowMs: number): void {
    if (this.entries.size <= this.maxEntries) return
    for (const [k, entry] of this.entries) {
      if (nowMs - entry.updatedAtMs > this.ttlMs) {
        this.entries.delete(k)
      }
    }
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }

  get size(): number {
    return this.entries.size
  }
}
