import { buildGroupKey } from '@workmate/channel-lark'
import type {
  ObservabilityActivityMatrixPayload,
  ObservabilityAgentBreakdown,
  ObservabilityChatFilterOption,
  ObservabilityChatRow,
  ObservabilityErrorBreakdown,
  ObservabilityLatencyBucket,
  ObservabilityListenerSummary,
  ObservabilityModelBreakdown,
  ObservabilityRankModelSummary,
  ObservabilitySenderFilterOption,
  ObservabilitySenderRow,
  ObservabilitySeriesPoint,
  ObservabilityTriggerBreakdown,
  ObservabilityWindow,
  TelemetrySenderProfileRecord,
  TelemetryUsageEventInput,
} from '../observability-types.js'
import type { ChatTargetResolver } from './chat-target-resolver.js'
import type { ConfigRepo } from './config-repo.js'
import type { BridgeDatabase } from './database.js'

type PreparedStmt = ReturnType<BridgeDatabase['prepare']>
import {
  backfillHourlyRollupsFromEvents,
  extractLocalHourParts,
  HOURLY_ROLLUP_BACKFILL_META_KEY,
  HOURLY_ROLLUP_RETENTION_DAYS,
  isActivityCountedEvent,
  isTokenCountedForHeatmap,
  queryActivityMatrixData,
  UPSERT_HOURLY_ROLLUP_SQL,
} from './observability/activity-matrix.js'
import {
  buildChatFilterOptions,
  buildListenerSummary,
  type ObservabilityHeatmapResult,
} from './observability/breakdowns.js'
import { compactHistoricalLlmSteps } from './observability/compaction.js'
import { queryCurrentWindowPushdown } from './observability/current-window-pushdown.js'
import {
  collectManagedBotSenderIds,
  createSenderIdentityResolver,
  isReadableSenderName,
  type ResolvedSenderIdentity,
} from './observability/sender-identity.js'
import {
  accumulateDailyRollupsIntoTotals,
  accumulateUsageRangeSqlIntoTotals,
  estimateTableRowSpan,
} from './observability/sql-pushdown.js'
import {
  alignWindowEnd,
  buildLatencyHistogram,
  calcDeltaPct,
  calcPercentiles,
  emptyWindowTotals,
  formatDayKey,
  P2P_CHAT_FILTER_VALUE,
  resolveWindowSpec,
  TRIAGE_AGENT_KEY,
  UNATTRIBUTED_AGENT_KEY,
  type RawUsageEventRow,
  type WindowSpec,
  type WindowTotals,
} from './observability/window-totals.js'
import { formatHourKey } from './telemetry-repo.js'

export {
  calcDeltaPct,
  calcPercentiles,
  formatDayKey,
  P2P_CHAT_FILTER_VALUE,
  resolveWindowSpec,
  TRIAGE_AGENT_KEY,
  UNATTRIBUTED_AGENT_KEY,
  type ResolvedSenderIdentity,
  type WindowSpec,
}

const DETAIL_RETENTION_MS = 90 * 24 * 60 * 60_000
const MAX_DETAIL_ROWS = 150_000
const ROLLUP_RETENTION_DAYS = 365
const ORPHAN_WATERMARK_RETENTION_MS = 7 * 24 * 60 * 60_000
const MAX_WATERMARK_ROWS = 5_000
const PRUNE_EVERY_INSERTS = 200

const AGGREGATE_CACHE_TTL_MS = 5_000
const MAX_AGGREGATE_CACHE_ENTRIES = 16

const INSERT_USAGE_EVENT_SQL = `INSERT OR IGNORE INTO telemetry_usage_events (
  id, timestamp_ms, record_kind, bot_id, chat_id, chat_type, session_id,
  sender_id, sender_name, sender_type,
  trigger, listener_name, silence_source,
  agent_preset, provider, model, outcome, error_code, latency_ms,
  queue_wait_ms, exec_ms,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
  reasoning_tokens, total_tokens, tool_calls, tool_errors
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

const UPSERT_DAILY_ROLLUP_SQL = `INSERT INTO telemetry_daily_rollups (
  day_key, bot_id, chat_id, model, trigger,
  inbound_count, replied_count, silent_count, ignored_count, error_count,
  triage_count, triage_quick_count, triage_handoff_count, triage_silent_count, triage_fallback_count,
  llm_steps, tool_calls, tool_errors,
  input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
  latency_sum_ms, latency_count, latency_max_ms
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(day_key, bot_id, chat_id, model, trigger) DO UPDATE SET
  inbound_count = inbound_count + excluded.inbound_count,
  replied_count = replied_count + excluded.replied_count,
  silent_count = silent_count + excluded.silent_count,
  ignored_count = ignored_count + excluded.ignored_count,
  error_count = error_count + excluded.error_count,
  triage_count = triage_count + excluded.triage_count,
  triage_quick_count = triage_quick_count + excluded.triage_quick_count,
  triage_handoff_count = triage_handoff_count + excluded.triage_handoff_count,
  triage_silent_count = triage_silent_count + excluded.triage_silent_count,
  triage_fallback_count = triage_fallback_count + excluded.triage_fallback_count,
  llm_steps = llm_steps + excluded.llm_steps,
  tool_calls = tool_calls + excluded.tool_calls,
  tool_errors = tool_errors + excluded.tool_errors,
  input_tokens = input_tokens + excluded.input_tokens,
  output_tokens = output_tokens + excluded.output_tokens,
  cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
  cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
  reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
  total_tokens = total_tokens + excluded.total_tokens,
  latency_sum_ms = latency_sum_ms + excluded.latency_sum_ms,
  latency_count = latency_count + excluded.latency_count,
  latency_max_ms = MAX(latency_max_ms, excluded.latency_max_ms)`

export interface SessionRecordedUsageTotals {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
}

export interface SessionRecordedAttributionSeed {
  readonly botId: string
  readonly chatId: string
  readonly chatType: 'group' | 'p2p' | 'internal' | ''
  readonly senderId: string
  readonly senderName: string
  readonly senderType: 'user' | 'bot' | ''
  readonly trigger: string
  readonly agentPreset: string
  readonly provider: string
  readonly model: string
}

export interface SessionRecordedUsageSummary {
  readonly allTime: SessionRecordedUsageTotals
  readonly window: SessionRecordedUsageTotals
  readonly recordedByHourBucket: ReadonlyMap<number, number>
  readonly recordedByDayKey: ReadonlyMap<string, number>
  readonly latestAttribution?: SessionRecordedAttributionSeed
}

export interface ObservabilityPruneResult {
  readonly compactedGroups: number
  readonly compactedRowsRemoved: number
  readonly deletedOldEvents: number
}

export interface ObservabilityRepoAggregate {
  readonly window: ObservabilityWindow
  readonly fromMs: number
  readonly toMs: number
  readonly bucketSpanMs: number
  readonly current: WindowTotals
  readonly previous: WindowTotals
  readonly createdSessionsInWindow: number
  readonly prevCreatedSessions: number
  readonly archivedSessionsInWindow: number
  readonly series: readonly ObservabilitySeriesPoint[]
  readonly latencyHistogram: readonly ObservabilityLatencyBucket[]
  readonly models: readonly ObservabilityModelBreakdown[]
  readonly agents: readonly ObservabilityAgentBreakdown[]
  readonly triggers: readonly ObservabilityTriggerBreakdown[]
  readonly listeners: ObservabilityListenerSummary
  readonly errors: readonly ObservabilityErrorBreakdown[]
  readonly heatmap: ObservabilityHeatmapResult
  readonly botStats: ReadonlyMap<
    string,
    {
      readonly sessions: number
      readonly inbound: number
      readonly replied: number
      readonly silentSkipped: number
      readonly errors: number
      readonly totalTokens: number
      readonly inputTokens: number
      readonly cacheReadTokens: number
      readonly cacheWriteTokens: number
      readonly outputTokens: number
      readonly promptTokens: number
      readonly topModels: readonly ObservabilityRankModelSummary[]
      readonly latencies: number[]
    }
  >
  readonly chatRanking: readonly ObservabilityChatRow[]
  readonly senderRanking: readonly ObservabilitySenderRow[]
  readonly chatFilterOptions: readonly ObservabilityChatFilterOption[]
  readonly senderFilterOptions: readonly ObservabilitySenderFilterOption[]
  readonly matchedSessionIds: ReadonlySet<string>
  readonly unresolvedSenderChats: ReadonlyArray<{ readonly botId: string; readonly chatId: string }>
}

export class ObservabilityRepo {
  private insertCounter = 0
  private inBatchWrite = false
  private insertUsageStmt?: PreparedStmt
  private upsertRollupStmt?: PreparedStmt
  private upsertHourlyRollupStmt?: PreparedStmt
  private hourlyRollupsBackfilled = false
  private readonly aggregateCache = new Map<
    string,
    { readonly expiresAtMs: number; readonly result: ObservabilityRepoAggregate }
  >()
  private readonly activityMatrixCache = new Map<
    string,
    { readonly expiresAtMs: number; readonly result: ObservabilityActivityMatrixPayload }
  >()
  private readonly senderProfileMem = new Map<string, string>()

  constructor(
    private readonly db: BridgeDatabase,
    private readonly config: ConfigRepo,
    private readonly targetResolver?: ChatTargetResolver,
    private readonly getBotOpenId?: (botId: string) => string | undefined,
  ) {}

  private invalidateAggregateCache(): void {
    if (this.aggregateCache.size > 0) this.aggregateCache.clear()
    if (this.activityMatrixCache.size > 0) this.activityMatrixCache.clear()
  }

  private getInsertUsageStmt(): PreparedStmt {
    this.insertUsageStmt ??= this.db.prepare(INSERT_USAGE_EVENT_SQL)
    return this.insertUsageStmt
  }

  private getUpsertRollupStmt(): PreparedStmt {
    this.upsertRollupStmt ??= this.db.prepare(UPSERT_DAILY_ROLLUP_SQL)
    return this.upsertRollupStmt
  }

  private getUpsertHourlyRollupStmt(): PreparedStmt {
    this.upsertHourlyRollupStmt ??= this.db.prepare(UPSERT_HOURLY_ROLLUP_SQL)
    return this.upsertHourlyRollupStmt
  }

  ensureHourlyRollupsBackfilled(): void {
    if (this.hourlyRollupsBackfilled) return
    if (this.db.getMeta(HOURLY_ROLLUP_BACKFILL_META_KEY) === '1') {
      this.hourlyRollupsBackfilled = true
      return
    }
    backfillHourlyRollupsFromEvents(this.db)
    this.db.setMeta(HOURLY_ROLLUP_BACKFILL_META_KEY, '1')
    this.hourlyRollupsBackfilled = true
    this.activityMatrixCache.clear()
  }

  recordUsageEvent(input: TelemetryUsageEventInput): boolean {
    const id = input.id.trim()
    if (!id) return false
    const ts = Number.isFinite(input.timestampMs) ? Math.round(input.timestampMs) : Date.now()
    const inTok = Math.max(0, Math.round(input.inputTokens ?? 0))
    const outTok = Math.max(0, Math.round(input.outputTokens ?? 0))
    const crTok = Math.max(0, Math.round(input.cacheReadTokens ?? 0))
    const cwTok = Math.max(0, Math.round(input.cacheWriteTokens ?? 0))
    const rTok = Math.max(0, Math.round(input.reasoningTokens ?? 0))
    const computedTotal = inTok + outTok + crTok + cwTok
    const totTok = Math.max(computedTotal, Math.round(input.totalTokens ?? computedTotal))
    const toolCalls = Math.max(0, Math.round(input.toolCalls ?? 0))
    const toolErrors = Math.max(0, Math.round(input.toolErrors ?? 0))
    const latencyMs =
      input.latencyMs !== undefined && Number.isFinite(input.latencyMs) && input.latencyMs >= 0
        ? Math.round(input.latencyMs)
        : null
    const queueWaitMs =
      input.queueWaitMs !== undefined &&
      Number.isFinite(input.queueWaitMs) &&
      input.queueWaitMs >= 0
        ? Math.round(input.queueWaitMs)
        : null
    const execMs =
      input.execMs !== undefined && Number.isFinite(input.execMs) && input.execMs >= 0
        ? Math.round(input.execMs)
        : null

    const botId = input.botId || 'unknown'
    const chatId = input.chatId ?? ''
    const chatType = input.chatType ?? ''
    const sessionId = input.sessionId ?? ''
    const senderId = input.senderId?.trim() ?? ''
    const senderName = input.senderName?.trim() ?? ''
    const senderType = input.senderType ?? ''
    const trigger = input.trigger ?? ''
    const listenerName = input.listenerName?.trim() ?? ''
    const silenceSource = input.silenceSource ?? ''
    const agentPreset = input.agentPreset ?? ''
    const provider = input.provider ?? ''
    const model = input.model ?? ''
    const outcome = input.outcome ?? ''
    const errorCode = input.errorCode ?? ''

    const insertStmt = this.getInsertUsageStmt()
    const rollupStmt = this.getUpsertRollupStmt()
    const hourlyRollupStmt = this.getUpsertHourlyRollupStmt()

    const inserted = this.db.transaction(() => {
      const res = insertStmt.run(
        id,
        ts,
        input.recordKind,
        botId,
        chatId,
        chatType,
        sessionId,
        senderId,
        senderName,
        senderType,
        trigger,
        listenerName,
        silenceSource,
        agentPreset,
        provider,
        model,
        outcome,
        errorCode,
        latencyMs,
        queueWaitMs,
        execMs,
        inTok,
        outTok,
        crTok,
        cwTok,
        rTok,
        totTok,
        toolCalls,
        toolErrors,
      )
      if (Number(res.changes) === 0) return false

      const dayKey = formatDayKey(ts)
      const isReplied =
        (input.recordKind === 'turn' || input.recordKind === 'proactive') &&
        (outcome === 'replied' || outcome === 'quick_reply' || outcome === 'completed')
      const isLatencyCounted = input.recordKind === 'turn' && isReplied && latencyMs !== null
      rollupStmt.run(
        dayKey,
        botId,
        chatId,
        model,
        trigger,
        input.recordKind === 'inbound' && outcome !== 'ignored' ? 1 : 0,
        isReplied ? 1 : 0,
        (input.recordKind === 'turn' || input.recordKind === 'proactive') && outcome === 'silent_skip'
          ? 1
          : 0,
        outcome === 'ignored' ? 1 : 0,
        (input.recordKind === 'turn' || input.recordKind === 'proactive') && outcome === 'error'
          ? 1
          : 0,
        input.recordKind === 'triage' ? 1 : 0,
        input.recordKind === 'triage' && outcome === 'quick_reply' ? 1 : 0,
        input.recordKind === 'triage' && (outcome === 'handoff' || outcome === 'fallback') ? 1 : 0,
        input.recordKind === 'triage' && outcome === 'silent' ? 1 : 0,
        input.recordKind === 'triage' && outcome === 'fallback' ? 1 : 0,
        input.recordKind === 'llm_step' ? 1 : 0,
        toolCalls,
        toolErrors,
        inTok,
        outTok,
        crTok,
        cwTok,
        rTok,
        totTok,
        isLatencyCounted ? latencyMs! : 0,
        isLatencyCounted ? 1 : 0,
        isLatencyCounted ? latencyMs! : 0,
      )
      const hourlyCount = isActivityCountedEvent(input.recordKind, outcome) ? 1 : 0
      const hourlyTokens = isTokenCountedForHeatmap(input.recordKind, outcome) ? totTok : 0
      if (hourlyCount > 0 || hourlyTokens > 0) {
        const parts = extractLocalHourParts(ts)
        hourlyRollupStmt.run(
          parts.hourKey,
          parts.monthKey,
          parts.dayKey,
          parts.dayOfWeek,
          parts.hour,
          botId,
          hourlyCount,
          hourlyTokens,
        )
      }
      return true
    })

    if (inserted) {
      this.invalidateAggregateCache()
      this.insertCounter += 1
      if (!this.inBatchWrite && this.insertCounter >= PRUNE_EVERY_INSERTS) {
        this.insertCounter = 0
        this.prune(ts)
      }
    }
    return inserted
  }

  recordUsageEventsBatch(events: readonly TelemetryUsageEventInput[]): number {
    if (events.length === 0) return 0
    let inserted = 0
    let latestTs = 0
    this.inBatchWrite = true
    try {
      this.db.transaction(() => {
        for (const ev of events) {
          if (this.recordUsageEvent(ev)) {
            inserted += 1
            const evTs = Number.isFinite(ev.timestampMs) ? Math.round(ev.timestampMs) : Date.now()
            if (evTs > latestTs) latestTs = evTs
          }
        }
      })
    } finally {
      this.inBatchWrite = false
    }
    if (inserted > 0 && this.insertCounter >= PRUNE_EVERY_INSERTS) {
      this.insertCounter = 0
      this.prune(latestTs || Date.now())
    }
    return inserted
  }

  getSessionWatermark(sessionId: string): number {
    const row = this.db
      .prepare('SELECT last_seq FROM telemetry_session_watermarks WHERE session_id = ?')
      .get(sessionId) as { last_seq?: number } | undefined
    return row?.last_seq !== undefined ? Number(row.last_seq) : -1
  }

  setSessionWatermark(sessionId: string, lastSeq: number, updatedAtMs = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO telemetry_session_watermarks (session_id, last_seq, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           last_seq = MAX(last_seq, excluded.last_seq),
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(sessionId, Math.floor(lastSeq), updatedAtMs)
  }

  listSessionWatermarks(): Map<string, number> {
    const rows = this.db
      .prepare('SELECT session_id, last_seq FROM telemetry_session_watermarks')
      .all() as Array<{ session_id: string; last_seq: number }>
    const map = new Map<string, number>()
    for (const r of rows) {
      map.set(r.session_id, Number(r.last_seq))
    }
    return map
  }

  listSessionsNeedingAttributionRepair(limit = 400): string[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)))
    const rows = this.db
      .prepare(
        `SELECT session_id, MAX(timestamp_ms) AS latest_ts
         FROM telemetry_usage_events
         WHERE record_kind = 'llm_step'
           AND session_id != ''
           AND (trim(model) = '' OR trim(provider) = '' OR trim(agent_preset) = '')
         GROUP BY session_id
         ORDER BY latest_ts DESC
         LIMIT ?`,
      )
      .all(safeLimit) as Array<{ session_id: string }>
    return rows.map((r) => r.session_id)
  }

  repairUsageEventAttribution(
    updates: ReadonlyArray<{
      readonly id: string
      readonly agentPreset?: string
      readonly provider?: string
      readonly model?: string
    }>,
  ): number {
    if (updates.length === 0) return 0
    const stmt = this.db.prepare(
      `UPDATE telemetry_usage_events
       SET agent_preset = CASE WHEN ? != '' THEN ? ELSE agent_preset END,
           provider     = CASE WHEN ? != '' THEN ? ELSE provider END,
           model        = CASE WHEN ? != '' THEN ? ELSE model END
       WHERE id = ?
         AND (
           (? != '' AND agent_preset != ?)
           OR (? != '' AND provider != ?)
           OR (? != '' AND model != ?)
         )`,
    )
    let updated = 0
    this.db.transaction(() => {
      for (const item of updates) {
        const id = item.id.trim()
        if (!id) continue
        const preset = item.agentPreset?.trim() ?? ''
        const provider = item.provider?.trim() ?? ''
        const model = item.model?.trim() ?? ''
        if (!preset && !provider && !model) continue
        const res = stmt.run(
          preset,
          preset,
          provider,
          provider,
          model,
          model,
          id,
          preset,
          preset,
          provider,
          provider,
          model,
          model,
        )
        if (Number(res.changes) > 0) updated += Number(res.changes)
      }
    })
    if (updated > 0) {
      this.invalidateAggregateCache()
    }
    return updated
  }

  /**
   * Backfills empty `agent_preset` on historical `id LIKE 'audit:%'` telemetry rows
   * using (1) same-session non-empty `telemetry_usage_events`, (2) `session_bindings`,
   * (3) `dream_sessions`, or (4) bot's configured `agentPreset` (via row or `managed_sessions`).
   */
  repairHistoricalAuditPresets(): number {
    const candidates = this.db
      .prepare(
        `SELECT id, bot_id, session_id
         FROM telemetry_usage_events
         WHERE id LIKE 'audit:%' AND trim(agent_preset) = ''`,
      )
      .all() as Array<{ id: string; bot_id: string; session_id: string }>
    if (candidates.length === 0) return 0

    const distinctSessions = [
      ...new Set(candidates.map((c) => c.session_id.trim()).filter(Boolean)),
    ]
    const eventPresetBySession = new Map<string, string>()
    const bindingPresetBySession = new Map<string, string>()
    const dreamPresetBySession = new Map<string, string>()
    const managedBotBySession = new Map<string, string>()

    const CHUNK_SIZE = 400
    for (let i = 0; i < distinctSessions.length; i += CHUNK_SIZE) {
      const chunk = distinctSessions.slice(i, i + CHUNK_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')

      const evRows = this.db
        .prepare(
          `SELECT session_id, agent_preset
           FROM telemetry_usage_events
           WHERE session_id IN (${placeholders}) AND trim(agent_preset) != ''
           ORDER BY timestamp_ms DESC`,
        )
        .all(...chunk) as Array<{ session_id: string; agent_preset: string }>
      for (const r of evRows) {
        const sid = r.session_id.trim()
        const preset = r.agent_preset.trim()
        if (sid && preset && !eventPresetBySession.has(sid)) {
          eventPresetBySession.set(sid, preset)
        }
      }

      const bindingRows = this.db
        .prepare(
          `SELECT session_id, agent_preset
           FROM session_bindings
           WHERE session_id IN (${placeholders}) AND trim(agent_preset) != ''`,
        )
        .all(...chunk) as Array<{ session_id: string; agent_preset: string }>
      for (const r of bindingRows) {
        const sid = r.session_id.trim()
        const preset = r.agent_preset.trim()
        if (sid && preset && !bindingPresetBySession.has(sid)) {
          bindingPresetBySession.set(sid, preset)
        }
      }

      const dreamRows = this.db
        .prepare(
          `SELECT session_id, payload_json
           FROM dream_sessions
           WHERE session_id IN (${placeholders})`,
        )
        .all(...chunk) as Array<{ session_id: string; payload_json: string }>
      for (const r of dreamRows) {
        const sid = r.session_id.trim()
        if (!sid || dreamPresetBySession.has(sid)) continue
        try {
          const parsed = JSON.parse(r.payload_json) as { agentPreset?: unknown }
          const preset = typeof parsed.agentPreset === 'string' ? parsed.agentPreset.trim() : ''
          if (preset) dreamPresetBySession.set(sid, preset)
        } catch {
          // Ignore malformed dream_sessions payload_json row.
        }
      }

      const managedRows = this.db
        .prepare(
          `SELECT session_id, bot_id
           FROM managed_sessions
           WHERE session_id IN (${placeholders}) AND trim(bot_id) != ''`,
        )
        .all(...chunk) as Array<{ session_id: string; bot_id: string }>
      for (const r of managedRows) {
        const sid = r.session_id.trim()
        const bId = r.bot_id.trim()
        if (sid && bId && !managedBotBySession.has(sid)) {
          managedBotBySession.set(sid, bId)
        }
      }
    }

    const botPresetById = new Map<string, string>()
    for (const bot of this.config.listBots()) {
      const preset = bot.agentPreset.trim()
      if (preset) botPresetById.set(bot.id, preset)
    }

    const updateStmt = this.db.prepare(
      `UPDATE telemetry_usage_events
       SET agent_preset = ?
       WHERE id = ? AND trim(agent_preset) = ''`,
    )
    let updated = 0
    this.db.transaction(() => {
      for (const row of candidates) {
        const sid = row.session_id.trim()
        const resolvedBotId = row.bot_id.trim() || (sid ? managedBotBySession.get(sid) ?? '' : '')
        const preset =
          (sid
            ? eventPresetBySession.get(sid) ||
              bindingPresetBySession.get(sid) ||
              dreamPresetBySession.get(sid)
            : undefined) ||
          (resolvedBotId ? botPresetById.get(resolvedBotId) : undefined) ||
          ''
        if (!preset) continue
        const res = updateStmt.run(preset, row.id)
        updated += Number(res.changes) || 0
      }
    })
    if (updated > 0) {
      this.invalidateAggregateCache()
    }
    return updated
  }

  upsertSenderProfile(profile: TelemetrySenderProfileRecord): boolean {
    const botId = profile.botId.trim()
    const openId = profile.openId.trim()
    if (!botId || !openId) return false
    const unionId = profile.unionId?.trim() ?? ''
    const rawName = profile.name?.trim() ?? ''
    const name = isReadableSenderName(rawName, openId) ? rawName : ''
    const avatarUrl = profile.avatarUrl?.trim() ?? ''
    const senderType: 'user' | 'bot' = profile.senderType === 'bot' ? 'bot' : 'user'
    if (!unionId && !name && !avatarUrl && senderType === 'user') return false

    const memKey = `${botId}:${openId}`
    const sig = `${unionId}|${name}|${avatarUrl}|${senderType}`
    if (this.senderProfileMem.get(memKey) === sig) return false
    this.senderProfileMem.set(memKey, sig)
    if (this.senderProfileMem.size > 4000) {
      const oldest = this.senderProfileMem.keys().next().value
      if (oldest !== undefined) this.senderProfileMem.delete(oldest)
    }

    const updatedAtMs = profile.updatedAtMs ?? Date.now()
    const res = this.db
      .prepare(
        `INSERT INTO telemetry_sender_profiles (
           bot_id, open_id, union_id, name, avatar_url, sender_type, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot_id, open_id) DO UPDATE SET
           union_id      = CASE WHEN excluded.union_id != '' THEN excluded.union_id ELSE telemetry_sender_profiles.union_id END,
           name          = CASE WHEN excluded.name != '' THEN excluded.name ELSE telemetry_sender_profiles.name END,
           avatar_url    = CASE WHEN excluded.avatar_url != '' THEN excluded.avatar_url ELSE telemetry_sender_profiles.avatar_url END,
           sender_type   = CASE WHEN excluded.sender_type = 'bot' THEN 'bot' ELSE telemetry_sender_profiles.sender_type END,
           updated_at_ms = MAX(telemetry_sender_profiles.updated_at_ms, excluded.updated_at_ms)
         WHERE (excluded.union_id != '' AND excluded.union_id != telemetry_sender_profiles.union_id)
            OR (excluded.name != '' AND excluded.name != telemetry_sender_profiles.name)
            OR (excluded.avatar_url != '' AND excluded.avatar_url != telemetry_sender_profiles.avatar_url)
            OR (excluded.sender_type = 'bot' AND telemetry_sender_profiles.sender_type != 'bot')`,
      )
      .run(botId, openId, unionId, name, avatarUrl, senderType, updatedAtMs)
    const changed = Number(res.changes) > 0
    if (changed) {
      this.invalidateAggregateCache()
    }
    return changed
  }

  upsertSenderProfilesBatch(profiles: readonly TelemetrySenderProfileRecord[]): number {
    if (profiles.length === 0) return 0
    let changed = 0
    this.db.transaction(() => {
      for (const profile of profiles) {
        if (this.upsertSenderProfile(profile)) {
          changed += 1
        }
      }
    })
    return changed
  }

  getSenderProfile(botId: string, openId: string): TelemetrySenderProfileRecord | undefined {
    const cleanBot = botId.trim()
    const cleanOpen = openId.trim()
    if (!cleanBot || !cleanOpen) return undefined
    const row = this.db
      .prepare(
        `SELECT bot_id, open_id, union_id, name, avatar_url, sender_type, updated_at_ms
         FROM telemetry_sender_profiles
         WHERE bot_id = ? AND open_id = ?`,
      )
      .get(cleanBot, cleanOpen) as
      | {
          bot_id: string
          open_id: string
          union_id: string
          name: string
          avatar_url: string
          sender_type: string
          updated_at_ms: number
        }
      | undefined
    if (!row) return undefined
    return {
      botId: row.bot_id,
      openId: row.open_id,
      ...(row.union_id ? { unionId: row.union_id } : {}),
      ...(row.name ? { name: row.name } : {}),
      ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
      senderType: row.sender_type === 'bot' ? 'bot' : 'user',
      updatedAtMs: Number(row.updated_at_ms),
    }
  }

  findHumanSenderByUnionId(
    botId: string,
    unionId: string,
  ): { readonly openId: string; readonly name?: string } | undefined {
    const cleanBot = botId.trim()
    const cleanUnion = unionId.trim()
    if (!cleanBot || !cleanUnion) return undefined
    const row = this.db
      .prepare(
        `SELECT open_id, name
         FROM telemetry_sender_profiles
         WHERE bot_id = ? AND union_id = ? AND sender_type != 'bot'
         ORDER BY updated_at_ms DESC
         LIMIT 1`,
      )
      .get(cleanBot, cleanUnion) as { open_id?: string; name?: string } | undefined
    const openId = row?.open_id?.trim() || ''
    if (!openId) return undefined
    const name = row?.name?.trim() || ''
    return {
      openId,
      ...(name ? { name } : {}),
    }
  }

  listChatsWithUnnamedSenders(limit = 20): Array<{ readonly botId: string; readonly chatId: string }> {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)))
    const rows = this.db
      .prepare(
        `SELECT bot_id, chat_id, sender_id, sender_name, sender_type, MAX(timestamp_ms) AS latest_ts
         FROM telemetry_usage_events
         WHERE bot_id != ''
           AND bot_id != 'system'
           AND chat_id != ''
           AND chat_type != 'p2p'
           AND chat_type != 'internal'
           AND chat_id NOT LIKE 'dream:%'
           AND trim(sender_id) != ''
           AND trim(sender_name) = ''
         GROUP BY bot_id, chat_id, sender_id, sender_name, sender_type
         ORDER BY latest_ts DESC
         LIMIT 500`,
      )
      .all() as Array<{
      bot_id: string
      chat_id: string
      sender_id: string
      sender_name: string
      sender_type: string
    }>
    if (rows.length === 0) return []
    const profiles = this.listSenderProfiles()
    const bots = this.config.listBots()
    const resolver = createSenderIdentityResolver(profiles, bots, rows)
    const seen = new Set<string>()
    const out: Array<{ readonly botId: string; readonly chatId: string }> = []
    for (const row of rows) {
      const resolved = resolver.resolve(row)
      if (!resolved || resolved.hasReadableName) continue
      const key = buildGroupKey(row.bot_id, row.chat_id)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ botId: row.bot_id, chatId: row.chat_id })
      if (out.length >= safeLimit) break
    }
    return out
  }

  listSenderProfiles(): TelemetrySenderProfileRecord[] {
    const rows = this.db
      .prepare(
        `SELECT bot_id, open_id, union_id, name, avatar_url, sender_type, updated_at_ms
         FROM telemetry_sender_profiles
         ORDER BY updated_at_ms DESC`,
      )
      .all() as Array<{
      bot_id: string
      open_id: string
      union_id: string
      name: string
      avatar_url: string
      sender_type: string
      updated_at_ms: number
    }>
    return rows.map((r) => ({
      botId: r.bot_id,
      openId: r.open_id,
      ...(r.union_id ? { unionId: r.union_id } : {}),
      ...(r.name ? { name: r.name } : {}),
      ...(r.avatar_url ? { avatarUrl: r.avatar_url } : {}),
      senderType: r.sender_type === 'bot' ? 'bot' : 'user',
      updatedAtMs: Number(r.updated_at_ms),
    }))
  }

  listSessionsNeedingSenderRepair(limit = 400): string[] {
    const safeLimit = Math.max(1, Math.min(2000, Math.floor(limit)))
    const rows = this.db
      .prepare(
        `SELECT session_id, MAX(timestamp_ms) AS latest_ts
         FROM telemetry_usage_events
         WHERE session_id != ''
           AND trim(sender_id) = ''
           AND trim(sender_name) = ''
           AND trigger NOT IN ('schedule', 'reminder', 'dreaming')
         GROUP BY session_id
         ORDER BY latest_ts DESC
         LIMIT ?`,
      )
      .all(safeLimit) as Array<{ session_id: string }>
    return rows.map((r) => r.session_id)
  }

  repairUsageEventSenders(
    updates: ReadonlyArray<{
      readonly id: string
      readonly senderId?: string
      readonly senderName?: string
      readonly senderType?: 'user' | 'bot' | ''
    }>,
  ): number {
    if (updates.length === 0) return 0
    const stmt = this.db.prepare(
      `UPDATE telemetry_usage_events
       SET sender_id   = CASE WHEN trim(sender_id) = '' AND ? != '' THEN ? ELSE sender_id END,
           sender_name = CASE WHEN trim(sender_name) = '' AND ? != '' THEN ? ELSE sender_name END,
           sender_type = CASE WHEN trim(sender_type) = '' AND ? != '' THEN ? ELSE sender_type END
       WHERE id = ?
         AND (
           (trim(sender_id) = '' AND ? != '')
           OR (trim(sender_name) = '' AND ? != '')
           OR (trim(sender_type) = '' AND ? != '')
         )`,
    )
    let updated = 0
    this.db.transaction(() => {
      for (const item of updates) {
        const id = item.id.trim()
        if (!id) continue
        const sid = item.senderId?.trim() ?? ''
        const sname = item.senderName?.trim() ?? ''
        const stype = item.senderType?.trim() ?? ''
        if (!sid && !sname) continue
        const res = stmt.run(sid, sid, sname, sname, stype, stype, id, sid, sname, stype)
        if (Number(res.changes) > 0) updated += Number(res.changes)
      }
    })
    if (updated > 0) this.invalidateAggregateCache()
    return updated
  }

  repairSessionNonStepEventSenders(
    sessionId: string,
    turnWindows: ReadonlyArray<{
      readonly startMs: number
      readonly senderId: string
      readonly senderName: string
      readonly senderType: 'user' | 'bot' | ''
    }>,
    scope?: { readonly botId: string; readonly chatId: string },
  ): number {
    if (!sessionId || turnWindows.length === 0) return 0
    const nonEmptyTurns = turnWindows.filter((t) => t.senderId || t.senderName)
    if (nonEmptyTurns.length === 0) return 0

    const rows = this.db
      .prepare(
        `SELECT id, timestamp_ms
         FROM telemetry_usage_events
         WHERE session_id = ?
           AND session_id != ''
           AND record_kind != 'llm_step'
           AND trim(sender_id) = ''
           AND trim(sender_name) = ''
           AND trigger NOT IN ('schedule', 'reminder', 'dreaming')
         ORDER BY timestamp_ms ASC`,
      )
      .all(sessionId) as Array<{ id: string; timestamp_ms: number }>

    const sorted = [...turnWindows].sort((a, b) => a.startMs - b.startMs)
    const updates: Array<{
      readonly id: string
      readonly senderId?: string
      readonly senderName?: string
      readonly senderType?: 'user' | 'bot' | ''
    }> = []

    for (const row of rows) {
      const ts = Number(row.timestamp_ms)
      let matched = sorted[0]
      for (const tw of sorted) {
        if (tw.startMs <= ts + 2_000) {
          matched = tw
        } else {
          break
        }
      }
      if (matched && (matched.senderId || matched.senderName)) {
        updates.push({
          id: row.id,
          ...(matched.senderId ? { senderId: matched.senderId } : {}),
          ...(matched.senderName ? { senderName: matched.senderName } : {}),
          ...(matched.senderType ? { senderType: matched.senderType } : {}),
        })
      }
    }

    if (scope?.botId && scope?.chatId) {
      const findInboundStmt = this.db.prepare(
        `SELECT id
         FROM telemetry_usage_events
         WHERE bot_id = ?
           AND chat_id = ?
           AND record_kind = 'inbound'
           AND session_id = ''
           AND trim(sender_id) = ''
           AND trim(sender_name) = ''
           AND timestamp_ms >= ?
           AND timestamp_ms <= ?
         ORDER BY ABS(timestamp_ms - ?) ASC
         LIMIT 1`,
      )
      const claimed = new Set<string>()
      for (const tw of nonEmptyTurns) {
        if (tw.startMs <= 0) continue
        const hit = findInboundStmt.get(
          scope.botId,
          scope.chatId,
          tw.startMs - 20_000,
          tw.startMs + 2_000,
          tw.startMs,
        ) as { id?: string } | undefined
        if (hit?.id && !claimed.has(hit.id)) {
          claimed.add(hit.id)
          updates.push({
            id: hit.id,
            ...(tw.senderId ? { senderId: tw.senderId } : {}),
            ...(tw.senderName ? { senderName: tw.senderName } : {}),
            ...(tw.senderType ? { senderType: tw.senderType } : {}),
          })
        }
      }
    }

    return this.repairUsageEventSenders(updates)
  }

  /**
   * Summarizes already-recorded `llm_step` token usage for one `session_id`
   * (all-time, within `[sinceMs, untilMs)`, and per-day / per-hour buckets) plus
   * its most recent attribution metadata, using the `idx_tel_events_session` index.
   */
  getSessionRecordedUsageSummary(
    sessionId: string,
    sinceMs?: number,
    untilMs?: number,
  ): SessionRecordedUsageSummary {
    const rows = this.db
      .prepare(
        `SELECT timestamp_ms, record_kind, bot_id, chat_id, chat_type,
                sender_id, sender_name, sender_type, trigger,
                agent_preset, provider, model,
                input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                reasoning_tokens, total_tokens
         FROM telemetry_usage_events
         WHERE session_id = ?
           AND session_id != ''
         ORDER BY timestamp_ms ASC`,
      )
      .all(sessionId) as Array<{
      timestamp_ms: number
      record_kind: string
      bot_id: string
      chat_id: string
      chat_type: string
      sender_id: string
      sender_name: string
      sender_type: string
      trigger: string
      agent_preset: string
      provider: string
      model: string
      input_tokens: number
      output_tokens: number
      cache_read_tokens: number
      cache_write_tokens: number
      reasoning_tokens: number
      total_tokens: number
    }>

    let allInp = 0
    let allOut = 0
    let allCr = 0
    let allCw = 0
    let allReas = 0
    let allTot = 0

    let winInp = 0
    let winOut = 0
    let winCr = 0
    let winCw = 0
    let winReas = 0
    let winTot = 0

    const recordedByHourBucket = new Map<number, number>()
    const recordedByDayKey = new Map<string, number>()

    let latestBotId = ''
    let latestChatId = ''
    let latestChatType: 'group' | 'p2p' | 'internal' | '' = ''
    let latestSenderId = ''
    let latestSenderName = ''
    let latestSenderType: 'user' | 'bot' | '' = ''
    let latestTrigger = ''
    let latestPreset = ''
    let latestProvider = ''
    let latestModel = ''

    for (const r of rows) {
      if (r.bot_id) latestBotId = r.bot_id
      if (r.chat_id) latestChatId = r.chat_id
      if (r.chat_type === 'group' || r.chat_type === 'p2p' || r.chat_type === 'internal') {
        latestChatType = r.chat_type
      }
      if (r.sender_id) latestSenderId = r.sender_id
      if (r.sender_name) latestSenderName = r.sender_name
      if (r.sender_type === 'user' || r.sender_type === 'bot') latestSenderType = r.sender_type
      if (r.trigger) latestTrigger = r.trigger
      if (r.agent_preset) latestPreset = r.agent_preset
      if (r.provider) latestProvider = r.provider
      if (r.model) latestModel = r.model

      if (r.record_kind !== 'llm_step') continue
      const inp = Number(r.input_tokens) || 0
      const out = Number(r.output_tokens) || 0
      const cr = Number(r.cache_read_tokens) || 0
      const cw = Number(r.cache_write_tokens) || 0
      const reas = Number(r.reasoning_tokens) || 0
      const tot = Number(r.total_tokens) || inp + out + cr + cw

      allInp += inp
      allOut += out
      allCr += cr
      allCw += cw
      allReas += reas
      allTot += tot

      const ts = Number(r.timestamp_ms) || 0
      if (sinceMs !== undefined && ts < sinceMs) continue
      if (untilMs !== undefined && ts >= untilMs) continue

      winInp += inp
      winOut += out
      winCr += cr
      winCw += cw
      winReas += reas
      winTot += tot

      if (tot > 0) {
        const hourMs = Math.floor(ts / 3_600_000) * 3_600_000
        recordedByHourBucket.set(hourMs, (recordedByHourBucket.get(hourMs) ?? 0) + tot)
        const dayKey = formatDayKey(ts)
        recordedByDayKey.set(dayKey, (recordedByDayKey.get(dayKey) ?? 0) + tot)
      }
    }

    return {
      allTime: {
        inputTokens: allInp,
        outputTokens: allOut,
        cacheReadTokens: allCr,
        cacheWriteTokens: allCw,
        reasoningTokens: allReas,
        totalTokens: allTot,
      },
      window: {
        inputTokens: winInp,
        outputTokens: winOut,
        cacheReadTokens: winCr,
        cacheWriteTokens: winCw,
        reasoningTokens: winReas,
        totalTokens: winTot,
      },
      recordedByHourBucket,
      recordedByDayKey,
      ...(latestBotId
        ? {
            latestAttribution: {
              botId: latestBotId,
              chatId: latestChatId,
              chatType: latestChatType,
              senderId: latestSenderId,
              senderName: latestSenderName,
              senderType: latestSenderType,
              trigger: latestTrigger,
              agentPreset: latestPreset,
              provider: latestProvider,
              model: latestModel,
            },
          }
        : {}),
    }
  }

  prune(nowMs = Date.now()): ObservabilityPruneResult {
    const detailCutoff = nowMs - DETAIL_RETENTION_MS
    const oldRes = this.db
      .prepare('DELETE FROM telemetry_usage_events WHERE timestamp_ms < ?')
      .run(detailCutoff)
    let deletedOldEvents = Number(oldRes.changes) || 0

    const { compactedGroups, compactedRowsRemoved } = compactHistoricalLlmSteps(this.db, nowMs)

    if (estimateTableRowSpan(this.db, 'telemetry_usage_events') > MAX_DETAIL_ROWS) {
      const countRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM telemetry_usage_events')
        .get() as { cnt?: number }
      const excess = Number(countRow?.cnt ?? 0) - MAX_DETAIL_ROWS
      if (excess > 0) {
        const excessRes = this.db
          .prepare(
            `DELETE FROM telemetry_usage_events WHERE id IN (
               SELECT id FROM telemetry_usage_events ORDER BY timestamp_ms ASC LIMIT ?
             )`,
          )
          .run(excess)
        deletedOldEvents += Number(excessRes.changes) || 0
      }
    }

    const rollupCutoffDay = formatDayKey(nowMs - ROLLUP_RETENTION_DAYS * 24 * 3_600_000)
    this.db
      .prepare('DELETE FROM telemetry_daily_rollups WHERE day_key < ?')
      .run(rollupCutoffDay)

    const hourlyRollupCutoffDay = formatDayKey(nowMs - HOURLY_ROLLUP_RETENTION_DAYS * 24 * 3_600_000)
    this.db
      .prepare('DELETE FROM telemetry_hourly_rollups WHERE day_key < ?')
      .run(hourlyRollupCutoffDay)

    const orphanWatermarkCutoff = nowMs - ORPHAN_WATERMARK_RETENTION_MS
    this.db
      .prepare(
        `DELETE FROM telemetry_session_watermarks
         WHERE updated_at_ms < ?
            OR (
              updated_at_ms < ?
              AND session_id NOT IN (
                SELECT session_id FROM session_bindings
                UNION
                SELECT session_id FROM managed_sessions
                UNION
                SELECT session_id FROM dream_sessions
                UNION
                SELECT session_id FROM triage_sessions
              )
            )`,
      )
      .run(detailCutoff, orphanWatermarkCutoff)
    if (estimateTableRowSpan(this.db, 'telemetry_session_watermarks') > MAX_WATERMARK_ROWS) {
      const wmCountRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM telemetry_session_watermarks')
        .get() as { cnt?: number }
      const wmExcess = Number(wmCountRow?.cnt ?? 0) - MAX_WATERMARK_ROWS
      if (wmExcess > 0) {
        this.db
          .prepare(
            `DELETE FROM telemetry_session_watermarks WHERE session_id IN (
               SELECT session_id FROM telemetry_session_watermarks
               ORDER BY
                 CASE WHEN session_id IN (
                   SELECT session_id FROM session_bindings
                   UNION
                   SELECT session_id FROM managed_sessions
                   UNION
                   SELECT session_id FROM dream_sessions
                   UNION
                   SELECT session_id FROM triage_sessions
                 ) THEN 1 ELSE 0 END ASC,
                 updated_at_ms ASC
               LIMIT ?
             )`,
          )
          .run(wmExcess)
      }
    }

    if (compactedRowsRemoved + deletedOldEvents > 0) {
      this.db.incrementalVacuum(200)
      this.invalidateAggregateCache()
    }

    return {
      compactedGroups,
      compactedRowsRemoved,
      deletedOldEvents,
    }
  }

  queryAggregate(options: {
    readonly window?: ObservabilityWindow
    readonly botId?: string
    readonly chatId?: string
    readonly senderId?: string
    readonly nowMs?: number
    readonly managedBotOpenIds?: readonly string[]
  }): ObservabilityRepoAggregate {
    const spec = resolveWindowSpec(options.window)
    const nowMs = options.nowMs ?? Date.now()
    const alignedEndMs = alignWindowEnd(nowMs, spec)
    const fromMs = alignedEndMs - spec.spanMs
    const prevFromMs = fromMs - spec.spanMs
    const botId = options.botId?.trim() || ''
    const chatId = options.chatId?.trim() || ''
    const senderId = options.senderId?.trim() || ''
    const bots = this.config.listBots()
    const extraOpenIds = new Set<string>()
    for (const bot of bots) {
      const openId = this.getBotOpenId?.(bot.id)?.trim()
      if (openId) extraOpenIds.add(openId)
    }
    for (const raw of options.managedBotOpenIds ?? []) {
      const openId = raw.trim()
      if (openId) extraOpenIds.add(openId)
    }
    const managedOpenKey = extraOpenIds.size > 0 ? [...extraOpenIds].sort().join(',') : ''
    const cacheKey = `${spec.window}|${botId}|${chatId}|${senderId}|${alignedEndMs}|${managedOpenKey}`
    const wallNow = Date.now()
    const isLiveNow = options.nowMs === undefined
    if (isLiveNow) {
      const hit = this.aggregateCache.get(cacheKey)
      if (hit && wallNow < hit.expiresAtMs) {
        return hit.result
      }
    }

    if (!chatId && !senderId) {
      this.ensureHourlyRollupsBackfilled()
    }
    const profiles = this.listSenderProfiles()
    const managedBotSenderIds = collectManagedBotSenderIds(bots, profiles, extraOpenIds)

    const pushdown = queryCurrentWindowPushdown({
      db: this.db,
      config: this.config,
      targetResolver: this.targetResolver,
      spec,
      fromMs,
      toMs: alignedEndMs,
      prevFromMs,
      nowMs,
      botId,
      chatId,
      senderId,
      profiles,
      bots,
      managedBotSenderIds,
    })

    const {
      current,
      series,
      models,
      agents,
      triggers,
      listeners,
      errors,
      heatmap,
      botStats,
      chatRanking,
      senderRanking,
      senderFilterOptions,
      unresolvedSenderChats,
    } = pushdown

    const previous = emptyWindowTotals()
    if (prevFromMs < fromMs) {
      if (senderId) {
        accumulateUsageRangeSqlIntoTotals(
          this.db,
          previous,
          prevFromMs,
          fromMs,
          botId,
          chatId,
          { senderFilter: pushdown.senderFilter },
        )
      } else {
        // `telemetry_daily_rollups` lacks `chat_type` and only approximates P2P via `trigger = 'p2p'`,
        // which would drop P2P `reminder` / `schedule` events; force `__p2p__` through the raw-detail
        // branch so retained 90d data uses exact `chat_type = 'p2p'` matching `current`.
        const isMidnightAlignedWindow =
          (spec.window === '30d' || spec.window === '90d') && chatId !== P2P_CHAT_FILTER_VALUE
        if (isMidnightAlignedWindow) {
          accumulateDailyRollupsIntoTotals(
            this.db,
            previous,
            formatDayKey(prevFromMs),
            formatDayKey(fromMs),
            botId,
            chatId,
          )
          accumulateUsageRangeSqlIntoTotals(
            this.db,
            previous,
            prevFromMs,
            fromMs,
            botId,
            chatId,
            { skipScalarRollups: true },
          )
        } else {
          let rawPrevCutoffMs = prevFromMs
          const minTsRow = this.db
            .prepare('SELECT MIN(timestamp_ms) AS min_ts FROM telemetry_usage_events')
            .get() as { min_ts?: number | null } | undefined
          const minTs =
            minTsRow?.min_ts !== undefined && minTsRow.min_ts !== null
              ? Number(minTsRow.min_ts)
              : null
          if (minTs === null) {
            rawPrevCutoffMs = fromMs
          } else if (minTs > prevFromMs) {
            const d = new Date(minTs)
            d.setHours(0, 0, 0, 0)
            // For `__p2p__`, keep `minTs`'s own day on raw `telemetry_usage_events` (`chat_type = 'p2p'`)
            // so a younger DB's earliest day never loses non-`p2p`-trigger P2P events (e.g. reminders).
            const boundary =
              chatId === P2P_CHAT_FILTER_VALUE || d.getTime() === minTs
                ? d.getTime()
                : d.getTime() + 24 * 3_600_000
            rawPrevCutoffMs = Math.min(fromMs, Math.max(prevFromMs, boundary))
          }
          if (rawPrevCutoffMs > prevFromMs) {
            accumulateDailyRollupsIntoTotals(
              this.db,
              previous,
              formatDayKey(prevFromMs),
              formatDayKey(rawPrevCutoffMs),
              botId,
              chatId,
            )
          }
          if (rawPrevCutoffMs < fromMs) {
            accumulateUsageRangeSqlIntoTotals(
              this.db,
              previous,
              rawPrevCutoffMs,
              fromMs,
              botId,
              chatId,
            )
          }
        }
      }
    }

    const latencyHistogram = buildLatencyHistogram(current.latencies)
    const chatFilterOptions = buildChatFilterOptions(this.config, botId)

    const sessionCounts = this.countManagedSessionsInRanges(
      fromMs,
      alignedEndMs,
      prevFromMs,
      botId,
      chatId,
      senderId ? { current: current.sessions, previous: previous.sessions } : undefined,
    )

    const result: ObservabilityRepoAggregate = {
      window: spec.window,
      fromMs,
      toMs: alignedEndMs,
      bucketSpanMs: spec.bucketSpanMs,
      current,
      previous,
      createdSessionsInWindow: sessionCounts.createdCurrent,
      prevCreatedSessions: sessionCounts.createdPrevious,
      archivedSessionsInWindow: sessionCounts.archivedCurrent,
      series,
      latencyHistogram,
      models,
      agents,
      triggers,
      listeners,
      errors,
      heatmap,
      botStats,
      chatRanking,
      senderRanking,
      chatFilterOptions,
      senderFilterOptions,
      matchedSessionIds: current.sessions,
      unresolvedSenderChats,
    }
    if (isLiveNow) {
      if (this.aggregateCache.size >= MAX_AGGREGATE_CACHE_ENTRIES) {
        const oldestKey = this.aggregateCache.keys().next().value
        if (oldestKey !== undefined) this.aggregateCache.delete(oldestKey)
      }
      this.aggregateCache.set(cacheKey, {
        expiresAtMs: wallNow + AGGREGATE_CACHE_TTL_MS,
        result,
      })
    }
    return result
  }

  queryActivityMatrix(options: {
    readonly month?: string
    readonly botId?: string
    readonly nowMs?: number
  } = {}): ObservabilityActivityMatrixPayload {
    this.ensureHourlyRollupsBackfilled()
    const month = options.month?.trim() || ''
    const botId = options.botId?.trim() || ''
    const isLiveNow = options.nowMs === undefined
    const wallNow = Date.now()
    const cacheKey = `${month}|${botId}`
    if (isLiveNow) {
      const hit = this.activityMatrixCache.get(cacheKey)
      if (hit && wallNow < hit.expiresAtMs) {
        return hit.result
      }
    }
    const result = queryActivityMatrixData(this.db, {
      ...(month ? { month } : {}),
      ...(botId ? { botId } : {}),
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    })
    if (isLiveNow) {
      if (this.activityMatrixCache.size >= MAX_AGGREGATE_CACHE_ENTRIES) {
        const oldestKey = this.activityMatrixCache.keys().next().value
        if (oldestKey !== undefined) this.activityMatrixCache.delete(oldestKey)
      }
      this.activityMatrixCache.set(cacheKey, {
        expiresAtMs: wallNow + AGGREGATE_CACHE_TTL_MS,
        result,
      })
    }
    return result
  }

  private fetchUsageEvents(
    fromMs: number,
    toMs: number,
    botId: string,
    chatId: string,
  ): RawUsageEventRow[] {
    const clauses: string[] = ['timestamp_ms >= ?', 'timestamp_ms < ?']
    const params: Array<string | number> = [fromMs, toMs]
    if (botId) {
      clauses.push('bot_id = ?')
      params.push(botId)
    }
    if (chatId === P2P_CHAT_FILTER_VALUE) {
      clauses.push("chat_type = 'p2p'")
    } else if (chatId) {
      clauses.push('chat_id = ?')
      params.push(chatId)
    }
    const sql = `SELECT timestamp_ms, record_kind, bot_id, chat_id, chat_type, session_id,
                        sender_id, sender_name, sender_type,
                        trigger, listener_name, silence_source,
                        agent_preset, provider, model, outcome, error_code, latency_ms,
                        queue_wait_ms, exec_ms,
                        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                        reasoning_tokens, total_tokens, tool_calls, tool_errors,
                        COALESCE(step_count, 1) AS step_count
                 FROM telemetry_usage_events
                 WHERE ${clauses.join(' AND ')}
                 ORDER BY timestamp_ms ASC`
    return this.db.prepare(sql).all(...params) as unknown as RawUsageEventRow[]
  }

  queryRecent24hLatencyStats(nowMs = Date.now()): {
    readonly interactive: { readonly samples: number; readonly avgMs: number; readonly p95Ms: number }
    readonly queueWait: {
      readonly samples: number
      readonly queuedCount: number
      readonly avgMs: number
      readonly p95Ms: number
    }
    readonly exec: { readonly samples: number; readonly avgMs: number; readonly p95Ms: number }
    readonly proactive: { readonly samples: number; readonly avgMs: number; readonly p95Ms: number }
    readonly byBot: ReadonlyMap<
      string,
      { readonly samples: number; readonly avgMs: number; readonly p95Ms: number }
    >
    readonly byHour: ReadonlyMap<string, { readonly samples: number; readonly avgMs: number }>
  } {
    const fromMs = nowMs - 24 * 3_600_000
    const rows = this.db
      .prepare(
        `SELECT timestamp_ms, record_kind, bot_id, latency_ms, queue_wait_ms, exec_ms
         FROM telemetry_usage_events
         WHERE record_kind IN ('turn', 'proactive')
           AND record_kind != 'llm_step'
           AND timestamp_ms >= ?
           AND timestamp_ms <= ?
           AND outcome IN ('replied', 'quick_reply', 'completed')
           AND latency_ms IS NOT NULL`,
      )
      .all(fromMs, nowMs) as Array<{
      timestamp_ms: number
      record_kind: string
      bot_id: string
      latency_ms: number | null
      queue_wait_ms: number | null
      exec_ms: number | null
    }>

    const interactiveLatencies: number[] = []
    const queueWaitLatencies: number[] = []
    let queuedCount = 0
    const execLatencies: number[] = []
    const proactiveLatencies: number[] = []
    const botBuckets = new Map<string, number[]>()
    const hourBuckets = new Map<string, { sum: number; count: number }>()

    for (const row of rows) {
      const lat = row.latency_ms !== null ? Number(row.latency_ms) : -1
      if (!Number.isFinite(lat) || lat < 0) continue
      if (row.record_kind === 'proactive') {
        proactiveLatencies.push(lat)
        continue
      }
      interactiveLatencies.push(lat)
      if (row.queue_wait_ms !== null && Number(row.queue_wait_ms) >= 0) {
        const qw = Number(row.queue_wait_ms)
        queueWaitLatencies.push(qw)
        if (qw >= 1_000) queuedCount += 1
      }
      if (row.exec_ms !== null && Number(row.exec_ms) >= 0) {
        execLatencies.push(Number(row.exec_ms))
      }
      if (row.bot_id && row.bot_id !== 'system') {
        const list = botBuckets.get(row.bot_id)
        if (list) list.push(lat)
        else botBuckets.set(row.bot_id, [lat])
      }
      const hourKey = formatHourKey(Number(row.timestamp_ms))
      const hb = hourBuckets.get(hourKey)
      if (hb) {
        hb.sum += lat
        hb.count += 1
      } else {
        hourBuckets.set(hourKey, { sum: lat, count: 1 })
      }
    }

    const inter = calcPercentiles(interactiveLatencies)
    const qw = calcPercentiles(queueWaitLatencies)
    const ex = calcPercentiles(execLatencies)
    const pro = calcPercentiles(proactiveLatencies)

    const byBot = new Map<
      string,
      { readonly samples: number; readonly avgMs: number; readonly p95Ms: number }
    >()
    for (const [botId, values] of botBuckets.entries()) {
      const stats = calcPercentiles(values)
      byBot.set(botId, { samples: stats.samples, avgMs: stats.avgMs, p95Ms: stats.p95Ms })
    }
    const byHour = new Map<string, { readonly samples: number; readonly avgMs: number }>()
    for (const [hourKey, b] of hourBuckets.entries()) {
      byHour.set(hourKey, {
        samples: b.count,
        avgMs: b.count > 0 ? Math.round(b.sum / b.count) : 0,
      })
    }

    return {
      interactive: { samples: inter.samples, avgMs: inter.avgMs, p95Ms: inter.p95Ms },
      queueWait: {
        samples: qw.samples,
        queuedCount,
        avgMs: qw.avgMs,
        p95Ms: qw.p95Ms,
      },
      exec: { samples: ex.samples, avgMs: ex.avgMs, p95Ms: ex.p95Ms },
      proactive: { samples: pro.samples, avgMs: pro.avgMs, p95Ms: pro.p95Ms },
      byBot,
      byHour,
    }
  }

  queryWeeklyListenerComparison(
    botId: string,
    nowMs = Date.now(),
  ): {
    readonly fromMs: number
    readonly toMs: number
    readonly current: ObservabilityListenerSummary
    readonly previous: ObservabilityListenerSummary
  } {
    const weekMs = 7 * 24 * 3_600_000
    const toMs = nowMs
    const fromMs = toMs - weekMs
    const prevFromMs = fromMs - weekMs
    const combined = this.fetchUsageEvents(prevFromMs, toMs, botId, '')
    const currentRows: RawUsageEventRow[] = []
    const previousRows: RawUsageEventRow[] = []
    for (const row of combined) {
      if (row.timestamp_ms >= fromMs) currentRows.push(row)
      else previousRows.push(row)
    }
    return {
      fromMs,
      toMs,
      current: buildListenerSummary(
        this.config,
        currentRows,
        { botId, chatId: '', senderId: '' },
        this.targetResolver,
      ),
      previous: buildListenerSummary(
        this.config,
        previousRows,
        { botId, chatId: '', senderId: '' },
        this.targetResolver,
      ),
    }
  }

  private countManagedSessionsInRanges(
    fromMs: number,
    toMs: number,
    prevFromMs: number,
    botId: string,
    chatId: string,
    scopedSessions?: { readonly current: ReadonlySet<string>; readonly previous: ReadonlySet<string> },
  ): {
    readonly createdCurrent: number
    readonly createdPrevious: number
    readonly archivedCurrent: number
  } {
    const baseClauses: string[] = []
    const baseParams: Array<string | number> = []
    if (botId) {
      baseClauses.push('bot_id = ?')
      baseParams.push(botId)
    }
    if (chatId === P2P_CHAT_FILTER_VALUE) {
      baseClauses.push("trigger = 'p2p'")
    } else if (chatId) {
      baseClauses.push('chat_id = ?')
      baseParams.push(chatId)
    }
    const prefix = baseClauses.length > 0 ? `${baseClauses.join(' AND ')} AND ` : ''

    if (scopedSessions) {
      const countScoped = (
        ids: ReadonlySet<string>,
        column: 'created_at_ms' | 'archived_at_ms',
        startMs: number,
        endMs: number,
      ): number => {
        if (ids.size === 0) return 0
        const list = [...ids]
        let total = 0
        for (let i = 0; i < list.length; i += 400) {
          const chunk = list.slice(i, i + 400)
          const placeholders = chunk.map(() => '?').join(', ')
          const notNull = column === 'archived_at_ms' ? 'archived_at_ms IS NOT NULL AND ' : ''
          const row = this.db
            .prepare(
              `SELECT COUNT(*) AS cnt FROM managed_sessions
               WHERE ${prefix}${notNull}${column} >= ? AND ${column} < ? AND session_id IN (${placeholders})`,
            )
            .get(...baseParams, startMs, endMs, ...chunk) as { cnt?: number }
          total += Number(row?.cnt ?? 0)
        }
        return total
      }
      return {
        createdCurrent: countScoped(scopedSessions.current, 'created_at_ms', fromMs, toMs),
        createdPrevious: countScoped(scopedSessions.previous, 'created_at_ms', prevFromMs, fromMs),
        archivedCurrent: countScoped(scopedSessions.current, 'archived_at_ms', fromMs, toMs),
      }
    }

    const createdCurrentRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM managed_sessions WHERE ${prefix}created_at_ms >= ? AND created_at_ms < ?`,
      )
      .get(...baseParams, fromMs, toMs) as { cnt?: number }
    const createdPrevRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM managed_sessions WHERE ${prefix}created_at_ms >= ? AND created_at_ms < ?`,
      )
      .get(...baseParams, prevFromMs, fromMs) as { cnt?: number }
    const archivedRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM managed_sessions WHERE ${prefix}archived_at_ms IS NOT NULL AND archived_at_ms >= ? AND archived_at_ms < ?`,
      )
      .get(...baseParams, fromMs, toMs) as { cnt?: number }

    return {
      createdCurrent: Number(createdCurrentRow?.cnt ?? 0),
      createdPrevious: Number(createdPrevRow?.cnt ?? 0),
      archivedCurrent: Number(archivedRow?.cnt ?? 0),
    }
  }
}
