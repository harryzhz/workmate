import {
  DEFAULT_COLLAB_MULTI_MENTION_WAIT_SEC,
  MAX_COLLAB_MULTI_MENTION_WAIT_SEC,
  MIN_COLLAB_MULTI_MENTION_WAIT_SEC,
  resolveMultiMentionCoordinator,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type LarkMessageReactionEvent,
} from '@workmate/channel-lark'
import type { MultiMentionArbitrationResult } from './types.js'

const MAX_CLAIM_ENTRIES = 500
const CLAIM_TTL_MS = 2 * 60_000
const FALLBACK_POLL_CAP_MS = 3_000

interface ClaimRecord {
  readonly identifiers: Set<string>
  updatedAtMs: number
}

/**
 * Cross-host multi-`@` claim & backoff coordinator:
 * - Observes `im.message.reaction.created_v1` app reactions AND bot reply messages
 *   to detect when a remote coordinator has claimed a multi-`@` message.
 * - Non-coordinators wait up to `group.collab.multiMentionWaitSec` (with 1 lightweight
 *   `listMessageReactions` fallback poll mid-window) before yielding cleanly or
 *   automatically failing over if the remote coordinator is offline.
 */
export class CrossHostBackoffCoordinator {
  private readonly claims = new Map<string, ClaimRecord>()
  private readonly waiters = new Map<string, Set<() => void>>()
  private disposed = false

  constructor(private readonly fallbackPollCapMs = FALLBACK_POLL_CAP_MS) {}

  observeReaction(event: LarkMessageReactionEvent, nowMs = Date.now()): void {
    if (this.disposed) return
    if (event.operatorType !== 'app') return
    const messageId = event.messageId.trim()
    if (!messageId) return
    const ids = [event.operatorAppId?.trim(), event.operatorOpenId?.trim()].filter(
      (v): v is string => Boolean(v),
    )
    if (ids.length === 0) return
    this.recordClaim(messageId, ids, nowMs)
  }

  observeBotMessage(msg: InboundLarkMessage, nowMs = Date.now()): void {
    if (this.disposed || msg.senderType !== 'bot') return
    const senderId = msg.senderOpenId?.trim()
    if (!senderId) return
    const anchors = [msg.parentId?.trim(), msg.rootId?.trim()].filter(
      (v): v is string => Boolean(v),
    )
    for (const anchor of anchors) {
      this.recordClaim(anchor, [senderId], nowMs)
    }
  }

  private recordClaim(messageId: string, identifiers: readonly string[], nowMs: number): void {
    let record = this.claims.get(messageId)
    if (!record) {
      record = { identifiers: new Set<string>(), updatedAtMs: nowMs }
      this.claims.set(messageId, record)
    } else {
      record.updatedAtMs = nowMs
    }
    for (const id of identifiers) {
      record.identifiers.add(id)
    }
    this.prune(nowMs)

    const listeners = this.waiters.get(messageId)
    if (listeners && listeners.size > 0) {
      for (const wake of [...listeners]) {
        wake()
      }
    }
  }

  private hasClaimFrom(messageId: string, targets: ReadonlySet<string>, nowMs = Date.now()): boolean {
    const rec = this.claims.get(messageId)
    if (!rec) return false
    if (nowMs - rec.updatedAtMs > CLAIM_TTL_MS) {
      this.claims.delete(messageId)
      return false
    }
    for (const id of rec.identifiers) {
      if (targets.has(id)) return true
    }
    return false
  }

  async arbitrateCrossHostMultiMention(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly group: LarkGroupConfig
    readonly signal?: AbortSignal
    readonly waitMsOverride?: number
  }): Promise<MultiMentionArbitrationResult> {
    const { bot, transport, msg, group, signal } = input
    if (!group.collab?.enabled) return { action: 'proceed' }

    const selfOpenId = transport.state?.botOpenId?.trim() || msg.botOpenId?.trim()
    const election = resolveMultiMentionCoordinator({
      msg,
      collab: group.collab,
      ...(selfOpenId ? { selfBotOpenId: selfOpenId } : {}),
      selfBotName: bot.name,
    })
    if (!election) return { action: 'proceed' }

    if (election.isSelfCoordinator) {
      const others = election.mentionedPeers.filter((p) => p.openId !== election.coordinatorOpenId)
      return { action: 'lead', coMentionedPeers: others }
    }

    const peer = group.collab.peers.find((p) => p.openId === election.coordinatorOpenId)
    const coordIds = new Set<string>()
    coordIds.add(election.coordinatorOpenId)
    if (peer?.larkAppId?.trim()) coordIds.add(peer.larkAppId.trim())

    const coordName = peer?.name?.trim() || election.coordinatorName
    const yieldResult: MultiMentionArbitrationResult = {
      action: 'yield',
      mode: 'feishu',
      coordinatorOpenId: election.coordinatorOpenId,
      coordinatorName: coordName,
      reason: `检测到跨机主控伙伴「${coordName}」已认领，退让等待交棒`,
    }

    if (this.hasClaimFrom(msg.messageId, coordIds)) {
      return yieldResult
    }

    const rawSec = group.collab.multiMentionWaitSec ?? DEFAULT_COLLAB_MULTI_MENTION_WAIT_SEC
    const clampedSec = Math.min(
      MAX_COLLAB_MULTI_MENTION_WAIT_SEC,
      Math.max(MIN_COLLAB_MULTI_MENTION_WAIT_SEC, Math.floor(rawSec)),
    )
    const waitMs = input.waitMsOverride ?? clampedSec * 1_000
    if (waitMs <= 0 || signal?.aborted || this.disposed) {
      return { action: 'proceed' }
    }

    const claimed = await this.waitForClaim(msg.messageId, coordIds, transport, waitMs, signal)
    return claimed ? yieldResult : { action: 'proceed' }
  }

  private waitForClaim(
    messageId: string,
    coordIds: ReadonlySet<string>,
    transport: LarkBotTransport,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let settled = false
      let pollTimer: ReturnType<typeof setTimeout> | undefined
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined

      const finish = (claimed: boolean) => {
        if (settled) return
        settled = true
        if (pollTimer) clearTimeout(pollTimer)
        if (deadlineTimer) clearTimeout(deadlineTimer)
        const set = this.waiters.get(messageId)
        if (set) {
          set.delete(onWake)
          if (set.size === 0) this.waiters.delete(messageId)
        }
        signal?.removeEventListener('abort', onAbort)
        resolve(claimed)
      }

      const onWake = () => {
        if (this.disposed) {
          finish(false)
          return
        }
        if (this.hasClaimFrom(messageId, coordIds)) {
          finish(true)
        }
      }

      const onAbort = () => finish(false)

      let set = this.waiters.get(messageId)
      if (!set) {
        set = new Set()
        this.waiters.set(messageId, set)
      }
      set.add(onWake)
      signal?.addEventListener('abort', onAbort, { once: true })

      // Re-check immediately after registering listener to close any microtask race.
      if (this.hasClaimFrom(messageId, coordIds)) {
        finish(true)
        return
      }

      // Single lightweight fallback poll in case reaction WS events are delayed or unsubscribed.
      if (typeof transport.listMessageReactions === 'function') {
        const pollDelayMs = Math.max(20, Math.min(Math.floor(waitMs / 2), this.fallbackPollCapMs))
        pollTimer = setTimeout(() => {
          void transport
            .listMessageReactions(messageId)
            .then((items) => {
              if (settled) return
              const hit = items.some(
                (item) =>
                  item.operatorType === 'app' &&
                  Boolean(item.operatorId && coordIds.has(item.operatorId)),
              )
              if (hit) {
                const matchedIds = items
                  .filter((i) => i.operatorType === 'app' && i.operatorId)
                  .map((i) => i.operatorId!)
                this.recordClaim(messageId, matchedIds, Date.now())
                finish(true)
              }
            })
            .catch(() => {})
        }, pollDelayMs)
        pollTimer.unref?.()
      }

      deadlineTimer = setTimeout(() => finish(false), waitMs)
      deadlineTimer.unref?.()
    })
  }

  private prune(nowMs: number): void {
    if (this.claims.size <= MAX_CLAIM_ENTRIES) return
    for (const [k, v] of this.claims) {
      if (nowMs - v.updatedAtMs > CLAIM_TTL_MS) {
        this.claims.delete(k)
      }
    }
    while (this.claims.size > MAX_CLAIM_ENTRIES) {
      const oldest = this.claims.keys().next().value
      if (oldest === undefined) break
      this.claims.delete(oldest)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const set of this.waiters.values()) {
      for (const wake of [...set]) wake()
    }
    this.waiters.clear()
    this.claims.clear()
  }
}
