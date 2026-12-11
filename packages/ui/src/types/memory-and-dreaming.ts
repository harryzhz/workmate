import type { ReminderCreationMode, TriageAction } from './core.js'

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
  ownerBotId?: string
  ownerBotName?: string
  isSharedFromPeer?: boolean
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

export interface MemorySemanticEdge {
  source: string
  target: string
  weight: number
  sharedTerms: string[]
  reason: string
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

