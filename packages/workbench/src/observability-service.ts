import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  LarkBotConfig,
  LarkBotStatus,
  TransportDiagnosticsSnapshot,
} from '@workmate/channel-lark'
import { ObservabilityBackfillRunner } from './observability-backfill.js'
import { extractSenderFromUserMessageEvent } from './observability-event-parsers.js'
import type {
  ObservabilityActivityMatrixPayload,
  ObservabilityBotRow,
  ObservabilityChatRow,
  ObservabilityPayload,
  ObservabilityWindow,
} from './observability-types.js'
import {
  MAX_SENDER_TURNS_PER_SESSION,
  ObservabilityLiveEventCollector,
  type SessionSenderState,
} from './observability/live-event-collector.js'
import {
  buildConnectionsMetrics,
  buildLatencyMetrics,
  buildProactiveDetails,
  calcPctRate,
  countFilteredBindings,
  formatRecentErrorEvent,
  indexActiveBindings,
  resolveLatestListenerReflection,
  type ActiveBindingIndex,
  type PayloadFilters,
} from './observability/payload-helpers.js'
import { ObservabilityRuntimeVitalsScanner } from './observability/runtime-vitals-scanner.js'
import type { ExternalUsageLedgerSnapshot } from './runtime-catalog.js'
import type { SplitBrainAlert } from './split-brain-detector.js'
import { compareBotsByName } from './storage/config-repo.js'
import {
  calcDeltaPct,
  calcPercentiles,
  P2P_CHAT_FILTER_VALUE,
  type ObservabilityRepoAggregate,
} from './storage/observability-repo.js'
import type { LarkBridgeStore } from './store.js'
import type {
  BridgeLifecycleStatus,
  LarkAuditEvent,
  LarkDiagnosticAlert,
  LarkDreamSession,
} from './types.js'

export { extractSenderFromUserMessageEvent, MAX_SENDER_TURNS_PER_SESSION }

const RECENT_AUDIT_SCAN_LIMIT = 200
const RECENT_ERROR_SCAN_LIMIT = 120
const RECENT_ERROR_DISPLAY_LIMIT = 12

export interface ObservabilityServiceHost {
  readonly ctx: Context
  readonly dataDir: string
  readonly store: LarkBridgeStore
  readonly startedAtMs: number
  readonly enableBackgroundTimers?: boolean
  readonly listBotStatuses: () => readonly LarkBotStatus[]
  readonly getTransportDiagnostics: (botId: string) => TransportDiagnosticsSnapshot | undefined
  readonly getCachedUserProfile?: (
    botId: string,
    openId: string,
  ) =>
    | {
        readonly openId: string
        readonly unionId?: string
        readonly name?: string
        readonly avatarUrl?: string
      }
    | undefined
  readonly syncGroupMemberProfiles?: (botId: string, chatId: string) => Promise<number>
  readonly listSplitBrainAlerts: () => readonly SplitBrainAlert[]
  readonly getLifecycleStatus: () => BridgeLifecycleStatus
  readonly getConcurrencyStats: () => { readonly activeActors: number; readonly queuedTurns: number }
  readonly getDiagnosticAlerts: () => readonly LarkDiagnosticAlert[]
  readonly getConfiguredScheduleCount: () => number
  readonly readExternalUsageLedger?: (
    runtimeId: string,
    externalId: string,
    options?: { readonly sinceMs?: number; readonly untilMs?: number },
  ) => ExternalUsageLedgerSnapshot | undefined
}

/**
 * Runtime observability facade and multi-dimensional payload DTO projector assembling:
 * - `ObservabilityLiveEventCollector`: live `session/event` attribution & bounded caches
 * - `ObservabilityRuntimeVitalsScanner`: event-loop / process vitals, API timings & async disk scan
 * - `ObservabilityBackfillRunner`: idempotent historical audit & session token backfill
 */
export class ObservabilityService {
  private backfillTimer: ReturnType<typeof setTimeout> | null = null
  private offSessionEvent?: () => void
  private disposed = false

  private readonly liveCollector: ObservabilityLiveEventCollector
  private readonly vitalsScanner: ObservabilityRuntimeVitalsScanner
  private readonly backfillRunner: ObservabilityBackfillRunner

  constructor(private readonly host: ObservabilityServiceHost) {
    this.liveCollector = new ObservabilityLiveEventCollector({
      store: host.store,
      isDisposed: () => this.disposed,
      ...(host.getCachedUserProfile ? { getCachedUserProfile: host.getCachedUserProfile } : {}),
      ...(host.syncGroupMemberProfiles
        ? { syncGroupMemberProfiles: host.syncGroupMemberProfiles }
        : {}),
    })
    this.vitalsScanner = new ObservabilityRuntimeVitalsScanner({
      dataDir: host.dataDir,
      store: host.store,
      startedAtMs: host.startedAtMs,
      isDisposed: () => this.disposed,
      listBotStatuses: host.listBotStatuses,
      getLifecycleStatus: host.getLifecycleStatus,
      getConcurrencyStats: host.getConcurrencyStats,
    })
    this.backfillRunner = new ObservabilityBackfillRunner({
      ctx: host.ctx,
      store: host.store,
      isDisposed: () => this.disposed,
      resolveSessionAttribution: (sessionId) =>
        this.liveCollector.resolveSessionAttribution(sessionId),
      persistExtractedSenderProfile: (botId, sender, ts) =>
        this.liveCollector.persistExtractedSenderProfile(botId, sender, ts),
      hydrateSenderProfilesForChats: (chats, opts) =>
        this.liveCollector.hydrateSenderProfilesForChats(chats, opts),
      getLifecycleStatus: () => host.getLifecycleStatus(),
      ...(host.readExternalUsageLedger
        ? { readExternalUsageLedger: host.readExternalUsageLedger }
        : {}),
    })
  }

  /** Test-internal accessor forwarding to `ObservabilityLiveEventCollector.sessionSenders`. */
  private get sessionSenders(): Map<string, SessionSenderState> {
    return this.liveCollector.sessionSenders
  }

  /** Test-internal helper forwarding to `ObservabilityLiveEventCollector.handleLiveSessionEvent`. */
  private handleLiveSessionEvent(session: Session, event: SessionEvent): void {
    this.liveCollector.handleLiveSessionEvent(session, event)
  }

  recordApiTiming(route: string, durationMs: number): void {
    this.vitalsScanner.recordApiTiming(route, durationMs)
  }

  install(): () => void {
    this.disposed = false

    // 1. Live session/event collector (tokens, model headers, tool calls/errors)
    if (typeof this.host.ctx.on === 'function') {
      this.offSessionEvent = this.host.ctx.on(
        'session/event',
        (session: Session, event: SessionEvent) => {
          if (this.disposed) return
          this.liveCollector.handleLiveSessionEvent(session, event)
        },
        { global: true },
      )
    }

    // 2. Event loop delay & process vitals sampler
    const enableTimers = this.host.enableBackgroundTimers !== false
    this.vitalsScanner.install(enableTimers)

    // 3. Delayed non-blocking historical backfill (audit_events + sessionPersistence)
    if (enableTimers) {
      this.backfillTimer = setTimeout(() => {
        if (!this.disposed) {
          void this.triggerBackfill()
        }
      }, 2_000)
      this.backfillTimer.unref?.()
    }

    return () => this.dispose()
  }

  dispose(): void {
    this.disposed = true
    if (this.offSessionEvent) {
      const fn = this.offSessionEvent
      this.offSessionEvent = undefined
      try {
        fn()
      } catch {
        // Ignore already detached listener.
      }
    }
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer)
      this.backfillTimer = null
    }
    this.vitalsScanner.dispose()
  }

  /**
   * Records a smart-triage evaluation result directly with its exact LLM TokenUsage,
   * avoiding any double-counting with background session persistence backfill.
   */
  recordTriageEvaluation(input: {
    readonly botId: string
    readonly chatId: string
    readonly chatType?: 'group' | 'p2p'
    readonly triageSessionId?: string
    readonly traceId?: string
    readonly senderOpenId?: string
    readonly senderUnionId?: string
    readonly senderName?: string
    readonly senderType?: 'user' | 'bot'
    readonly listenerName?: string
    readonly action: 'silent' | 'quick_reply' | 'handoff'
    readonly fallback?: boolean
    readonly errorCode?: string
    readonly provider?: string
    readonly model?: string
    readonly durationMs: number
    readonly usage?: TokenUsage
    readonly timestampMs?: number
  }): void {
    this.liveCollector.recordTriageEvaluation(input)
  }

  /** Triggers an idempotent asynchronous backfill of historical audit & session token usage. */
  triggerBackfill(): Promise<void> {
    return this.backfillRunner.trigger()
  }

  getActivityMatrix(options: {
    readonly month?: string
    readonly botId?: string
    readonly nowMs?: number
  } = {}): ObservabilityActivityMatrixPayload {
    this.backfillRunner.backfillSqliteTablesOnce()
    return this.host.store.queryObservabilityActivityMatrix(options)
  }

  async getPayload(options: {
    readonly window?: ObservabilityWindow
    readonly botId?: string
    readonly chatId?: string
    readonly senderId?: string
    readonly refreshStorage?: boolean
    readonly nowMs?: number
  } = {}): Promise<ObservabilityPayload> {
    const explicitNowMs = options.nowMs
    const nowMs = explicitNowMs ?? Date.now()
    const filters: PayloadFilters = {
      botId: options.botId?.trim() || '',
      chatId: options.chatId?.trim() || '',
      senderId: options.senderId?.trim() || '',
    }

    // Ensure fast SQLite-only historical backfill (audit_events + triage_sessions) has run at least once.
    this.backfillRunner.backfillSqliteTablesOnce()

    const agg = await this.queryAggregateWithSenderHydration(options.window, filters, explicitNowMs)
    const storage = await this.vitalsScanner.collectStorageTelemetry(Boolean(options.refreshStorage))

    const bots = this.host.store.listBots()
    const botsById = new Map(bots.map((b) => [b.id, b]))
    const statuses = this.host.listBotStatuses()
    const bindings = this.host.store.listBindings()
    const bindingIndex = indexActiveBindings(bindings)
    const liveBindings = countFilteredBindings(bindings, filters, agg.matchedSessionIds)
    const { allBotRows, botRanking, chatRanking } = this.buildBotRowsAndRanking({
      bots,
      botsById,
      statuses,
      botId: filters.botId,
      agg,
      bindingIndex,
    })

    const product = this.buildProductMetrics({
      agg,
      botId: filters.botId,
      botsById,
      liveBindings,
      botRanking,
      chatRanking,
    })
    const { recentErrors, interruptedRecoveries } = this.buildRecentErrorsAndRecoveries({
      agg,
      filters,
      botsById,
    })
    const technical = this.buildTechnicalMetrics({
      agg,
      nowMs,
      allBotRows,
      storage,
      recentErrors,
      interruptedRecoveries,
    })

    return {
      generatedAtMs: nowMs,
      window: agg.window,
      fromMs: agg.fromMs,
      toMs: agg.toMs,
      bucketSpanMs: agg.bucketSpanMs,
      filters: {
        botId: filters.botId,
        chatId: filters.chatId,
        senderId: filters.senderId,
        chats: agg.chatFilterOptions,
        senders: agg.senderFilterOptions,
      },
      backfill: this.backfillRunner.getProgress(),
      product,
      technical,
      series: agg.series,
    }
  }

  private async queryAggregateWithSenderHydration(
    window: ObservabilityWindow | undefined,
    filters: PayloadFilters,
    explicitNowMs: number | undefined,
  ): Promise<ObservabilityRepoAggregate> {
    const managedBotOpenIds = this.host
      .listBotStatuses()
      .map((s) => s.botOpenId?.trim() ?? '')
      .filter(Boolean)
    const queryOptions = {
      ...(window ? { window } : {}),
      ...(filters.botId ? { botId: filters.botId } : {}),
      ...(filters.chatId ? { chatId: filters.chatId } : {}),
      ...(filters.senderId ? { senderId: filters.senderId } : {}),
      ...(explicitNowMs !== undefined ? { nowMs: explicitNowMs } : {}),
      ...(managedBotOpenIds.length > 0 ? { managedBotOpenIds } : {}),
    }
    const agg = this.host.store.queryObservabilityAggregate(queryOptions)
    if (agg.unresolvedSenderChats.length === 0 || !this.host.syncGroupMemberProfiles) {
      return agg
    }
    const updatedProfiles = await this.liveCollector.hydrateSenderProfilesForChats(
      agg.unresolvedSenderChats,
      { maxChats: 6, timeoutMs: 2_500 },
    )
    return updatedProfiles > 0 ? this.host.store.queryObservabilityAggregate(queryOptions) : agg
  }

  private buildBotRowsAndRanking(params: {
    readonly bots: readonly LarkBotConfig[]
    readonly botsById: ReadonlyMap<string, LarkBotConfig>
    readonly statuses: readonly LarkBotStatus[]
    readonly botId: string
    readonly agg: ObservabilityRepoAggregate
    readonly bindingIndex: ActiveBindingIndex
  }): {
    readonly allBotRows: ObservabilityBotRow[]
    readonly botRanking: ObservabilityBotRow[]
    readonly chatRanking: ObservabilityChatRow[]
  } {
    const { bots, botsById, statuses, botId, agg, bindingIndex } = params
    const statusById = new Map(statuses.map((s) => [s.botId, s]))
    const botIdsOrdered = new Set<string>([
      ...bots.map((b) => b.id),
      ...statuses.map((s) => s.botId),
      ...agg.botStats.keys(),
    ])
    const allBotRows: ObservabilityBotRow[] = []
    for (const id of botIdsOrdered) {
      if (botId && id !== botId) continue
      const cfg = botsById.get(id)
      const st = statusById.get(id)
      const stats = agg.botStats.get(id)
      const diag = this.host.getTransportDiagnostics(id)
      const lat = calcPercentiles(stats?.latencies ?? [])
      const replied = stats?.replied ?? 0
      const errors = stats?.errors ?? 0
      const avatarUrl = st?.avatarUrl || cfg?.avatarUrl
      allBotRows.push({
        botId: id,
        name: cfg?.name ?? st?.name ?? id,
        ...(avatarUrl ? { avatarUrl } : {}),
        agentPreset: cfg?.agentPreset ?? 'codex',
        ...(cfg?.runtimeProfileId ? { runtimeProfileId: cfg.runtimeProfileId } : {}),
        ...(cfg?.model ? { model: cfg.model } : {}),
        enabled: cfg?.enabled ?? st?.enabled ?? false,
        connected: st?.connected ?? false,
        sessions: stats?.sessions ?? 0,
        activeBindings: bindingIndex.byBot.get(id) ?? 0,
        inbound: stats?.inbound ?? 0,
        replied,
        silentSkipped: stats?.silentSkipped ?? 0,
        errors,
        successRate: calcPctRate(replied, replied + errors, 100),
        totalTokens: stats?.totalTokens ?? 0,
        inputTokens: stats?.inputTokens ?? 0,
        cacheReadTokens: stats?.cacheReadTokens ?? 0,
        cacheWriteTokens: stats?.cacheWriteTokens ?? 0,
        outputTokens: stats?.outputTokens ?? 0,
        topModels: stats?.topModels ?? [],
        cacheHitRate: calcPctRate(stats?.cacheReadTokens ?? 0, stats?.promptTokens ?? 0),
        avgLatencyMs: lat.avgMs,
        p95LatencyMs: lat.p95Ms,
        ackP50Ms: diag?.ackP50Ms ?? 0,
        ackP95Ms: diag?.ackP95Ms ?? 0,
        ackSamples: diag?.ackSamples ?? 0,
        sdkErrorCount: diag?.sdkErrors.length ?? 0,
        ...(st?.lastEventAtMs ? { lastEventAtMs: st.lastEventAtMs } : {}),
        ...(st?.lastError ? { lastError: st.lastError } : {}),
      })
    }
    allBotRows.sort(compareBotsByName)
    const botRanking = [...allBotRows].sort(
      (a, b) =>
        b.totalTokens - a.totalTokens ||
        b.inbound - a.inbound ||
        b.sessions - a.sessions ||
        compareBotsByName(a, b),
    )
    const chatRanking = agg.chatRanking.map((row) => ({
      ...row,
      activeBindings: botId
        ? (bindingIndex.byBotChat.get(row.botId)?.get(row.chatId) ?? 0)
        : (bindingIndex.byChat.get(row.chatId) ?? 0),
    }))
    return { allBotRows, botRanking, chatRanking }
  }

  private buildRecentErrorsAndRecoveries(params: {
    readonly agg: ObservabilityRepoAggregate
    readonly filters: PayloadFilters
    readonly botsById: ReadonlyMap<string, LarkBotConfig>
  }): {
    readonly recentErrors: LarkAuditEvent[]
    readonly interruptedRecoveries: number
  } {
    const { agg, filters, botsById } = params
    const recentAuditEvents = this.host.store.listEvents(RECENT_AUDIT_SCAN_LIMIT)
    const recentErrors: LarkAuditEvent[] = []
    for (const e of recentAuditEvents.slice(0, RECENT_ERROR_SCAN_LIMIT)) {
      if (e.kind !== 'error') continue
      if (e.timestampMs < agg.fromMs || e.timestampMs > agg.toMs) continue
      if (filters.botId && e.botId !== filters.botId) continue
      if (filters.chatId && filters.chatId !== P2P_CHAT_FILTER_VALUE && e.chatId !== filters.chatId) {
        continue
      }
      if (filters.senderId && (!e.sessionId || !agg.matchedSessionIds.has(e.sessionId))) continue
      recentErrors.push(formatRecentErrorEvent(this.host.store, e, botsById))
      if (recentErrors.length >= RECENT_ERROR_DISPLAY_LIMIT) break
    }

    let interruptedRecoveries = 0
    for (const e of recentAuditEvents) {
      if (
        e.timestampMs >= agg.fromMs &&
        e.kind === 'lifecycle' &&
        /恢复|续跑|重连/.test(e.summary) &&
        (!filters.botId || e.botId === filters.botId)
      ) {
        interruptedRecoveries += 1
      }
    }
    return { recentErrors, interruptedRecoveries }
  }

  private buildProactiveMetrics(params: {
    readonly agg: ObservabilityRepoAggregate
    readonly botId: string
    readonly botsById: ReadonlyMap<string, LarkBotConfig>
    readonly dreamSessions: readonly LarkDreamSession[]
  }): ObservabilityPayload['product']['proactive'] {
    const { agg, botId, botsById, dreamSessions } = params
    const cur = agg.current
    const memoryDetailRaw = this.host.store.getMemoryObservabilityDetail({
      ...(botId ? { botId } : {}),
      fromMs: agg.fromMs,
      toMs: agg.toMs,
      topLimit: 6,
    })
    const allReminders = this.host.store
      .listReminders('all')
      .filter((r) => !botId || r.origin.botId === botId)
    const activeReminders = allReminders.filter((r) => r.status !== 'archived' && !r.archivedAtMs)
    const pendingConfirmReminders = activeReminders.filter((r) => r.status === 'pending_confirm').length
    const delegationReminders = activeReminders.filter((r) => r.kind === 'delegation').length
    const archivedRemindersInWindow = allReminders.filter(
      (r) =>
        typeof r.archivedAtMs === 'number' &&
        r.archivedAtMs >= agg.fromMs &&
        r.archivedAtMs < agg.toMs,
    ).length
    const proactiveDetails = buildProactiveDetails({
      store: this.host.store,
      botId,
      fromMs: agg.fromMs,
      toMs: agg.toMs,
      botsById,
      triggers: agg.triggers,
      dreamSessions,
      memoryDetailRaw,
      delegationReminders,
      archivedRemindersInWindow,
    })

    return {
      scheduleRuns: cur.scheduleRuns,
      reminderRuns: cur.reminderRuns,
      dreamRuns: cur.dreamRuns,
      activeReminders: activeReminders.length,
      pendingConfirmReminders,
      configuredSchedules: this.host.getConfiguredScheduleCount(),
      activeMemories: memoryDetailRaw.activeCount,
      pinnedMemories: memoryDetailRaw.pinnedCount,
      totalMemoryRecalls: memoryDetailRaw.totalRecalls,
      memoryDetail: proactiveDetails.memoryDetail,
      automationDetail: proactiveDetails.automationDetail,
    }
  }

  private buildProductMetrics(params: {
    readonly agg: ObservabilityRepoAggregate
    readonly botId: string
    readonly botsById: ReadonlyMap<string, LarkBotConfig>
    readonly liveBindings: number
    readonly botRanking: readonly ObservabilityBotRow[]
    readonly chatRanking: readonly ObservabilityChatRow[]
  }): ObservabilityPayload['product'] {
    const { agg, botId, botsById, liveBindings, botRanking, chatRanking } = params
    const cur = agg.current
    const prev = agg.previous
    const promptTokens = cur.inputTokens + cur.cacheReadTokens + cur.cacheWriteTokens
    const triageLat = calcPercentiles(cur.triageLatencies)
    const activeSessionsInWindow = Math.max(cur.sessions.size, agg.createdSessionsInWindow)
    const prevSessionsInWindow = Math.max(prev.sessions.size, agg.prevCreatedSessions)
    const dreamSessions = this.host.store.listDreamSessions?.(botId || undefined) ?? []
    const latestReflection = resolveLatestListenerReflection(dreamSessions, botId, botsById)
    const listeners = latestReflection
      ? { ...agg.listeners, latestReflection }
      : agg.listeners
    const proactive = this.buildProactiveMetrics({ agg, botId, botsById, dreamSessions })

    const replyScopedTokens = Math.max(0, cur.totalTokens - cur.backgroundTokens)
    return {
      tokens: {
        total: cur.totalTokens,
        input: cur.inputTokens,
        output: cur.outputTokens,
        cacheRead: cur.cacheReadTokens,
        cacheWrite: cur.cacheWriteTokens,
        reasoning: cur.reasoningTokens,
        cacheHitRate: calcPctRate(cur.cacheReadTokens, promptTokens),
        avgPerReply: cur.replied > 0 ? Math.round(replyScopedTokens / cur.replied) : 0,
        deltaPct: calcDeltaPct(cur.totalTokens, prev.totalTokens),
      },
      sessions: {
        activeInWindow: activeSessionsInWindow,
        createdInWindow: agg.createdSessionsInWindow,
        archivedInWindow: agg.archivedSessionsInWindow,
        liveBindings,
        deltaPct: calcDeltaPct(activeSessionsInWindow, prevSessionsInWindow),
      },
      traffic: {
        inbound: cur.inbound,
        replied: cur.replied,
        silentSkipped: cur.silentSkipped,
        ignored: cur.ignored,
        errors: cur.errors,
        llmSteps: cur.llmSteps,
        toolCalls: cur.toolCalls,
        toolErrors: cur.toolErrors,
        toolErrorRate: calcPctRate(cur.toolErrors, cur.toolCalls),
        deltaPct: calcDeltaPct(cur.inbound, prev.inbound),
      },
      triage: {
        total: cur.triageTotal,
        silent: cur.triageSilent,
        quickReply: cur.triageQuickReply,
        handoff: cur.triageHandoff,
        fallback: cur.triageFallback,
        deflectRate: calcPctRate(cur.triageSilent + cur.triageQuickReply, cur.triageTotal),
        avgLatencyMs: triageLat.avgMs,
        p95LatencyMs: triageLat.p95Ms,
        totalTokens: cur.triageTokens,
      },
      proactive,
      models: agg.models,
      agents: agg.agents,
      triggers: agg.triggers,
      listeners,
      heatmap: agg.heatmap,
      botRanking,
      chatRanking,
      senderRanking: agg.senderRanking,
    }
  }

  private buildTechnicalMetrics(params: {
    readonly agg: ObservabilityRepoAggregate
    readonly nowMs: number
    readonly allBotRows: readonly ObservabilityBotRow[]
    readonly storage: ObservabilityPayload['technical']['storage']
    readonly recentErrors: readonly LarkAuditEvent[]
    readonly interruptedRecoveries: number
  }): ObservabilityPayload['technical'] {
    const { agg, nowMs, allBotRows, storage, recentErrors, interruptedRecoveries } = params
    const cur = agg.current
    const prev = agg.previous
    const curDenom = cur.replied + cur.errors
    const prevDenom = prev.replied + prev.errors
    const curSuccessRate = calcPctRate(cur.replied, curDenom, 100)
    const prevSuccessRate = calcPctRate(prev.replied, prevDenom, 100)

    return {
      sla: {
        successRate: curSuccessRate,
        deltaPct:
          prevDenom > 0
            ? Math.round((curSuccessRate - prevSuccessRate) * 10) / 10
            : null,
        errorRate: calcPctRate(cur.errors, curDenom),
        triageFallbackRate: calcPctRate(cur.triageFallback, cur.triageTotal),
        toolErrorRate: calcPctRate(cur.toolErrors, cur.toolCalls),
        totalErrors: cur.errors,
        abortedTurns: cur.abortedTurns,
        interruptedRecoveries,
      },
      latency: buildLatencyMetrics(agg),
      connections: buildConnectionsMetrics(allBotRows, this.host.listSplitBrainAlerts()),
      runtime: this.vitalsScanner.buildRuntimeMetrics(nowMs),
      storage,
      database: {
        ...this.host.store.getDatabasePerfSnapshot(),
        apiRoutes: this.vitalsScanner.getApiPerfSnapshot(),
      },
      errors: {
        breakdown: agg.errors,
        recent: recentErrors,
      },
      alerts: this.host.getDiagnosticAlerts(),
    }
  }
}
