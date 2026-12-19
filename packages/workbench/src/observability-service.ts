import { existsSync } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  resolveEffectiveAgentRuntime,
  type LarkBotConfig,
  type LarkBotStatus,
  type TransportDiagnosticsSnapshot,
} from '@workmate/channel-lark'
import { assessWalBloat } from './diagnostics.js'
import {
  formatChatDisplayName,
  isInternalChatId,
  isReadableChatName,
} from './storage/chat-target-resolver.js'
import { ObservabilityBackfillRunner } from './observability-backfill.js'
import {
  extractMessageSource,
  extractModelSelectionFromEvent,
  extractOriginFromSessionEvent,
  extractSenderFromUserMessageEvent,
  formatClockLabel,
  isToolResultErrorEventData,
  normalizeTokenUsage,
  readHeaderAgentPreset,
  SessionStepReplayCollector,
  type ExtractedTurnSender,
  type SessionStepAttribution,
} from './observability-event-parsers.js'
import type {
  ObservabilityActivityMatrixPayload,
  ObservabilityBotRow,
  ObservabilityChatRow,
  ObservabilityListenerReflection,
  ObservabilityMemoryInsightDetail,
  ObservabilityPayload,
  ObservabilityProactiveAutomationDetail,
  ObservabilityRecentDreamItem,
  ObservabilityTriggerBreakdown,
  ObservabilityWindow,
  ProcessVitalPoint,
  StorageCategoryEntry,
} from './observability-types.js'
import type { ExternalUsageLedgerSnapshot } from './runtime-catalog.js'
import type { SplitBrainAlert } from './split-brain-detector.js'
import {
  calcDeltaPct,
  calcPercentiles,
  P2P_CHAT_FILTER_VALUE,
  type ObservabilityRepoAggregate,
} from './storage/observability-repo.js'
import { compareBotsByName } from './storage/config-repo.js'
import { DB_FILENAME, type StorageStats } from './storage/database.js'
import type { LarkBridgeStore } from './store.js'
import type {
  BridgeLifecycleStatus,
  LarkAuditEvent,
  LarkDiagnosticAlert,
  LarkDreamSession,
  LarkSessionBinding,
} from './types.js'

export { extractSenderFromUserMessageEvent }

const STORAGE_SCAN_CACHE_TTL_MS = 60_000
const STORAGE_MAX_DEPTH = 6
const STORAGE_MAX_ENTRIES_PER_ROOT = 12_000
const VITALS_SAMPLE_INTERVAL_MS = 60_000
const VITALS_MAX_POINTS = 60
const MAX_MODEL_CACHE_SESSIONS = 1000
export const MAX_SENDER_TURNS_PER_SESSION = 256
const RECENT_AUDIT_SCAN_LIMIT = 200
const RECENT_ERROR_SCAN_LIMIT = 120
const RECENT_ERROR_DISPLAY_LIMIT = 12

interface ActiveBindingIndex {
  readonly byBot: ReadonlyMap<string, number>
  readonly byChat: ReadonlyMap<string, number>
  readonly byBotChat: ReadonlyMap<string, ReadonlyMap<string, number>>
}

interface PayloadFilters {
  readonly botId: string
  readonly chatId: string
  readonly senderId: string
}

function calcPctRate(numerator: number, denominator: number, zeroFallback = 0): number {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : zeroFallback
}

function indexActiveBindings(bindings: readonly LarkSessionBinding[]): ActiveBindingIndex {
  const byBot = new Map<string, number>()
  const byChat = new Map<string, number>()
  const byBotChat = new Map<string, Map<string, number>>()
  for (const b of bindings) {
    byBot.set(b.botId, (byBot.get(b.botId) ?? 0) + 1)
    byChat.set(b.chatId, (byChat.get(b.chatId) ?? 0) + 1)
    let chatCounts = byBotChat.get(b.botId)
    if (!chatCounts) {
      chatCounts = new Map<string, number>()
      byBotChat.set(b.botId, chatCounts)
    }
    chatCounts.set(b.chatId, (chatCounts.get(b.chatId) ?? 0) + 1)
  }
  return { byBot, byChat, byBotChat }
}

function countFilteredBindings(
  bindings: readonly LarkSessionBinding[],
  filters: PayloadFilters,
  matchedSessionIds: ReadonlySet<string>,
): number {
  let count = 0
  for (const b of bindings) {
    if (filters.botId && b.botId !== filters.botId) continue
    if (filters.chatId === P2P_CHAT_FILTER_VALUE) {
      if (!(b.chatType === 'p2p' || b.trigger === 'p2p')) continue
    } else if (filters.chatId && b.chatId !== filters.chatId) {
      continue
    }
    if (filters.senderId && !matchedSessionIds.has(b.sessionId) && b.userOpenId !== filters.senderId) {
      continue
    }
    count += 1
  }
  return count
}

function resolveLatestListenerReflection(
  dreamSessions: readonly LarkDreamSession[],
  botId: string,
  botsById: ReadonlyMap<string, { readonly name: string }>,
): ObservabilityListenerReflection | undefined {
  for (const ds of dreamSessions) {
    if (ds.status !== 'succeeded') continue
    if (botId && ds.botId !== botId) continue
    if (!ds.proactiveStats?.ruleReflectionRan) continue
    const summary = ds.proactiveStats.ruleReflectionSummary?.trim() || ds.summary?.trim() || ''
    if (!summary) continue
    return {
      botId: ds.botId,
      botName: ds.botName || botsById.get(ds.botId)?.name || ds.botId,
      dateKey: ds.dateKey,
      sessionId: ds.sessionId,
      evaluatedRules: ds.proactiveStats.rulesEvaluated ?? 0,
      suggestionsCount: ds.proactiveStats.ruleSuggestionsCount ?? 0,
      summary,
      generatedAtMs: ds.lastActivityMs,
    }
  }
  return undefined
}

type SessionAttribution = SessionStepAttribution

interface SessionModelState {
  provider: string
  model: string
}

interface StorageScanSnapshot {
  readonly scannedAtMs: number
  readonly totalBytes: number
  readonly bridgeBytes: number
  readonly dshBytes: number
  readonly categories: readonly StorageCategoryEntry[]
}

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

async function measureDirectoryAsync(
  targetPath: string,
  excludeNames?: ReadonlySet<string>,
): Promise<{ readonly bytes: number; readonly fileCount: number }> {
  if (!existsSync(targetPath)) return { bytes: 0, fileCount: 0 }
  let bytes = 0
  let fileCount = 0
  let visited = 0

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > STORAGE_MAX_DEPTH || visited >= STORAGE_MAX_ENTRIES_PER_ROOT) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= STORAGE_MAX_ENTRIES_PER_ROOT) break
      if (depth === 0 && excludeNames?.has(entry.name)) continue
      visited += 1
      const fullPath = join(dir, entry.name)
      try {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1)
        } else if (entry.isFile()) {
          const st = await lstat(fullPath)
          bytes += st.size
          fileCount += 1
        }
      } catch {
        // Ignore transient or permission-denied entries.
      }
    }
  }

  try {
    const rootStat = await stat(targetPath)
    if (rootStat.isFile()) {
      return { bytes: rootStat.size, fileCount: 1 }
    }
    if (rootStat.isDirectory()) {
      await walk(targetPath, 0)
    }
  } catch {
    return { bytes: 0, fileCount: 0 }
  }
  return { bytes, fileCount }
}

async function safeFileSizeAsync(filePath: string): Promise<number> {
  try {
    const st = await stat(filePath)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

interface SessionSenderState {
  currentTurn?: number
  latest: ExtractedTurnSender | null
  hasObservedUserMessage: boolean
  readonly byTurn: Map<number, ExtractedTurnSender | null>
}

/**
 * Runtime observability collector, historical session token backfill engine,
 * process vitals monitor, and async storage telemetry projector.
 */
export class ObservabilityService {
  private readonly sessionModels = new Map<string, SessionModelState>()
  private readonly sessionPresets = new Map<string, string>()
  private readonly sessionSenders = new Map<string, SessionSenderState>()
  private readonly sessionAttrCache = new Map<string, SessionAttribution | null>()
  private readonly liveCatchupChecked = new Set<string>()
  private readonly vitals: ProcessVitalPoint[] = []
  private eventLoopMonitor?: IntervalHistogram
  private vitalsTimer: ReturnType<typeof setInterval> | null = null
  private backfillTimer: ReturnType<typeof setTimeout> | null = null
  private offSessionEvent?: () => void
  private disposed = false

  private storageCache: StorageScanSnapshot | null = null
  private storageScanInFlight: Promise<StorageScanSnapshot> | null = null
  private storageStatsCache: { readonly stats: StorageStats; readonly fetchedAtMs: number } | null =
    null
  private readonly backfillRunner: ObservabilityBackfillRunner

  private readonly apiRouteTimings = new Map<
    string,
    { count: number; totalMs: number; maxMs: number; lastAtMs: number; ring: number[]; cursor: number }
  >()

  constructor(private readonly host: ObservabilityServiceHost) {
    this.backfillRunner = new ObservabilityBackfillRunner({
      ctx: host.ctx,
      store: host.store,
      isDisposed: () => this.disposed,
      resolveSessionAttribution: (sessionId) => this.resolveSessionAttribution(sessionId),
      persistExtractedSenderProfile: (botId, sender, ts) =>
        this.persistExtractedSenderProfile(botId, sender, ts),
      hydrateSenderProfilesForChats: (chats, opts) =>
        this.hydrateSenderProfilesForChats(chats, opts),
      getLifecycleStatus: () => host.getLifecycleStatus(),
      ...(host.readExternalUsageLedger
        ? { readExternalUsageLedger: host.readExternalUsageLedger }
        : {}),
    })
  }

  recordApiTiming(route: string, durationMs: number): void {
    const key = route.trim()
    if (!key) return
    const ms = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
    const now = Date.now()
    let entry = this.apiRouteTimings.get(key)
    if (!entry) {
      if (this.apiRouteTimings.size >= 40) return
      entry = { count: 0, totalMs: 0, maxMs: 0, lastAtMs: now, ring: [], cursor: 0 }
      this.apiRouteTimings.set(key, entry)
    }
    entry.count += 1
    entry.totalMs += ms
    if (ms > entry.maxMs) entry.maxMs = ms
    entry.lastAtMs = now
    if (entry.ring.length < 120) {
      entry.ring.push(ms)
    } else {
      entry.ring[entry.cursor] = ms
      entry.cursor = (entry.cursor + 1) % 120
    }
  }

  private getApiPerfSnapshot() {
    const round2 = (n: number) => Math.round(n * 100) / 100
    return [...this.apiRouteTimings.entries()]
      .map(([route, s]) => {
        const sorted = [...s.ring].sort((a, b) => a - b)
        const pick = (q: number) =>
          sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1))] ?? 0
        return {
          route,
          count: s.count,
          avgMs: round2(s.totalMs / Math.max(1, s.count)),
          p50Ms: round2(pick(0.5)),
          p95Ms: round2(pick(0.95)),
          maxMs: round2(s.maxMs),
          lastAtMs: s.lastAtMs,
        }
      })
      .sort((a, b) => b.p95Ms - a.p95Ms || b.avgMs - a.avgMs)
      .slice(0, 10)
  }

  install(): () => void {
    this.disposed = false

    // 1. Live session/event collector (tokens, model headers, tool calls/errors)
    if (typeof this.host.ctx.on === 'function') {
      this.offSessionEvent = this.host.ctx.on(
        'session/event',
        (session: Session, event: SessionEvent) => {
          if (this.disposed) return
          this.handleLiveSessionEvent(session, event)
        },
        { global: true },
      )
    }

    // 2. Event loop delay & process vitals sampler
    try {
      this.eventLoopMonitor = monitorEventLoopDelay({ resolution: 20 })
      this.eventLoopMonitor.enable()
    } catch {
      this.eventLoopMonitor = undefined
    }
    this.sampleVitalsNow()

    if (this.host.enableBackgroundTimers !== false) {
      this.vitalsTimer = setInterval(() => {
        if (!this.disposed) this.sampleVitalsNow()
      }, VITALS_SAMPLE_INTERVAL_MS)
      this.vitalsTimer.unref?.()

      // 3. Delayed non-blocking historical backfill (audit_events + sessionPersistence)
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
    if (this.vitalsTimer) {
      clearInterval(this.vitalsTimer)
      this.vitalsTimer = null
    }
    if (this.backfillTimer) {
      clearTimeout(this.backfillTimer)
      this.backfillTimer = null
    }
    if (this.eventLoopMonitor) {
      try {
        this.eventLoopMonitor.disable()
      } catch {
        // Ignore.
      }
      this.eventLoopMonitor = undefined
    }
    this.storageStatsCache = null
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
    const id = input.triageSessionId
      ? `triage:${input.triageSessionId}`
      : `triage_trace:${input.traceId || randomUUID()}`
    const tokens = normalizeTokenUsage(input.usage)
    const now = input.timestampMs ?? Date.now()
    const openId = input.senderOpenId?.trim() || ''
    const cached = openId ? this.host.getCachedUserProfile?.(input.botId, openId) : undefined
    const unionId = input.senderUnionId?.trim() || cached?.unionId?.trim() || ''
    const senderName = input.senderName?.trim() || cached?.name?.trim() || ''
    const senderId = unionId || openId
    const senderType: 'user' | 'bot' | undefined =
      senderId || senderName ? (input.senderType === 'bot' ? 'bot' : 'user') : undefined
    if (openId && (unionId || senderName || cached?.avatarUrl)) {
      this.host.store.upsertSenderProfile({
        botId: input.botId,
        openId,
        ...(unionId ? { unionId } : {}),
        ...(senderName ? { name: senderName } : {}),
        ...(cached?.avatarUrl ? { avatarUrl: cached.avatarUrl } : {}),
        ...(senderType ? { senderType } : {}),
        updatedAtMs: now,
      })
    }
    this.host.store.recordUsageEvent({
      id,
      timestampMs: now,
      recordKind: 'triage',
      botId: input.botId,
      chatId: input.chatId,
      chatType: input.chatType ?? 'group',
      ...(input.triageSessionId ? { sessionId: input.triageSessionId } : {}),
      ...(senderId ? { senderId } : {}),
      ...(senderName ? { senderName } : {}),
      ...(senderType ? { senderType } : {}),
      trigger: 'triage',
      ...(input.listenerName ? { listenerName: input.listenerName } : {}),
      ...(input.provider ? { provider: input.provider } : {}),
      ...(input.model ? { model: input.model } : {}),
      outcome: input.fallback ? 'fallback' : input.action,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      latencyMs: input.durationMs,
      ...tokens,
    })
    if (input.triageSessionId) {
      // Mark high watermark so historical persistence backfill will not double-count triage steps.
      this.host.store.observabilityRepo.setSessionWatermark(
        input.triageSessionId,
        Number.MAX_SAFE_INTEGER,
        now,
      )
    }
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
    const storage = await this.collectStorageTelemetry(Boolean(options.refreshStorage))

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
    const updatedProfiles = await this.hydrateSenderProfilesForChats(agg.unresolvedSenderChats, {
      maxChats: 6,
      timeoutMs: 2_500,
    })
    return updatedProfiles > 0 ? this.host.store.queryObservabilityAggregate(queryOptions) : agg
  }

  private async collectStorageTelemetry(
    refreshStorage: boolean,
  ): Promise<ObservabilityPayload['technical']['storage']> {
    const storageStats = this.getCachedStorageStats(refreshStorage)
    const storageScan = await this.getStorageScan(refreshStorage, storageStats)
    const integrity = refreshStorage
      ? this.host.store.runIntegrityCheck({ force: true })
      : (this.host.store.getCachedIntegrityCheck?.() ?? {
          ok: true,
          messages: [],
          foreignKeyErrors: 0,
        })
    const walCheck = assessWalBloat(storageStats)
    const tables = Object.entries(storageStats.tableCounts)
      .map(([table, rows]) => ({ table, rows: Number(rows) || 0 }))
      .sort((a, b) => b.rows - a.rows)

    return {
      scannedAtMs: storageScan.scannedAtMs,
      totalBytes: storageScan.totalBytes,
      bridgeBytes: storageScan.bridgeBytes,
      dshBytes: storageScan.dshBytes,
      dbBytes: storageStats.dbBytes,
      walBytes: storageStats.walBytes,
      shmBytes: storageStats.shmBytes,
      walBloated: walCheck.bloated,
      walDetail: walCheck.bloated
        ? walCheck.detail
        : `WAL ${walCheck.walMb} MB / 主库 ${walCheck.dbMb} MB，状态健康`,
      journalMode: storageStats.journalMode,
      schemaVersion: storageStats.schemaVersion,
      pageCount: storageStats.pageCount,
      pageSize: storageStats.pageSize,
      integrityOk: integrity.ok && integrity.foreignKeyErrors === 0,
      foreignKeyErrors: integrity.foreignKeyErrors,
      categories: storageScan.categories,
      tables,
    }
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
      recentErrors.push(this.formatRecentErrorEvent(e, botsById))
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

  private formatRecentErrorEvent(
    e: LarkAuditEvent,
    botsById: ReadonlyMap<string, LarkBotConfig>,
  ): LarkAuditEvent {
    const bot = botsById.get(e.botId)
    const botDisplay = e.botName?.trim() || bot?.name || e.botId
    let nextChatName = e.chatName
    if (e.chatId) {
      if (isInternalChatId(e.chatId)) {
        nextChatName = e.chatId.startsWith('dream:') ? 'Auto-Dream' : '系统任务'
      } else if (!isReadableChatName(e.chatName, e.chatId)) {
        const resolved = this.host.store.resolveChatTarget?.(e.botId, e.chatId)
        nextChatName = resolved ? formatChatDisplayName(resolved) : '未命名群聊'
      }
    }
    const nextSummary = /\bcli_[a-zA-Z0-9_-]+\b/.test(e.summary)
      ? e.summary.replace(/\bcli_[a-zA-Z0-9_-]+\b/g, botDisplay)
      : e.summary
    if (nextChatName === e.chatName && nextSummary === e.summary) return e
    return {
      ...e,
      ...(nextChatName ? { chatName: nextChatName } : {}),
      summary: nextSummary,
    }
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
    const proactiveDetails = this.buildProactiveDetails({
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

  private buildConnectionsMetrics(
    allBotRows: readonly ObservabilityBotRow[],
  ): ObservabilityPayload['technical']['connections'] {
    const splitBrains = this.host.listSplitBrainAlerts()
    const enabledBots = allBotRows.filter((b) => b.enabled)
    const onlineBots = enabledBots.filter((b) => b.connected).length
    const ackP50Values = allBotRows.filter((b) => b.ackSamples > 0).map((b) => b.ackP50Ms)
    const avgAckP50Ms =
      ackP50Values.length > 0
        ? Math.round(ackP50Values.reduce((a, b) => a + b, 0) / ackP50Values.length)
        : 0
    const maxAckP95Ms = allBotRows.reduce((max, b) => Math.max(max, b.ackP95Ms), 0)
    const totalSdkErrors = allBotRows.reduce((sum, b) => sum + b.sdkErrorCount, 0)

    return {
      onlineBots,
      enabledBots: enabledBots.length,
      totalBots: allBotRows.length,
      avgAckP50Ms,
      maxAckP95Ms,
      totalSdkErrors,
      splitBrainCount: splitBrains.length,
      bots: allBotRows,
    }
  }

  private buildRuntimeMetrics(nowMs: number): ObservabilityPayload['technical']['runtime'] {
    const lifecycle = this.host.getLifecycleStatus()
    const concurrency = this.host.getConcurrencyStats()
    const mem = process.memoryUsage()

    return {
      phase: lifecycle.phase,
      draining: lifecycle.draining,
      pid: process.pid,
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSec: Math.max(0, Math.round((nowMs - this.host.startedAtMs) / 1000)),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      eventLoopMeanMs: this.readHistogramMs(this.eventLoopMonitor?.mean),
      eventLoopP95Ms: this.readHistogramMs(this.eventLoopMonitor?.percentile(95)),
      eventLoopMaxMs: this.readHistogramMs(this.eventLoopMonitor?.max),
      activeTurns: lifecycle.activeTurns.length,
      activeTriageCount: lifecycle.activeTriageCount,
      activeRemindersCount: lifecycle.activeRemindersCount,
      activeDreamingCount: lifecycle.activeDreamingCount,
      persistedPendingTurns: lifecycle.persistedPendingTurns,
      activeActors: concurrency.activeActors,
      queuedTurns: concurrency.queuedTurns,
      vitalsSeries: [...this.vitals],
    }
  }

  private buildLatencyMetrics(
    agg: ObservabilityRepoAggregate,
  ): ObservabilityPayload['technical']['latency'] {
    const cur = agg.current
    const prev = agg.previous
    const curLat = calcPercentiles(cur.latencies)
    const prevLat = calcPercentiles(prev.latencies)
    const curQueueLat = calcPercentiles(cur.queueWaitLatencies)
    const curExecLat = calcPercentiles(cur.execLatencies)
    const curProactiveLat = calcPercentiles(cur.proactiveLatencies)

    return {
      samples: curLat.samples,
      avgMs: curLat.avgMs,
      p50Ms: curLat.p50Ms,
      p75Ms: curLat.p75Ms,
      p95Ms: curLat.p95Ms,
      p99Ms: curLat.p99Ms,
      maxMs: curLat.maxMs,
      deltaP95Pct: calcDeltaPct(curLat.p95Ms, prevLat.p95Ms),
      histogram: agg.latencyHistogram,
      breakdown: {
        queueWait: {
          samples: curQueueLat.samples,
          queuedCount: cur.queuedTurnCount,
          avgMs: curQueueLat.avgMs,
          p95Ms: curQueueLat.p95Ms,
          maxMs: curQueueLat.maxMs,
        },
        exec: {
          samples: curExecLat.samples,
          avgMs: curExecLat.avgMs,
          p95Ms: curExecLat.p95Ms,
          maxMs: curExecLat.maxMs,
        },
        proactive: {
          samples: curProactiveLat.samples,
          avgMs: curProactiveLat.avgMs,
          p95Ms: curProactiveLat.p95Ms,
          maxMs: curProactiveLat.maxMs,
        },
      },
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
      latency: this.buildLatencyMetrics(agg),
      connections: this.buildConnectionsMetrics(allBotRows),
      runtime: this.buildRuntimeMetrics(nowMs),
      storage,
      database: {
        ...this.host.store.getDatabasePerfSnapshot(),
        apiRoutes: this.getApiPerfSnapshot(),
      },
      errors: {
        breakdown: agg.errors,
        recent: recentErrors,
      },
      alerts: this.host.getDiagnosticAlerts(),
    }
  }

  // ── Live Session Event Capture ────────────────────────────────────────────

  private handleLiveSessionEvent(session: Session, event: SessionEvent): void {
    const sid = String(session.id)
    if (event.type === 'turn/start') {
      const turn = Number((event.data as { turn?: unknown } | undefined)?.turn)
      if (Number.isFinite(turn)) {
        const state = this.getOrCreateSessionSenderState(sid)
        state.currentTurn = turn
      }
      return
    }
    if (event.type === 'user/message') {
      const state = this.getOrCreateSessionSenderState(sid)
      const extracted = extractSenderFromUserMessageEvent(event)
      state.latest = extracted
      state.hasObservedUserMessage = true
      const rawTurn = (event.data as { turn?: unknown } | undefined)?.turn
      const turn =
        typeof rawTurn === 'number' && Number.isFinite(rawTurn) ? rawTurn : state.currentTurn
      if (turn !== undefined) {
        this.recordSessionTurnSender(state, turn, extracted)
      }
      if (extracted?.openId) {
        const attr = this.resolveSessionAttribution(sid, session)
        if (attr) {
          this.persistExtractedSenderProfile(attr.botId, extracted, event.time)
        }
      }
      return
    }

    const metaUpdate = extractModelSelectionFromEvent(event)
    if (metaUpdate) {
      if (metaUpdate.agentPreset) {
        this.rememberSessionPreset(sid, metaUpdate.agentPreset)
      }
      if (metaUpdate.provider || metaUpdate.model) {
        const prev = this.sessionModels.get(sid)
        this.rememberSessionModel(
          sid,
          metaUpdate.provider || prev?.provider || '',
          metaUpdate.model || prev?.model || '',
        )
      }
      return
    }

    if (event.type === 'assistant/message') {
      const attr = this.resolveSessionAttribution(sid, session)
      if (!attr) return
      const data = event.data as {
        turn?: number
        usage?: TokenUsage
        message?: {
          content?: readonly { type?: string }[]
          source?: { provider?: unknown; model?: unknown }
        }
      }
      const toolCalls = (data.message?.content ?? []).filter((b) => b?.type === 'tool-call').length
      const tokens = normalizeTokenUsage(data.usage)
      if (tokens.totalTokens === 0 && toolCalls === 0) return

      const msgSource = extractMessageSource(data)
      const modelState = this.resolveLiveSessionModel(sid, session)
      const resolvedProvider = msgSource.provider || modelState?.provider || ''
      const resolvedModel = msgSource.model || modelState?.model || attr.model || ''
      if (msgSource.provider || msgSource.model) {
        this.rememberSessionModel(sid, resolvedProvider, resolvedModel)
      }
      const resolvedPreset =
        this.sessionPresets.get(sid) || readHeaderAgentPreset(session.header) || attr.agentPreset
      const resolvedSender = this.resolveLiveSessionSender(sid, attr.botId, data.turn, session)
      const seq = Number(event.seq ?? 0)
      const ts = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now()
      this.catchUpEarlierLiveSessionSteps(sid, session, attr, seq)
      this.host.store.recordUsageEvent({
        id: `step:${sid}:${seq}`,
        timestampMs: ts,
        recordKind: 'llm_step',
        botId: attr.botId,
        chatId: attr.chatId,
        chatType: attr.chatType,
        sessionId: sid,
        ...(resolvedSender?.senderId ? { senderId: resolvedSender.senderId } : {}),
        ...(resolvedSender?.senderName ? { senderName: resolvedSender.senderName } : {}),
        ...(resolvedSender ? { senderType: resolvedSender.senderType } : {}),
        trigger: attr.trigger,
        agentPreset: resolvedPreset,
        provider: resolvedProvider,
        model: resolvedModel,
        outcome: 'completed',
        ...tokens,
        toolCalls,
      })
      this.host.store.observabilityRepo.setSessionWatermark(sid, seq, ts)
      return
    }

    if (event.type === 'tool/result') {
      const data = event.data as { turn?: number; name?: string }
      if (!isToolResultErrorEventData(data)) return
      const attr = this.resolveSessionAttribution(sid, session)
      if (!attr) return
      const modelState = this.resolveLiveSessionModel(sid, session)
      const resolvedPreset =
        this.sessionPresets.get(sid) || readHeaderAgentPreset(session.header) || attr.agentPreset
      const resolvedSender = this.resolveLiveSessionSender(sid, attr.botId, data.turn, session)
      const seq = Number(event.seq ?? 0)
      const ts = typeof event.time === 'number' && Number.isFinite(event.time) ? event.time : Date.now()
      this.catchUpEarlierLiveSessionSteps(sid, session, attr, seq)
      this.host.store.recordUsageEvent({
        id: `toolerr:${sid}:${seq}`,
        timestampMs: ts,
        recordKind: 'llm_step',
        botId: attr.botId,
        chatId: attr.chatId,
        chatType: attr.chatType,
        sessionId: sid,
        ...(resolvedSender?.senderId ? { senderId: resolvedSender.senderId } : {}),
        ...(resolvedSender?.senderName ? { senderName: resolvedSender.senderName } : {}),
        ...(resolvedSender ? { senderType: resolvedSender.senderType } : {}),
        trigger: attr.trigger,
        agentPreset: resolvedPreset,
        provider: modelState?.provider ?? '',
        model: modelState?.model || attr.model || '',
        outcome: 'completed',
        errorCode: 'tool_error',
        toolErrors: 1,
      })
      this.host.store.observabilityRepo.setSessionWatermark(sid, seq, ts)
    }
  }

  private recordSessionTurnSender(
    state: SessionSenderState,
    turn: number,
    sender: ExtractedTurnSender | null,
  ): void {
    if (state.byTurn.has(turn)) {
      state.byTurn.delete(turn)
    }
    state.byTurn.set(turn, sender)
    while (state.byTurn.size > MAX_SENDER_TURNS_PER_SESSION) {
      const oldestTurn = state.byTurn.keys().next().value
      if (oldestTurn === undefined) break
      state.byTurn.delete(oldestTurn)
    }
  }

  private getOrCreateSessionSenderState(sessionId: string): SessionSenderState {
    let state = this.sessionSenders.get(sessionId)
    if (state) {
      this.sessionSenders.delete(sessionId)
      this.sessionSenders.set(sessionId, state)
      return state
    }
    state = { latest: null, hasObservedUserMessage: false, byTurn: new Map() }
    this.sessionSenders.set(sessionId, state)
    while (this.sessionSenders.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionSenders.keys().next().value
      if (!oldest) break
      this.sessionSenders.delete(oldest)
    }
    return state
  }

  private persistExtractedSenderProfile(
    botId: string,
    sender: ExtractedTurnSender,
    timestampMs?: number,
  ): void {
    if (!sender.openId) return
    const cached = this.host.getCachedUserProfile?.(botId, sender.openId)
    const unionId = sender.unionId || cached?.unionId || ''
    const name = sender.senderName || cached?.name || ''
    const avatarUrl = cached?.avatarUrl || ''
    if (!unionId && !name && !avatarUrl && sender.senderType === 'user') return
    this.host.store.upsertSenderProfile({
      botId,
      openId: sender.openId,
      ...(unionId ? { unionId } : {}),
      ...(name ? { name } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
      senderType: sender.senderType,
      ...(typeof timestampMs === 'number' && Number.isFinite(timestampMs)
        ? { updatedAtMs: timestampMs }
        : {}),
    })
  }

  private enrichExtractedSender(
    botId: string,
    sender: ExtractedTurnSender | null,
  ): ExtractedTurnSender | null {
    if (!sender) return null
    if (!sender.openId) return sender
    const cached = this.host.getCachedUserProfile?.(botId, sender.openId)
    if (!cached) return sender
    const unionId = sender.unionId || cached.unionId || ''
    const senderName = sender.senderName || cached.name || ''
    return {
      openId: sender.openId,
      unionId,
      senderId: unionId || sender.openId,
      senderName,
      senderType: sender.senderType,
    }
  }

  private resolveLiveSessionSender(
    sessionId: string,
    botId: string,
    turn: number | undefined,
    liveSession?: Session,
  ): ExtractedTurnSender | null {
    const cached = this.sessionSenders.get(sessionId)
    if (cached) {
      if (turn !== undefined && cached.byTurn.has(turn)) {
        return this.enrichExtractedSender(botId, cached.byTurn.get(turn) ?? null)
      }
      if (cached.hasObservedUserMessage) {
        return this.enrichExtractedSender(botId, cached.latest)
      }
    }
    if (!liveSession || typeof liveSession.snapshotEvents !== 'function') return null
    const events = liveSession.snapshotEvents()
    const state = this.getOrCreateSessionSenderState(sessionId)
    let curTurn: number | undefined
    for (const ev of events) {
      if (ev.type === 'turn/start') {
        const t = Number((ev.data as { turn?: unknown } | undefined)?.turn)
        if (Number.isFinite(t)) curTurn = t
      } else if (ev.type === 'user/message') {
        const extracted = extractSenderFromUserMessageEvent(ev)
        state.latest = extracted
        state.hasObservedUserMessage = true
        const rawTurn = (ev.data as { turn?: unknown } | undefined)?.turn
        const effectiveTurn =
          typeof rawTurn === 'number' && Number.isFinite(rawTurn) ? rawTurn : curTurn
        if (effectiveTurn !== undefined) {
          this.recordSessionTurnSender(state, effectiveTurn, extracted)
        }
      }
    }
    if (turn !== undefined && state.byTurn.has(turn)) {
      return this.enrichExtractedSender(botId, state.byTurn.get(turn) ?? null)
    }
    return this.enrichExtractedSender(botId, state.latest)
  }

  private rememberSessionModel(sessionId: string, provider: string, model: string): void {
    this.sessionModels.delete(sessionId)
    this.sessionModels.set(sessionId, { provider, model })
    while (this.sessionModels.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionModels.keys().next().value
      if (!oldest) break
      this.sessionModels.delete(oldest)
    }
  }

  private rememberSessionPreset(sessionId: string, preset: string): void {
    const clean = preset.trim()
    if (!clean) return
    this.sessionPresets.delete(sessionId)
    this.sessionPresets.set(sessionId, clean)
    while (this.sessionPresets.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionPresets.keys().next().value
      if (!oldest) break
      this.sessionPresets.delete(oldest)
    }
  }

  private resolveLiveSessionModel(
    sessionId: string,
    liveSession?: Session,
  ): SessionModelState | undefined {
    const cached = this.sessionModels.get(sessionId)
    if (cached?.model) return cached
    if (!liveSession || typeof liveSession.snapshotEvents !== 'function') return cached
    const events = liveSession.snapshotEvents()
    let provider = cached?.provider ?? ''
    let model = cached?.model ?? ''
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      if (ev.type === 'assistant/message') {
        const src = extractMessageSource(ev.data)
        if (!provider && src.provider) provider = src.provider
        if (!model && src.model) model = src.model
      } else {
        const meta = extractModelSelectionFromEvent(ev)
        if (meta) {
          if (!provider && meta.provider) provider = meta.provider
          if (!model && meta.model) model = meta.model
          if (meta.agentPreset && !this.sessionPresets.has(sessionId)) {
            this.rememberSessionPreset(sessionId, meta.agentPreset)
          }
        }
      }
      if (provider && model) break
    }
    if (provider || model) {
      this.rememberSessionModel(sessionId, provider, model)
      return { provider, model }
    }
    return cached
  }

  private resolveSessionAttribution(
    sessionId: string,
    liveSession?: Session,
  ): SessionAttribution | null {
    const cached = this.sessionAttrCache.get(sessionId)
    if (cached !== undefined) return cached

    let found: SessionAttribution | null = null
    const headerPreset = readHeaderAgentPreset(liveSession?.header)

    const binding = this.host.store.getBindingBySessionId(sessionId)
    if (binding) {
      found = {
        botId: binding.botId,
        chatId: binding.chatId,
        chatType:
          binding.chatType === 'p2p' || binding.trigger === 'p2p' ? 'p2p' : 'group',
        trigger: binding.trigger || 'mention',
        agentPreset: headerPreset || binding.agentPreset || '',
        ...(binding.model ? { model: binding.model } : {}),
      }
    }

    if (!found) {
      const ms = this.host.store.getManagedSession(sessionId)
      if (ms) {
        const bot = this.host.store.getBot(ms.botId)
        const group =
          bot && ms.chatId && ms.trigger !== 'p2p' && !ms.chatId.startsWith('dream:')
            ? (typeof this.host.store.getEffectiveGroup === 'function'
                ? this.host.store.getEffectiveGroup(bot.id, ms.chatId)
                : this.host.store.getGroup(bot.id, ms.chatId))
            : undefined
        const effective = bot ? resolveEffectiveAgentRuntime(bot, group) : undefined
        found = {
          botId: ms.botId,
          chatId: ms.chatId,
          chatType:
            ms.trigger === 'p2p'
              ? 'p2p'
              : ms.chatId.startsWith('dream:')
                ? 'internal'
                : 'group',
          trigger: ms.trigger || 'mention',
          agentPreset: headerPreset || effective?.agentPreset || bot?.agentPreset || '',
          ...(effective?.model
            ? { model: effective.model }
            : bot?.model
              ? { model: bot.model }
              : {}),
        }
      }
    }

    if (!found && liveSession && typeof liveSession.snapshotEvents === 'function') {
      let origin = null
      for (const ev of liveSession.snapshotEvents()) {
        origin = extractOriginFromSessionEvent(ev)
        if (origin) break
      }
      if (origin?.botId) {
        const bot = this.host.store.getBot(origin.botId)
        const group =
          bot && origin.chatId && origin.chatType !== 'p2p' && !origin.chatId.startsWith('dream:')
            ? (typeof this.host.store.getEffectiveGroup === 'function'
                ? this.host.store.getEffectiveGroup(bot.id, origin.chatId)
                : this.host.store.getGroup(bot.id, origin.chatId))
            : undefined
        const effective = bot ? resolveEffectiveAgentRuntime(bot, group) : undefined
        found = {
          botId: origin.botId,
          chatId: origin.chatId ?? '',
          chatType:
            origin.chatType === 'p2p' || origin.trigger === 'p2p'
              ? 'p2p'
              : origin.chatId?.startsWith('dream:')
                ? 'internal'
                : 'group',
          trigger: origin.trigger || 'mention',
          agentPreset: headerPreset || effective?.agentPreset || bot?.agentPreset || '',
          ...(effective?.model
            ? { model: effective.model }
            : bot?.model
              ? { model: bot.model }
              : {}),
        }
      }
    }

    if (found && found.agentPreset) {
      this.cacheSessionAttr(sessionId, found)
    }
    return found
  }

  /**
   * Guards against permanently losing earlier turns when a session only receives
   * attribution mid-lifecycle (e.g. scheduled/proactive turns registered after Turn 1):
   * before advancing the watermark on the first observed live step, catch up any
   * unrecorded earlier steps already present in the live session log.
   */
  private catchUpEarlierLiveSessionSteps(
    sessionId: string,
    liveSession: Session,
    attr: SessionAttribution,
    currentSeq: number,
  ): void {
    if (this.liveCatchupChecked.has(sessionId)) return
    this.liveCatchupChecked.add(sessionId)
    while (this.liveCatchupChecked.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.liveCatchupChecked.values().next().value
      if (!oldest) break
      this.liveCatchupChecked.delete(oldest)
    }
    if (currentSeq <= 0 || typeof liveSession.snapshotEvents !== 'function') return
    const prevWatermark = this.host.store.observabilityRepo.getSessionWatermark(sessionId)
    if (prevWatermark >= currentSeq - 1) return

    const events = liveSession.snapshotEvents()
    const collector = new SessionStepReplayCollector({
      sessionId,
      attr,
      headerAgentPreset: readHeaderAgentPreset(liveSession.header),
      minExclusiveSeq: prevWatermark,
      maxExclusiveSeq: currentSeq,
      onObservedSender: (sender, timeMs) =>
        this.persistExtractedSenderProfile(attr.botId, sender, timeMs),
      enrichSender: (sender) => this.enrichExtractedSender(attr.botId, sender),
    })
    for (let i = 0; i < events.length; i += 1) {
      if (!collector.feed(events[i]!, i)) break
    }
    if (collector.batch.length > 0) {
      this.host.store.recordUsageEventsBatch(collector.batch)
    }
  }

  private cacheSessionAttr(sessionId: string, attr: SessionAttribution | null): void {
    this.sessionAttrCache.delete(sessionId)
    this.sessionAttrCache.set(sessionId, attr)
    while (this.sessionAttrCache.size > MAX_MODEL_CACHE_SESSIONS) {
      const oldest = this.sessionAttrCache.keys().next().value
      if (!oldest) break
      this.sessionAttrCache.delete(oldest)
    }
  }

  private async hydrateSenderProfilesForChats(
    chats: ReadonlyArray<{ readonly botId: string; readonly chatId: string }>,
    options: { readonly maxChats?: number; readonly timeoutMs?: number } = {},
  ): Promise<number> {
    const syncFn = this.host.syncGroupMemberProfiles
    if (!syncFn || chats.length === 0 || this.disposed) return 0
    const targets = chats.slice(0, Math.max(1, options.maxChats ?? 6))
    const runAll = Promise.all(
      targets.map((c) => syncFn(c.botId, c.chatId).catch(() => 0)),
    ).then((counts) => counts.reduce((sum, n) => sum + (Number.isFinite(n) && n > 0 ? n : 0), 0))

    const timeoutMs = options.timeoutMs
    if (typeof timeoutMs !== 'number' || timeoutMs <= 0) {
      return runAll
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        runAll,
        new Promise<number>((resolve) => {
          timer = setTimeout(() => resolve(0), timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  // ── Process Vitals Sampler ────────────────────────────────────────────────

  private buildProactiveDetails(params: {
    readonly botId: string
    readonly fromMs: number
    readonly toMs: number
    readonly botsById: ReadonlyMap<string, { readonly name: string }>
    readonly triggers: readonly ObservabilityTriggerBreakdown[]
    readonly dreamSessions: readonly LarkDreamSession[]
    readonly memoryDetailRaw: ReturnType<LarkBridgeStore['getMemoryObservabilityDetail']>
    readonly delegationReminders: number
    readonly archivedRemindersInWindow: number
  }): {
    readonly memoryDetail: ObservabilityMemoryInsightDetail
    readonly automationDetail: ObservabilityProactiveAutomationDetail
  } {
    const {
      botId,
      fromMs,
      toMs,
      botsById,
      triggers,
      dreamSessions,
      memoryDetailRaw,
      delegationReminders,
      archivedRemindersInWindow,
    } = params

    const memoryDetail: ObservabilityMemoryInsightDetail = {
      supersededCount: memoryDetailRaw.supersededCount,
      archivedCount: memoryDetailRaw.archivedCount,
      createdInWindow: memoryDetailRaw.createdInWindow,
      updatedInWindow: memoryDetailRaw.updatedInWindow,
      recalledEntriesCount: memoryDetailRaw.recalledEntriesCount,
      recalledInWindowCount: memoryDetailRaw.recalledInWindowCount,
      recallCoveragePct: memoryDetailRaw.recallCoveragePct,
      byType: memoryDetailRaw.byType,
      byScope: memoryDetailRaw.byScope,
      topRecalled: memoryDetailRaw.topRecalled.map((item) => ({
        ...item,
        botName: botsById.get(item.botId)?.name ?? item.botId,
      })),
    }

    const scheduleBindings = this.host.store.listScheduleBindings().filter((s) => {
      if (!botId) return true
      return s.targets.some((t) => t.botId === botId)
    })
    const activeSchedules = scheduleBindings.filter((s) => s.enabled).length
    const pausedSchedules = scheduleBindings.length - activeSchedules

    const triggerTokens = (name: string) =>
      triggers.find((t) => t.trigger === name)?.totalTokens ?? 0

    let dreamRuns = 0
    let dreamSucceeded = 0
    let dreamFailed = 0
    let dreamMemoryUpdated = 0
    let dreamNoChange = 0
    let processedSessions = 0
    let createdMemories = 0
    let updatedMemories = 0
    let supersededMemories = 0
    let verifiedMemories = 0

    const recentDreams: ObservabilityRecentDreamItem[] = []
    for (const ds of dreamSessions) {
      if (botId && ds.botId !== botId) continue
      const ts = ds.lastActivityMs || ds.createdAtMs
      if (ts >= fromMs && ts < toMs) {
        dreamRuns += 1
        if (ds.status === 'succeeded') dreamSucceeded += 1
        else if (ds.status === 'failed') dreamFailed += 1
        if (ds.outcome === 'memory_updated') dreamMemoryUpdated += 1
        else if (ds.outcome === 'no_change') dreamNoChange += 1
        processedSessions += ds.processedCount || 0
        createdMemories += ds.memoryStats?.created ?? 0
        updatedMemories += ds.memoryStats?.updated ?? 0
        supersededMemories += ds.memoryStats?.superseded ?? 0
        verifiedMemories += ds.memoryStats?.verified ?? 0
      }
      if (recentDreams.length < 6) {
        recentDreams.push({
          sessionId: ds.sessionId,
          botId: ds.botId,
          botName: ds.botName || botsById.get(ds.botId)?.name || ds.botId,
          dateKey: ds.dateKey,
          status: ds.status,
          ...(ds.outcome ? { outcome: ds.outcome } : {}),
          processedCount: ds.processedCount || 0,
          ...(ds.durationMs !== undefined ? { durationMs: ds.durationMs } : {}),
          createdMemories: ds.memoryStats?.created ?? 0,
          updatedMemories: ds.memoryStats?.updated ?? 0,
          supersededMemories: ds.memoryStats?.superseded ?? 0,
          verifiedMemories: ds.memoryStats?.verified ?? 0,
          ...(ds.summary?.trim() ? { summary: ds.summary.trim() } : {}),
          lastActivityMs: ds.lastActivityMs,
        })
      }
    }

    return {
      memoryDetail,
      automationDetail: {
        activeSchedules,
        pausedSchedules,
        scheduleTokens: triggerTokens('schedule'),
        reminderTokens: triggerTokens('reminder'),
        dreamTokens: triggerTokens('dreaming'),
        delegationReminders,
        archivedRemindersInWindow,
        dreamInWindow: {
          runs: dreamRuns,
          succeeded: dreamSucceeded,
          failed: dreamFailed,
          memoryUpdated: dreamMemoryUpdated,
          noChange: dreamNoChange,
          processedSessions,
          createdMemories,
          updatedMemories,
          supersededMemories,
          verifiedMemories,
        },
        recentDreams,
      },
    }
  }

  private sampleVitalsNow(): void {
    const nowMs = Date.now()
    const mem = process.memoryUsage()
    const lifecycle = this.host.getLifecycleStatus()
    const onlineBots = this.host.listBotStatuses().filter((s) => s.enabled && s.connected).length
    const point: ProcessVitalPoint = {
      timestampMs: nowMs,
      label: formatClockLabel(nowMs),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      eventLoopP95Ms: this.readHistogramMs(this.eventLoopMonitor?.percentile(95)),
      eventLoopMeanMs: this.readHistogramMs(this.eventLoopMonitor?.mean),
      activeTurns: lifecycle.activeTurns.length,
      onlineBots,
    }
    this.vitals.push(point)
    if (this.vitals.length > VITALS_MAX_POINTS) {
      this.vitals.splice(0, this.vitals.length - VITALS_MAX_POINTS)
    }
  }

  private readHistogramMs(ns?: number): number {
    if (typeof ns !== 'number' || !Number.isFinite(ns) || ns <= 0) return 0
    return Math.round((ns / 1e6) * 10) / 10
  }

  // ── Async Storage Telemetry Scanner ───────────────────────────────────────

  private getCachedStorageStats(forceRefresh: boolean): StorageStats {
    const now = Date.now()
    if (
      !forceRefresh &&
      this.storageStatsCache &&
      now - this.storageStatsCache.fetchedAtMs < STORAGE_SCAN_CACHE_TTL_MS
    ) {
      return this.storageStatsCache.stats
    }
    const stats = this.host.store.getStorageStats()
    this.storageStatsCache = { stats, fetchedAtMs: now }
    return stats
  }

  private async getStorageScan(
    forceRefresh: boolean,
    preloadedStats?: StorageStats,
  ): Promise<StorageScanSnapshot> {
    const now = Date.now()
    if (
      !forceRefresh &&
      this.storageCache &&
      now - this.storageCache.scannedAtMs < STORAGE_SCAN_CACHE_TTL_MS
    ) {
      return this.storageCache
    }
    if (this.storageScanInFlight) return this.storageScanInFlight
    this.storageScanInFlight = this.scanStorageNow(preloadedStats)
      .then((snap) => {
        this.storageCache = snap
        return snap
      })
      .finally(() => {
        this.storageScanInFlight = null
      })
    return this.storageScanInFlight
  }

  private async scanStorageNow(preloadedStats?: StorageStats): Promise<StorageScanSnapshot> {
    const dataDir = this.host.dataDir
    const stats = preloadedStats ?? this.getCachedStorageStats(false)
    const dbBytes = stats.dbBytes
    const walShmBytes = stats.walBytes + stats.shmBytes

    // Only scan sibling home directories when dataDir follows `<home>/workmate` or legacy `<home>/lark-bridge`.
    const dataDirName = basename(dataDir)
    const hasCanonicalDshParent = dataDirName === 'workmate' || dataDirName === 'lark-bridge'
    const dshHome = hasCanonicalDshParent ? dirname(dataDir) : null

    const [
      backupsStat,
      memoryStat,
      dreamingStat,
      bridgeOtherStat,
      dshSessionsStat,
      dshAttachmentsStat,
      dshLogsStat,
      dshStoragesStat,
    ] = await Promise.all([
      measureDirectoryAsync(join(dataDir, 'backups')),
      measureDirectoryAsync(join(dataDir, 'memory')),
      measureDirectoryAsync(join(dataDir, 'dreaming')),
      measureDirectoryAsync(
        dataDir,
        new Set([
          'backups',
          'memory',
          'dreaming',
          DB_FILENAME,
          `${DB_FILENAME}-wal`,
          `${DB_FILENAME}-shm`,
        ]),
      ),
      dshHome ? measureDirectoryAsync(join(dshHome, 'sessions')) : Promise.resolve({ bytes: 0, fileCount: 0 }),
      dshHome
        ? measureDirectoryAsync(join(dshHome, 'attachments'))
        : Promise.resolve({ bytes: 0, fileCount: 0 }),
      dshHome ? measureDirectoryAsync(join(dshHome, 'logs')) : Promise.resolve({ bytes: 0, fileCount: 0 }),
      dshHome ? measureDirectoryAsync(join(dshHome, 'storages')) : Promise.resolve({ bytes: 0, fileCount: 0 }),
    ])

    // Fallback check for db file size if in-memory DB returned 0
    const effectiveDbBytes =
      dbBytes || (await safeFileSizeAsync(join(dataDir, DB_FILENAME)))

    const rawCategories: Array<Omit<StorageCategoryEntry, 'sharePct'>> = [
      {
        id: 'dsh_sessions',
        label: '会话归档',
        pathLabel: 'sessions/',
        scope: 'dsh',
        bytes: dshSessionsStat.bytes,
        fileCount: dshSessionsStat.fileCount,
      },
      {
        id: 'bridge_db',
        label: 'WorkMate 主库 (SQLite)',
        pathLabel: `${dataDirName}/${DB_FILENAME}`,
        scope: 'bridge',
        bytes: effectiveDbBytes,
        fileCount: effectiveDbBytes > 0 ? 1 : 0,
      },
      {
        id: 'bridge_wal',
        label: 'SQLite WAL / SHM',
        pathLabel: `${dataDirName}/${DB_FILENAME}-wal`,
        scope: 'bridge',
        bytes: walShmBytes,
        fileCount: walShmBytes > 0 ? 2 : 0,
      },
      {
        id: 'dsh_attachments',
        label: '媒体与附件缓存',
        pathLabel: 'attachments/',
        scope: 'dsh',
        bytes: dshAttachmentsStat.bytes,
        fileCount: dshAttachmentsStat.fileCount,
      },
      {
        id: 'bridge_backups',
        label: '历史备份',
        pathLabel: `${dataDirName}/backups/`,
        scope: 'bridge',
        bytes: backupsStat.bytes,
        fileCount: backupsStat.fileCount,
      },
      {
        id: 'dsh_logs_storages',
        label: '运行日志与状态缓存',
        pathLabel: 'logs/ & storages/',
        scope: 'dsh',
        bytes: dshLogsStat.bytes + dshStoragesStat.bytes,
        fileCount: dshLogsStat.fileCount + dshStoragesStat.fileCount,
      },
      {
        id: 'bridge_memory_dream',
        label: '记忆镜像与 Dreaming',
        pathLabel: `${dataDirName}/memory & dreaming`,
        scope: 'bridge',
        bytes: memoryStat.bytes + dreamingStat.bytes + bridgeOtherStat.bytes,
        fileCount: memoryStat.fileCount + dreamingStat.fileCount + bridgeOtherStat.fileCount,
      },
    ]

    const nonEmpty = rawCategories
      .filter((c) => c.bytes > 0 || c.id === 'bridge_db' || c.id === 'bridge_wal')
      .sort((a, b) => b.bytes - a.bytes)

    const bridgeBytes = rawCategories
      .filter((c) => c.scope === 'bridge')
      .reduce((sum, c) => sum + c.bytes, 0)
    const dshBytes = rawCategories
      .filter((c) => c.scope === 'dsh')
      .reduce((sum, c) => sum + c.bytes, 0)
    const totalBytes = bridgeBytes + dshBytes

    const categories: StorageCategoryEntry[] = nonEmpty.map((c) => ({
      ...c,
      sharePct: calcPctRate(c.bytes, totalBytes),
    }))

    return {
      scannedAtMs: Date.now(),
      totalBytes,
      bridgeBytes,
      dshBytes,
      categories,
    }
  }
}
