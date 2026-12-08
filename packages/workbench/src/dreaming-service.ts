import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_DREAMING_MAX_CHARS_PER_SESSION,
  DEFAULT_DREAMING_MAX_DURATION_MINUTES,
  DEFAULT_DREAMING_MAX_REMINDERS_PER_RUN,
  DEFAULT_DREAMING_MAX_SESSIONS_PER_RUN,
  DEFAULT_DREAMING_MEMORY_SOFT_LIMIT,
  type LarkBotConfig,
} from '@workmate/channel-lark'
import {
  computeNextWorkdayMorning,
  formatDateKey,
  parseMinutesOfDay,
} from './dreaming/artifact-writer.js'
import { discoverAuditGitRepos, inspectRepoRemoteDiff } from './dreaming/repo-inspector.js'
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
import type { LarkDreamRunState } from './types.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

export { computeNextWorkdayMorning, discoverAuditGitRepos, inspectRepoRemoteDiff }

const TICK_INTERVAL_MS = 60_000
const WEEKLY_RULE_REFLECTION_INTERVAL_MS = 7 * 24 * 60 * 60_000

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
  runTurn(agent: Agent, content: ContentBlock[]): Promise<string>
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
  private readonly activeDreamingSessions = new Map<string, string>()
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
    this.activeDreamingSessions.clear()
  }

  async stop(): Promise<void> {
    this.prepareShutdown()
    await this.scope.stop()
  }

  async tick(now = new Date()): Promise<void> {
    if (this.scope.isShuttingDown() || this.dispatchPaused) return
    const dateKey = formatDateKey(now)
    const curMins = now.getHours() * 60 + now.getMinutes()

    for (const bot of this.host.store.listBots()) {
      if (this.scope.isShuttingDown() || this.dispatchPaused) return
      if (!bot.enabled || !bot.experimental.dreaming.enabled) continue
      if (this.runningBots.has(bot.id)) continue

      const latestState = this.host.store.getDreamState(bot.id)
      if (latestState?.lastCheckedDateKey === dateKey) continue
      const targetMins = parseMinutesOfDay(bot.experimental.dreaming.scheduleTime)
      if (targetMins === undefined) continue
      if (curMins >= targetMins && curMins < targetMins + 30) {
        try {
          await this.runForBot(bot.id, { force: false, now })
        } catch (err) {
          if (this.scope.isShuttingDown(err)) return
          this.host.ctx.logger.error(
            `[workmate] dreaming tick failed for "${bot.name}": ${err instanceof Error ? err.message : String(err)}`,
          )
        }
      }
    }
  }

  async runForBot(
    botId: string,
    options: {
      readonly force?: boolean
      readonly includeRuleReflection?: boolean
      readonly now?: Date
    } = {},
  ): Promise<LarkDreamRunState> {
    if (this.scope.isShuttingDown()) {
      return {
        botId,
        status: 'idle',
        processedSessionIds: [],
      }
    }
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`未找到智能体 "${botId}"`)
    if (this.runningBots.has(botId)) {
      throw new Error(`智能体「${bot.name}」正在执行 Dreaming 整理，请稍候`)
    }

    const now = options.now ?? new Date()
    const dateKey = formatDateKey(now)
    const cfg = bot.experimental.dreaming
    const maxCharsPerSession = cfg.maxCharsPerSession ?? DEFAULT_DREAMING_MAX_CHARS_PER_SESSION
    const maxSessionsPerRun = cfg.maxSessionsPerRun ?? DEFAULT_DREAMING_MAX_SESSIONS_PER_RUN
    const maxRemindersPerRun = cfg.maxRemindersPerRun ?? DEFAULT_DREAMING_MAX_REMINDERS_PER_RUN
    const maxDurationMinutes = cfg.maxDurationMinutes ?? DEFAULT_DREAMING_MAX_DURATION_MINUTES
    const memorySoftLimit = cfg.memorySoftLimit ?? DEFAULT_DREAMING_MEMORY_SOFT_LIMIT
    const deepConsolidationEnabled = cfg.deepConsolidation !== false
    const weeklyRuleReflectionEnabled = cfg.weeklyRuleReflection !== false

    const prev = this.host.store.getDreamState(botId) ?? {
      botId,
      status: 'idle' as const,
      processedSessionIds: [],
    }
    const processedSet = new Set(prev.processedSessionIds)

    const candidateSessions = collectNewDreamSessions(this.host.store, botId, processedSet)
    const prepared = await prepareDreamTranscriptBatch({
      ctx: this.host.ctx,
      store: this.host.store,
      bot,
      candidates: candidateSessions,
      maxSessionsPerRun,
      maxCharsPerSession,
      shouldAbort: () => this.scope.isShuttingDown(),
    })
    if (this.scope.isShuttingDown()) return prev

    const ruleReflectionDue =
      deepConsolidationEnabled &&
      weeklyRuleReflectionEnabled &&
      this.shouldRunWeeklyRuleReflection(bot, prev, now.getTime(), options.includeRuleReflection)

    if (!options.force && prepared.selected.length < cfg.minNewSessions && !ruleReflectionDue) {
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

    this.runningBots.add(botId)
    this.host.onActivityChange?.()
    this.host.store.upsertDreamState({
      ...prev,
      status: 'running',
      lastCheckedDateKey: dateKey,
      lastSummary: '正在盘点增量会话与代码库并整理记忆…',
    })

    const runPromise = executeDreamingRun({
      host: this.host,
      scope: this.scope,
      activeDreamingSessions: this.activeDreamingSessions,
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
    }).finally(() => {
      this.runningBots.delete(botId)
      this.host.onActivityChange?.()
    })

    return this.scope.trackTask(runPromise)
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
