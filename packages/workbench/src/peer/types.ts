import type {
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
  readonly openId: string
  readonly name?: string
  readonly unionId?: string
}

export interface PeerCollabInboundSnapshot {
  readonly remotePriorHops?: number
  readonly originHuman?: PeerCollabOriginHuman
}

export interface PeerHandoffDispatchInput {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly decision: AgentDecision
  readonly pending: PendingPeerHandoff
  readonly traceId: string
  readonly sessionId: string
  readonly deliveredRouteKey: string
  readonly sentReply?: SendLarkReplyResult
  readonly replyText: string
  readonly hopIndex: number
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
}

export interface PeerCollabPipelineBridge {
  resolveInboundCollabSnapshot(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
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
  cancelThreadCollabCascade?(input: {
    readonly excludeBotId: string
    readonly chatId: string
    readonly threadId?: string
    readonly rootId?: string
    readonly senderOpenId?: string
  }): Promise<number>
}
