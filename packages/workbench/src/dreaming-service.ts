import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_DREAMING_MAX_CHARS_PER_SESSION,
  DEFAULT_DREAMING_MAX_DURATION_MINUTES,
  DEFAULT_DREAMING_MAX_REMINDERS_PER_RUN,
  DEFAULT_DREAMING_MAX_SESSIONS_PER_RUN,
  DEFAULT_DREAMING_MEMORY_SOFT_LIMIT,
  expandWorkingDir,
  resolveEffectiveWorkspaceName,
  type LarkBotConfig,
} from '@workmate/channel-lark'
import {
  cleanupDreamingArtifactsDir,
  computeNextWorkdayMorning,
  formatDateKey,
  MAX_DREAM_JOURNAL_ENTRIES,
  parseMinutesOfDay,
  STANDARD_DREAMING_ARTIFACT_FILES,
} from './dreaming/artifact-writer.js'
import {
  clearRepoDiffCache,
  discoverAuditGitRepos,
  inspectRepoRemoteDiff,
} from './dreaming/repo-inspector.js'
import { executeDreamingRun } from './dreaming/stage-runner.js'
import {
  collectNewDreamSessions,
  prepareDreamTranscriptBatch,
} from './dreaming/transcript-collector.js'
import { BackgroundTaskScope } from './lifecycle/background-task-scope.js'
import type { MemoryService } from './memory-service.js'
import type { ProactiveReminderService } from './reminder-service.js'
import type { RuntimeCatalog } from './runtime-catalog.js'
import type { RuntimeConcurrencyLimiter } from './runtime-concurrency.js'
import type { LarkBridgeStore } from './store.js'
import { TurnAbortedError } from './turn-runner.js'
import {
  DREAM_NO_SESSION_PREFIX,
  isSyntheticDreamRecordId,
  omitDreamLastSessionId,
  type DreamSessionWatermark,
  type LarkDreamRunState,
} from './types.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

export {
  cleanupDreamingArtifactsDir,
  clearRepoDiffCache,
  computeNextWorkdayMorning,
  discoverAuditGitRepos,
  inspectRepoRemoteDiff,
  MAX_DREAM_JOURNAL_ENTRIES,
  STANDARD_DREAMING_ARTIFACT_FILES,
}

const TICK_INTERVAL_MS = 60_000
const MAX_CONCURRENT_DREAMS = 1
const WEEKLY_RULE_REFLECTION_INTERVAL_MS = 7 * 24 * 60 * 60_000

interface QueuedDreamEntry {
  readonly dateKey: string
  readonly targetMins: number
  readonly explicitNow?: Date
}

export class DreamingUnavailableError extends Error {
  constructor() {
    super('记忆整理入口已暂停，请在恢复接入后重试')
  }
}

export class DreamingAlreadyRunningError extends Error {
  readonly code = 'dreaming_already_running'

  constructor(botName: string) {
    super(`智能体「${botName}」正在执行 Dreaming 整理，请稍候`)
    this.name = 'DreamingAlreadyRunningError'
  }
}

export interface DreamRunOptions {
  readonly force?: boolean
  readonly includeRuleReflection?: boolean
  readonly now?: Date
}

export interface DreamStartResult {
  readonly accepted: boolean
  readonly alreadyRunning: boolean
  readonly dreamState: LarkDreamRunState
}

export interface DreamCancelResult {
  readonly cancelled: boolean
  readonly dreamState?: LarkDreamRunState
}

export interface DreamingHost {
  readonly ctx: Context
  readonly dataDir: string
  readonly store: LarkBridgeStore
  readonly memory?: MemoryService
  readonly getReminders?: () => ProactiveReminderService | undefined
  readonly runtimes: RuntimeCatalog
  readonly workspaces: WorkspaceGrouping
  readonly runtimeLimiter?: RuntimeConcurrencyLimiter
  readonly shutdownSignal?: AbortSignal
  readonly onActivityChange?: () => void
  readonly isDispatchBlocked?: () => boolean
  runTurn(
    agent: Agent,
    content: ContentBlock[],
    options?: { readonly cancelSignal?: AbortSignal },
  ): Promise<string>
}

/**
 * Orchestrates Auto-Dream v2 multi-stage overnight sleep cycles:
 * - Stage 1 (Light Sleep / Drain): head+tail sampled incremental batches advancing watermarks per batch.
 * - Stage 2 (Deep Sleep / Rethink): full-library codebase verification, cold-memory curation & SOP synthesis.
 * - Stage 3 & 4 (Prospective Sleep): open-loop audit against live reminders/worktrees/errors.
 */
export class DreamingService {
  private readonly scope: BackgroundTaskScope
  private readonly runningBots = new Set<string>()
  private readonly queuedBots = new Map<string, QueuedDreamEntry>()
  private readonly botAbortControllers = new Map<string, AbortController>()
  private readonly activeDreamingSessions = new Map<string, string>()
  private tickInFlight = false
  private dispatchPaused = false

  constructor(private readonly host: DreamingHost) {
    this.scope = new BackgroundTaskScope({
      ...(host.shutdownSignal ? { shutdownSignal: host.shutdownSignal } : {}),
      store: host.store,
      onError: (taskLabel, err) => {
        this.host.ctx.logger.error(
          `[workmate] ${taskLabel} failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      },
    })
  }

  getActiveCount(): number {
    return this.runningBots.size
  }

  /** Queue membership matters for replacement, but does not count as in-flight work during maintenance. */
  getDispatchStatus(): { readonly paused: boolean; readonly queued: boolean } {
    this.scope.throwIfShuttingDown('记忆整理服务正在关闭，无法确认队列状态')
    const paused = this.isDispatchPaused()
    const now = new Date()
    for (const [botId, entry] of this.queuedBots) {
      if (this.eligibleQueuedBot(botId, entry, now)) return { paused, queued: true }
    }
    return { paused, queued: false }
  }

  private isDispatchPaused(): boolean {
    return this.dispatchPaused || this.host.isDispatchBlocked?.() === true
  }

  private assertDispatchOpen(): void {
    if (this.isDispatchPaused() || this.scope.isShuttingDown()) throw new DreamingUnavailableError()
  }

  isBotRunning(botId: string): boolean {
    return this.runningBots.has(botId)
  }

  getDreamingIdentityContext(sessionId: string):
    | { readonly kind: 'dreaming'; readonly botId: string }
    | undefined {
    const sid = sessionId.trim()
    if (!sid) return undefined
    const activeBotId = this.activeDreamingSessions.get(sid)
    if (activeBotId) {
      return { kind: 'dreaming', botId: activeBotId }
    }
    if (this.scope.isShuttingDown()) return undefined
    const managed = this.host.store.getManagedSession?.(sid)
    if (managed?.trigger === 'dreaming' && managed.botId) {
      return { kind: 'dreaming', botId: managed.botId }
    }
    return undefined
  }

  pauseDispatch(): void {
    this.dispatchPaused = true
  }

  resumeDispatch(): void {
    if (this.scope.disposed) return
    this.dispatchPaused = false
  }

  start(intervalMs = TICK_INTERVAL_MS): void {
    this.scope.scheduleInterval(intervalMs, 'dreaming tick', () => this.tick())
  }

  /** Marks shutting down before `shutdownController.abort()` so interrupted runs skip closed-DB writes. */
  prepareShutdown(): void {
    this.scope.prepareShutdown()
    this.queuedBots.clear()
    this.activeDreamingSessions.clear()
  }

  async stop(): Promise<void> {
    this.prepareShutdown()
    await this.scope.stop()
  }

  async tick(explicitNow?: Date): Promise<void> {
    if (this.scope.isShuttingDown() || this.isDispatchPaused()) {
      return
    }
    // Always scan & enqueue due bots first (non-blocking) so staggered schedules
    // like 03:20/03:40/04:00 never miss their 30-minute window while earlier bots run.
    this.enqueueDueBots(explicitNow)

    if (this.tickInFlight || this.runningBots.size >= MAX_CONCURRENT_DREAMS) {
      return
    }
    await this.drainQueue()
  }

  private enqueueDueBots(explicitNow?: Date): void {
    const scanNow = explicitNow ?? new Date()
    const dateKey = formatDateKey(scanNow)
    const curMins = scanNow.getHours() * 60 + scanNow.getMinutes()

    for (const [botId, entry] of this.queuedBots) {
      if (entry.dateKey !== dateKey) {
        this.queuedBots.delete(botId)
      }
    }

    for (const bot of this.host.store.listBots()) {
      if (!bot.enabled || !bot.experimental.dreaming.enabled) continue
      if (this.runningBots.has(bot.id) || this.queuedBots.has(bot.id)) continue

      const latestState = this.host.store.getDreamState(bot.id)
      if (latestState?.lastCheckedDateKey === dateKey) continue

      const targetMins = parseMinutesOfDay(bot.experimental.dreaming.scheduleTime)
      if (targetMins === undefined) continue
      if (curMins >= targetMins && curMins < targetMins + 30) {
        this.queuedBots.set(bot.id, {
          dateKey,
          targetMins,
          ...(explicitNow ? { explicitNow } : {}),
        })
      }
    }
  }

  private eligibleQueuedBot(botId: string, entry: QueuedDreamEntry, now: Date): LarkBotConfig | undefined {
    if (formatDateKey(now) !== entry.dateKey) return
    const bot = this.host.store.getBot(botId)
    if (!bot?.enabled || !bot.experimental.dreaming.enabled || this.runningBots.has(botId)) return
    if (this.host.store.getDreamState(botId)?.lastCheckedDateKey === entry.dateKey) return
    return bot
  }

  private peekNextBot():
    | { readonly botId: string; readonly entry: QueuedDreamEntry }
    | undefined {
    let pickedId: string | undefined
    let pickedEntry: QueuedDreamEntry | undefined
    for (const [botId, entry] of this.queuedBots) {
      if (!pickedEntry || entry.targetMins < pickedEntry.targetMins) {
        pickedId = botId
        pickedEntry = entry
      }
    }
    if (!pickedId || !pickedEntry) return undefined
    return { botId: pickedId, entry: pickedEntry }
  }

  private async drainQueue(): Promise<void> {
    this.tickInFlight = true
    try {
      while (!this.scope.isShuttingDown() && !this.isDispatchPaused()) {
        if (this.runningBots.size >= MAX_CONCURRENT_DREAMS) break
        const next = this.peekNextBot()
        if (!next) break

        const { botId, entry } = next
        const bot = this.eligibleQueuedBot(botId, entry, entry.explicitNow ?? new Date())
        if (!bot) {
          this.queuedBots.delete(botId)
          continue
        }

        try {
          await this.runForBot(botId, {
            force: false,
            ...(entry.explicitNow ? { now: entry.explicitNow } : {}),
          })
        } catch (err) {
          if (this.scope.isShuttingDown(err)) return
          this.host.ctx.logger.error(
            `[workmate] dreaming tick failed for "${bot.name}": ${err instanceof Error ? err.message : String(err)}`,
          )
          // Admission failed before taking the entry. Let the next tick retry without spinning.
          if (this.queuedBots.has(botId)) return
        }
      }
    } finally {
      this.tickInFlight = false
    }
  }

  startForBot(botId: string, options: DreamRunOptions = {}): DreamStartResult {
    this.assertDispatchOpen()
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`未找到智能体 "${botId}"`)
    if (this.runningBots.has(botId)) {
      const existing = this.host.store.getDreamState(botId) ?? {
        botId,
        status: 'running' as const,
        processedSessionIds: [],
      }
      return {
        accepted: false,
        alreadyRunning: true,
        dreamState: existing,
      }
    }

    const now = options.now ?? new Date()
    const dateKey = formatDateKey(now)
    const prev = this.host.store.getDreamState(botId) ?? {
      botId,
      status: 'idle' as const,
      processedSessionIds: [],
    }

    const abortController = this.acquireBotLock(botId)
    let runningState: LarkDreamRunState
    try {
      runningState = this.host.store.upsertDreamState({
        ...omitDreamLastSessionId(prev),
        status: 'running',
        lastCheckedDateKey: dateKey,
        lastSummary: '正在盘点增量会话与代码库并整理记忆…',
      })
    } catch (err) {
      this.releaseBotLock(botId, abortController)
      throw err
    }
    this.queuedBots.delete(botId)

    const runPromise = this.executeLockedRunForBot(bot, prev, abortController, options, {
      markedRunningEarly: true,
      now,
      dateKey,
    })
      .catch((err) => {
        if (this.scope.isShuttingDown(err)) return
        this.host.ctx.logger.error(
          `[workmate] async dreaming run failed for "${bot.name}": ${err instanceof Error ? err.message : String(err)}`,
        )
      })
      .finally(() => {
        this.releaseBotLock(botId, abortController)
      })

    this.scope.trackTask(runPromise)
    return {
      accepted: true,
      alreadyRunning: false,
      dreamState: runningState,
    }
  }

  cancelForBot(botId: string): DreamCancelResult {
    const controller = this.botAbortControllers.get(botId)
    const isRunning = this.runningBots.has(botId) || Boolean(controller)
    if (!isRunning) {
      const current = this.host.store.getDreamState(botId)
      return {
        cancelled: false,
        ...(current ? { dreamState: current } : {}),
      }
    }

    if (controller && !controller.signal.aborted) {
      controller.abort(new TurnAbortedError('user', 'Dreaming 已被手动取消'))
    }

    if (this.scope.isShuttingDown()) {
      return { cancelled: true }
    }

    const prev = this.host.store.getDreamState(botId) ?? {
      botId,
      status: 'failed' as const,
      processedSessionIds: [],
    }
    const preservedSessionId =
      prev.status === 'running' &&
      prev.lastSessionId &&
      !isSyntheticDreamRecordId(prev.lastSessionId)
        ? prev.lastSessionId
        : undefined
    const updated = this.host.store.upsertDreamState({
      ...omitDreamLastSessionId(prev),
      status: 'failed',
      lastCheckedDateKey: prev.lastCheckedDateKey || formatDateKey(new Date()),
      ...(preservedSessionId ? { lastSessionId: preservedSessionId } : {}),
      lastSummary: '整理已取消',
    })
    return {
      cancelled: true,
      dreamState: updated,
    }
  }

  async runForBot(
    botId: string,
    options: DreamRunOptions = {},
  ): Promise<LarkDreamRunState> {
    this.assertDispatchOpen()
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`未找到智能体 "${botId}"`)
    if (this.runningBots.has(botId)) {
      throw new DreamingAlreadyRunningError(bot.name)
    }

    const now = options.now ?? new Date()
    const dateKey = formatDateKey(now)
    const prev = this.host.store.getDreamState(botId) ?? {
      botId,
      status: 'idle' as const,
      processedSessionIds: [],
    }

    // Acquire lock synchronously BEFORE any `await` (including transcript preparation)
    // to eliminate TOCTOU duplicate-run races.
    const abortController = this.acquireBotLock(botId)
    this.queuedBots.delete(botId)
    const runPromise = this.executeLockedRunForBot(bot, prev, abortController, options, {
      markedRunningEarly: false,
      now,
      dateKey,
    }).finally(() => {
      this.releaseBotLock(botId, abortController)
    })

    return this.scope.trackTask(runPromise)
  }

  private acquireBotLock(botId: string): AbortController {
    const abortController = new AbortController()
    this.runningBots.add(botId)
    this.botAbortControllers.set(botId, abortController)
    try {
      this.host.onActivityChange?.()
    } catch (err) {
      this.runningBots.delete(botId)
      this.botAbortControllers.delete(botId)
      throw err
    }
    return abortController
  }

  private releaseBotLock(botId: string, controller: AbortController): void {
    if (this.botAbortControllers.get(botId) === controller) {
      this.botAbortControllers.delete(botId)
    }
    if (this.runningBots.delete(botId)) {
      this.host.onActivityChange?.()
    }
  }

  private loadWatermarksForBot(
    botId: string,
    prev: LarkDreamRunState,
  ): Map<string, DreamSessionWatermark> {
    const list = this.host.store.listDreamSessionWatermarks?.(botId) ?? []
    const watermarks = new Map<string, DreamSessionWatermark>()
    for (const item of list) {
      watermarks.set(item.sessionId, item)
    }
    // Compatibility fallback for legacy callers or fixtures that populated
    // `dream_states.processedSessionIds` directly without Migration 024 rows.
    for (const sid of prev.processedSessionIds) {
      if (watermarks.has(sid)) continue
      const ms = this.host.store.getManagedSession?.(sid)
      watermarks.set(sid, {
        botId,
        sessionId: sid,
        lastActivityMs: ms?.lastActivityMs ?? prev.lastDreamAtMs ?? 0,
        lastEventSeq: -1,
        updatedAtMs: prev.lastDreamAtMs ?? 0,
      })
    }
    return watermarks
  }

  private recordPreExecutionCancelled(
    bot: LarkBotConfig,
    prev: LarkDreamRunState,
    dateKey: string,
    startedMs: number,
  ): LarkDreamRunState {
    if (this.scope.isShuttingDown()) return prev
    const finishedMs = Date.now()
    const workingDir = expandWorkingDir(bot.defaultWorkingDir) || bot.defaultWorkingDir
    const workspaceName =
      typeof this.host.store.resolveBotWorkspaceName === 'function'
        ? this.host.store.resolveBotWorkspaceName(bot)
        : resolveEffectiveWorkspaceName(bot)
    const modelLabel = bot.experimental.dreaming.model?.trim() || bot.model
    const recordSessionId = `${DREAM_NO_SESSION_PREFIX}${randomUUID()}`

    this.host.store.upsertDreamSession?.({
      sessionId: recordSessionId,
      botId: bot.id,
      botName: bot.name,
      workspaceName,
      workingDir,
      agentPreset: bot.agentPreset,
      ...(bot.runtimeProfileId ? { runtimeProfileId: bot.runtimeProfileId } : {}),
      ...(modelLabel ? { model: modelLabel } : {}),
      status: 'failed',
      outcome: 'failed',
      dateKey,
      processedCount: 0,
      summary: '已手动取消',
      createdAtMs: startedMs,
      lastActivityMs: finishedMs,
      durationMs: Math.max(0, finishedMs - startedMs),
    })

    const updated = this.host.store.upsertDreamState({
      ...omitDreamLastSessionId(prev),
      status: 'failed',
      lastCheckedDateKey: dateKey,
      lastSummary: '整理已取消',
    })
    this.host.store.recordEvent({
      botId: bot.id,
      kind: 'lifecycle',
      summary: 'Dreaming 已手动取消',
    })
    return updated
  }

  private async executeLockedRunForBot(
    bot: LarkBotConfig,
    prev: LarkDreamRunState,
    abortController: AbortController,
    options: DreamRunOptions,
    meta: {
      readonly markedRunningEarly: boolean
      readonly now: Date
      readonly dateKey: string
    },
  ): Promise<LarkDreamRunState> {
    const { now, dateKey, markedRunningEarly } = meta
    const startedMs = Date.now()
    const cfg = bot.experimental.dreaming
    const maxCharsPerSession = cfg.maxCharsPerSession ?? DEFAULT_DREAMING_MAX_CHARS_PER_SESSION
    const maxSessionsPerRun = cfg.maxSessionsPerRun ?? DEFAULT_DREAMING_MAX_SESSIONS_PER_RUN
    const maxRemindersPerRun = cfg.maxRemindersPerRun ?? DEFAULT_DREAMING_MAX_REMINDERS_PER_RUN
    const maxDurationMinutes = cfg.maxDurationMinutes ?? DEFAULT_DREAMING_MAX_DURATION_MINUTES
    const memorySoftLimit = cfg.memorySoftLimit ?? DEFAULT_DREAMING_MEMORY_SOFT_LIMIT
    const deepConsolidationEnabled = cfg.deepConsolidation !== false
    const weeklyRuleReflectionEnabled = cfg.weeklyRuleReflection !== false

    const watermarks = this.loadWatermarksForBot(bot.id, prev)
    const processedSet = new Set(prev.processedSessionIds)
    const candidateSessions = collectNewDreamSessions(this.host.store, bot.id, watermarks)
    const prepared = await prepareDreamTranscriptBatch({
      ctx: this.host.ctx,
      store: this.host.store,
      bot,
      candidates: candidateSessions,
      watermarks,
      maxSessionsPerRun,
      maxCharsPerSession,
      nowMs: now.getTime(),
      shouldAbort: () => this.scope.isShuttingDown() || abortController.signal.aborted,
    })
    if (this.scope.isShuttingDown()) return prev
    if (abortController.signal.aborted) {
      return this.recordPreExecutionCancelled(bot, prev, dateKey, startedMs)
    }

    const ruleReflectionDue =
      deepConsolidationEnabled &&
      weeklyRuleReflectionEnabled &&
      this.shouldRunWeeklyRuleReflection(bot, prev, now.getTime(), options.includeRuleReflection)

    if (!options.force && prepared.selected.length < cfg.minNewSessions && !ruleReflectionDue) {
      if (prepared.skippedWatermarkUpdates.length > 0) {
        this.host.store.upsertDreamSessionWatermarks?.(prepared.skippedWatermarkUpdates)
      }
      const mergedProcessed =
        prepared.skippedNoiseSessionIds.length > 0
          ? [
              ...prev.processedSessionIds,
              ...prepared.skippedNoiseSessionIds.filter((id) => !processedSet.has(id)),
            ]
          : prev.processedSessionIds
      const skippedSummary = `有效增量会话 ${prepared.selected.length} 个（未达阈值 ${cfg.minNewSessions}），已静默跳过`
      return this.host.store.upsertDreamState({
        ...prev,
        status: 'skipped',
        lastCheckedDateKey: dateKey,
        lastProcessedCount: 0,
        lastSummary: skippedSummary,
        processedSessionIds: mergedProcessed,
      })
    }

    if (!markedRunningEarly) {
      this.host.store.upsertDreamState({
        ...omitDreamLastSessionId(prev),
        status: 'running',
        lastCheckedDateKey: dateKey,
        lastSummary: '正在盘点增量会话与代码库并整理记忆…',
      })
    }

    return await executeDreamingRun({
      host: this.host,
      scope: this.scope,
      activeDreamingSessions: this.activeDreamingSessions,
      cancelSignal: abortController.signal,
      bot,
      prev,
      now,
      dateKey,
      ...(options.now ? { explicitNow: options.now } : {}),
      ...(options.force !== undefined ? { force: options.force } : {}),
      prepared,
      ruleReflectionDue,
      maxRemindersPerRun,
      maxDurationMinutes,
      memorySoftLimit,
      deepConsolidationEnabled,
    })
  }

  private shouldRunWeeklyRuleReflection(
    bot: LarkBotConfig,
    prev: LarkDreamRunState,
    nowMs: number,
    explicitOverride?: boolean,
  ): boolean {
    if (explicitOverride === false) return false
    if (typeof this.host.store.queryWeeklyListenerComparison !== 'function') return false

    const hasConfiguredListener = this.host.store
      .listGroups(bot.id)
      .some((g) => g.enabled && g.listener.enabled)
    const weekly = this.host.store.queryWeeklyListenerComparison(bot.id, nowMs)
    const hasAnyRuleOrTraffic = hasConfiguredListener || weekly.current.rules.length > 0
    if (!hasAnyRuleOrTraffic) return false

    if (explicitOverride === true) return true
    if (prev.lastRuleReflectionAtMs === undefined) return true
    return nowMs - prev.lastRuleReflectionAtMs >= WEEKLY_RULE_REFLECTION_INTERVAL_MS
  }
}
