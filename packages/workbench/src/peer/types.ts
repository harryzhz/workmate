import type {
  CollabPeerRosterSnapshot,
  InboundLarkMessage,
  LarkBotConfig,
  LarkBotTransport,
  LarkGroupConfig,
  PeerArtifactRef,
  SendLarkReplyResult,
} from '@workmate/channel-lark'
import type { AgentDecision } from '../session-coordinator.js'

export interface PendingPeerHandoffFile {
  readonly fileName: string
  readonly dataBase64: string
}

export interface PendingPeerHandoff {
  readonly targetOpenId: string
  readonly targetName: string
  readonly targetLocalBotId?: string
  readonly targetAppId?: string
  readonly mode: 'local' | 'feishu'
  readonly summary: string
  readonly artifacts: readonly PeerArtifactRef[]
  readonly files: readonly PendingPeerHandoffFile[]
  readonly stagedAtMs: number
}

export interface PeerCollabOriginHuman {
  readonly openId?: string
  readonly name?: string
  readonly unionId?: string
  /** True when this origin human identity was delegated from an explicitly whitelisted schedule. */
  readonly delegatedFromSchedule?: boolean
}

export interface PeerCollabInboundSnapshot {
  /** A partial thread is not a valid lower hop count. Block only peer handoffs. */
  readonly historyIncomplete?: true
  readonly remotePriorHops?: number
  readonly originHuman?: PeerCollabOriginHuman
}

export interface PeerHandoffDispatchInput {
  /** Topic accounting only. Never changes the channel reply target. */
  readonly sourceIds?: readonly string[]
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly decision: Pick<AgentDecision, 'replyMode'>
  readonly pending: PendingPeerHandoff
  readonly traceId: string
  readonly sessionId: string
  readonly deliveredRouteKey: string
  readonly sentReply?: SendLarkReplyResult
  readonly replyText: string
  readonly hopIndex: number
  readonly originHuman?: PeerCollabOriginHuman
  /** When true (e.g. scheduled automation handoff), never fall back to thread history for human identity. */
  readonly suppressThreadHistoryOriginFallback?: boolean
}

export interface ScheduledPeerHandoffDispatchInput {
  readonly botId: string
  readonly chatId: string
  readonly deliveryMode: 'chat' | 'thread'
  readonly replyToMessageId?: string
  readonly sentReply?: SendLarkReplyResult
  readonly sessionId: string
  readonly replyText: string
  readonly pending: PendingPeerHandoff
  readonly originHuman?: PeerCollabOriginHuman
}

export interface SchedulePeerCollabBridge {
  resolvePromptCollabRoster?(input: {
    readonly botId: string
    readonly chatId: string
    readonly selfBotOpenId?: string
  }): CollabPeerRosterSnapshot | undefined
  dispatchScheduledHandoff?(input: ScheduledPeerHandoffDispatchInput): Promise<void>
}

export type MultiMentionArbitrationResult =
  | { readonly action: 'proceed' }
  | {
      readonly action: 'lead'
      readonly coMentionedPeers: readonly { readonly openId: string; readonly name: string }[]
    }
  | {
      readonly action: 'yield'
      readonly mode: 'local' | 'feishu'
      readonly coordinatorOpenId: string
      readonly coordinatorName: string
      readonly reason: string
    }

export interface PeerAskRequestInput {
  readonly sessionId?: string
  readonly externalSessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly to: string
  readonly question: string
  readonly context?: string
  readonly artifacts?: readonly unknown[]
  readonly timeoutMs?: number
  /** @deprecated `--deep` is rejected fail-closed with `peer_ask_deep_deprecated`; use `peer handoff` instead. */
  readonly deep?: boolean
  readonly signal?: AbortSignal
  readonly enforceCliScope?: boolean
}

export interface PeerAskResult {
  readonly mode: 'local'
  readonly fromBotId: string
  readonly toBotId: string
  readonly toBotName: string
  readonly chatId: string
  readonly depth: number
  readonly durationMs: number
  readonly answer: string
  readonly stoppedByHardToolCap?: boolean
  readonly softBrakeReason?: string
  readonly toolCalls?: number
}

export type PeerStopScope = 'all' | 'ask' | 'turn'

export interface ActivePeerAskSummary {
  readonly askId: string
  readonly fromBotId: string
  readonly toBotId: string
  readonly toBotName: string
  readonly toOpenId?: string
  readonly chatId: string
  readonly threadAnchor?: string
  readonly parentSessionId?: string
  readonly ephemeralSessionId?: string
  readonly depth: number
  readonly startedAtMs: number
  readonly elapsedMs: number
  readonly questionPreview: string
}

export interface PeerStopRequestInput {
  readonly sessionId?: string
  readonly externalSessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly to?: string
  readonly askId?: string
  readonly scope?: PeerStopScope
  readonly threadId?: string
  readonly rootId?: string
  readonly replyToMessageId?: string
  readonly senderOpenId?: string
  readonly senderUnionId?: string
  readonly enforceCliScope?: boolean
}

export interface PeerStopResult {
  readonly stopped: boolean
  readonly botId: string
  readonly chatId: string
  readonly scope: PeerStopScope
  readonly target: {
    readonly botId?: string
    readonly openId?: string
    readonly name: string
  }
  readonly cancelledAsks: number
  readonly cancelledAskIds: readonly string[]
  readonly cancelledTurns: number
  readonly message: string
}

export interface PeerCollabPipelineBridge {
  ensureLocalPeerOpenIds?(
    viewerBotId: string,
    chatId: string,
  ): Promise<Readonly<Record<string, string>>>
  resolveInboundCollabSnapshot(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
    signal?: AbortSignal,
  ): Promise<PeerCollabInboundSnapshot>
  dispatchStagedHandoff(input: PeerHandoffDispatchInput): Promise<void>
  arbitrateMultiMention?(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
    signal?: AbortSignal,
  ): Promise<MultiMentionArbitrationResult>
  observeInboundBotMessage?(msg: InboundLarkMessage): void
  cancelSessionLocalAsks?(sessionId: string): number
  cancelTargetBotLocalAsks?(input: {
    readonly chatId: string
    readonly targetBotId: string
    readonly targetOpenId?: string
    readonly threadAnchors?: readonly string[]
    readonly reason?: string
  }): number
  cancelThreadCollabCascade?(input: {
    readonly excludeBotId: string
    readonly chatId: string
    readonly threadId?: string
    readonly rootId?: string
    readonly replyToMessageId?: string
    readonly senderOpenId?: string
    readonly senderUnionId?: string
  }): Promise<number>
  stopSinglePeer?(input: PeerStopRequestInput): Promise<PeerStopResult>
  resolvePromptCollabRoster?(input: {
    readonly botId: string
    readonly chatId: string
    readonly selfBotOpenId?: string
  }): CollabPeerRosterSnapshot | undefined
}
