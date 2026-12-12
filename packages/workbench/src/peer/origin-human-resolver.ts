import {
  findLastHumanSenderInHistory,
  type LarkBotTransport,
} from '@workmate/channel-lark'
import { withTimeout } from './helpers.js'
import type { PeerCollabOriginHuman } from './types.js'

const THREAD_HISTORY_LOOKUP_TIMEOUT_MS = 1_500
const THREAD_HISTORY_LOOKUP_LIMIT = 50

export interface OriginHumanSenderProfileStore {
  readonly getSenderProfile?: (
    botId: string,
    openId: string,
  ) => { readonly unionId?: string; readonly name?: string } | undefined
  readonly findHumanSenderByUnionId?: (
    botId: string,
    unionId: string,
  ) => { readonly openId: string; readonly name?: string } | undefined
}

export interface OriginHumanTransportProvider {
  readonly getTransport: (
    botId: string,
  ) => Pick<LarkBotTransport, 'listMessages'> | undefined
}

export interface ResolveOriginHumanInput {
  readonly sourceBotId: string
  readonly targetBotId: string
  readonly chatId: string
  readonly threadRef?: string
  readonly sourceHumanOpenId?: string
  readonly sourceHumanUnionId?: string
  readonly sourceHumanName?: string
  readonly delegatedFromSchedule?: boolean
  readonly skipThreadHistoryFallback?: boolean
}

/**
 * Resolves human initiator identity across Feishu bot app boundaries via tenant-global
 * `union_id` using repository methods (zero raw SQL in `peer/`).
 *
 * Security invariant: never leaks a source bot's app-scoped `open_id` into a different
 * bot's app scope when `union_id` mapping is unavailable.
 */
export class OriginHumanResolver {
  constructor(
    private readonly store: OriginHumanSenderProfileStore,
    private readonly connections?: OriginHumanTransportProvider,
  ) {}

  /**
   * Maps a human sender's `open_id` from `sourceBotId`'s Feishu app scope into
   * `targetBotId`'s app scope via tenant-global `union_id`.
   * Returns `undefined` when cross-app mapping cannot be established.
   */
  resolveTargetBotSenderOpenId(
    sourceBotId: string,
    targetBotId: string,
    senderOpenId?: string,
    senderUnionId?: string,
  ): string | undefined {
    const cleanSourceOpenId = senderOpenId?.trim() || ''
    if (sourceBotId === targetBotId) {
      return cleanSourceOpenId || undefined
    }
    let unionId = senderUnionId?.trim() || ''
    if (!unionId && cleanSourceOpenId) {
      try {
        const profile = this.store.getSenderProfile?.(sourceBotId, cleanSourceOpenId)
        if (profile?.unionId?.trim()) {
          unionId = profile.unionId.trim()
        }
      } catch {
        // Ignore lookup failure; fail-safe to undefined below.
      }
    }
    if (!unionId) return undefined
    try {
      const mapped = this.store.findHumanSenderByUnionId?.(targetBotId, unionId)
      return mapped?.openId?.trim() || undefined
    } catch {
      return undefined
    }
  }

  /**
   * Resolves a human initiator's `open_id` in `targetBotId`'s own Feishu app scope
   * (for approval/ask-user cards) while preserving tenant-global `union_id` (for
   * cross-bot member identity sandbox propagation even when `targetBotId` has never
   * previously observed this member's app-scoped `open_id`).
   */
  async resolveOriginHumanForTargetBot(
    input: ResolveOriginHumanInput,
  ): Promise<PeerCollabOriginHuman | undefined> {
    let unionId = input.sourceHumanUnionId?.trim() || ''
    let resolvedName = input.sourceHumanName?.trim() || ''
    const cleanSourceOpenId = input.sourceHumanOpenId?.trim() || ''

    // 1. If we lack union_id (or display name), look up source bot's sender profile.
    if ((!unionId || !resolvedName) && cleanSourceOpenId) {
      try {
        const profile = this.store.getSenderProfile?.(input.sourceBotId, cleanSourceOpenId)
        if (!unionId && profile?.unionId?.trim()) unionId = profile.unionId.trim()
        if (!resolvedName && profile?.name?.trim()) resolvedName = profile.name.trim()
      } catch {
        // Ignore lookup errors and fall back to thread history below.
      }
    }

    const scheduleFlag =
      input.delegatedFromSchedule === true ? ({ delegatedFromSchedule: true } as const) : {}

    // Same bot app scope: source open_id is already valid directly.
    if (input.sourceBotId === input.targetBotId && cleanSourceOpenId) {
      return {
        openId: cleanSourceOpenId,
        ...(resolvedName ? { name: resolvedName } : {}),
        ...(unionId ? { unionId } : {}),
        ...scheduleFlag,
      }
    }

    // 2. Map tenant-global union_id -> target bot's app-scoped open_id.
    if (unionId) {
      try {
        const mapped = this.store.findHumanSenderByUnionId?.(input.targetBotId, unionId)
        if (mapped?.openId?.trim()) {
          const name = mapped.name?.trim() || resolvedName
          return {
            openId: mapped.openId.trim(),
            ...(name ? { name } : {}),
            unionId,
            ...scheduleFlag,
          }
        }
      } catch {
        // Fallback below.
      }
    }

    // 3. Fallback: inspect the target bot's own thread history.
    // Skip for schedule-delegated or automation-originated dispatches so an unrelated human
    // who spoke earlier in the thread cannot leak their identity into an automated turn.
    if (
      !input.delegatedFromSchedule &&
      !input.skipThreadHistoryFallback &&
      input.threadRef &&
      this.connections
    ) {
      const targetTransport = this.connections.getTransport(input.targetBotId)
      if (targetTransport && typeof targetTransport.listMessages === 'function') {
        const history = await withTimeout(
          targetTransport
            .listMessages({
              chatId: input.chatId,
              threadId: input.threadRef,
              limit: THREAD_HISTORY_LOOKUP_LIMIT,
            })
            .catch(() => undefined),
          THREAD_HISTORY_LOOKUP_TIMEOUT_MS,
        )
        if (history && history.length > 0) {
          const found = findLastHumanSenderInHistory(history)
          if (found) {
            const name = found.name || resolvedName
            return {
              openId: found.openId,
              ...(name ? { name } : {}),
              ...(unionId ? { unionId } : {}),
            }
          }
        }
      }
    }

    // 4. Even if targetBot has never seen this member's app-scoped open_id, preserve
    // tenant-global union_id so member identity sandbox resolution still succeeds.
    if (unionId) {
      return {
        unionId,
        ...(resolvedName ? { name: resolvedName } : {}),
        ...scheduleFlag,
      }
    }

    return undefined
  }
}
