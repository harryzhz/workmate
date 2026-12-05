/** Wire DTOs served by `/api/workmate/*`. Mirrors the host payloads without importing them. */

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

export interface BotDreamingConfig {
  enabled: boolean
  scheduleTime: string
  minNewSessions: number
  maxSessionsPerRun?: number
  maxCharsPerSession?: number
  maxRemindersPerRun?: number
  maxDurationMinutes?: number
  deepConsolidation?: boolean
  memorySoftLimit?: number
  weeklyRuleReflection?: boolean
  model?: string
  reasoningEffort?: string
  scopes: string[]
  cleanupAndCorrect: boolean
}

export interface BotProactiveConfig {
  remindersEnabled: boolean
  reminderCreationMode: ReminderCreationMode
  quietHoursEnabled?: boolean
  quietHoursStart?: string
  quietHoursEnd?: string
  skipNonWorkdays?: boolean
  /** @deprecated Legacy alias migrated to `skipNonWorkdays`. */
  skipWeekends?: boolean
  autoCodeEnabled: boolean
  branchPrefix: string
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
  dreaming: BotDreamingConfig
  proactive: BotProactiveConfig
}

export interface DreamStageSession {
  stage: 'ingest' | 'deep_consolidate' | 'proactive_audit'
  label: string
  sessionId: string
  durationMs: number
}

export type DreamSkipReason = 'duration_budget' | 'reserved_for_next_stage'

export interface DreamSkippedStage {
  stage: 'ingest' | 'deep_consolidate' | 'proactive_audit'
  label: string
  reason: DreamSkipReason
  detail: string
}

export interface DreamProactiveStats {
  batchesRun: number
  backlogRemaining: number
  remindersCreated: number
  remindersUpdated?: number
  worktreesCreated: number
  deepConsolidated: boolean
  openLoopsAudited: boolean
  ruleReflectionRan?: boolean
  rulesEvaluated?: number
  ruleSuggestionsCount?: number
  ruleReflectionSummary?: string
  maxDurationMinutes?: number
  stageSessions?: DreamStageSession[]
  skippedStages?: DreamSkippedStage[]
}

export interface DreamRunState {
  botId: string
  status: 'idle' | 'running' | 'succeeded' | 'skipped' | 'failed'
  lastDreamAtMs?: number
  lastCheckedDateKey?: string
  lastRuleReflectionDateKey?: string
  lastRuleReflectionAtMs?: number
  lastSessionId?: string
  lastProcessedCount?: number
  lastSummary?: string
  processedSessionIds: string[]
  proactiveStats?: DreamProactiveStats
  backlogRemaining?: number
}

export type MemoryType = 'feedback' | 'user' | 'project' | 'reference'
export type MemoryScope = 'bot' | 'chat' | 'workspace'
export type MemoryStatus = 'active' | 'superseded' | 'archived'
export type MemoryConfidence = 'high' | 'medium'

export interface MemoryEntry {
  id: string
  botId: string
  scope: MemoryScope
  scopeId: string
  type: MemoryType
  title: string
  content: string
  tags: string[]
  confidence: MemoryConfidence
  pinned: boolean
  status: MemoryStatus
  sourceSessionId?: string
  supersededBy?: string
  supersededAtMs?: number
  supersedeReason?: string
  createdAtMs: number
  updatedAtMs: number
  lastVerifiedAtMs: number
  lastRecalledAtMs?: number
  recallCount: number
}

export interface MemoryMutationStats {
  created: number
  updated: number
  superseded: number
  archived: number
  verified?: number
}

export interface MemoryScopeFacet {
  scopeId: string
  count: number
}

export interface MemoryFacets {
  totalCount: number
  activeCount: number
  pinnedCount: number
  historyCount: number
  historyCounts: {
    superseded: number
    archived: number
  }
  typeCounts: Record<MemoryType, number>
  scopes: {
    globalCount: number
    workspaceTotal: number
    workspaces: MemoryScopeFacet[]
    chatTotal: number
    chats: MemoryScopeFacet[]
  }
  topTags: Array<{ tag: string; count: number }>
}

export interface DreamSession {
  sessionId: string
  botId: string
  botName?: string
  workspaceName: string
  workingDir: string
  agentPreset: string
  runtimeProfileId?: string
  model?: string
  status: 'running' | 'succeeded' | 'failed'
  outcome?: 'memory_updated' | 'no_change' | 'failed'
  memoryStats?: MemoryMutationStats
  proactiveStats?: DreamProactiveStats
  dateKey: string
  processedCount: number
  summary?: string
  createdAtMs: number
  lastActivityMs: number
  durationMs?: number
  sessionUrl?: string
}

export interface SessionPreviewToolCall {
  callId: string
  name: string
  arguments: string
  result?: string
  isError?: boolean
  errorMessage?: string
}

export interface SessionPreviewUsage {
  inputTokens: number
  outputTokens: number
  totalTokens?: number
  cacheReadTokens?: number
  reasoningTokens?: number
}

export interface SessionPreviewItem {
  id: string
  kind: 'user' | 'assistant' | 'tool' | 'status'
  timeMs: number
  turn?: number
  step?: number
  synthetic?: boolean
  text?: string
  reasoning?: string
  model?: string
  usage?: SessionPreviewUsage
  interrupted?: boolean
  tool?: SessionPreviewToolCall
  statusTone?: 'info' | 'warning' | 'error'
  statusLabel?: string
}

export interface SessionPreviewStats {
  turns: number
  toolCalls: number
  toolErrors: number
  totalTokens: number
  durationMs?: number
}

export interface SessionPreviewPayload {
  sessionId: string
  found: boolean
  live: boolean
  title?: string
  createdAtMs?: number
  cwd?: string
  agentPreset?: string
  model?: string
  totalEvents: number
  truncated: boolean
  stats: SessionPreviewStats
  items: SessionPreviewItem[]
}

export interface TriageSession {
  sessionId: string
  botId: string
  botName?: string
  chatId: string
  chatName?: string
  workspaceName: string
  workingDir: string
  routeKey: string
  trigger: string
  listenerName?: string
  senderName?: string
  action: TriageAction
  fallback?: boolean
  reason: string
  errorCode?: string
  errorMessage?: string
  replyText?: string
  provider?: string
  model?: string
  durationMs: number
  handoffSessionId?: string
  createdAtMs: number
  lastActivityMs: number
  sessionUrl?: string
}

export type ReminderStatus = 'pending_confirm' | 'scheduled' | 'running' | 'archived'
export type ReminderResolution = 'reminded' | 'silent_ok' | 'cancelled' | 'rejected' | 'error'

export interface ReminderOrigin {
  botId: string
  botName: string
  larkAppId: string
  chatType: 'group' | 'p2p'
  chatId?: string
  chatName?: string
  replyToMessageId?: string
  deliveryMode: 'thread' | 'chat' | 'p2p'
  userOpenId?: string
  userName?: string
  sourceSessionId?: string
  createdByUnionId?: string
  createdByOpenId?: string
  createdByName?: string
}

export interface ReminderMention {
  openId: string
  name: string
}

export interface ReminderWorktreeMeta {
  worktreePath: string
  branch: string
  prUrl?: string
}

export type ReminderKind = 'general' | 'delegation'

export interface ReminderItem {
  id: string
  kind?: ReminderKind
  title: string
  prompt: string
  reason?: string
  scheduledAt: string
  status: ReminderStatus
  resolution?: ReminderResolution
  origin: ReminderOrigin
  workingDir?: string
  mentions: ReminderMention[]
  ccMentions?: ReminderMention[]
  worktree?: ReminderWorktreeMeta
  confirmMessageId?: string
  lastSessionId?: string
  resultSummary?: string
  urgency?: 'normal' | 'high'
  retryCount?: number
  deferredFromScheduledAt?: string
  deferredReason?:
    | 'quiet_hours'
    | 'non_workday'
    | 'quiet_hours_and_non_workday'
    | 'weekend'
    | 'quiet_hours_and_weekend'
  chainDepth?: number
  createdAtMs: number
  updatedAtMs: number
  archivedAtMs?: number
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

export interface CollabPeerEntry {
  openId: string
  name: string
  larkAppId?: string
  localBotId?: string
  roleSummary: string
  allowHandoff: boolean
  allowAsk: boolean
}

export interface GroupCollabConfig {
  enabled: boolean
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
  config: GroupConfig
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

export interface RuntimeProfileAuthMethod {
  id: string
  name?: string
  description?: string
}

export interface RuntimeProfileCapabilities {
  supportsCliProfile: boolean
  supportsConfigFile: boolean
  configFileHint?: string
  supportsEnv: boolean
  envHints?: string[]
  supportsArgs: boolean
  supportsAuthMethod: boolean
  authMethods?: RuntimeProfileAuthMethod[]
  supportsExposeAsPreset: boolean
}

export interface RuntimeProfileSummary {
  id: string
  runtimeId: string
  name: string
  description?: string
  source: 'discovered' | 'config' | 'user'
  cliProfile?: string
  configFile?: string
  env?: Record<string, string>
  secretEnvKeys?: string[]
  args?: string[]
  argsMode?: 'append' | 'prepend' | 'replace'
  authMethodId?: string
  defaultModel?: string
  defaultReasoningEffort?: string
  exposeAsPreset?: boolean
  presetId?: string
  providerId?: string
}

export interface RuntimeProfileInput {
  id?: string
  runtimeId: string
  name: string
  description?: string
  cliProfile?: string
  configFile?: string
  env?: Record<string, string>
  removeEnvKeys?: string[]
  args?: string[]
  argsMode?: 'append' | 'prepend' | 'replace'
  authMethodId?: string
  defaultModel?: string
  defaultReasoningEffort?: string
  exposeAsPreset?: boolean
}

export interface ExposedRuntimePreset {
  presetId: string
  runtimeId: string
  profileId: string
  displayName: string
  description: string
  providerId: string
  defaultModel: string
  defaultReasoningEffort?: string
}

export interface RuntimeConcurrencyConfig {
  defaultLimit: number
  maxLimit: number
  limits: Record<string, number>
}

export interface RuntimeCatalogPayload {
  runtimes: RuntimeOption[]
  exposedPresets: ExposedRuntimePreset[]
  concurrency?: RuntimeConcurrencyConfig
}

export interface RuntimeTierTargetRecommendation {
  weight: number
  model: string
  reasoningEffort: string
}

export interface RuntimeNewBotPreference {
  priority: number
  defaultModel?: string
  reasoningEffort?: string
}

/** One agent runtime (DSH preset) the bridge can route a conversation to. */
export interface RuntimeOption {
  id: string
  name: string
  description: string
  kind: 'external' | 'native'
  group?: 'builtin' | 'custom'
  providerId?: string
  defaultModel?: string
  supportsReasoningEffort: boolean
  supportsProfiles?: boolean
  profileCapabilities?: RuntimeProfileCapabilities
  profiles?: RuntimeProfileSummary[]
  cliCommandAliases?: string[]
  ambientSessionEnvKeys?: string[]
  autoAuthMethodByEnv?: Record<string, string>
  preferredForNewBot?: RuntimeNewBotPreference
  recommendedTierRouting?: Record<'lite' | 'standard' | 'heavy', RuntimeTierTargetRecommendation>
  skillDirs?: string[]
  isDefault: boolean
  broken?: string
}

export interface CatalogModelItem {
  id: string
  name: string
  reasoningEfforts?: string[]
  defaultEffort?: string
  isDefault?: boolean
}

export interface ModelGroup {
  provider: string
  name?: string
  isExternal?: boolean
  models: CatalogModelItem[]
}

export interface ScheduleTarget {
  botId: string
  chatId: string
  chatType?: 'group' | 'p2p'
  chatName?: string
  userOpenId?: string
  userName?: string
}

export type ScheduleDeliveryMode = 'chat' | 'thread'
export type ScheduleNotifyOn = 'non_empty' | 'always' | 'error_only'

export interface ScheduleBinding {
  scheduleId: string
  enabled: boolean
  targets: ScheduleTarget[]
  deliveryMode: ScheduleDeliveryMode
  notifyOn: ScheduleNotifyOn
  sendIntermediateMessages?: boolean
  skipNonWorkdays?: boolean
  createdByUnionId?: string
  createdByName?: string
  runAsUnionId?: string
}

export interface IdentityMemberSummary {
  unionId: string
  slug: string
  displayName: string
  status: 'active' | 'disabled'
}

export interface ScheduleOriginHint {
  botId: string
  botName: string
  chatType?: 'group' | 'p2p'
  chatId: string
  chatName: string
  userOpenId?: string
  userName?: string
  replyToMessageId?: string
}

export type ScheduleTimingInput =
  | { readonly kind: 'cron'; readonly cron: { readonly expression: string; readonly time_zone: string } }
  | { readonly kind: 'weekly'; readonly weekly: { readonly time: string; readonly time_zone: string; readonly weekdays: readonly number[] } }
  | { readonly kind: 'daily'; readonly daily: { readonly time: string; readonly time_zone: string } }
  | { readonly kind: 'every'; readonly every_seconds: number }
  | { readonly kind: 'after'; readonly after_seconds: number }
  | { readonly kind: 'at'; readonly at: string | { readonly date: string; readonly time: string; readonly time_zone: string } }
  | { readonly kind: 'rrule'; readonly rrule: string }

export type ScheduleTargetSpec =
  | { readonly kind: 'session'; readonly sessionId: string }
  | {
      readonly kind: 'new_once'
      readonly sessionId?: string
      readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
    }
  | {
      readonly kind: 'new'
      readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
    }

export interface ScheduleDeliveryRecord {
  scheduledAt: string
  deliveredAt: string
  messageId: string
  targetSessionId: string
  prompt?: string
}

export interface ScheduleHistoryPage {
  id: string
  records: ScheduleDeliveryRecord[]
  earlierRecordsUnavailable: boolean
  earlierRecordsPruned: boolean
  retention: { days: number; records: number }
  nextBefore?: string
}

export interface ScheduleView {
  id: string
  title: string
  prompt: string
  kind: string
  ruleSummary: string
  status: 'active' | 'paused' | 'ended'
  scheduledAt: string
  executionActive: boolean
  time?: string
  timeZone?: string
  weekdays?: number[]
  everySeconds?: number
  afterSeconds?: number
  expression?: string
  rrule?: string
  target?: ScheduleTargetSpec
  updatedAt?: string
  deliveryFloorEndsAt?: string
  lastDeliveredAt?: string
  lastTargetSessionId?: string
  lastDeliveryMessageId?: string
  inferredOrigin?: ScheduleOriginHint
  configured: boolean
  binding: ScheduleBinding
}

export type ManagedPluginId = 'workmate'

export type PluginSourceKind =
  | 'github-release'
  | 'registry'
  | 'local-link'
  | 'local-file'
  | 'git'
  | 'unknown'
  | 'not-installed'

export interface PluginReleaseInfo {
  version: string
  tagName: string
  publishedAt?: string
  releaseUrl: string
  tarballUrl: string
  assetName: string
  expectedSha256?: string
  checksumUrl?: string
  releaseNotes?: string
  source: 'github-api' | 'github-redirect' | 'mirror'
}

export interface ManagedPluginStatus {
  id: ManagedPluginId
  displayName: string
  packageName: string
  installedPackageName?: string
  githubRepo: string
  installed: boolean
  enabled: boolean
  installedVersion?: string
  runningVersion?: string
  sourceKind: PluginSourceKind
  sourceLabel: string
  latest?: PluginReleaseInfo
  updateAvailable: boolean
  hotReloadSupported: boolean
  updateBlockedReason?: string
  checkError?: string
  checkedAtMs?: number
}

export type PluginUpdateOpStatus =
  | 'queued'
  | 'verifying'
  | 'draining'
  | 'removing'
  | 'installing'
  | 'restoring'
  | 'succeeded'
  | 'failed'
  | 'rolled_back'

export interface PluginUpdateItemResult {
  id: ManagedPluginId
  displayName: string
  packageName: string
  fromVersion?: string
  toVersion: string
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'rolled_back'
  hotReloaded: boolean
  restartRequired: boolean
  restartReason?: string
  error?: string
  rolledBack?: boolean
}

export type PluginUpdateFailureCode =
  | 'drain_timeout'
  | 'verify_failed'
  | 'install_failed'
  | 'unknown'

export interface HotReloadRecoveryReport {
  recordedAtMs: number
  reattachedCount: number
  completedDuringSwapCount: number
  resumedSameSessionCount: number
  fallbackNewSessionCount: number
  failedCount: number
  queuedFollowupCount: number
  details?: string[]
}

export interface PluginUpdateOperation {
  operationId: string
  status: PluginUpdateOpStatus
  message: string
  startedAtMs: number
  updatedAtMs: number
  finishedAtMs?: number
  targetSelector?: ManagedPluginId | 'all'
  currentTarget?: ManagedPluginId
  forced?: boolean
  failureCode?: PluginUpdateFailureCode
  items: PluginUpdateItemResult[]
  hotReloaded: boolean
  restartRequired: boolean
  preservedTurns?: number
  seamlessBridgeSwap?: boolean
  recoveryReport?: HotReloadRecoveryReport
  error?: string
}

export interface PluginUpdatesOverview {
  ok: true
  profileName?: string
  hmrAvailable: boolean
  pluginManagerAvailable: boolean
  hotReloadSupported: boolean
  hotReloadUnavailableReason?: string
  checkedAtMs?: number
  inFlightTurns?: number
  activeExternalAgents?: number
  bridgeSeamlessReload?: boolean
  updatableCount: number
  plugins: ManagedPluginStatus[]
  operation?: PluginUpdateOperation
}

export type ObservabilityWindow = '24h' | '7d' | '30d' | '90d'

export interface ObservabilitySeriesPoint {
  bucketStartMs: number
  bucketEndMs: number
  label: string
  fullLabel: string
  inbound: number
  replied: number
  silentSkipped: number
  errors: number
  sessions: number
  llmSteps: number
  toolCalls: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  latencyP50Ms: number
  latencyP95Ms: number
  avgLatencyMs: number
}

export interface ObservabilityLatencyBucket {
  id: string
  label: string
  count: number
  pct: number
}

export interface ObservabilityModelBreakdown {
  model: string
  provider: string
  agentPreset: string
  agents?: string[]
  steps: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number
  sharePct: number
}

export interface ObservabilityAgentModelSummary {
  model: string
  totalTokens: number
  sharePct: number
}

export interface ObservabilityAgentBreakdown {
  agentKey: string
  agentPreset: string
  kind: 'runtime' | 'triage' | 'unknown'
  sessions: number
  steps: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  reasoningTokens: number
  totalTokens: number
  cacheHitRate: number
  sharePct: number
  models: ObservabilityAgentModelSummary[]
}

export interface ObservabilityRankModelSummary {
  model: string
  agentPreset: string
  totalTokens: number
}

export interface ObservabilityTriggerBreakdown {
  trigger: string
  count: number
  sessions?: number
  replied: number
  silentSkipped?: number
  errors: number
  totalTokens: number
  sharePct: number
}

export interface ObservabilityListenerRuleRow {
  key: string
  botId: string
  botName: string
  chatId: string
  chatName: string
  ruleName: string
  templateKey?: string
  kind: 'group' | 'delegation'
  enabled: boolean
  hits: number
  replied: number
  silentSkipped: number
  triageSilent: number
  workerSilent: number
  errors: number
  replyRate: number
  silentRate: number
  totalTokens: number
  avgLatencyMs: number
  p50LatencyMs: number
  p95LatencyMs: number
  maxLatencyMs: number
  repliedAvgLatencyMs: number
  silentAvgLatencyMs: number
  latencySamples: number
  latencyHistogram: ObservabilityLatencyBucket[]
  lastTriggeredAtMs: number
}

export interface ObservabilityListenerReflection {
  botId: string
  botName: string
  dateKey: string
  sessionId?: string
  evaluatedRules: number
  suggestionsCount: number
  summary: string
  generatedAtMs: number
}

export interface ObservabilityListenerSummary {
  configuredRules: number
  activeRules: number
  totalHits: number
  totalReplied: number
  totalSilentSkipped: number
  totalTriageSilent: number
  totalWorkerSilent: number
  totalErrors: number
  replyRate: number
  silentRate: number
  totalTokens: number
  avgLatencyMs: number
  p50LatencyMs: number
  p75LatencyMs: number
  p95LatencyMs: number
  p99LatencyMs: number
  maxLatencyMs: number
  repliedAvgLatencyMs: number
  silentAvgLatencyMs: number
  latencySamples: number
  latencyHistogram: ObservabilityLatencyBucket[]
  rules: ObservabilityListenerRuleRow[]
  latestReflection?: ObservabilityListenerReflection
}

export interface ObservabilityErrorBreakdown {
  code: string
  count: number
  sharePct: number
  latestAtMs: number
}

export interface ObservabilityBotRow {
  botId: string
  name: string
  avatarUrl?: string
  agentPreset: string
  runtimeProfileId?: string
  model?: string
  enabled: boolean
  connected: boolean
  sessions: number
  activeBindings: number
  inbound: number
  replied: number
  silentSkipped: number
  errors: number
  successRate: number
  totalTokens: number
  inputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  topModels?: ObservabilityRankModelSummary[]
  cacheHitRate: number
  avgLatencyMs: number
  p95LatencyMs: number
  ackP50Ms: number
  ackP95Ms: number
  ackSamples: number
  sdkErrorCount: number
  lastEventAtMs?: number
  lastError?: string
}

export interface ObservabilityChatRow {
  key: string
  botId: string
  botName: string
  chatId: string
  chatName: string
  chatType: 'group' | 'p2p' | 'internal'
  sessions: number
  activeBindings: number
  inbound: number
  replied: number
  errors: number
  totalTokens: number
  inputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  topModels?: ObservabilityRankModelSummary[]
  cacheHitRate: number
  avgLatencyMs: number
  lastActiveMs: number
}

export interface ObservabilityChatFilterOption {
  chatId: string
  chatName: string
  chatType: 'group' | 'p2p'
  botIds: string[]
}

export interface ObservabilitySenderBotSummary {
  botId: string
  botName: string
  totalTokens: number
}

export interface ObservabilitySenderRow {
  senderId: string
  senderName: string
  senderType: 'user' | 'bot'
  avatarUrl?: string
  sessions: number
  activeChats: number
  inbound: number
  replied: number
  silentSkipped: number
  errors: number
  llmSteps: number
  totalTokens: number
  inputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  outputTokens?: number
  topModels?: ObservabilityRankModelSummary[]
  topBots?: ObservabilitySenderBotSummary[]
  cacheHitRate: number
  avgLatencyMs: number
  lastActiveMs: number
}

export interface ObservabilitySenderFilterOption {
  senderId: string
  senderName: string
  senderType: 'user' | 'bot'
  avatarUrl?: string
  botIds: string[]
}

export interface ObservabilityHeatmapCell {
  dayOfWeek: number
  hour: number
  count: number
  tokens: number
}

export interface ObservabilityActivityMonthSummary {
  monthKey: string
  year: number
  month: number
  count: number
  tokens: number
  activeDays: number
}

export interface ObservabilityActivityDayPoint {
  dayKey: string
  count: number
  tokens: number
}

export interface ObservabilityActivityMatrixPayload {
  generatedAtMs: number
  scope: 'year' | 'month'
  selectedMonth: string | null
  rangeStartMonth: string
  rangeEndMonth: string
  rangeStartDay: string
  rangeEndDay: string
  summary: {
    totalCount: number
    totalTokens: number
    activeDays: number
    totalDays: number
    currentStreakDays: number
    longestStreakDays: number
    peakCell: {
      dayOfWeek: number
      hour: number
      count: number
      tokens: number
    } | null
  }
  months: ObservabilityActivityMonthSummary[]
  days: ObservabilityActivityDayPoint[]
  maxCount: number
  cells: ObservabilityHeatmapCell[]
}

export interface ObservabilityTopRecalledMemory {
  id: string
  botId: string
  botName: string
  title: string
  type: 'feedback' | 'user' | 'project' | 'reference'
  scope: 'bot' | 'chat' | 'workspace'
  pinned: boolean
  recallCount: number
  lastRecalledMs?: number
}

export interface ObservabilityMemoryInsightDetail {
  supersededCount: number
  archivedCount: number
  createdInWindow: number
  updatedInWindow: number
  recalledEntriesCount: number
  recalledInWindowCount: number
  recallCoveragePct: number
  byType: {
    feedback: number
    project: number
    user: number
    reference: number
  }
  byScope: {
    bot: number
    workspace: number
    chat: number
  }
  topRecalled: ObservabilityTopRecalledMemory[]
}

export interface ObservabilityRecentDreamItem {
  sessionId: string
  botId: string
  botName: string
  dateKey: string
  status: 'running' | 'succeeded' | 'failed'
  outcome?: 'memory_updated' | 'no_change' | 'failed'
  processedCount: number
  durationMs?: number
  createdMemories: number
  updatedMemories: number
  supersededMemories: number
  verifiedMemories: number
  summary?: string
  lastActivityMs: number
}

export interface ObservabilityProactiveAutomationDetail {
  activeSchedules: number
  pausedSchedules: number
  scheduleTokens: number
  reminderTokens: number
  dreamTokens: number
  delegationReminders: number
  archivedRemindersInWindow: number
  dreamInWindow: {
    runs: number
    succeeded: number
    failed: number
    memoryUpdated: number
    noChange: number
    processedSessions: number
    createdMemories: number
    updatedMemories: number
    supersededMemories: number
    verifiedMemories: number
  }
  recentDreams: ObservabilityRecentDreamItem[]
}

export interface ProcessVitalPoint {
  timestampMs: number
  label: string
  rssBytes: number
  heapUsedBytes: number
  heapTotalBytes: number
  externalBytes: number
  eventLoopP95Ms: number
  eventLoopMeanMs: number
  activeTurns: number
  onlineBots: number
}

export interface StorageCategoryEntry {
  id: string
  label: string
  pathLabel: string
  scope: 'bridge' | 'dsh'
  bytes: number
  fileCount: number
  sharePct: number
}

export interface ObservabilitySqlQueryPerf {
  fingerprint: string
  count: number
  avgMs: number
  maxMs: number
  lastAtMs: number
}

export interface ObservabilityApiRoutePerf {
  route: string
  count: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  lastAtMs: number
}

export interface ObservabilityDatabasePerf {
  totalQueries: number
  sampleCount: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  maxMs: number
  slowThresholdMs: number
  slowQueryCount: number
  integrityCheckMs: number
  integrityCheckedAtMs?: number
  lastCheckpointMs?: number
  lastCheckpointAtMs?: number
  slowQueries: ObservabilitySqlQueryPerf[]
  apiRoutes: ObservabilityApiRoutePerf[]
}

export interface StorageTableStat {
  table: string
  rows: number
}

export interface ObservabilityPayload {
  generatedAtMs: number
  window: ObservabilityWindow
  fromMs: number
  toMs: number
  bucketSpanMs: number
  filters: {
    botId: string
    chatId: string
    senderId?: string
    chats: ObservabilityChatFilterOption[]
    senders?: ObservabilitySenderFilterOption[]
  }
  backfill: {
    running: boolean
    completed: boolean
    scannedSessions: number
    totalSessions: number
    lastCompletedAtMs?: number
  }
  product: {
    tokens: {
      total: number
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
      reasoning: number
      cacheHitRate: number
      avgPerReply: number
      deltaPct: number | null
    }
    sessions: {
      activeInWindow: number
      createdInWindow: number
      archivedInWindow: number
      liveBindings: number
      deltaPct: number | null
    }
    traffic: {
      inbound: number
      replied: number
      silentSkipped: number
      ignored: number
      errors: number
      llmSteps: number
      toolCalls: number
      toolErrors: number
      toolErrorRate: number
      deltaPct: number | null
    }
    triage: {
      total: number
      silent: number
      quickReply: number
      handoff: number
      fallback: number
      deflectRate: number
      avgLatencyMs: number
      p95LatencyMs: number
      totalTokens: number
    }
    proactive: {
      scheduleRuns: number
      reminderRuns: number
      dreamRuns: number
      activeReminders: number
      pendingConfirmReminders: number
      configuredSchedules: number
      activeMemories: number
      pinnedMemories: number
      totalMemoryRecalls: number
      memoryDetail?: ObservabilityMemoryInsightDetail
      automationDetail?: ObservabilityProactiveAutomationDetail
    }
    models: ObservabilityModelBreakdown[]
    agents?: ObservabilityAgentBreakdown[]
    triggers: ObservabilityTriggerBreakdown[]
    listeners?: ObservabilityListenerSummary
    heatmap: {
      window?: ObservabilityWindow
      maxCount: number
      cells: ObservabilityHeatmapCell[]
    }
    botRanking: ObservabilityBotRow[]
    chatRanking: ObservabilityChatRow[]
    senderRanking?: ObservabilitySenderRow[]
  }
  technical: {
    sla: {
      successRate: number
      deltaPct: number | null
      errorRate: number
      triageFallbackRate: number
      toolErrorRate: number
      totalErrors: number
      abortedTurns: number
      interruptedRecoveries: number
    }
    latency: {
      samples: number
      avgMs: number
      p50Ms: number
      p75Ms: number
      p95Ms: number
      p99Ms: number
      maxMs: number
      deltaP95Pct: number | null
      histogram: ObservabilityLatencyBucket[]
      breakdown?: {
        queueWait: {
          samples: number
          queuedCount: number
          avgMs: number
          p95Ms: number
          maxMs: number
        }
        exec: {
          samples: number
          avgMs: number
          p95Ms: number
          maxMs: number
        }
        proactive: {
          samples: number
          avgMs: number
          p95Ms: number
          maxMs: number
        }
      }
    }
    connections: {
      onlineBots: number
      enabledBots: number
      totalBots: number
      avgAckP50Ms: number
      maxAckP95Ms: number
      totalSdkErrors: number
      splitBrainCount: number
      bots: ObservabilityBotRow[]
    }
    runtime: {
      phase: string
      draining: boolean
      pid: number
      nodeVersion: string
      platform: string
      uptimeSec: number
      rssBytes: number
      heapUsedBytes: number
      heapTotalBytes: number
      externalBytes: number
      eventLoopMeanMs: number
      eventLoopP95Ms: number
      eventLoopMaxMs: number
      activeTurns: number
      activeTriageCount: number
      activeRemindersCount: number
      activeDreamingCount: number
      persistedPendingTurns: number
      activeActors: number
      queuedTurns: number
      vitalsSeries: ProcessVitalPoint[]
    }
    storage: {
      scannedAtMs: number
      totalBytes: number
      bridgeBytes: number
      dshBytes: number
      dbBytes: number
      walBytes: number
      shmBytes: number
      walBloated: boolean
      walDetail: string
      journalMode: string
      schemaVersion: number
      pageCount: number
      pageSize: number
      integrityOk: boolean
      foreignKeyErrors: number
      categories: StorageCategoryEntry[]
      tables: StorageTableStat[]
    }
    database?: ObservabilityDatabasePerf
    errors: {
      breakdown: ObservabilityErrorBreakdown[]
      recent: AuditEvent[]
    }
    alerts: DiagnosticAlert[]
  }
  series: ObservabilitySeriesPoint[]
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
  fromBotId: string
  fromBotName?: string
  fromOpenId?: string
  toBotId?: string
  toBotName?: string
  toOpenId?: string
  hopCount?: number
  maxHops?: number
  status: PeerCollabEventStatus
  summary: string
  artifacts?: { kind: 'doc' | 'pr' | 'branch' | 'file' | 'url' | 'issue'; value: string; label?: string }[]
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
