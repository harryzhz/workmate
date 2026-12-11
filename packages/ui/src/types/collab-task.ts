import type { PeerCollabEventView } from './peer-collab.js'

export type CollabTaskStatus = 'running' | 'active' | 'archived'
export type CollabTaskRoleKind = 'member' | 'peer_ask' | 'schedule'
export type CollabTaskSessionScope = 'thread' | 'per_message' | 'chat'

export interface CollabTaskParticipantSummary {
  botId: string
  botName: string
  avatarUrl?: string
  roleName?: string
  roleKind: CollabTaskRoleKind
  sessionScope: CollabTaskSessionScope
  sessionId: string
  parentSessionId?: string
  triggerMessageId?: string
  title?: string
  agentPreset: string
  model?: string
  originSenderName?: string
  firstTurnAtMs: number
  lastActivityMs: number
  archivedAtMs?: number
  live: boolean
  totalTokens: number
  toolCalls: number
  execDurationMs: number
  sessionUrl?: string
}

export interface CollabTaskSummary {
  taskKey: string
  chatId: string
  taskAnchor: string
  threadId?: string
  chatName: string
  teamId?: string
  teamName?: string
  title: string
  status: CollabTaskStatus
  runningBotNames: string[]
  firstTurnAtMs: number
  lastActivityMs: number
  execDurationMs: number
  wallSpanMs: number
  handoffCount: number
  askCount: number
  totalTokens: number
  toolCalls: number
  hasError: boolean
  participants: CollabTaskParticipantSummary[]
}

export interface CollabTaskEventItem extends PeerCollabEventView {
  fromAvatarUrl?: string
  toAvatarUrl?: string
}

export interface CollabTaskActiveAsk {
  askId: string
  fromBotId: string
  toBotId: string
  toBotName: string
  toOpenId?: string
  chatId: string
  threadAnchor?: string
  parentSessionId?: string
  ephemeralSessionId?: string
  depth: number
  startedAtMs: number
  elapsedMs: number
  questionPreview: string
}

export interface CollabTaskDetail extends CollabTaskSummary {
  collabEvents: CollabTaskEventItem[]
  activeAsks: CollabTaskActiveAsk[]
}

export interface CollabTaskListPayload {
  tasks: CollabTaskSummary[]
  total: number
}
