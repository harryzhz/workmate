import {
  formatTopLevelPeerCollabAnchor,
  isTopLevelPeerCollabAnchor,
} from '@workmate/channel-lark'

const MAX_TRACKED_THREADS = 500
const THREAD_TTL_MS = 6 * 60 * 60_000
const TOP_LEVEL_ANCHOR_TTL_MS = 10 * 60_000
const MAX_RECENT_HUMAN_MESSAGE_IDS = 32

interface PeerHopEntry {
  count: number
  updatedAtMs: number
  ttlMs: number
  recentHumanMessageIds: Set<string>
}

function rememberHumanMessageId(bucket: Set<string>, messageId: string): void {
  if (bucket.has(messageId)) return
  while (bucket.size >= MAX_RECENT_HUMAN_MESSAGE_IDS) {
    const oldest = bucket.values().next().value
    if (oldest === undefined) break
    bucket.delete(oldest)
  }
  bucket.add(messageId)
}

/**
 * Bounded chat-wide in-memory tracker for consecutive peer-collab bot hops per
 * `(chatId, threadAnchor)`. All local bots in the same process share one counter
 * per thread so circular multi-bot handoffs cannot multiply `maxHops` by N bots.
 *
 * Human (`senderType === 'user'`) messages reset the counter idempotently by
 * `messageId` (bounded `recentHumanMessageIds` per thread entry) so delayed
 * duplicate WebSocket deliveries of an already-processed human message on
 * another bot never roll back an active peer hop count, while any brand-new
 * human message resets immediately without cross-clock timestamp comparisons.
 */
export class PeerHopTracker {
  private readonly entries = new Map<string, PeerHopEntry>()

  constructor(
    private readonly maxEntries = MAX_TRACKED_THREADS,
    private readonly ttlMs = THREAD_TTL_MS,
    private readonly topLevelTtlMs = TOP_LEVEL_ANCHOR_TTL_MS,
  ) {}

  private keyOf(chatId: string, threadAnchor: string): string {
    return `${chatId}:${threadAnchor}`
  }

  private ttlForAnchor(threadAnchor: string): number {
    return isTopLevelPeerCollabAnchor(threadAnchor)
      ? Math.min(this.ttlMs, this.topLevelTtlMs)
      : this.ttlMs
  }

  private getLiveEntry(key: string, nowMs: number): PeerHopEntry | undefined {
    const entry = this.entries.get(key)
    if (!entry) return undefined
    if (nowMs - entry.updatedAtMs > entry.ttlMs) {
      this.entries.delete(key)
      return undefined
    }
    return entry
  }

  getHopCount(chatId: string, threadAnchor: string, nowMs = Date.now()): number {
    const entry = this.getLiveEntry(this.keyOf(chatId, threadAnchor), nowMs)
    return entry ? entry.count : 0
  }

  recordPeerHop(
    chatId: string,
    threadAnchor: string,
    nowMs = Date.now(),
    minPriorCount = 0,
  ): number {
    const key = this.keyOf(chatId, threadAnchor)
    const existing = this.getLiveEntry(key, nowMs)
    const prev = Math.max(existing?.count ?? 0, Math.max(0, Math.floor(minPriorCount)))
    const next = prev + 1
    const recentHumanMessageIds = existing?.recentHumanMessageIds ?? new Set<string>()
    this.entries.delete(key)
    this.entries.set(key, {
      count: next,
      updatedAtMs: nowMs,
      ttlMs: this.ttlForAnchor(threadAnchor),
      recentHumanMessageIds,
    })
    this.prune(nowMs)
    return next
  }

  resetThread(chatId: string, threadAnchor: string): boolean {
    return this.entries.delete(this.keyOf(chatId, threadAnchor))
  }

  /**
   * Idempotently resets hop counters across all relevant anchors for an inbound
   * human message. Duplicate deliveries of the same `messageId` (e.g. another
   * local bot receiving the same Feishu human message later via WebSocket) are
   * ignored so an in-progress hop count is never rolled back.
   */
  recordHumanMessage(
    chatId: string,
    anchors: {
      readonly messageId?: string
      readonly rootId?: string
      readonly threadId?: string
    },
    nowMs = Date.now(),
  ): void {
    const cleanMsgId = anchors.messageId?.trim() || ''
    const cleanRootId = anchors.rootId?.trim() || ''
    const cleanThreadId = anchors.threadId?.trim() || ''
    const topAnchor = formatTopLevelPeerCollabAnchor(chatId)
    const candidates = new Set<string>()

    if (cleanRootId) candidates.add(cleanRootId)
    if (cleanThreadId) candidates.add(cleanThreadId)

    if (candidates.size === 0) {
      // Top-level human message: track both `messageId` (future rootId on topic promotion)
      // and the chat-wide top-level fallback anchor.
      if (cleanMsgId) candidates.add(cleanMsgId)
      candidates.add(topAnchor)
    } else if (this.entries.has(this.keyOf(chatId, topAnchor))) {
      // Also clear any active top-level fallback counter in the same chat when a human speaks.
      candidates.add(topAnchor)
    }

    for (const anchor of candidates) {
      const key = this.keyOf(chatId, anchor)
      const existing = this.getLiveEntry(key, nowMs)
      if (cleanMsgId && existing?.recentHumanMessageIds.has(cleanMsgId)) {
        continue
      }
      const recentHumanMessageIds = existing?.recentHumanMessageIds ?? new Set<string>()
      if (cleanMsgId) {
        rememberHumanMessageId(recentHumanMessageIds, cleanMsgId)
      }
      this.entries.delete(key)
      this.entries.set(key, {
        count: 0,
        updatedAtMs: nowMs,
        ttlMs: this.ttlForAnchor(anchor),
        recentHumanMessageIds,
      })
    }
    this.prune(nowMs)
  }

  private prune(nowMs: number): void {
    if (this.entries.size <= this.maxEntries) return
    for (const [k, entry] of this.entries) {
      if (nowMs - entry.updatedAtMs > entry.ttlMs) {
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
