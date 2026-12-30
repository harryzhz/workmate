import type {
  ConfigValueSource,
  EffectiveCollabSource,
  GroupReplyMode,
  InboundLarkMessage,
  LarkBotStatus,
  LarkDreamProactiveStats,
  LarkGroupConfig,
  LarkMemoryMutationStats,
  ListenerTemplate,
  RouterHandoffTurn,
  TriageAction,
  TriagePromptVariable,
  TriageToolSchema,
  UnmanagedTeamReason,
} from '@workmate/channel-lark'
import type { PeerCollabOriginHuman, PendingPeerHandoff } from './peer/types.js'

export const LARK_ORIGIN_RECORD_TYPE = 'plugin:workmate/origin'
export const LARK_SENT_MESSAGE_RECORD_TYPE = 'plugin:workmate/sent-message'
export const LEGACY_LARK_SENT_MESSAGE_RECORD_TYPE = 'plugin:lark-bridge/sent-message'

export function isOriginPluginRecordType(type: unknown): boolean {
  return (
    type === LARK_ORIGIN_RECORD_TYPE ||
    (typeof type === 'string' && type.startsWith('plugin:') && type.endsWith('/origin'))
  )
}

export function isSentMessagePluginRecordType(type: unknown): boolean {
  return (
    type === LARK_SENT_MESSAGE_RECORD_TYPE ||
    type === LEGACY_LARK_SENT_MESSAGE_RECORD_TYPE ||
    (typeof type === 'string' && type.startsWith('plugin:') && type.endsWith('/sent-message'))
  )
}

export interface LarkSentMessageRecord {
  readonly messageId: string
}

export interface LarkOriginRecord {
  readonly botId: string
  readonly botName: string
  readonly larkAppId: string
  readonly chatType?: 'group' | 'p2p'
  readonly chatId: string
  readonly chatName?: string
  readonly replyToMessageId?: string
  readonly userOpenId?: string
  readonly userName?: string
  readonly workspaceName: string
  readonly routeKey: string
  readonly trigger: string
  readonly listenerName?: string
  readonly scheduleId?: string
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:workmate/origin': {
      botId: string
      botName: string
      larkAppId: string
      chatType?: 'group' | 'p2p'
      chatId: string
      chatName?: string
      replyToMessageId?: string
      userOpenId?: string
      userName?: string
      workspaceName: string
      routeKey: string
      trigger: string
      listenerName?: string
      scheduleId?: string
    }
    'plugin:workmate/sent-message': {
      messageId: string
    }
  }
}

export interface LarkBridgeConfig {
  readonly dataDir: string
  readonly publicBaseUrl: string
  readonly idleSweepIntervalMs: number
  readonly maxAuditEvents: number
  readonly autoInstallCliAndSkill?: boolean
  readonly syncGlobalCliAndSkill?: boolean
  readonly enableInstanceLock?: boolean
  readonly instanceLockWaitMs?: number
  /** Max concurrent heavy Agent turns per runtime preset (`0` = unlimited, default `3`). */
  readonly maxConcurrentTurnsPerRuntime?: number
  /** Delay between simultaneously due proactive reminders to avoid upstream 429 bursts. */
  readonly reminderDispatchStaggerMs?: number
  /** Optional override for top-level passive listener debounce window (ms). */
  readonly listenerDebounceOverrideMs?: number
}

export interface LarkSessionBinding {
  readonly routeKey: string
  readonly aliasRouteKeys?: readonly string[]
  readonly botId: string
  readonly botName?: string
  readonly larkAppId: string
  readonly chatType?: 'group' | 'p2p'
  readonly chatId: string
  readonly chatName?: string
  readonly userOpenId?: string
  readonly userName?: string
  readonly workspaceName: string
  readonly sessionId: string
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly model?: string
  readonly reasoningEffort?: string
  /** True when the session's runtime/model was chosen by tier routing or session-level `/model` and must stay pinned. */
  readonly runtimePinned?: boolean
  /** Task difficulty tier assigned when this session was created by tier routing. */
  readonly routedTier?: 'lite' | 'standard' | 'heavy'
  readonly workingDir: string
  readonly trigger: string
  readonly listenerName?: string
  /** Legacy listener lifecycle flag. Other triggers initialize it before delivery. */
  readonly hasReplied?: boolean
  /** A confirmed outbound reply on this thread binding, independent of the trigger. */
  readonly threadReplyConfirmed?: boolean
  readonly createdAtMs: number
  readonly lastActivityMs: number
  readonly idleCloseMs?: number
}

export interface LarkManagedSession {
  readonly sessionId: string
  readonly botId: string
  readonly chatId: string
  readonly routeKey?: string
  readonly trigger?: string
  readonly createdAtMs: number
  readonly lastActivityMs: number
  readonly idleCloseMs?: number
  readonly archivedAtMs?: number
}

export type PendingTurnStatus = 'running' | 'interrupted' | 'recovering'

export type PendingTurnInterruptKind = 'graceful_shutdown' | 'crash' | 'hot_reload'

export interface LarkPendingTurn {
  readonly id: string
  readonly botId: string
  readonly chatId: string
  readonly chatName?: string
  readonly messageId: string
  readonly routeKey: string
  readonly replyMode: GroupReplyMode
  readonly trigger: string
  readonly allowSilentEmptyReply: boolean
  readonly reactionId?: string
  readonly sessionId?: string
  readonly traceId?: string
  readonly startedAtMs: number
  readonly status?: PendingTurnStatus
  readonly inboundMsg?: InboundLarkMessage & {
    /** Receipt for a dispatch already attempted outside the turn-end queue. Do not resend. */
    readonly immediateHandoff?: 'handoff' | 'failed' | 'unconfirmed'
    /** The submitted prompt combined multiple inputs, even if only this record survives. */
    readonly mergedInput?: true
    /** A replayed supplement keeps its own admission even when all original mentions are withdrawn. */
    readonly replayMentionIds?: readonly string[]
    /** The topic was explicitly reassigned or reset while this turn was running. */
    readonly threadRetired?: true
    /** A later page must not be delivered, even if the result is not known yet. */
    readonly pageSourceRecalled?: true
    readonly pageDelivery?: import('./live/turn.js').PageTurn
  }
  readonly senderName?: string
  readonly intermediateSentCount?: number
  readonly recoveryAttempts?: number
  readonly gracefulRecoveryAttempts?: number
  readonly handoffTurns?: readonly RouterHandoffTurn[]
  readonly updatedAtMs?: number
  readonly interruptedAtMs?: number
  readonly lastActivityAtMs?: number
  readonly interruptKind?: PendingTurnInterruptKind
  /** DSH session turn number currently executing or detached for seamless reattach. */
  readonly targetTurn?: number
  /** DSH `UserMessage.id` submitted via `agent.followup()` for turn matching during reattach. */
  readonly userMessageId?: string
  /** Last observed DSH `SessionEvent.seq` processed before detach. */
  readonly lastEventSeq?: number
  /** Active native Feishu CoT entity ID (`im/v1/message_cot`) for orphan closure across restarts. */
  readonly cotId?: string
  /** Feishu `message_id` backing `cotId`. */
  readonly cotMessageId?: string
  /** Originating human actor propagated into a peer-collaboration turn for identity continuity across hot-reload/replay. */
  readonly originHuman?: PeerCollabOriginHuman
  /** Staged Turn-End peer-collaboration handoff persisted across hot-reload swaps. */
  readonly pendingHandoff?: PendingPeerHandoff
  /** Consecutive peer-collaboration hop index for hop-guard & audit continuity across hot-reload. */
  readonly peerCollabHopIndex?: number
  /** Whether this turn is the final allowed peer-collaboration round (`final_round="true"`). */
  readonly peerCollabFinalRound?: boolean
}

export type BridgeLifecyclePhase = 'starting' | 'running' | 'draining' | 'stopping' | 'stopped'

export interface ActiveTurnSummary {
  readonly id: string
  readonly botId: string
  readonly chatId: string
  readonly chatName?: string
  readonly messageId: string
  readonly routeKey: string
  readonly sessionId?: string
  readonly trigger: string
  readonly startedAtMs: number
  readonly lastActivityAtMs: number
  readonly idleSec: number
  readonly willAutoResume: boolean
}

export interface BridgeLifecycleStatus {
  readonly phase: BridgeLifecyclePhase
  readonly draining: boolean
  readonly drainRequestedAtMs?: number
  readonly drainReason?: string
  readonly drained: boolean
  readonly activeTurns: readonly ActiveTurnSummary[]
  readonly activeTriageCount: number
  readonly activeRemindersCount: number
  readonly activeDreamingCount: number
  readonly totalInFlight: number
  readonly persistedPendingTurns: number
  readonly pid: number
  readonly startedAtMs: number
}

export interface DreamSessionWatermark {
  readonly botId: string
  readonly sessionId: string
  readonly lastActivityMs: number
  readonly lastEventSeq: number
  readonly updatedAtMs: number
}

export const DREAM_NO_SESSION_PREFIX = 'dream-nosession-'

export function isSyntheticDreamRecordId(id?: string): boolean {
  return Boolean(id && id.startsWith(DREAM_NO_SESSION_PREFIX))
}

export function omitDreamLastSessionId(
  state: LarkDreamRunState,
): Omit<LarkDreamRunState, 'lastSessionId'> {
  const { lastSessionId: _stale, ...rest } = state
  return rest
}

export interface LarkDreamRunState {
  readonly botId: string
  readonly status: 'idle' | 'running' | 'succeeded' | 'skipped' | 'failed'
  readonly lastDreamAtMs?: number
  readonly lastCheckedDateKey?: string
  readonly lastRuleReflectionDateKey?: string
  readonly lastRuleReflectionAtMs?: number
  readonly lastSessionId?: string
  readonly lastProcessedCount?: number
  readonly lastSummary?: string
  readonly processedSessionIds: readonly string[]
  readonly proactiveStats?: LarkDreamProactiveStats
  readonly backlogRemaining?: number
}

export interface LarkDreamSession {
  readonly sessionId: string
  readonly botId: string
  readonly botName?: string
  readonly workspaceName: string
  readonly workingDir: string
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly model?: string
  readonly status: 'running' | 'succeeded' | 'failed'
  readonly outcome?: 'memory_updated' | 'no_change' | 'failed'
  readonly memoryStats?: LarkMemoryMutationStats
  readonly proactiveStats?: LarkDreamProactiveStats
  readonly dateKey: string
  readonly processedCount: number
  readonly summary?: string
  readonly createdAtMs: number
  readonly lastActivityMs: number
  readonly durationMs?: number
}

export interface LarkTriageSession {
  readonly sessionId: string
  readonly botId: string
  readonly botName?: string
  readonly chatId: string
  readonly chatName?: string
  readonly workspaceName: string
  readonly workingDir: string
  readonly routeKey: string
  readonly trigger: string
  readonly listenerName?: string
  readonly senderName?: string
  readonly action: TriageAction
  readonly fallback?: boolean
  readonly reason: string
  readonly errorCode?: string
  readonly errorMessage?: string
  readonly replyText?: string
  readonly provider?: string
  readonly model?: string
  readonly durationMs: number
  readonly handoffSessionId?: string
  readonly createdAtMs: number
  readonly lastActivityMs: number
}

export interface LarkAuditEvent {
  readonly id: string
  readonly timestampMs: number
  readonly botId: string
  readonly botName?: string
  readonly chatId?: string
  readonly chatName?: string
  readonly routeKey?: string
  readonly sessionId?: string
  readonly traceId?: string
  readonly durationMs?: number
  readonly kind:
    | 'inbound'
    | 'triage'
    | 'command'
    | 'reply'
    | 'silent_skip'
    | 'ignored'
    | 'error'
    | 'lifecycle'
  readonly summary: string
}

export interface LarkHourlyBucket {
  readonly hourKey: string
  inbound: number
  replied: number
  listenerTriggered: number
  silentSkipped: number
  ignored: number
  errors: number
  totalLatencyMs: number
  latencySamples: number
}

export interface LarkBotMetrics {
  readonly botId: string
  inboundTotal: number
  repliedTotal: number
  listenerTriggeredTotal: number
  silentSkippedTotal: number
  ignoredTotal: number
  errorTotal: number
  latenciesMs: number[]
}

export interface LarkGroupTraffic {
  readonly key: string
  readonly botId: string
  readonly chatId: string
  chatName: string
  inboundTotal: number
  repliedTotal: number
  lastActiveMs: number
}

export interface LarkGroupTeamMeta {
  readonly teamId: string
  readonly teamName: string
  readonly bindingEnabled: boolean
  readonly managed: boolean
  readonly unmanagedReason?: UnmanagedTeamReason
  readonly memberId?: string
  readonly roleName?: string
  readonly isCoordinator: boolean
  readonly workingDirSource: ConfigValueSource
  readonly runtimeSource: ConfigValueSource
  readonly tierRoutingSuppressed: boolean
  readonly roleOverriddenByBotGroup: boolean
  readonly maxHops: number
  readonly activePeerCount: number
  readonly missingMemberCount: number
}

export interface LarkGroupView {
  readonly key: string
  readonly botId: string
  readonly botName: string
  readonly larkAppId: string
  readonly chatId: string
  readonly chatName: string
  readonly description: string
  readonly avatar?: string
  readonly configured: boolean
  readonly inChat: boolean
  readonly effectiveWorkspaceName: string
  readonly effectiveWorkingDir: string
  readonly runtimeSource: 'bot' | 'group'
  readonly effectiveAgentPreset: string
  readonly effectiveRuntimeProfileId?: string
  readonly effectiveModel?: string
  readonly effectiveReasoningEffort?: string
  readonly activeSessionCount: number
  readonly inboundTotal: number
  readonly effectiveCollabEnabled: boolean
  readonly collabSource: EffectiveCollabSource
  readonly effectiveCollabPeerCount: number
  readonly config: LarkGroupConfig
  readonly teamMeta?: LarkGroupTeamMeta
}

export interface LarkScheduleTarget {
  readonly botId: string
  readonly chatId: string
  readonly chatType?: 'group' | 'p2p'
  readonly chatName?: string
  readonly userOpenId?: string
  readonly userName?: string
}

export type LarkScheduleDeliveryMode = 'chat' | 'thread'
export type LarkScheduleNotifyOn = 'non_empty' | 'always' | 'error_only'

export interface LarkScheduleBinding {
  readonly scheduleId: string
  readonly enabled: boolean
  readonly targets: readonly LarkScheduleTarget[]
  readonly deliveryMode: LarkScheduleDeliveryMode
  readonly notifyOn: LarkScheduleNotifyOn
  readonly sendIntermediateMessages?: boolean
  readonly skipNonWorkdays?: boolean
  /** Canonical Feishu union_id of the human member who created this schedule. */
  readonly createdByUnionId?: string
  /** Display name snapshot of the human member who created this schedule. */
  readonly createdByName?: string
  /** Optional explicit member union_id override used when executing this schedule. */
  readonly runAsUnionId?: string
  /**
   * Explicit Owner-controlled opt-in whitelist allowing this schedule to delegate its
   * explicit execution identity (`runAsUnionId || createdByUnionId`) to co-hosted
   * LocalBus peers during handoff or `peer ask` (defaults to false, never crosses hosts).
   */
  readonly delegateCreatorIdentity?: boolean
}

export interface LarkScheduleOriginHint {
  readonly botId: string
  readonly botName: string
  readonly chatType?: 'group' | 'p2p'
  readonly chatId: string
  readonly chatName: string
  readonly userOpenId?: string
  readonly userName?: string
  readonly replyToMessageId?: string
}

export type LarkScheduleTargetSpec =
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

export interface LarkScheduleDeliveryRecord {
  readonly scheduledAt: string
  readonly deliveredAt: string
  readonly messageId: string
  readonly targetSessionId: string
  readonly prompt?: string
}

export interface LarkScheduleHistoryPage {
  readonly id: string
  readonly records: readonly LarkScheduleDeliveryRecord[]
  readonly earlierRecordsUnavailable: boolean
  readonly earlierRecordsPruned: boolean
  readonly retention: { readonly days: number; readonly records: number }
  readonly nextBefore?: string
}

export interface LarkScheduleView {
  readonly id: string
  readonly title: string
  readonly prompt: string
  readonly kind: string
  readonly ruleSummary: string
  readonly status: 'active' | 'paused' | 'ended'
  readonly scheduledAt: string
  readonly executionActive: boolean
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly everySeconds?: number
  readonly afterSeconds?: number
  readonly expression?: string
  readonly rrule?: string
  readonly target?: LarkScheduleTargetSpec
  readonly updatedAt?: string
  readonly deliveryFloorEndsAt?: string
  readonly lastDeliveredAt?: string
  readonly lastTargetSessionId?: string
  readonly lastDeliveryMessageId?: string
  readonly inferredOrigin?: LarkScheduleOriginHint
  readonly configured: boolean
  readonly binding: LarkScheduleBinding
}

export interface LarkCockpitSummary {
  readonly serviceHealthy: boolean
  readonly onlineBots: number
  readonly totalBots: number
  readonly configuredGroups: number
  readonly activeListeners: number
  readonly activeBindings: number
  readonly inbound24h: number
  readonly replied24h: number
  readonly silentSkipped24h: number
  readonly errors24h: number
  readonly peakHourlyCount: number
  readonly successRate24h: number
  readonly avgLatencyMs: number
  readonly p95LatencyMs: number
  readonly interactiveLatencySamples24h?: number
  readonly avgQueueWaitMs24h?: number
  readonly avgExecMs24h?: number
  readonly queuedReplies24h?: number
  readonly proactiveAvgLatencyMs24h?: number
  readonly proactiveSamples24h?: number
}

export interface LarkDiagnosticAlert {
  readonly id: string
  readonly code:
    | 'split_brain'
    | 'storage_integrity'
    | 'wal_bloated'
    | 'bot_disconnected'
    | 'card_callback_missing'
    | 'stale_lock_recovered'
  readonly severity: 'info' | 'warning' | 'error'
  readonly botId?: string
  readonly title: string
  readonly detail: string
  readonly suggestion: string
  readonly actionUrl?: string
  readonly timestampMs: number
}

export interface LarkCockpitPayload {
  readonly summary: LarkCockpitSummary
  readonly alerts?: readonly LarkDiagnosticAlert[]
  readonly pendingApprovals?: readonly import('./approval-policy.js').PendingToolApprovalView[]
  readonly pendingQuestions?: readonly import('./ask-user-service.js').PendingUserQuestionView[]
  readonly hourlySeries: readonly {
    readonly hourKey: string
    readonly label: string
    readonly inbound: number
    readonly replied: number
    readonly silentSkipped: number
    readonly errors: number
    readonly avgLatencyMs: number
  }[]
  readonly botRows: readonly (LarkBotStatus & {
    readonly workspaceName: string
    readonly agentPreset: string
    readonly runtimeProfileId?: string
    readonly model?: string
    readonly inboundTotal: number
    readonly repliedTotal: number
    readonly errorTotal: number
    readonly avgLatencyMs: number
  })[]
  readonly engineDistribution: readonly { readonly engine: string; readonly count: number }[]
  readonly topGroups: readonly {
    readonly key: string
    readonly botId: string
    readonly botName: string
    readonly chatId: string
    readonly chatName: string
    readonly chatType?: 'group' | 'p2p'
    readonly workspaceName: string
    readonly inboundTotal: number
    readonly repliedTotal: number
    readonly activeSessions: number
    readonly lastActiveMs: number
  }[]
  readonly bindings: readonly (LarkSessionBinding & { readonly sessionUrl: string })[]
  readonly recentEvents: readonly LarkAuditEvent[]
  readonly listenerTemplates?: readonly ListenerTemplate[]
  readonly triageDefaults?: {
    readonly defaultSystemPrompt: string
    readonly variables: readonly TriagePromptVariable[]
    readonly toolName: string
    readonly toolSchema: TriageToolSchema
  }
}
