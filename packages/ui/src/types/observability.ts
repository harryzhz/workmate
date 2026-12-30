import type { AuditEvent, DiagnosticAlert } from './core.js'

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

export type RuntimeQuotaWindowKind = 'five_hour' | 'weekly' | 'daily' | 'monthly' | 'other'

export interface RuntimeQuotaWindow {
  id: string
  kind: RuntimeQuotaWindowKind
  label: string
  remainingPct?: number
  resetsAtMs?: number
  remainingAmount?: number
  limitAmount?: number
  disabled?: boolean
}

export interface RuntimeQuotaGroup {
  id: string
  name: string
  description?: string
  windows: RuntimeQuotaWindow[]
}

export interface RuntimeSubscriptionQuotaItem {
  key: string
  runtimeId: string
  runtimeName: string
  profileId?: string
  profileName?: string
  planName?: string
  credits?: {
    balance?: string
    unlimited?: boolean
  }
  status: 'ok' | 'error'
  stale?: boolean
  refreshing?: boolean
  error?: string
  groups: RuntimeQuotaGroup[]
  fetchedAtMs: number
}

export interface RuntimeSubscriptionQuotasPayload {
  nextCursor?: string
  invalidated?: boolean
  generatedAtMs: number
  ttlMs: number
  items: RuntimeSubscriptionQuotaItem[]
}

