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

export interface PeerCollabPipelineBridge {
  resolveInboundCollabSnapshot(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
  ): Promise<PeerCollabInboundSnapshot>
  dispatchStagedHandoff(input: PeerHandoffDispatchInput): Promise<void>
}
