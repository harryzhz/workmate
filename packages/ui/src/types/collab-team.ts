import type { GroupReplyMode, GroupSessionMode } from './core.js'
import type { CollabPeerEntry } from './peer-collab.js'

export type CollabTeamRoleInheritanceMode = 'append' | 'override'
export type CollabTeamMemberGroupRoleMode = 'inherit' | 'append' | 'override'
export type CollabTeamReplyModeOverride = 'inherit' | GroupReplyMode
export type CollabTeamSessionModeOverride = 'inherit' | GroupSessionMode

export type ConfigValueSource = 'bot' | 'team' | 'team_group' | 'bot_group'

export type UnmanagedTeamReason =
  | 'no_binding'
  | 'binding_disabled'
  | 'team_insufficient_members'
  | 'not_team_member'
  | 'member_disabled_in_group'

export interface CollabTeamRuntimeOverride {
  agentPreset?: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
}

export interface CollabTeamMember {
  memberId: string
  botId: string
  roleName: string
  roleSummary: string
  roleInheritanceMode: CollabTeamRoleInheritanceMode
  rolePrompt: string
  runtimeOverride?: CollabTeamRuntimeOverride | null
  allowHandoff: boolean
  allowAsk: boolean
}

export interface CollabTeamConfig {
  id: string
  name: string
  description: string
  defaultWorkingDir: string
  defaultWorkspaceName: string
  sharedPrompt: string
  coordinatorMemberId: string
  maxHops: number
  multiMentionWaitSec: number
  members: CollabTeamMember[]
  createdAtMs: number
  updatedAtMs: number
}

export interface CollabTeamMemberGroupOverride {
  enabled: boolean
  roleName?: string
  roleMode: CollabTeamMemberGroupRoleMode
  rolePrompt: string
  runtimeOverride?: CollabTeamRuntimeOverride | null
}

export interface CollabTeamGroupBinding {
  chatId: string
  teamId: string
  enabled: boolean
  workingDir: string
  workspaceName: string
  sharedPrompt: string
  coordinatorMemberId: string
  maxHops?: number
  multiMentionWaitSec?: number
  replyModeOverride: CollabTeamReplyModeOverride
  sessionModeOverride: CollabTeamSessionModeOverride
  memberOverrides: Record<string, CollabTeamMemberGroupOverride>
  externalPeers: CollabPeerEntry[]
  resolvedPeerOpenIds: Record<string, Record<string, string>>
  createdAtMs: number
  updatedAtMs: number
}

export interface EffectiveRoleLayer {
  src: 'bot' | 'team' | 'group' | 'bot_group'
  label: string
  text: string
}

export interface EffectiveAgentRuntimeView {
  agentPreset: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
  source: 'bot' | 'group'
}

export interface EffectiveGroupInspection {
  managed: boolean
  unmanagedReason?: UnmanagedTeamReason
  teamId?: string
  teamName?: string
  memberId?: string
  roleName: string
  isCoordinator: boolean
  inChat: boolean
  workingDir: string
  workspaceName: string
  workingDirSource: ConfigValueSource
  runtimeSource: ConfigValueSource
  effectiveRuntime: EffectiveAgentRuntimeView
  tierRoutingSuppressed: boolean
  replyMode: GroupReplyMode
  replyModeSource: ConfigValueSource
  sessionMode: GroupSessionMode
  sessionModeSource: ConfigValueSource
  maxHops: number
  multiMentionWaitSec: number
  collabEnabled: boolean
  activePeerBotIds: string[]
  missingPeerBotIds: string[]
  disabledPeerBotIds: string[]
  roleOverriddenByBotGroup: boolean
  layers: EffectiveRoleLayer[]
  warnings: string[]
}

export interface CollabTeamPreviewResult {
  memberId: string
  botId: string
  botName: string
  chatId: string
  chatName: string
  inspection: EffectiveGroupInspection
}

export interface GroupTeamMeta {
  teamId: string
  teamName: string
  bindingEnabled: boolean
  managed: boolean
  unmanagedReason?: UnmanagedTeamReason
  memberId?: string
  roleName?: string
  isCoordinator: boolean
  workingDirSource: ConfigValueSource
  runtimeSource: ConfigValueSource
  tierRoutingSuppressed: boolean
  roleOverriddenByBotGroup: boolean
  maxHops: number
  activePeerCount: number
  missingMemberCount: number
}

export interface UpsertCollabTeamMemberPayload {
  memberId?: string
  botId: string
  roleName?: string
  roleSummary?: string
  roleInheritanceMode?: CollabTeamRoleInheritanceMode
  rolePrompt?: string
  runtimeOverride?: CollabTeamRuntimeOverride | null
  allowHandoff?: boolean
  allowAsk?: boolean
}

export interface UpsertCollabTeamPayload {
  id?: string
  name: string
  description?: string
  defaultWorkingDir?: string
  defaultWorkspaceName?: string
  sharedPrompt?: string
  coordinatorMemberId?: string
  maxHops?: number
  multiMentionWaitSec?: number
  members: UpsertCollabTeamMemberPayload[]
}

export interface UpsertCollabTeamBindingPayload {
  enabled?: boolean
  workingDir?: string
  workspaceName?: string
  sharedPrompt?: string
  coordinatorMemberId?: string
  maxHops?: number | null
  multiMentionWaitSec?: number | null
  replyModeOverride?: CollabTeamReplyModeOverride
  sessionModeOverride?: CollabTeamSessionModeOverride
  memberOverrides?: Record<string, Partial<CollabTeamMemberGroupOverride>>
  externalPeers?: CollabPeerEntry[]
  forceReplace?: boolean
}
