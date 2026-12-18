import type { ObservabilityWindow } from './observability.js'

export interface CollabPeerEntry {
  openId: string
  name: string
  larkAppId?: string
  localBotId?: string
  roleSummary: string
  allowHandoff: boolean
  allowAsk: boolean
}

export type EffectiveCollabSource = 'team' | 'auto_local' | 'manual' | 'disabled'

export interface GroupCollabConfig {
  enabled: boolean
  autoLocalPeers?: boolean
  excludedLocalBotIds?: string[]
  coordinatorOpenId?: string
  maxHops: number
  multiMentionWaitSec: number
  peers: CollabPeerEntry[]
}

export interface GroupCollabCandidate {
  openId: string
  name: string
  larkAppId?: string
  avatarUrl?: string
  isLocal: boolean
  localBotId?: string
  connected?: boolean
  defaultRoleSummary?: string
  autoEligible?: boolean
}


export type PeerCollabEventKind = 'handoff' | 'ask' | 'backoff' | 'cancel' | 'blocked'
export type PeerCollabEventMode = 'local' | 'feishu'
export type PeerCollabEventStatus = 'ok' | 'silenced' | 'timeout' | 'error' | 'cancelled'

export interface PeerCollabEventView {
  id: string
  traceId?: string
  kind: PeerCollabEventKind
  mode: PeerCollabEventMode
  chatId: string
  chatName?: string
  threadAnchor?: string
  threadId?: string
  fromBotId: string
  fromBotName?: string
  fromOpenId?: string
  fromSessionId?: string
  toBotId?: string
  toBotName?: string
  toOpenId?: string
  toSessionId?: string
  triggerMessageId?: string
  hopCount?: number
  maxHops?: number
  status: PeerCollabEventStatus
  summary: string
  artifacts?: {
    kind: 'doc' | 'pr' | 'branch' | 'file' | 'url' | 'issue' | 'context_file'
    value: string
    label?: string
  }[]
  durationMs?: number
  createdAtMs: number
}

export interface PeerCollabObservabilityTotals {
  total: number
  handoff: number
  ask: number
  backoff: number
  cancel: number
  blocked: number
  local: number
  feishu: number
  ok: number
  silenced: number
  timeout?: number
  error: number
  cancelled: number
  avgAskDurationMs: number | null
}

export interface PeerCollabRouteSummary {
  fromBotId: string
  fromBotName?: string
  fromOpenId?: string
  toBotId?: string
  toBotName?: string
  toOpenId?: string
  total: number
  handoff: number
  ask: number
  timeout: number
  error: number
  avgAskDurationMs: number | null
}

export interface PeerCollabObservabilityPayload {
  window: ObservabilityWindow
  sinceMs: number
  generatedAtMs: number
  enabledGroupCount: number
  totals: PeerCollabObservabilityTotals
  routes?: PeerCollabRouteSummary[]
  recent: PeerCollabEventView[]
}

export type CollabTeamCategory = 'engineering' | 'operations' | 'research'

export interface CollabTeamRoleTemplate {
  key: string
  nameSuffix: string
  roleName: string
  roleSummary: string
  description: string
  systemPrompt: string
  matchKeywords: string[]
  isCoordinator?: boolean
}

export interface CollabTeamTemplate {
  id: string
  name: string
  summary: string
  category: CollabTeamCategory
  defaultMaxHops: number
  defaultMultiMentionWaitSec: number
  roles: CollabTeamRoleTemplate[]
}

export type CollabTeamMemberMode = 'auto_create' | 'existing'

export interface CreateCollabTeamMemberInput {
  roleKey: string
  mode: CollabTeamMemberMode
  existingBotId?: string
  name: string
  description?: string
  roleName?: string
  roleSummary: string
  systemPrompt?: string
  isCoordinator?: boolean
  applyRoleToExisting?: boolean
  agentPreset?: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
}

export interface CreateCollabTeamInput {
  templateId?: string
  teamName: string
  defaultWorkingDir?: string
  workspaceName?: string
  agentPreset?: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
  maxHops?: number
  multiMentionWaitSec?: number
  bindChatId?: string
  members: CreateCollabTeamMemberInput[]
}

export type CollabTeamMemberJobStatus = 'pending' | 'creating' | 'ready' | 'failed'

export interface CollabTeamMemberJobView {
  roleKey: string
  mode: CollabTeamMemberMode
  name: string
  roleName: string
  roleSummary: string
  isCoordinator: boolean
  status: CollabTeamMemberJobStatus
  stepMessage: string
  botId?: string
  larkAppId?: string
  qrJobId?: string
  error?: string
}

export interface CollabTeamJobView {
  jobId: string
  templateId?: string
  teamId?: string
  teamName: string
  status: 'running' | 'succeeded' | 'partial_failed' | 'failed'
  stepMessage: string
  bindChatId?: string
  collabConfigured: boolean
  syncedBotIds: string[]
  members: CollabTeamMemberJobView[]
  createdAtMs: number
  updatedAtMs: number
  error?: string
}
