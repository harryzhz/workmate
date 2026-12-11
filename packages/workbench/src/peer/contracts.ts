import type {
  InboundLarkMessage,
  LarkBotConfig,
  LarkGroupConfig,
} from '@workmate/channel-lark'
import type {
  ActivePeerAskSummary,
  MultiMentionArbitrationResult,
  PeerHandoffDispatchInput,
} from './types.js'

export interface ResolvedCollabPeer {
  readonly openId: string
  readonly name: string
  readonly larkAppId?: string
  readonly roleSummary: string
  readonly allowHandoff: boolean
  readonly allowAsk: boolean
  readonly isLocal: boolean
  readonly localBotId?: string
  readonly connected: boolean
  readonly mode: 'local' | 'feishu'
}

export interface ListGroupPeersInput {
  readonly sessionId?: string
  readonly externalSessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly enforceCliScope?: boolean
}

export interface ListGroupPeersResult {
  readonly botId: string
  readonly chatId: string
  readonly enabled: boolean
  readonly maxHops: number
  readonly coordinatorOpenId?: string
  readonly multiMentionWaitSec: number
  readonly peers: readonly ResolvedCollabPeer[]
}

export interface ListActiveAsksFilter {
  readonly chatId?: string
  readonly threadAnchor?: string
  readonly threadAnchors?: ReadonlySet<string> | readonly (string | undefined)[]
  readonly parentSessionId?: string
  readonly targetBotId?: string
  readonly nowMs?: number
}

export interface CancelTargetPeerAsksFilter {
  readonly chatId: string
  readonly askId?: string
  readonly targetBotId?: string
  readonly targetOpenId?: string
  readonly parentSessionId?: string
  readonly threadAnchor?: string
  readonly threadAnchors?: ReadonlySet<string> | readonly (string | undefined)[]
  readonly reason?: string
}

export interface CancelTargetPeerAsksResult {
  readonly cancelledCount: number
  readonly cancelledAskIds: readonly string[]
  readonly matchedTargets: readonly {
    readonly botId: string
    readonly botName: string
    readonly openId?: string
  }[]
}

/**
 * Unidirectional port consumed by `PeerCollabService` to invoke same-host bus operations
 * without importing `LocalPeerBus` directly (eliminates collab-service <-> local-bus cycle).
 */
export interface LocalPeerBusPort {
  dispatchLocalHandoff(
    input: PeerHandoffDispatchInput,
  ): Promise<{ readonly delivered: boolean; readonly messageId?: string; readonly eventRecorded?: boolean }>
  arbitrateSameHostMultiMention(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
  ): MultiMentionArbitrationResult
  cancelSessionAsks(sessionId: string): number
  cancelThreadAsks(
    chatId: string,
    threadAnchor?: string | ReadonlySet<string> | readonly (string | undefined)[],
  ): number
  listActiveAsks(filter?: ListActiveAsksFilter): ActivePeerAskSummary[]
  cancelTargetPeerAsks(filter: CancelTargetPeerAsksFilter): CancelTargetPeerAsksResult
}

/**
 * Unidirectional port consumed by `LocalPeerBus` to query group peer allowlists
 * without importing `PeerCollabService` directly.
 */
export interface PeerCollabServicePort {
  listGroupPeers(input: ListGroupPeersInput): ListGroupPeersResult
}
