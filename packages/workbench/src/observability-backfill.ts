import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  extractMessageSource,
  extractModelSelectionFromEvent,
  extractSenderFromUserMessageEvent,
  inferErrorCodeFromSummary,
  isToolResultErrorEventData,
  normalizeTokenUsage,
  readHeaderAgentPreset,
  SessionStepReplayCollector,
  type ExtractedTurnSender,
  type SessionStepAttribution,
} from './observability-event-parsers.js'
import type { TelemetryUsageEventInput } from './observability-types.js'
import type { ExternalUsageLedgerEntry, ExternalUsageLedgerSnapshot } from './runtime-catalog.js'
import { formatDayKey } from './storage/observability-repo.js'
import type { LarkBridgeStore } from './store.js'
import type { BridgeLifecycleStatus } from './types.js'

const MAX_EVENTS_PER_BACKFILL_SESSION = 50_000
const READ_EVENTS_PAGE_SIZE = 300
const BACKFILL_YIELD_BATCH = 10
const MAX_MANAGED_SESSIONS_SCAN = 10_000
const EXTERNAL_RECONCILE_WINDOW_MS = 7 * 24 * 3_600_000
const EXTERNAL_RECONCILE_LINK_LOOKBACK_BUFFER_MS = 24 * 3_600_000
const MIN_RECONCILE_DEFICIT_TOKENS = 1_000

const SQLITE_BACKFILL_META_KEY = 'observability_sqlite_backfill_v1'
const USAGE_GAP_REPAIR_META_KEY = 'observability_usage_gap_repair_v2'
const MODEL_SOURCE_REPAIR_META_KEY = 'observability_model_source_repair_v1'
const SENDER_REPAIR_V1_META_KEY = 'observability_sender_attribution_repair_v1'
const SENDER_REPAIR_V2_META_KEY = 'observability_sender_attribution_repair_v2'
const EXTERNAL_RECONCILE_7D_META_KEY = 'observability_external_usage_reconcile_7d_v1'
export const AUDIT_PRESET_REPAIR_META_KEY = 'obs_audit_preset_repaired_v1'

export interface ObservabilityBackfillHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly isDisposed: () => boolean
  readonly resolveSessionAttribution: (sessionId: string) => SessionStepAttribution | null
  readonly persistExtractedSenderProfile: (
    botId: string,
    sender: ExtractedTurnSender,
    timestampMs?: number,
  ) => void
  readonly hydrateSenderProfilesForChats: (
    chats: ReadonlyArray<{ readonly botId: string; readonly chatId: string }>,
    options?: { readonly maxChats?: number; readonly timeoutMs?: number },
  ) => Promise<number>
  readonly getLifecycleStatus: () => BridgeLifecycleStatus
  readonly readExternalUsageLedger?: (
    runtimeId: string,
    externalId: string,
    options?: { readonly sinceMs?: number; readonly untilMs?: number },
  ) => ExternalUsageLedgerSnapshot | undefined
}

export interface ObservabilityBackfillProgress {
  readonly running: boolean
  readonly completed: boolean
  readonly scannedSessions: number
  readonly totalSessions: number
  readonly lastCompletedAtMs?: number
}

interface BackfillSessionCandidate {
  readonly sessionId: string
  readonly attr: SessionStepAttribution
  readonly lastActivityMs: number
}

interface BucketUsageAccumulator {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  reasoning: number
  total: number
  latestTsMs: number
  model: string
}

function emptyBucketAcc(tsMs: number): BucketUsageAccumulator {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    latestTsMs: tsMs,
    model: '',
  }
}

/**
 * Splits a positive token deficit across hour buckets proportional to each bucket's
 * unrecorded ledger usage, preserving component ratios and exact integer sum.
 */
function allocateDeficitAcrossBuckets(
  buckets: ReadonlyArray<{
    readonly hourMs: number
    readonly dayKey: string
    readonly acc: BucketUsageAccumulator
    readonly rawDeficit: number
  }>,
  totalDeficit: number,
  componentDeficits: {
    readonly input: number
    readonly output: number
    readonly cacheRead: number
    readonly cacheWrite: number
    readonly reasoning: number
  },
): Array<{
  readonly hourMs: number
  readonly dayKey: string
  readonly timestampMs: number
  readonly model: string
  readonly inputTokens: number
  readonly outputTokens: number
  readonly cacheReadTokens: number
  readonly cacheWriteTokens: number
  readonly reasoningTokens: number
  readonly totalTokens: number
}> {
  if (totalDeficit <= 0 || buckets.length === 0) return []

  const positiveRaw = buckets.filter((b) => b.rawDeficit > 0)
  const chosen = positiveRaw.length > 0 ? positiveRaw : [buckets[buckets.length - 1]!]
  const weightSum = chosen.reduce(
    (s, b) => s + (positiveRaw.length > 0 ? b.rawDeficit : Math.max(1, b.acc.total)),
    0,
  )

  const compSum =
    componentDeficits.input +
    componentDeficits.output +
    componentDeficits.cacheRead +
    componentDeficits.cacheWrite
  const compBase =
    compSum > 0
      ? componentDeficits
      : {
          input: chosen.reduce((s, b) => s + b.acc.input, 0),
          output: chosen.reduce((s, b) => s + b.acc.output, 0),
          cacheRead: chosen.reduce((s, b) => s + b.acc.cacheRead, 0),
          cacheWrite: chosen.reduce((s, b) => s + b.acc.cacheWrite, 0),
          reasoning: chosen.reduce((s, b) => s + b.acc.reasoning, 0),
        }
  const compDenom = Math.max(
    1,
    compBase.input + compBase.output + compBase.cacheRead + compBase.cacheWrite,
  )
  const reasoningRatio =
    compBase.output > 0 ? Math.min(1, compBase.reasoning / compBase.output) : 0

  let remainingTotal = totalDeficit
  const out: Array<{
    readonly hourMs: number
    readonly dayKey: string
    readonly timestampMs: number
    readonly model: string
    readonly inputTokens: number
    readonly outputTokens: number
    readonly cacheReadTokens: number
    readonly cacheWriteTokens: number
    readonly reasoningTokens: number
    readonly totalTokens: number
  }> = []

  for (let i = 0; i < chosen.length; i += 1) {
    const item = chosen[i]!
    const isLast = i === chosen.length - 1
    const weight = positiveRaw.length > 0 ? item.rawDeficit : Math.max(1, item.acc.total)
    const alloc = isLast
      ? remainingTotal
      : Math.min(remainingTotal, Math.round((totalDeficit * weight) / Math.max(1, weightSum)))
    remainingTotal -= alloc
    if (alloc <= 0) continue

    const cacheReadTokens = Math.round((alloc * compBase.cacheRead) / compDenom)
    const cacheWriteTokens = Math.round((alloc * compBase.cacheWrite) / compDenom)
    const outputTokens = Math.round((alloc * compBase.output) / compDenom)
    const inputTokens = Math.max(0, alloc - cacheReadTokens - cacheWriteTokens - outputTokens)
    const adjustedTotal = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens
    const reasoningTokens = Math.min(outputTokens, Math.round(outputTokens * reasoningRatio))

    out.push({
      hourMs: item.hourMs,
      dayKey: item.dayKey,
      timestampMs: item.acc.latestTsMs,
      model: item.acc.model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      totalTokens: adjustedTotal,
    })
  }
  return out
}

/**
 * Coordinates idempotent historical telemetry backfill, persisted-session gap repair,
 * attribution repairs, and 7-day external runtime usage ledger reconciliation.
 */
export class ObservabilityBackfillRunner {
  private running = false
  private completed = false
  private scanned = 0
  private total = 0
  private lastCompletedAtMs?: number
  private inFlight: Promise<void> | null = null

  constructor(private readonly host: ObservabilityBackfillHost) {}

  getProgress(): ObservabilityBackfillProgress {
    return {
      running: this.running,
      completed: this.completed,
      scannedSessions: this.scanned,
      totalSessions: this.total,
      ...(this.lastCompletedAtMs ? { lastCompletedAtMs: this.lastCompletedAtMs } : {}),
    }
  }

  /** Triggers an idempotent asynchronous backfill of historical audit & session token usage. */
  trigger(): Promise<void> {
    if (this.inFlight) return this.inFlight
    this.inFlight = this.runInternal().finally(() => {
      this.inFlight = null
    })
    return this.inFlight
  }

  backfillSqliteTablesOnce(): void {
    const doneFlag = this.host.store.db.getMeta(SQLITE_BACKFILL_META_KEY)
    if (doneFlag !== '1') {
      this.runInitialSqliteTablesBackfill()
    }
    this.repairHistoricalAuditPresetsOnce()
  }

  /**
   * Idempotently backfills empty `agent_preset` on historical `id LIKE 'audit:%'` rows
   * in `telemetry_usage_events` via same-session events/bindings/dreams or bot config.
   */
  repairHistoricalAuditPresetsOnce(): number {
    if (this.host.store.db.getMeta(AUDIT_PRESET_REPAIR_META_KEY) === '1') return 0
    const updated = this.host.store.observabilityRepo.repairHistoricalAuditPresets()
    this.host.store.db.setMeta(AUDIT_PRESET_REPAIR_META_KEY, '1')
    return updated
  }

  private runInitialSqliteTablesBackfill(): void {
    const installedAtMs = this.host.store.getObservabilityInstalledAtMs()
    const batch: TelemetryUsageEventInput[] = []
    const triggerBySession = new Map<string, string>()
    for (const ms of this.host.store.listAllManagedSessions(MAX_MANAGED_SESSIONS_SCAN)) {
      if (ms.trigger) triggerBySession.set(ms.sessionId, ms.trigger)
    }
    for (const b of this.host.store.listBindings()) {
      if (b.trigger && !triggerBySession.has(b.sessionId)) {
        triggerBySession.set(b.sessionId, b.trigger)
      }
    }

    // 1. Historical audit_events strictly before v7 live recording started (zero double-counting).
    const audits = this.host.store.listEvents(2000)
    for (const ev of audits) {
      if (ev.timestampMs >= installedAtMs) continue
      if (ev.botId === 'system') continue
      const sessionTrigger = ev.sessionId ? triggerBySession.get(ev.sessionId) : undefined
      if (ev.kind === 'inbound') {
        batch.push({
          id: `audit:${ev.id}`,
          timestampMs: ev.timestampMs,
          recordKind: 'inbound',
          botId: ev.botId,
          ...(ev.chatId ? { chatId: ev.chatId } : {}),
          ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
          ...(sessionTrigger ? { trigger: sessionTrigger } : {}),
          outcome: 'received',
        })
      } else if (ev.kind === 'reply') {
        const trigger =
          sessionTrigger ||
          (ev.summary.includes('定时') || ev.summary.includes('自动化')
            ? 'schedule'
            : ev.summary.includes('提醒')
              ? 'reminder'
              : ev.summary.includes('分流快回')
                ? 'triage'
                : 'mention')
        batch.push({
          id: `audit:${ev.id}`,
          timestampMs: ev.timestampMs,
          recordKind: trigger === 'schedule' || trigger === 'reminder' ? 'proactive' : 'turn',
          botId: ev.botId,
          ...(ev.chatId ? { chatId: ev.chatId } : {}),
          ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
          trigger,
          outcome: 'replied',
          ...(ev.durationMs !== undefined ? { latencyMs: ev.durationMs } : {}),
        })
      } else if (ev.kind === 'silent_skip') {
        batch.push({
          id: `audit:${ev.id}`,
          timestampMs: ev.timestampMs,
          recordKind: 'turn',
          botId: ev.botId,
          ...(ev.chatId ? { chatId: ev.chatId } : {}),
          ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
          outcome: 'silent_skip',
          ...(ev.durationMs !== undefined ? { latencyMs: ev.durationMs } : {}),
        })
      } else if (ev.kind === 'ignored') {
        batch.push({
          id: `audit:${ev.id}`,
          timestampMs: ev.timestampMs,
          recordKind: 'inbound',
          botId: ev.botId,
          ...(ev.chatId ? { chatId: ev.chatId } : {}),
          outcome: 'ignored',
        })
      } else if (ev.kind === 'error') {
        batch.push({
          id: `audit:${ev.id}`,
          timestampMs: ev.timestampMs,
          recordKind: 'turn',
          botId: ev.botId,
          ...(ev.chatId ? { chatId: ev.chatId } : {}),
          ...(ev.sessionId ? { sessionId: ev.sessionId } : {}),
          outcome: 'error',
          errorCode: inferErrorCodeFromSummary(ev.summary),
          ...(ev.durationMs !== undefined ? { latencyMs: ev.durationMs } : {}),
        })
      }
    }

    // 2. Historical triage_sessions strictly before v7 live recording
    for (const ts of this.host.store.listTriageSessions()) {
      if (ts.createdAtMs >= installedAtMs) continue
      batch.push({
        id: `triage:${ts.sessionId}`,
        timestampMs: ts.createdAtMs,
        recordKind: 'triage',
        botId: ts.botId,
        chatId: ts.chatId,
        chatType: 'group',
        sessionId: ts.sessionId,
        ...(ts.senderName ? { senderName: ts.senderName, senderType: 'user' as const } : {}),
        trigger: 'triage',
        ...(ts.provider ? { provider: ts.provider } : {}),
        ...(ts.model ? { model: ts.model } : {}),
        outcome: ts.fallback ? 'fallback' : ts.action,
        ...(ts.errorCode ? { errorCode: ts.errorCode } : {}),
        latencyMs: ts.durationMs,
      })
    }

    // 3. Historical dream_sessions strictly before v7 live recording
    for (const ds of this.host.store.listDreamSessions()) {
      if (ds.createdAtMs >= installedAtMs) continue
      batch.push({
        id: `dream:${ds.sessionId}`,
        timestampMs: ds.createdAtMs,
        recordKind: 'proactive',
        botId: ds.botId,
        chatId: 'dream:internal',
        chatType: 'internal',
        sessionId: ds.sessionId,
        trigger: 'dreaming',
        agentPreset: ds.agentPreset,
        ...(ds.model ? { model: ds.model } : {}),
        outcome: ds.status === 'failed' ? 'error' : 'completed',
        ...(ds.durationMs !== undefined ? { latencyMs: ds.durationMs } : {}),
      })
    }

    if (batch.length > 0) {
      this.host.store.recordUsageEventsBatch(batch)
    }
    this.host.store.db.setMeta(SQLITE_BACKFILL_META_KEY, '1')
  }

  private async runInternal(): Promise<void> {
    if (this.host.isDisposed()) return
    this.running = true
    try {
      this.backfillSqliteTablesOnce()

      const persistence = this.host.ctx.get('sessionPersistence' as never) as
        | SessionPersistence
        | undefined
      const candidates = this.collectBackfillSessionCandidates()
      const watermarks = this.host.store.observabilityRepo.listSessionWatermarks()
      this.total = candidates.length
      this.scanned = 0

      if (persistence && typeof persistence.open === 'function') {
        for (let i = 0; i < candidates.length; i += 1) {
          if (this.host.isDisposed()) break
          const item = candidates[i]!
          const prevSeq = watermarks.get(item.sessionId) ?? -1
          if (prevSeq >= Number.MAX_SAFE_INTEGER - 1) {
            this.scanned += 1
            continue
          }
          await this.scanSinglePersistedSession(persistence, item, prevSeq)
          this.scanned += 1
          if ((i + 1) % BACKFILL_YIELD_BATCH === 0) {
            await new Promise<void>((resolve) => setTimeout(resolve, 0))
          }
        }

        if (!this.host.isDisposed()) {
          await this.repairHistoricalUsageGapsOnce(persistence, candidates, watermarks)
        }

        if (!this.host.isDisposed()) {
          await this.repairHistoricalModelAttributionOnce(persistence)
        }

        if (!this.host.isDisposed()) {
          await this.repairHistoricalSenderAttributionOnce(persistence, candidates)
        }
      }

      if (!this.host.isDisposed()) {
        await this.reconcileExternalUsageGapsOnce()
      }

      if (!this.host.isDisposed()) {
        const pendingChats = this.host.store.observabilityRepo.listChatsWithUnnamedSenders(20)
        await this.host.hydrateSenderProfilesForChats(pendingChats, { maxChats: 20 })
      }

      if (!this.host.isDisposed()) {
        this.completed = true
        this.lastCompletedAtMs = Date.now()
      }
    } catch {
      // Non-fatal: observability still serves live and SQLite data cleanly.
    } finally {
      this.running = false
    }
  }

  private collectBackfillSessionCandidates(): BackfillSessionCandidate[] {
    const byId = new Map<string, BackfillSessionCandidate>()
    const botsById = new Map(this.host.store.listBots().map((b) => [b.id, b]))

    for (const b of this.host.store.listBindings()) {
      byId.set(b.sessionId, {
        sessionId: b.sessionId,
        lastActivityMs: b.lastActivityMs,
        attr: {
          botId: b.botId,
          chatId: b.chatId,
          chatType: b.chatType === 'p2p' || b.trigger === 'p2p' ? 'p2p' : 'group',
          trigger: b.trigger || 'mention',
          agentPreset: b.agentPreset || '',
          ...(b.model ? { model: b.model } : {}),
        },
      })
    }

    for (const ms of this.host.store.listAllManagedSessions(MAX_MANAGED_SESSIONS_SCAN)) {
      if (byId.has(ms.sessionId)) continue
      const bot = botsById.get(ms.botId)
      byId.set(ms.sessionId, {
        sessionId: ms.sessionId,
        lastActivityMs: ms.lastActivityMs,
        attr: {
          botId: ms.botId,
          chatId: ms.chatId,
          chatType:
            ms.trigger === 'p2p'
              ? 'p2p'
              : ms.chatId.startsWith('dream:')
                ? 'internal'
                : 'group',
          trigger: ms.trigger || 'mention',
          agentPreset: bot?.agentPreset ?? '',
          ...(bot?.model ? { model: bot.model } : {}),
        },
      })
    }

    for (const ds of this.host.store.listDreamSessions()) {
      if (byId.has(ds.sessionId)) continue
      byId.set(ds.sessionId, {
        sessionId: ds.sessionId,
        lastActivityMs: ds.lastActivityMs,
        attr: {
          botId: ds.botId,
          chatId: 'dream:internal',
          chatType: 'internal',
          trigger: 'dreaming',
          agentPreset: ds.agentPreset,
          ...(ds.model ? { model: ds.model } : {}),
        },
      })
    }

    for (const ts of this.host.store.listTriageSessions()) {
      if (byId.has(ts.sessionId)) continue
      byId.set(ts.sessionId, {
        sessionId: ts.sessionId,
        lastActivityMs: ts.lastActivityMs,
        attr: {
          botId: ts.botId,
          chatId: ts.chatId,
          chatType: 'group',
          trigger: 'triage',
          agentPreset: '',
          ...(ts.model ? { model: ts.model } : {}),
        },
      })
    }

    return [...byId.values()].sort((a, b) => b.lastActivityMs - a.lastActivityMs)
  }

  private async scanSinglePersistedSession(
    persistence: SessionPersistence,
    item: { readonly sessionId: string; readonly attr: SessionStepAttribution },
    prevSeq: number,
  ): Promise<void> {
    let handle
    try {
      handle = await persistence.open(brandString<SessionId>(item.sessionId), 'read')
    } catch {
      return
    }
    try {
      const collector = new SessionStepReplayCollector({
        sessionId: item.sessionId,
        attr: item.attr,
        headerAgentPreset: readHeaderAgentPreset(handle.header),
        minExclusiveSeq: prevSeq,
        onObservedSender: (sender, timeMs) =>
          this.host.persistExtractedSenderProfile(item.attr.botId, sender, timeMs),
      })
      let offset = 0
      let totalRead = 0

      while (!this.host.isDisposed() && totalRead < MAX_EVENTS_PER_BACKFILL_SESSION) {
        const res = await handle.read(offset, READ_EVENTS_PAGE_SIZE)
        if (!res.events || res.events.length === 0) break
        for (let idx = 0; idx < res.events.length; idx += 1) {
          collector.feed(res.events[idx]!, offset + idx)
        }
        totalRead += res.events.length
        offset += res.events.length
        if (res.events.length < READ_EVENTS_PAGE_SIZE) break
      }

      if (collector.batch.length > 0) {
        this.host.store.recordUsageEventsBatch(collector.batch)
      }
      if (collector.maxSeenSeq > prevSeq) {
        this.host.store.observabilityRepo.setSessionWatermark(item.sessionId, collector.maxSeenSeq)
      }
    } catch {
      // Ignore corrupted or concurrently truncated session log.
    } finally {
      await handle.close().catch(() => {})
    }
  }

  /**
   * One-time full rescan across all known sessions (without the legacy 400-session
   * cap) to recover earlier steps skipped before late-attributed sessions were
   * registered or steps beyond legacy caps. `INSERT OR IGNORE` prevents duplicates.
   */
  private async repairHistoricalUsageGapsOnce(
    persistence: SessionPersistence,
    candidates: readonly BackfillSessionCandidate[],
    watermarks: ReadonlyMap<string, number>,
  ): Promise<void> {
    if (this.host.store.db.getMeta(USAGE_GAP_REPAIR_META_KEY) === '1') return
    let rescanned = 0
    for (const item of candidates) {
      if (this.host.isDisposed()) return
      const prevSeq = watermarks.get(item.sessionId)
      if (prevSeq !== undefined && prevSeq >= Number.MAX_SAFE_INTEGER - 1) {
        continue
      }
      await this.scanSinglePersistedSession(persistence, item, -1)
      rescanned += 1
      if (rescanned % BACKFILL_YIELD_BATCH === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    }
    if (!this.host.isDisposed()) {
      this.host.store.db.setMeta(USAGE_GAP_REPAIR_META_KEY, '1')
    }
  }

  /**
   * One-time idempotent 7-day reconciliation against authoritative external runtime
   * usage ledgers (discovered dynamically via `RuntimeCatalog.readExternalUsageLedger`),
   * recovering usage lost to subagent calls, steered/aborted/timed-out turns, or
   * pre-fix runtime reporting gaps.
   */
  async reconcileExternalUsageGapsOnce(options: { readonly nowMs?: number } = {}): Promise<number> {
    if (this.host.store.db.getMeta(EXTERNAL_RECONCILE_7D_META_KEY) === '1') return 0
    const readLedger = this.resolveExternalLedgerReader()
    if (!readLedger) return 0

    const nowMs = options.nowMs ?? Date.now()
    const sinceMs = nowMs - EXTERNAL_RECONCILE_WINDOW_MS
    const links = this.host.store.listExternalSessionLinks({
      sinceMs: sinceMs - EXTERNAL_RECONCILE_LINK_LOOKBACK_BUFFER_MS,
      limit: MAX_MANAGED_SESSIONS_SCAN,
    })
    if (links.length === 0) {
      this.host.store.db.setMeta(EXTERNAL_RECONCILE_7D_META_KEY, '1')
      return 0
    }

    const activeStartBySession = new Map<string, number>()
    for (const active of this.host.getLifecycleStatus().activeTurns) {
      if (!active.sessionId) continue
      const prev = activeStartBySession.get(active.sessionId)
      if (prev === undefined || active.startedAtMs < prev) {
        activeStartBySession.set(active.sessionId, active.startedAtMs)
      }
    }

    // Group external IDs by WorkMate sessionId so sessions that switched profiles/drivers
    // are reconciled holistically without double-counting or false deficits.
    const linksBySession = new Map<string, typeof links>()
    for (const link of links) {
      let group = linksBySession.get(link.sessionId)
      if (!group) {
        group = []
        linksBySession.set(link.sessionId, group)
      }
      group.push(link)
    }

    let insertedTotal = 0
    let processed = 0
    for (const [sessionId, sessionLinks] of linksBySession.entries()) {
      if (this.host.isDisposed()) return insertedTotal

      const activeStartedAtMs = activeStartBySession.get(sessionId)
      const sessionUntilMs =
        activeStartedAtMs !== undefined ? Math.min(nowMs, activeStartedAtMs - 1_000) : nowMs
      if (sessionUntilMs <= sinceMs) continue

      const batch = this.buildSessionExternalReconcileEvents(
        sessionId,
        sessionLinks,
        readLedger,
        sinceMs,
        sessionUntilMs,
      )
      if (batch.length > 0) {
        insertedTotal += this.host.store.recordUsageEventsBatch(batch)
      }
      processed += 1
      if (processed % BACKFILL_YIELD_BATCH === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    }

    if (!this.host.isDisposed()) {
      this.host.store.db.setMeta(EXTERNAL_RECONCILE_7D_META_KEY, '1')
    }
    return insertedTotal
  }

  private resolveExternalLedgerReader():
    | ((
        runtimeId: string,
        externalId: string,
        options?: { readonly sinceMs?: number; readonly untilMs?: number },
      ) => ExternalUsageLedgerSnapshot | undefined)
    | undefined {
    if (this.host.readExternalUsageLedger) {
      return this.host.readExternalUsageLedger
    }
    const dir = this.host.ctx.get('externalRuntimes' as never) as
      | {
          readonly readExternalUsageLedger?: (
            runtimeId: string,
            externalId: string,
            options?: { readonly sinceMs?: number; readonly untilMs?: number },
          ) => ExternalUsageLedgerSnapshot | undefined
        }
      | undefined
    return typeof dir?.readExternalUsageLedger === 'function'
      ? (runtimeId, externalId, opts) => dir.readExternalUsageLedger!(runtimeId, externalId, opts)
      : undefined
  }

  private buildSessionExternalReconcileEvents(
    sessionId: string,
    sessionLinks: ReadonlyArray<{
      readonly externalId: string
      readonly sessionId: string
      readonly driver: string
      readonly updatedAtMs: number
    }>,
    readLedger: (
      runtimeId: string,
      externalId: string,
      options?: { readonly sinceMs?: number; readonly untilMs?: number },
    ) => ExternalUsageLedgerSnapshot | undefined,
    sinceMs: number,
    untilMs: number,
  ): TelemetryUsageEventInput[] {
    const recorded = this.host.store.observabilityRepo.getSessionRecordedUsageSummary(
      sessionId,
      sinceMs,
      untilMs,
    )
    const fallbackAttr = this.host.resolveSessionAttribution(sessionId)
    const latest = recorded.latestAttribution
    const botId = latest?.botId || fallbackAttr?.botId || ''
    if (!botId) return []

    const allEntries: ExternalUsageLedgerEntry[] = []
    let allLedgerTotal = 0

    for (const link of sessionLinks) {
      const runtimeId = link.driver || latest?.agentPreset || fallbackAttr?.agentPreset || ''
      if (!runtimeId) continue
      const snap = readLedger(runtimeId, link.externalId, { untilMs })
      if (!snap || snap.entries.length === 0) continue
      allEntries.push(...snap.entries)
      allLedgerTotal += normalizeTokenUsage(snap.totalUsage).totalTokens
    }

    if (allEntries.length === 0 || allLedgerTotal <= 0) return []

    const windowEntries = allEntries.filter(
      (e) => e.timestampMs >= sinceMs && e.timestampMs < untilMs,
    )
    if (windowEntries.length === 0) return []

    let winLedgerInp = 0
    let winLedgerOut = 0
    let winLedgerCr = 0
    let winLedgerCw = 0
    let winLedgerReas = 0
    let winLedgerTot = 0

    const byHour = new Map<number, BucketUsageAccumulator>()
    const byDayLedger = new Map<string, number>()

    for (const entry of windowEntries) {
      const u = normalizeTokenUsage(entry.usage)
      if (u.totalTokens <= 0) continue
      winLedgerInp += u.inputTokens
      winLedgerOut += u.outputTokens
      winLedgerCr += u.cacheReadTokens
      winLedgerCw += u.cacheWriteTokens
      winLedgerReas += u.reasoningTokens
      winLedgerTot += u.totalTokens

      const hourMs = Math.floor(entry.timestampMs / 3_600_000) * 3_600_000
      let acc = byHour.get(hourMs)
      if (!acc) {
        acc = emptyBucketAcc(entry.timestampMs)
        byHour.set(hourMs, acc)
      }
      acc.input += u.inputTokens
      acc.output += u.outputTokens
      acc.cacheRead += u.cacheReadTokens
      acc.cacheWrite += u.cacheWriteTokens
      acc.reasoning += u.reasoningTokens
      acc.total += u.totalTokens
      if (entry.timestampMs > acc.latestTsMs) acc.latestTsMs = entry.timestampMs
      if (entry.model) acc.model = entry.model

      const dayKey = formatDayKey(entry.timestampMs)
      byDayLedger.set(dayKey, (byDayLedger.get(dayKey) ?? 0) + u.totalTokens)
    }

    const allTimeDeficit = allLedgerTotal - recorded.allTime.totalTokens
    const windowDeficit = winLedgerTot - recorded.window.totalTokens
    const effectiveDeficit = Math.min(allTimeDeficit, windowDeficit)
    if (effectiveDeficit < MIN_RECONCILE_DEFICIT_TOKENS) return []

    const hourBuckets = [...byHour.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([hourMs, acc]) => {
        const dayKey = formatDayKey(acc.latestTsMs)
        const dayDeficit = Math.max(
          0,
          (byDayLedger.get(dayKey) ?? 0) - (recorded.recordedByDayKey.get(dayKey) ?? 0),
        )
        const hourDeficit = Math.max(0, acc.total - (recorded.recordedByHourBucket.get(hourMs) ?? 0))
        return {
          hourMs,
          dayKey,
          acc,
          rawDeficit: dayDeficit > 0 ? Math.min(hourDeficit, dayDeficit) : 0,
        }
      })

    const allocations = allocateDeficitAcrossBuckets(hourBuckets, effectiveDeficit, {
      input: Math.max(0, winLedgerInp - recorded.window.inputTokens),
      output: Math.max(0, winLedgerOut - recorded.window.outputTokens),
      cacheRead: Math.max(0, winLedgerCr - recorded.window.cacheReadTokens),
      cacheWrite: Math.max(0, winLedgerCw - recorded.window.cacheWriteTokens),
      reasoning: Math.max(0, winLedgerReas - recorded.window.reasoningTokens),
    })

    const chatId = latest?.chatId || fallbackAttr?.chatId || ''
    const chatType = latest?.chatType || fallbackAttr?.chatType || ''
    const trigger = latest?.trigger || fallbackAttr?.trigger || 'mention'
    const agentPreset =
      latest?.agentPreset || fallbackAttr?.agentPreset || sessionLinks[0]?.driver || ''
    const provider = latest?.provider || ''
    const defaultModel = latest?.model || fallbackAttr?.model || ''

    return allocations.map((alloc) => ({
      id: `extreconcile:v1:${sessionId}:${alloc.dayKey}:${alloc.hourMs}`,
      timestampMs: alloc.timestampMs,
      recordKind: 'llm_step' as const,
      botId,
      ...(chatId ? { chatId } : {}),
      ...(chatType ? { chatType } : {}),
      sessionId,
      ...(latest?.senderId ? { senderId: latest.senderId } : {}),
      ...(latest?.senderName ? { senderName: latest.senderName } : {}),
      ...(latest?.senderType ? { senderType: latest.senderType } : {}),
      trigger,
      ...(agentPreset ? { agentPreset } : {}),
      ...(provider ? { provider } : {}),
      ...(alloc.model || defaultModel ? { model: alloc.model || defaultModel } : {}),
      outcome: 'completed',
      inputTokens: alloc.inputTokens,
      outputTokens: alloc.outputTokens,
      cacheReadTokens: alloc.cacheReadTokens,
      cacheWriteTokens: alloc.cacheWriteTokens,
      reasoningTokens: alloc.reasoningTokens,
      totalTokens: alloc.totalTokens,
      toolCalls: 0,
    }))
  }

  private async repairHistoricalModelAttributionOnce(
    persistence: SessionPersistence,
  ): Promise<void> {
    if (this.host.store.db.getMeta(MODEL_SOURCE_REPAIR_META_KEY) === '1') return
    const sessionIds = this.host.store.observabilityRepo.listSessionsNeedingAttributionRepair(2_000)
    for (let i = 0; i < sessionIds.length; i += 1) {
      if (this.host.isDisposed()) return
      await this.repairSinglePersistedSessionAttribution(persistence, sessionIds[i]!)
      if ((i + 1) % BACKFILL_YIELD_BATCH === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    }
    if (!this.host.isDisposed()) {
      this.host.store.db.setMeta(MODEL_SOURCE_REPAIR_META_KEY, '1')
    }
  }

  private async repairSinglePersistedSessionAttribution(
    persistence: SessionPersistence,
    sessionId: string,
  ): Promise<void> {
    let handle
    try {
      handle = await persistence.open(brandString<SessionId>(sessionId), 'read')
    } catch {
      return
    }
    try {
      let agentPreset = readHeaderAgentPreset(handle.header)
      let provider = ''
      let model = ''
      let offset = 0
      let totalRead = 0
      const updates: Array<{
        readonly id: string
        readonly agentPreset?: string
        readonly provider?: string
        readonly model?: string
      }> = []

      while (!this.host.isDisposed() && totalRead < MAX_EVENTS_PER_BACKFILL_SESSION) {
        const res = await handle.read(offset, READ_EVENTS_PAGE_SIZE)
        if (!res.events || res.events.length === 0) break
        for (const ev of res.events) {
          const seq = Number(ev.seq ?? offset)
          const metaUpdate = extractModelSelectionFromEvent(ev)
          if (metaUpdate) {
            if (metaUpdate.agentPreset) agentPreset = metaUpdate.agentPreset
            if (metaUpdate.provider) provider = metaUpdate.provider
            if (metaUpdate.model) model = metaUpdate.model
          }
          if (ev.type === 'assistant/message') {
            const msgSource = extractMessageSource(ev.data)
            if (msgSource.provider) provider = msgSource.provider
            if (msgSource.model) model = msgSource.model
            const stepProvider = msgSource.provider || provider
            const stepModel = msgSource.model || model
            if (agentPreset || stepProvider || stepModel) {
              updates.push({
                id: `step:${sessionId}:${seq}`,
                ...(agentPreset ? { agentPreset } : {}),
                ...(stepProvider ? { provider: stepProvider } : {}),
                ...(stepModel ? { model: stepModel } : {}),
              })
            }
          } else if (ev.type === 'tool/result') {
            if (isToolResultErrorEventData(ev.data) && (agentPreset || provider || model)) {
              updates.push({
                id: `toolerr:${sessionId}:${seq}`,
                ...(agentPreset ? { agentPreset } : {}),
                ...(provider ? { provider } : {}),
                ...(model ? { model } : {}),
              })
            }
          }
        }
        totalRead += res.events.length
        offset += res.events.length
        if (res.events.length < READ_EVENTS_PAGE_SIZE) break
      }

      if (updates.length > 0) {
        this.host.store.observabilityRepo.repairUsageEventAttribution(updates)
      }
    } catch {
      // Ignore unreadable or truncated session logs.
    } finally {
      await handle.close().catch(() => {})
    }
  }

  private async repairHistoricalSenderAttributionOnce(
    persistence: SessionPersistence,
    candidates: readonly BackfillSessionCandidate[],
  ): Promise<void> {
    if (this.host.store.db.getMeta(SENDER_REPAIR_V2_META_KEY) === '1') return

    const triageUpdates: Array<{
      readonly id: string
      readonly senderName: string
      readonly senderType: 'user'
    }> = []
    for (const ts of this.host.store.listTriageSessions()) {
      const cleanName = ts.senderName?.trim()
      if (!cleanName) continue
      triageUpdates.push({
        id: `triage:${ts.sessionId}`,
        senderName: cleanName,
        senderType: 'user',
      })
    }
    if (triageUpdates.length > 0) {
      this.host.store.observabilityRepo.repairUsageEventSenders(triageUpdates)
    }

    const candidateSet = new Set<string>(
      this.host.store.observabilityRepo.listSessionsNeedingSenderRepair(2_000),
    )
    if (this.host.store.db.getMeta(SENDER_REPAIR_V1_META_KEY) === '1') {
      for (const item of candidates) {
        if (candidateSet.size >= 2_000) break
        candidateSet.add(item.sessionId)
      }
    }
    const sessionIds = [...candidateSet]
    for (let i = 0; i < sessionIds.length; i += 1) {
      if (this.host.isDisposed()) return
      await this.repairSinglePersistedSessionSenders(persistence, sessionIds[i]!)
      if ((i + 1) % BACKFILL_YIELD_BATCH === 0) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
    }

    if (!this.host.isDisposed()) {
      this.host.store.db.setMeta(SENDER_REPAIR_V2_META_KEY, '1')
    }
  }

  private async repairSinglePersistedSessionSenders(
    persistence: SessionPersistence,
    sessionId: string,
  ): Promise<void> {
    let handle
    try {
      handle = await persistence.open(brandString<SessionId>(sessionId), 'read')
    } catch {
      return
    }
    try {
      const attr = this.host.resolveSessionAttribution(sessionId)
      const botId = attr?.botId ?? ''
      let currentTurn: number | undefined
      let currentSender: ExtractedTurnSender | null = null
      const senderByTurn = new Map<number, ExtractedTurnSender | null>()
      const turnWindows: Array<{
        readonly startMs: number
        readonly senderId: string
        readonly senderName: string
        readonly senderType: 'user' | 'bot' | ''
      }> = []
      const updates: Array<{
        readonly id: string
        readonly senderId?: string
        readonly senderName?: string
        readonly senderType?: 'user' | 'bot' | ''
      }> = []
      let offset = 0
      let totalRead = 0

      while (!this.host.isDisposed() && totalRead < MAX_EVENTS_PER_BACKFILL_SESSION) {
        const res = await handle.read(offset, READ_EVENTS_PAGE_SIZE)
        if (!res.events || res.events.length === 0) break
        for (const ev of res.events) {
          const seq = Number(ev.seq ?? offset)
          if (ev.type === 'turn/start') {
            const t = Number((ev.data as { turn?: unknown } | undefined)?.turn)
            if (Number.isFinite(t)) currentTurn = t
          } else if (ev.type === 'user/message') {
            currentSender = extractSenderFromUserMessageEvent(ev)
            const rawTurn = (ev.data as { turn?: unknown } | undefined)?.turn
            const turn =
              typeof rawTurn === 'number' && Number.isFinite(rawTurn) ? rawTurn : currentTurn
            if (turn !== undefined) {
              senderByTurn.set(turn, currentSender)
            }
            const evTime = typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : 0
            turnWindows.push({
              startMs: evTime,
              senderId: currentSender?.senderId ?? '',
              senderName: currentSender?.senderName ?? '',
              senderType: currentSender?.senderType ?? '',
            })
            if (botId && currentSender?.openId) {
              this.host.persistExtractedSenderProfile(botId, currentSender, ev.time)
            }
          } else if (ev.type === 'assistant/message') {
            const data = ev.data as { turn?: number }
            const stepSender =
              data.turn !== undefined && senderByTurn.has(data.turn)
                ? senderByTurn.get(data.turn) ?? null
                : currentSender
            if (stepSender && (stepSender.senderId || stepSender.senderName)) {
              updates.push({
                id: `step:${sessionId}:${seq}`,
                ...(stepSender.senderId ? { senderId: stepSender.senderId } : {}),
                ...(stepSender.senderName ? { senderName: stepSender.senderName } : {}),
                senderType: stepSender.senderType,
              })
            }
          } else if (ev.type === 'tool/result') {
            const data = ev.data as { turn?: number }
            const stepSender =
              data.turn !== undefined && senderByTurn.has(data.turn)
                ? senderByTurn.get(data.turn) ?? null
                : currentSender
            if (isToolResultErrorEventData(data) && stepSender && (stepSender.senderId || stepSender.senderName)) {
              updates.push({
                id: `toolerr:${sessionId}:${seq}`,
                ...(stepSender.senderId ? { senderId: stepSender.senderId } : {}),
                ...(stepSender.senderName ? { senderName: stepSender.senderName } : {}),
                senderType: stepSender.senderType,
              })
            }
          }
        }
        totalRead += res.events.length
        offset += res.events.length
        if (res.events.length < READ_EVENTS_PAGE_SIZE) break
      }

      if (updates.length > 0) {
        this.host.store.observabilityRepo.repairUsageEventSenders(updates)
      }
      if (turnWindows.length > 0) {
        this.host.store.observabilityRepo.repairSessionNonStepEventSenders(
          sessionId,
          turnWindows,
          attr?.botId && attr?.chatId ? { botId: attr.botId, chatId: attr.chatId } : undefined,
        )
      }
    } catch {
      // Ignore unreadable or truncated session logs.
    } finally {
      await handle.close().catch(() => {})
    }
  }
}
