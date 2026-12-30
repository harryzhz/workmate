/** Core wire DTOs served by `/api/workmate/*`. Mirrors host payloads without importing them. */
import type { GroupTeamMeta } from './collab-team.js'
import type { BotDreamingConfig, BotProactiveConfig, DreamRunState } from './memory-and-dreaming.js'
import type { EffectiveCollabSource, GroupCollabConfig } from './peer-collab.js'

export type GroupReplyMode = 'new-topic' | 'reply' | 'chat'
export type GroupSessionMode = 'thread' | 'per_message' | 'chat'
export type MentionTriggerMode = 'mention_and_active_thread' | 'mention_only'
export type Inheritable<T extends string> = 'inherit' | T

export interface RoleDefinition {
  enabled: boolean
  name: string
  systemPrompt: string
  presetKey?: string
}

export interface SubstituteTarget {
  openId: string
  name: string
  email?: string
  avatarUrl?: string
  note?: string
}

export type SubstituteFilterMode = 'all_except_excluded' | 'include_only'

export interface SubstituteMode {
  enabled: boolean
  targets: SubstituteTarget[]
  disclosure: 'none' | 'subtle' | 'explicit'
  activeThreadFollowup: boolean
  chatFilterMode: SubstituteFilterMode
  chatIds: string[]
  senderTypes: ListenerSenderType[]
  senderFilterMode: SubstituteFilterMode
  senderOpenIds: string[]
  senderProfiles?: SubstituteTarget[]
  includeKeywords: string[]
  excludeKeywords: string[]
}

export type ReminderCreationMode = 'silent' | 'notify' | 'confirm'
export type RouterScopeMode = 'passive_only' | 'active_thread_only' | 'all_group'
export type GroupRouterMode = 'inherit' | 'override' | 'off'
export type RouterBypassMsgType = 'interactive' | 'text' | 'post' | 'image'
export type TaskDifficultyTier = 'lite' | 'standard' | 'heavy'
export type TierRoutingBypassTier = 'default' | TaskDifficultyTier

export interface TierRoutingTarget {
  id: string
  agentPreset: string
  runtimeProfileId: string
  model: string
  reasoningEffort: string
  weight: number
  enabled: boolean
}

export interface TierRoutingTierConfig {
  prompt: string
  targets: TierRoutingTarget[]
}

export interface TierRoutingConfig {
  enabled: boolean
  presetKey: string
  bypassTier: TierRoutingBypassTier
  tiers: {
    lite: TierRoutingTierConfig
    standard: TierRoutingTierConfig
    heavy: TierRoutingTierConfig
  }
}

export interface RouterBypassConfig {
  senderTypes: ListenerSenderType[]
  msgTypes: RouterBypassMsgType[]
  keywords: string[]
}


export type TriageAction = 'silent' | 'quick_reply' | 'handoff'

export interface TriagePromptVariable {
  key: string
  token: string
  label: string
  desc: string
}

export interface TriageToolSchema {
  name: string
  description: string
  parameters: Record<string, unknown>
}

export interface TriageDefaultsPayload {
  defaultSystemPrompt: string
  variables: TriagePromptVariable[]
  toolName: string
  toolSchema?: TriageToolSchema
}

export interface BotRouterConfig {
  enabled: boolean
  provider: string
  model: string
  scope: RouterScopeMode
  bypass?: RouterBypassConfig
  timeoutMs: number
  maxTriageImages?: number
  systemPrompt: string
  recentMessageCount: number
  contextTtlMinutes: number
  includeLastReply: boolean
  coalesceQueuedMessages: boolean
  tierRouting?: TierRoutingConfig
}

export interface GroupRouterConfig {
  mode: GroupRouterMode
  provider: string
  model: string
  scope: RouterScopeMode
  bypass?: RouterBypassConfig
  timeoutMs: number
  maxTriageImages?: number
  systemPrompt: string
  recentMessageCount: number
  contextTtlMinutes: number
  includeLastReply: boolean
  coalesceQueuedMessages: boolean
  tierRouting?: TierRoutingConfig
}

export interface BotExperimentalConfig {
  apps: boolean
  appsPreview?: boolean
  dreaming: BotDreamingConfig
  proactive: BotProactiveConfig
}


export interface DirectoryCrumb {
  name: string
  path: string
  hidden: boolean
}

export interface DirectoryBrowseResult {
  path: string
  home: string
  crumbs: DirectoryCrumb[]
  entries: DirectoryCrumb[]
  truncated: boolean
}

export type CardCallbackReadiness = 'ready' | 'missing' | 'unknown'

export interface CardCallbackStatus {
  status: CardCallbackReadiness
  callbackType?: 'websocket' | 'webhook' | 'none'
  subscribedCallbacks?: string[]
  hasCustomWebhookUrl?: boolean
  createSource?: string
  checkedAtMs: number
  autoSyncAttempted?: boolean
  autoSyncError?: string
  consoleUrl: string
}

export interface BotStatusView {
  botId: string
  botOpenId?: string
  avatarUrl?: string
  connected: boolean
  enabled: boolean
  lastEventAtMs?: number
  lastError?: string
  cardCallback?: CardCallbackStatus
  activeBindings: number
}

/** Editable bot fields; the secret is write-only and never returned by the host. */
export interface BotConfig {
  id: string
  name: string
  enabled: boolean
  larkAppId: string
  larkAppSecret?: string
  avatarUrl: string
  description: string
  agentPreset: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
  defaultWorkingDir: string
  workspaceName: string
  groupReplyMode: GroupReplyMode
  groupSessionMode: GroupSessionMode
  mentionTriggerMode: MentionTriggerMode
  autoSteerRunningTurn?: boolean
  groupAccessMode: 'configured_only' | 'all_joined'
  autoEnableNewGroup?: boolean
  newGroupGreetingEnabled?: boolean
  newGroupGreetingMessage?: string
  p2pEnabled: boolean
  p2pSessionMode: 'chat' | 'per_message'
  allowedUsers: string[]
  allowedUserProfiles?: SubstituteTarget[]
  adminUsers: string[]
  adminUserProfiles?: SubstituteTarget[]
  adminUsersInitialized?: boolean
  adminCliControlEnabled?: boolean
  sendIntermediateMessages: boolean
  cotEnabled?: boolean
  cotToolResultEnabled?: boolean
  useInteractiveCard: boolean
  dshSessionLinkInCard: boolean
  sessionLinkGuestReadOnly: boolean
  replyFooterEnabled: boolean
  replyFooterModel: boolean
  replyFooterSignature: boolean
  replyFooterTopicTitle?: boolean
  topicStatusReaction?: boolean
  topicBoardEnabled?: boolean
  topicChatTabEnabled?: boolean
  signature: string
  receivedReactionEmoji: string
  idleCloseMinutes: number
  role: RoleDefinition
  substituteMode: SubstituteMode
  router: BotRouterConfig
  experimental: BotExperimentalConfig
}

export interface BotRecord extends BotConfig {
  hasSecret: boolean
  effectiveWorkspaceName: string
  configuredGroupCount: number
  activeMemoryCount?: number
  status?: BotStatusView
  dreamState?: DreamRunState
}

export interface GroupRoleConfig {
  mode: 'inherit' | 'append' | 'override'
  name: string
  systemPrompt: string
  presetKey?: string
}

export type ListenerMsgType = 'text' | 'post' | 'interactive' | 'image' | 'merge_forward'
export type ListenerMentionFilter = 'all' | 'exclude_peer' | 'exclude_all'
export type ListenerSenderType = 'user' | 'bot'

export interface ListenerTemplate {
  key: string
  label: string
  name: string
  scope: 'top_level' | 'all'
  replyMode: GroupReplyMode
  sessionMode: GroupSessionMode
  autoCloseAfterCompletion: boolean
  msgTypes: ListenerMsgType[]
  senderTypes: ListenerSenderType[]
  prompt: string
}

export type PromptGenerationKind = 'role' | 'listener'
export type RoleGenerationMode = 'bot' | 'append' | 'override'

export type PromptGenerationTarget =
  | { kind: 'auto' }
  | { kind: 'model'; provider?: string; model?: string }
  | {
      kind: 'runtime'
      agentPreset: string
      runtimeProfileId?: string
      model?: string
      reasoningEffort?: string
    }

export interface GeneratedRoleDraft {
  name: string
  systemPrompt: string
}

export interface GeneratedListenerDraft {
  name: string
  prompt: string
  scope?: 'top_level' | 'all'
  mentionFilter?: ListenerMentionFilter
  replyMode?: GroupReplyMode
  sessionMode?: GroupSessionMode
  autoCloseAfterCompletion?: boolean
  msgTypes?: ListenerMsgType[]
  senderTypes?: ListenerSenderType[]
  includeKeywords?: string[]
  excludeKeywords?: string[]
}

export interface GeneratedPromptEngineInfo {
  kind: 'model' | 'runtime'
  label: string
  provider?: string
  model?: string
  agentPreset?: string
  runtimeProfileId?: string
}

export interface GeneratePromptRequest {
  kind: PromptGenerationKind
  description: string
  target?: PromptGenerationTarget
  botId?: string
  chatId?: string
  context?: {
    botName?: string
    botDescription?: string
    chatName?: string
    roleMode?: RoleGenerationMode
    baseRoleName?: string
    baseRolePrompt?: string
    currentName?: string
    currentPrompt?: string
  }
}

export type GeneratePromptResponse =
  | {
      kind: 'role'
      role: GeneratedRoleDraft
      engine: GeneratedPromptEngineInfo
      durationMs: number
    }
  | {
      kind: 'listener'
      listener: GeneratedListenerDraft
      engine: GeneratedPromptEngineInfo
      durationMs: number
    }

export interface GroupListenerRule {
  enabled: boolean
  templateKey: string
  name: string
  prompt: string
  replyMode: GroupReplyMode
  sessionMode: GroupSessionMode
  allowSilentEmptyReply: boolean
  autoCloseAfterCompletion: boolean
  scope: 'top_level' | 'all'
  mentionFilter?: ListenerMentionFilter
  msgTypes: ListenerMsgType[]
  senderTypes: ListenerSenderType[]
  senderFilterMode: 'all_except_excluded' | 'include_only'
  senderOpenIds: string[]
  memberOverrides: Record<string, boolean>
  includeKeywords: string[]
  excludeKeywords: string[]
  debounceSeconds?: number
}


export interface GroupConfig {
  key: string
  botId: string
  chatId: string
  chatName: string
  description: string
  enabled: boolean
  workingDir: string
  workspaceName: string
  runtimeMode: 'inherit' | 'override'
  agentPreset: string
  runtimeProfileId?: string
  model: string
  reasoningEffort: string
  replyMode: Inheritable<GroupReplyMode>
  sessionMode: Inheritable<GroupSessionMode>
  mentionTriggerMode: Inheritable<MentionTriggerMode>
  autoSteerRunningTurn?: Inheritable<'on' | 'off'>
  idleCloseMinutes?: number | null
  receivedReactionEmoji: string
  intermediateMessages: Inheritable<'on' | 'off'>
  cotEnabled?: Inheritable<'on' | 'off'>
  cotToolResultEnabled?: Inheritable<'on' | 'off'>
  replyFormat: Inheritable<'card' | 'text'>
  dshSessionLinkInCard: Inheritable<'on' | 'off'>
  sessionLinkGuestReadOnly: Inheritable<'on' | 'off'>
  replyFooterModel: Inheritable<'on' | 'off'>
  replyFooterTopicTitle?: Inheritable<'on' | 'off'>
  topicStatusReaction?: Inheritable<'on' | 'off'>
  topicBoardEnabled?: Inheritable<'on' | 'off'>
  topicChatTabEnabled?: Inheritable<'on' | 'off'>
  appsEnabled?: Inheritable<'on' | 'off'>
  appsPreviewEnabled?: Inheritable<'on' | 'off'>
  signatureMode: 'inherit' | 'custom' | 'off'
  signature: string
  router?: GroupRouterConfig
  role: GroupRoleConfig
  listener: GroupListenerRule
  collab?: GroupCollabConfig
}

export interface GroupView {
  key: string
  botId: string
  botName: string
  chatId: string
  chatName: string
  description: string
  avatar?: string
  configured: boolean
  inChat: boolean
  effectiveWorkspaceName: string
  effectiveWorkingDir: string
  runtimeSource: 'bot' | 'group'
  effectiveAgentPreset: string
  effectiveRuntimeProfileId?: string
  effectiveModel?: string
  effectiveReasoningEffort?: string
  activeSessionCount: number
  inboundTotal: number
  effectiveCollabEnabled?: boolean
  collabSource?: EffectiveCollabSource
  effectiveCollabPeerCount?: number
  config: GroupConfig
  teamMeta?: GroupTeamMeta
}

export interface ChatMemberItem {
  openId: string
  name: string
  memberType: 'user' | 'bot'
  avatarUrl?: string
  email?: string
}

export interface UserSearchHit {
  openId: string
  name: string
  enName?: string
  email?: string
  avatarUrl?: string
}

export interface OpenPlatformIdentity {
  userId: string
  userName: string
  email?: string
  tenantId: string
  tenantName: string
}

export interface OpenPlatformStatus {
  authenticated: boolean
  source?: 'local_cache' | 'cli_cache'
  identity?: OpenPlatformIdentity
  message?: string
}

export interface OpenPlatformAppItem {
  appId: string
  name: string
  description: string
  avatarUrl?: string
  hasBotAbility: boolean
  abilities: string[]
  appStatus: number
  version?: string
  role?: number
  updateTime?: number
  alreadyConnected: boolean
  connectedBotId?: string
  connectedBotName?: string
}

export interface OpenPlatformAppsPayload {
  authenticated: boolean
  identity?: OpenPlatformIdentity
  apps: OpenPlatformAppItem[]
}

export interface BaselineEventSyncResult {
  synced: boolean
  skipped?: boolean
  addedEvents: string[]
  addedCallbacks: string[]
  callbackReady?: boolean
  callbackModeSwitched?: boolean
  callbackError?: string
  consoleCallbackUrl?: string
  version?: string
  message?: string
}

export interface ImportExistingBotInput {
  larkAppId: string
  workspaceName?: string
  defaultWorkingDir: string
  agentPreset: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
  syncBaselineEvents?: boolean
}

export interface UserAuthStatus {
  botId: string
  authorized: boolean
  expiresAtMs?: number
  scope?: string
}

export interface AuthStatusPayload {
  openPlatform: OpenPlatformStatus
  userAuth: UserAuthStatus[]
}

export interface QrJobView {
  jobId: string
  status: 'waiting_scan' | 'scanned' | 'working' | 'succeeded' | 'expired' | 'failed'
  stepMessage: string
  qrSvgDataUrl?: string
  verificationUrl?: string
  identity?: OpenPlatformIdentity
  createdBotId?: string
  larkAppId?: string
  error?: string
}

export interface AutoCreateBotInput {
  mode: 'open_platform' | 'device_flow'
  id?: string
  name: string
  description?: string
  workspaceName?: string
  defaultWorkingDir: string
  agentPreset: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
}

export interface SessionBinding {
  routeKey: string
  botId: string
  botName?: string
  chatType?: 'group' | 'p2p'
  chatId: string
  chatName?: string
  userOpenId?: string
  userName?: string
  workspaceName: string
  sessionId: string
  agentPreset: string
  runtimeProfileId?: string
  model?: string
  reasoningEffort?: string
  runtimePinned?: boolean
  routedTier?: TaskDifficultyTier
  workingDir: string
  trigger: string
  listenerName?: string
  lastActivityMs: number
}

export type AuditEventKind = 'inbound' | 'triage' | 'command' | 'reply' | 'silent_skip' | 'ignored' | 'error' | 'lifecycle'

export interface AuditEvent {
  id: string
  timestampMs: number
  botId: string
  botName?: string
  chatId?: string
  chatName?: string
  sessionId?: string
  durationMs?: number
  kind: AuditEventKind
  summary: string
}

export interface DiagnosticAlert {
  id: string
  code:
    | 'split_brain'
    | 'storage_integrity'
    | 'wal_bloated'
    | 'bot_disconnected'
    | 'card_callback_missing'
    | 'stale_lock_recovered'
  severity: 'info' | 'warning' | 'error'
  botId?: string
  title: string
  detail: string
  suggestion: string
  actionUrl?: string
  timestampMs: number
}

export type ApprovalDecision = 'allow_once' | 'allow_session' | 'reject'

export type ApprovalResolutionStatus =
  | 'allowed_once'
  | 'allowed_session'
  | 'rejected'
  | 'timed_out'
  | 'cancelled'

export interface PendingToolApprovalView {
  id: string
  sessionId: string
  botId: string
  botName: string
  chatId: string
  chatName?: string
  chatType: 'p2p' | 'group'
  toolName: string
  allowSessionGrant?: boolean
  callId?: string
  reason: string
  requesterOpenId?: string
  requesterName?: string
  cardMessageId?: string
  cardDeliveryError?: string
  sessionUrl?: string
  createdAtMs: number
  expiresAtMs: number
}

export interface ResolvedToolApprovalView extends PendingToolApprovalView {
  status: ApprovalResolutionStatus
  resolvedAtMs: number
  decidedBy?: string
}

export interface AskUserOption {
  label: string
  description?: string
}

export interface AskUserQuestionItem {
  id: string
  question: string
  header?: string
  detail?: string
  options?: AskUserOption[]
  multiSelect?: boolean
  required?: boolean
  intent?:
    | { kind: 'plan-review'; approve: string }
    | { kind: 'approval'; approve: string; reject: string; always?: string }
}

export interface AskUserAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export type AskUserResolutionStatus = 'answered' | 'skipped' | 'timed_out' | 'cancelled'

export interface PendingUserQuestionView {
  id: string
  sessionId: string
  botId: string
  botName: string
  chatId: string
  chatName?: string
  chatType: 'p2p' | 'group'
  questions: AskUserQuestionItem[]
  mode: 'blocking' | 'continued'
  readonly queued?: boolean
  readonly resumeError?: string
  requesterOpenId?: string
  requesterName?: string
  cardMessageId?: string
  cardDeliveryError?: string
  sessionUrl?: string
  createdAtMs: number
  expiresAtMs: number
}

export interface ResolvedUserQuestionView extends PendingUserQuestionView {
  status: AskUserResolutionStatus
  answers: AskUserAnswerItem[]
  resolvedAtMs: number
  decidedBy?: string
}

export interface CockpitPayload {
  summary: {
    serviceHealthy: boolean
    onlineBots: number
    totalBots: number
    configuredGroups: number
    activeListeners: number
    activeBindings: number
    inbound24h: number
    replied24h: number
    silentSkipped24h?: number
    errors24h: number
    peakHourlyCount?: number
    successRate24h: number
    avgLatencyMs: number
    p95LatencyMs: number
    interactiveLatencySamples24h?: number
    avgQueueWaitMs24h?: number
    avgExecMs24h?: number
    queuedReplies24h?: number
    proactiveAvgLatencyMs24h?: number
    proactiveSamples24h?: number
  }
  alerts?: DiagnosticAlert[]
  pendingApprovals?: PendingToolApprovalView[]
  pendingQuestions?: PendingUserQuestionView[]
  hourlySeries: Array<{
    hourKey: string
    label: string
    inbound: number
    replied: number
    silentSkipped?: number
    errors: number
    avgLatencyMs?: number
  }>
  botRows: Array<
    BotStatusView & {
      name: string
      workspaceName: string
      agentPreset: string
      runtimeProfileId?: string
      model?: string
      inboundTotal: number
      repliedTotal: number
      avgLatencyMs: number
    }
  >
  topGroups: Array<{
    key: string
    botId: string
    botName: string
    chatId: string
    chatName: string
    chatType?: 'group' | 'p2p'
    workspaceName: string
    inboundTotal: number
    repliedTotal: number
    activeSessions: number
  }>
  recentEvents: AuditEvent[]
  listenerTemplates?: ListenerTemplate[]
  triageDefaults?: TriageDefaultsPayload
}

export type TopicStatus = 'active' | 'waiting' | 'done' | 'failed' | 'unverified'
export interface TopicCounts {
  active: number
  waiting: number
  done: number
  failed?: number
  unverified?: number
}

export type TopicBoardPinnedMode = 'top_notice' | 'pin' | 'none'

export interface ChatTopicView {
  chatId: string
  chatName: string
  topicAnchor: string
  rootMessageId?: string
  threadId?: string
  ownerBotId: string
  ownerBotName: string
  latestSessionId?: string
  title: string
  titleSource: 'heuristic' | 'llm' | 'manual'
  status: TopicStatus
  statusReason?: string
  creatorOpenId?: string
  creatorName?: string
  lastActorBotId?: string
  lastActorName?: string
  turnCount: number
  summaryText?: string
  createdAtMs: number
  updatedAtMs: number
  closedAtMs?: number
  threadUrl?: string
  sessionUrl?: string
}

export interface ChatTopicBoardView {
  chatId: string
  botId: string
  boardMessageId?: string
  boardCreatedAtMs?: number
  pinnedMode: TopicBoardPinnedMode
  chatTabId?: string
  chatTabUrl?: string
  lastSyncedAtMs?: number
  lastError?: string
  updatedAtMs: number
}

export interface TopicsListPayload {
  topics: ChatTopicView[]
  counts: TopicCounts
  boards: ChatTopicBoardView[]
}

export interface TopicBoardSyncResponse {
  ok: boolean
  action?: 'patched' | 'created' | 'rolled' | 'unpinned'
  messageId?: string
  pinnedMode?: TopicBoardPinnedMode
  warning?: string
  error?: string
  board?: ChatTopicBoardView
}

export interface TopicChatTabSyncResponse {
  ok: boolean
  action?: 'created' | 'updated' | 'unchanged' | 'removed'
  tabId?: string
  url?: string
  code?: string
  error?: string
  board?: ChatTopicBoardView
}

