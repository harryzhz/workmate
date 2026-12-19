import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type Session, type SessionId } from '@deepseek-ai/dsh-session'
import {
  MAX_REMINDER_PROMPT_CHARS,
  MAX_REMINDER_RESTART_RETRIES,
  MAX_REMINDER_TRANSIENT_RETRIES,
  RESTART_RETRY_DELAY_MS,
  STALE_REMINDER_RETRY_WINDOW_MS,
  TRANSIENT_RETRY_DELAY_MS,
  applyQuietHoursDeferral,
  buildReminderConfirmCard,
  buildReminderNoticeCard,
  buildReminderStatusCard,
  composeReminderTriggerPrompt,
  composeRoleReminder,
  expandWorkingDir,
  extractReminderTriggerOutput,
  isTransientReminderError,
  leafDirectoryName,
  normalizeReminderMentions,
  resolveEffectiveAgentRuntime,
  resolveEffectiveWorkingDir,
  resolveEffectiveWorkspaceName,
  type LarkBotConfig,
  type LarkReminderItem,
  type LarkReminderKind,
  type LarkReminderMention,
  type LarkReminderOrigin,
  type LarkReminderWorktreeMeta,
  type ReminderCreationMode,
  type ReminderUrgency,
} from '@workmate/channel-lark'
import { assertExistingWorkingDirectory } from './fs-browser.js'
import { resolveHostAgents } from './hot-reload-handoff.js'
import { BackgroundTaskScope } from './lifecycle/background-task-scope.js'
import type { MemoryService } from './memory-service.js'
import { inferErrorCodeFromSummary } from './observability-event-parsers.js'
import {
  formatFriendlyLocalTime,
  parseReminderTargetIso,
  validateReminderChainAndDedup,
} from './reminders/chain-validator.js'
import {
  findSessionIdForReminder,
  resolveReminderOrigin,
} from './reminders/origin-resolver.js'
import {
  fetchReminderRecentSnapshot,
  formatReminderRecentSnapshot,
  type ReminderRecentMessagesFetcher,
} from './reminders/recent-snapshot.js'
import type { RuntimeCatalog } from './runtime-catalog.js'
import {
  buildRuntimeConcurrencyKey,
  type ConcurrencyLease,
  type RuntimeConcurrencyLimiter,
} from './runtime-concurrency.js'
import type { LarkBridgeStore } from './store.js'
import { LARK_ORIGIN_RECORD_TYPE } from './types.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

export { formatReminderRecentSnapshot, parseReminderTargetIso }

const SWEEP_INTERVAL_MS = 30_000
const MAX_CONCURRENT_REMINDERS = 3
export const REMINDER_BACKGROUND_PROMOTE_WAIT_MS = 3 * 60_000

export interface CreateReminderInput {
  readonly sessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly userOpenId?: string
  readonly userName?: string
  readonly replyToMessageId?: string
  readonly deliveryMode?: 'thread' | 'chat' | 'p2p'
  readonly kind?: LarkReminderKind
  readonly title: string
  readonly prompt: string
  readonly reason?: string
  readonly at?: string
  readonly afterSeconds?: number
  readonly workingDir?: string
  readonly mentions?: readonly LarkReminderMention[]
  readonly ccMentions?: readonly LarkReminderMention[]
  readonly worktree?: LarkReminderWorktreeMeta
  readonly creationMode?: ReminderCreationMode
  readonly urgency?: ReminderUrgency
  readonly createdByUnionId?: string
  readonly createdByOpenId?: string
  readonly createdByName?: string
}

export interface UpdateReminderInput {
  readonly sessionId?: string
  readonly title?: string
  readonly prompt?: string
  readonly reason?: string
  readonly at?: string
  readonly afterSeconds?: number
  readonly mentions?: readonly LarkReminderMention[]
  readonly ccMentions?: readonly LarkReminderMention[]
}

export interface ReminderServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly runtimes: RuntimeCatalog
  readonly workspaces: WorkspaceGrouping
  readonly memory?: MemoryService
  readonly runtimeLimiter?: RuntimeConcurrencyLimiter
  readonly shutdownSignal?: AbortSignal
  readonly dispatchStaggerMs?: number
  readonly onActivityChange?: () => void
  getExecutingTurnContext?(sessionId: string):
    | {
        readonly botId: string
        readonly larkAppId: string
        readonly chatType: 'p2p' | 'group'
        readonly chatId: string
        readonly chatName?: string
        readonly trigger?: string
        readonly senderOpenId?: string
        readonly senderUnionId?: string
        readonly senderType?: 'user' | 'bot'
        readonly senderName?: string
        readonly batchAllHuman?: boolean
        readonly batchSenderOpenIds?: readonly string[]
        readonly batchSenderUnionIds?: readonly string[]
        readonly originHumanOpenId?: string
        readonly originHumanUnionId?: string
        readonly originHumanName?: string
        readonly routeKey: string
        readonly replyToMessageId?: string
      }
    | undefined
  resolveCanonicalMemberId?(input: {
    readonly botId?: string
    readonly openId?: string
    readonly unionId?: string
    readonly displayName?: string
  }): { readonly unionId?: string; readonly displayName?: string }
  resolveMemberName?(botId: string, chatId: string, openId: string): Promise<string | undefined>
  listRecentMessages?: ReminderRecentMessagesFetcher
  runTurn(agent: Agent, content: ContentBlock[]): Promise<string>
  sendOriginCard(
    origin: LarkReminderOrigin,
    card: Record<string, unknown>,
  ): Promise<{ readonly messageId?: string }>
  patchOriginCard(botId: string, messageId: string, card: Record<string, unknown>): Promise<void>
  deliverReminderOutput(input: {
    readonly item: LarkReminderItem
    readonly sessionId: string
    readonly markdown: string
    readonly isError: boolean
  }): Promise<{ readonly messageId?: string; readonly deliveredMarkdown?: string }>
}

export interface DreamingReminderBudgetTracker {
  bindSessionId(sessionId: string): void
  createdCount(): number
  createdItems(): readonly LarkReminderItem[]
  updatedCount(): number
  updatedItems(): readonly LarkReminderItem[]
  dispose(): void
}

interface InternalDreamingReminderTracker {
  readonly botId: string
  readonly maxPerRun: number
  readonly sessionIds: Set<string>
  readonly items: LarkReminderItem[]
  readonly updatedMap: Map<string, LarkReminderItem>
}

const DREAMING_FALLBACK_QUIET_HOURS = {
  quietHoursEnabled: true,
  quietHoursStart: '00:00',
  quietHoursEnd: '08:00',
} as const

/**
 * Manages one-shot proactive follow-up reminders:
 * - Auto-derives origin (group thread / group chat / P2P user) from the creating session
 * - Supports `silent`, `notify`, and `confirm` creation policies
 * - Wakes the Agent at `scheduledAt`, suppresses noise when `<no_reminder_needed/>`,
 *   and automatically archives every reminder upon completion.
 */
export class ProactiveReminderService {
  private readonly scope: BackgroundTaskScope
  private nextDueTimer: ReturnType<typeof setTimeout> | null = null
  private readonly runningIds = new Set<string>()
  private readonly staggerPendingIds = new Set<string>()
  private readonly staggerTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly sessionHandles = new Map<string, AgentHandle>()
  private readonly activeReminderSessions = new Map<
    string,
    {
      reminderId: string
      silenced: boolean
      reason?: string
      unsentSubstantiveReply?: string
      outboundSent?: boolean
    }
  >()
  private readonly dreamingTrackersBySession = new Map<string, InternalDreamingReminderTracker>()
  private dispatchPaused = false

  constructor(private readonly host: ReminderServiceHost) {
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
    return this.runningIds.size
  }

  /**
   * Registers a scoped reminder creation budget & accounting tracker for an active
   * Dreaming run, enforcing `maxPerRun` hard caps and daytime quiet-hours safety.
   */
  beginDreamingReminderTracker(
    initialSessionId: string,
    options: { readonly botId: string; readonly maxPerRun: number },
  ): DreamingReminderBudgetTracker {
    const tracker: InternalDreamingReminderTracker = {
      botId: options.botId,
      maxPerRun: Math.max(0, Math.floor(options.maxPerRun)),
      sessionIds: new Set(),
      items: [],
      updatedMap: new Map(),
    }
    const bindSessionId = (sid: string) => {
      const clean = sid.trim()
      if (!clean) return
      tracker.sessionIds.add(clean)
      this.dreamingTrackersBySession.set(clean, tracker)
    }
    bindSessionId(initialSessionId)

    return {
      bindSessionId,
      createdCount: () => tracker.items.length,
      createdItems: () => [...tracker.items],
      updatedCount: () => tracker.updatedMap.size,
      updatedItems: () => [...tracker.updatedMap.values()],
      dispose: () => {
        for (const sid of tracker.sessionIds) {
          if (this.dreamingTrackersBySession.get(sid) === tracker) {
            this.dreamingTrackersBySession.delete(sid)
          }
        }
        tracker.sessionIds.clear()
      },
    }
  }

  getActiveDreamingBotId(sessionId: string): string | undefined {
    const clean = sessionId.trim()
    if (!clean) return undefined
    return this.dreamingTrackersBySession.get(clean)?.botId
  }

  /**
   * Resolves automation identity attribution for an active or recently-executed
   * reminder session so tool shims execute under the reminder creator's sandbox
   * (or the owning bot's admin when created by a non-human flow).
   */
  getReminderIdentityContext(sessionId: string):
    | {
        readonly kind: 'reminder'
        readonly botId: string
        readonly chatId?: string
        readonly creatorUnionId?: string
        readonly creatorOpenId?: string
        readonly creatorName?: string
        readonly label?: string
      }
    | undefined {
    const sid = sessionId.trim()
    if (!sid) return undefined
    let reminderId = this.activeReminderSessions.get(sid)?.reminderId
    if (!reminderId) {
      const managed = this.host.store.getManagedSession?.(sid)
      const routeKey = managed?.routeKey ?? ''
      if (managed?.trigger === 'reminder' && routeKey.startsWith('reminder:')) {
        reminderId = routeKey.slice('reminder:'.length).trim() || undefined
      }
    }
    if (!reminderId) return undefined
    const item = this.host.store.getReminder(reminderId)
    if (!item) return undefined
    const creatorUnionId = item.origin.createdByUnionId?.trim() || undefined
    const creatorOpenId =
      item.origin.createdByOpenId?.trim() ||
      (item.origin.chatType === 'p2p' ? item.origin.userOpenId?.trim() || undefined : undefined)
    const creatorName =
      item.origin.createdByName?.trim() ||
      (item.origin.chatType === 'p2p' ? item.origin.userName?.trim() || undefined : undefined)
    return {
      kind: 'reminder',
      botId: item.origin.botId,
      ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
      ...(creatorUnionId ? { creatorUnionId } : {}),
      ...(creatorOpenId ? { creatorOpenId } : {}),
      ...(creatorName ? { creatorName } : {}),
      ...(item.title ? { label: item.title } : {}),
    }
  }

  private clearStaggerTimers(): void {
    for (const timer of this.staggerTimers) {
      this.scope.clearTimeoutTimer(timer)
    }
    this.staggerTimers.clear()
    this.staggerPendingIds.clear()
  }

  pauseDispatch(): void {
    this.dispatchPaused = true
    this.scope.clearTimeoutTimer(this.nextDueTimer)
    this.nextDueTimer = null
    this.clearStaggerTimers()
  }

  resumeDispatch(): void {
    if (this.scope.disposed) return
    this.dispatchPaused = false
    this.rearmNextDueTimer()
  }

  start(sweepMs = SWEEP_INTERVAL_MS): void {
    this.rearmNextDueTimer()
    this.scope.scheduleInterval(sweepMs, 'reminder tick', () => this.tick())
  }

  private runTickSafely(nowMs?: number): void {
    this.scope.runDetached('reminder tick', () => this.tick(nowMs))
  }

  /**
   * Synchronously marks the service as shutting down and clears pending timers
   * before `shutdownController.abort()` cancels in-flight reminder turns, so
   * interrupted turns remain `running` for `recoverStaleRunningReminders()`
   * instead of racing into `archived/error`.
   */
  prepareShutdown(): void {
    this.scope.prepareShutdown()
    this.nextDueTimer = null
    this.staggerTimers.clear()
    this.staggerPendingIds.clear()
  }

  async stop(): Promise<void> {
    this.prepareShutdown()
    const handles = [...this.sessionHandles.values()]
    this.sessionHandles.clear()
    await Promise.all([
      this.scope.stop(),
      ...handles.map((h) => h.dispose().catch(() => {})),
    ])
  }

  /**
   * Releases and disposes a retained reminder session handle (e.g. when its
   * managed session is archived by idle sweep).
   */
  async disposeSessionHandle(sessionId: string): Promise<void> {
    const handle = this.sessionHandles.get(sessionId)
    if (!handle) return
    this.sessionHandles.delete(sessionId)
    await handle.dispose().catch(() => {})
  }

  /**
   * Transfers ownership of a retained reminder session handle to `SessionCoordinator`
   * without disposing it (used once a delivered reminder card binds a group route so
   * follow-up turns are managed under a single lifecycle authority across hot-reloads).
   */
  releaseSessionHandle(sessionId: string): AgentHandle | undefined {
    const handle = this.sessionHandles.get(sessionId)
    if (!handle) return undefined
    this.sessionHandles.delete(sessionId)
    return handle
  }

  /**
   * Structured control-plane silence hook (`workmate silence`) for active reminder sessions.
   */
  markSessionSilent(sessionId: string, reason?: string): boolean {
    const state = this.activeReminderSessions.get(sessionId)
    if (!state) return false
    state.silenced = true
    if (reason?.trim()) state.reason = reason.trim()
    return true
  }

  clearSessionSilent(sessionId: string): boolean {
    const state = this.activeReminderSessions.get(sessionId)
    if (!state || (!state.silenced && state.reason === undefined)) return false
    state.silenced = false
    state.reason = undefined
    return true
  }

  setSessionUnsentSubstantiveReply(sessionId: string, text: string | undefined): void {
    const state = this.activeReminderSessions.get(sessionId)
    if (!state) return
    state.unsentSubstantiveReply = text?.trim() || undefined
  }

  getSessionUnsentSubstantiveReply(sessionId: string): string | undefined {
    return this.activeReminderSessions.get(sessionId)?.unsentSubstantiveReply
  }

  /**
   * Records that an active reminder session has already sent an outbound Feishu
   * message so transient failures later in the same turn never trigger duplicate retries.
   */
  markSessionOutboundSent(sessionId: string): boolean {
    const clean = sessionId.trim()
    if (!clean) return false
    const state = this.activeReminderSessions.get(clean)
    if (!state) return false
    state.outboundSent = true
    return true
  }

  /**
   * Recovers reminders left in `running` from a prior process restart/crash:
   * - Within the retry budget (`retryCount < MAX_REMINDER_RESTART_RETRIES`) and
   *   freshness window (`<= STALE_REMINDER_RETRY_WINDOW_MS`), automatically requeues
   *   as `scheduled` after a short startup delay instead of silently dropping the check.
   * - Otherwise transitions into `archived` (`error`) while preserving/backfilling `lastSessionId`.
   */
  async recoverStaleRunningReminders(nowMs = Date.now()): Promise<number> {
    const stale = this.host.store
      .listReminders('active')
      .filter((r) => r.status === 'running' && !this.runningIds.has(r.id))
    if (stale.length === 0) return 0

    for (const item of stale) {
      const sessionId = item.lastSessionId || (await findSessionIdForReminder(this.host, item.id))
      const priorRetries = item.retryCount ?? 0
      const scheduledMs = Date.parse(item.scheduledAt)
      const withinWindow =
        Number.isFinite(scheduledMs) && nowMs - scheduledMs <= STALE_REMINDER_RETRY_WINDOW_MS

      if (priorRetries < MAX_REMINDER_RESTART_RETRIES && withinWindow) {
        const retryAt = new Date(nowMs + RESTART_RETRY_DELAY_MS).toISOString()
        this.host.store.upsertReminder({
          ...item,
          status: 'scheduled',
          scheduledAt: retryAt,
          retryCount: priorRetries + 1,
          ...(sessionId ? { lastSessionId: sessionId } : {}),
          resultSummary: `执行因服务重启中断，已自动重新排队补跑（第 ${priorRetries + 1} 次重试）`,
          updatedAtMs: nowMs,
        })
        this.host.store.recordEvent({
          botId: item.origin.botId,
          ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
          ...(sessionId ? { sessionId } : {}),
          kind: 'lifecycle',
          summary: `提醒事项「${item.title}」因服务重启中断，已自动重新排队补跑`,
        })
        continue
      }

      this.host.store.upsertReminder({
        ...item,
        status: 'archived',
        resolution: 'error',
        ...(sessionId ? { lastSessionId: sessionId } : {}),
        resultSummary: '执行因服务重启中断，已归档',
        updatedAtMs: nowMs,
        archivedAtMs: nowMs,
      })
      this.recordReminderFailureAudit({
        item,
        botId: item.origin.botId,
        ...(sessionId ? { sessionId } : {}),
        summary: `提醒事项「${item.title}」因服务重启中断，已归档`,
      })
    }
    this.rearmNextDueTimer(nowMs)
    return stale.length
  }

  async create(input: CreateReminderInput, nowMs = Date.now()): Promise<LarkReminderItem> {
    const title = input.title.trim()
    const prompt = input.prompt.trim()
    if (!title || !prompt) throw new Error('提醒事项标题（title）与指令（prompt）不能为空')
    if (prompt.length > MAX_REMINDER_PROMPT_CHARS) {
      throw new Error(
        `提醒指令过长（${prompt.length} 字，上限 ${MAX_REMINDER_PROMPT_CHARS} 字），请精简为核查目标与判断条件，勿粘贴完整历史日志`,
      )
    }

    const rawScheduledAt = parseReminderTargetIso(input, nowMs)
    const inputSid = input.sessionId?.trim() || undefined
    let origin = await resolveReminderOrigin({
      host: this.host,
      createInput: input,
      ...(inputSid ? { dreamingBotId: this.dreamingTrackersBySession.get(inputSid)?.botId } : {}),
    })
    const bot = this.host.store.getBot(origin.botId)
    if (!bot) throw new Error(`未找到智能体 "${origin.botId}"`)

    const sourceSid = inputSid || origin.sourceSessionId?.trim() || ''
    const dreamingTracker = sourceSid ? this.dreamingTrackersBySession.get(sourceSid) : undefined
    this.assertDreamingReminderBudget(dreamingTracker)

    const urgency: ReminderUrgency = input.urgency === 'high' ? 'high' : 'normal'
    const quietAdjusted = applyQuietHoursDeferral(
      rawScheduledAt,
      dreamingTracker && !bot.experimental.proactive.quietHoursEnabled
        ? {
            ...DREAMING_FALLBACK_QUIET_HOURS,
            skipNonWorkdays: bot.experimental.proactive.skipNonWorkdays,
          }
        : bot.experimental.proactive,
      urgency,
    )
    const scheduledAt = quietAdjusted.scheduledAt
    const { chainMeta, parent } = validateReminderChainAndDedup({
      store: this.host.store,
      ...(inputSid ? { activeReminderIdForSession: this.activeReminderSessions.get(inputSid)?.reminderId } : {}),
      ...(inputSid ? { sourceSessionId: inputSid } : {}),
      origin,
      rawScheduledAt,
      scheduledAt,
      nowMs,
    })

    if (
      parent &&
      !origin.createdByUnionId &&
      !origin.createdByOpenId &&
      (parent.origin.createdByUnionId || parent.origin.createdByOpenId)
    ) {
      origin = {
        ...origin,
        ...(parent.origin.createdByUnionId ? { createdByUnionId: parent.origin.createdByUnionId } : {}),
        ...(parent.origin.createdByOpenId ? { createdByOpenId: parent.origin.createdByOpenId } : {}),
        ...(parent.origin.createdByName ? { createdByName: parent.origin.createdByName } : {}),
      }
    }

    const { mentions: hydratedMentions, ccMentions: hydratedCcMentions } =
      await this.resolveAndHydrateReminderMentions(origin, input, parent)

    const mode: ReminderCreationMode =
      input.creationMode ?? bot.experimental.proactive.reminderCreationMode ?? 'silent'
    const validatedWorkingDir = input.workingDir?.trim()
      ? assertExistingWorkingDirectory(input.workingDir)
      : undefined
    let item: LarkReminderItem = this.host.store.upsertReminder({
      id: `rem-${randomUUID().slice(0, 12)}`,
      title,
      prompt,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      scheduledAt,
      status: mode === 'confirm' ? 'pending_confirm' : 'scheduled',
      origin,
      ...(validatedWorkingDir ? { workingDir: validatedWorkingDir } : {}),
      mentions: hydratedMentions,
      ccMentions: hydratedCcMentions,
      ...(input.worktree ? { worktree: input.worktree } : {}),
      ...(urgency === 'high' ? { urgency } : {}),
      ...(quietAdjusted.deferredFrom ? { deferredFromScheduledAt: quietAdjusted.deferredFrom } : {}),
      ...(quietAdjusted.deferredReason ? { deferredReason: quietAdjusted.deferredReason } : {}),
      ...(chainMeta ? { ...chainMeta } : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })

    const timeStr = formatFriendlyLocalTime(scheduledAt)
    item = await this.dispatchCreationCardIfNeeded(item, mode, timeStr)
    if (dreamingTracker) dreamingTracker.items.push(item)
    this.recordReminderCreatedEvent(bot.id, origin, mode, title, timeStr, quietAdjusted)
    return item
  }

  private assertDreamingReminderBudget(tracker: InternalDreamingReminderTracker | undefined): void {
    if (!tracker) return
    if (tracker.maxPerRun <= 0) {
      throw new Error('已关闭 Dreaming 期间自动创建提醒（单次提醒上限为 0）')
    }
    if (tracker.items.length >= tracker.maxPerRun) {
      throw new Error(
        `本次 Dreaming 已达到单次提醒创建上限（${tracker.maxPerRun} 条），请优先保留最高优先级未闭环事项`,
      )
    }
  }

  private async resolveAndHydrateReminderMentions(
    origin: LarkReminderOrigin,
    input: CreateReminderInput,
    parent: LarkReminderItem | undefined,
  ): Promise<{ readonly mentions: LarkReminderMention[]; readonly ccMentions: LarkReminderMention[] }> {
    const rawMentions =
      input.mentions && input.mentions.length > 0 ? input.mentions : parent?.mentions
    const rawCcMentions =
      input.ccMentions !== undefined ? input.ccMentions : parent?.ccMentions
    const normalizedMentions = normalizeReminderMentions(rawMentions)
    const ownerIds = new Set(normalizedMentions.map((m) => m.openId))
    const normalizedCcMentions = normalizeReminderMentions(rawCcMentions, ownerIds)

    if (origin.chatType === 'group' && normalizedMentions.length === 0) {
      throw new Error(
        '群聊提醒必须至少指定一位主负责人（--mention <openId:姓名>），禁止无 @ 群发；请先运行 workmate members --query <姓名> 查询本群成员真实 open_id',
      )
    }

    const hydrate = async (list: readonly LarkReminderMention[]): Promise<LarkReminderMention[]> => {
      if (origin.chatType !== 'group' || !origin.chatId || !this.host.resolveMemberName) {
        return [...list]
      }
      return Promise.all(
        list.map(async (m) => {
          if (m.name.trim()) return m
          const resolved = await this.host
            .resolveMemberName!(origin.botId, origin.chatId!, m.openId)
            .catch(() => undefined)
          return resolved?.trim() ? { ...m, name: resolved.trim() } : m
        }),
      )
    }
    return {
      mentions: await hydrate(normalizedMentions),
      ccMentions: await hydrate(normalizedCcMentions),
    }
  }

  private async dispatchCreationCardIfNeeded(
    item: LarkReminderItem,
    mode: ReminderCreationMode,
    timeStr: string,
  ): Promise<LarkReminderItem> {
    if (mode === 'confirm') {
      const sent = await this.host
        .sendOriginCard(item.origin, buildReminderConfirmCard(item, timeStr))
        .catch(() => ({ messageId: undefined }))
      return sent.messageId
        ? this.host.store.upsertReminder({ ...item, confirmMessageId: sent.messageId })
        : item
    }
    let next = item
    if (mode === 'notify') {
      const sent = await this.host
        .sendOriginCard(item.origin, buildReminderNoticeCard(item, timeStr))
        .catch(() => ({ messageId: undefined }))
      if (sent.messageId) {
        next = this.host.store.upsertReminder({ ...item, confirmMessageId: sent.messageId })
      }
    }
    this.rearmNextDueTimer()
    return next
  }

  private recordReminderCreatedEvent(
    botId: string,
    origin: LarkReminderOrigin,
    mode: ReminderCreationMode,
    title: string,
    timeStr: string,
    quietAdjusted: ReturnType<typeof applyQuietHoursDeferral>,
  ): void {
    const deferLabel =
      quietAdjusted.deferredReason === 'non_workday' || quietAdjusted.deferredReason === 'weekend'
        ? '避开非工作日顺延自'
        : quietAdjusted.deferredReason === 'quiet_hours_and_non_workday' ||
            quietAdjusted.deferredReason === 'quiet_hours_and_weekend'
          ? '命中免打扰与非工作日顺延自'
          : '命中夜间免打扰顺延自'
    const deferSuffix = quietAdjusted.deferredFrom
      ? `，${deferLabel} ${formatFriendlyLocalTime(quietAdjusted.deferredFrom)}`
      : ''
    this.host.store.recordEvent({
      botId,
      ...(origin.chatId ? { chatId: origin.chatId } : {}),
      kind: 'lifecycle',
      summary: `${mode === 'confirm' ? '待确认提醒事项' : '创建提醒事项'}「${title}」（${timeStr}${deferSuffix}）`,
    })
  }

  update(id: string, patch: UpdateReminderInput, nowMs = Date.now()): LarkReminderItem {
    const existing = this.host.store.getReminder(id)
    if (!existing) throw new Error('未找到该提醒事项')
    if (existing.status === 'running') throw new Error('提醒事项正在执行中，无法修改')
    if (existing.status === 'pending_confirm') {
      throw new Error('提醒事项尚未确认，请先确认创建或取消后再修改')
    }
    if (patch.prompt !== undefined && patch.prompt.trim().length > MAX_REMINDER_PROMPT_CHARS) {
      throw new Error(
        `提醒指令过长（${patch.prompt.trim().length} 字，上限 ${MAX_REMINDER_PROMPT_CHARS} 字），请精简后重试`,
      )
    }

    if (patch.at !== undefined && patch.afterSeconds !== undefined) {
      throw new Error('不能同时指定 at 与 afterSeconds，请二选一')
    }
    const hasScheduleTimeChange = patch.at !== undefined || patch.afterSeconds !== undefined
    const nextScheduledAt = hasScheduleTimeChange
      ? parseReminderTargetIso(
          {
            ...(patch.at !== undefined ? { at: patch.at } : {}),
            ...(patch.afterSeconds !== undefined ? { afterSeconds: patch.afterSeconds } : {}),
          },
          nowMs,
        )
      : existing.scheduledAt
    const nextStatus =
      existing.status === 'archived' && hasScheduleTimeChange ? 'scheduled' : existing.status

    const nextMentions =
      patch.mentions !== undefined
        ? normalizeReminderMentions(patch.mentions)
        : existing.mentions
    if (existing.origin.chatType === 'group' && patch.mentions !== undefined && nextMentions.length === 0) {
      throw new Error('群聊提醒必须至少保留一位主负责人（--mention <openId:姓名>）')
    }
    const ownerIds = new Set(nextMentions.map((m) => m.openId))
    const nextCcMentions =
      patch.ccMentions !== undefined
        ? normalizeReminderMentions(patch.ccMentions, ownerIds)
        : normalizeReminderMentions(existing.ccMentions, ownerIds)

    const updated = this.host.store.upsertReminder({
      ...existing,
      ...(patch.title?.trim() ? { title: patch.title.trim() } : {}),
      ...(patch.prompt?.trim() ? { prompt: patch.prompt.trim() } : {}),
      ...(patch.reason !== undefined ? { reason: patch.reason.trim() || undefined } : {}),
      mentions: nextMentions,
      ccMentions: nextCcMentions,
      scheduledAt: nextScheduledAt,
      ...(hasScheduleTimeChange
        ? { deferredFromScheduledAt: undefined, deferredReason: undefined }
        : {}),
      status: nextStatus,
      ...(nextStatus === 'scheduled' ? { resolution: undefined, archivedAtMs: undefined } : {}),
      updatedAtMs: nowMs,
    })
    const callerSessionId = patch.sessionId?.trim()
    if (callerSessionId) {
      const tracker = this.dreamingTrackersBySession.get(callerSessionId)
      if (tracker && tracker.botId === existing.origin.botId) {
        tracker.updatedMap.set(updated.id, updated)
      }
    }
    this.rearmNextDueTimer()
    return updated
  }

  async approve(id: string, nowMs = Date.now()): Promise<LarkReminderItem> {
    const existing = this.host.store.getReminder(id)
    if (!existing) throw new Error('未找到该提醒事项')
    if (existing.status !== 'pending_confirm') return existing

    // Ensure scheduledAt is still in the future; if it elapsed while waiting for confirmation, fire in 5s
    const dueMs = Math.max(Date.parse(existing.scheduledAt), nowMs + 5_000)
    const scheduledAt = new Date(dueMs).toISOString()
    const updated = this.host.store.upsertReminder({
      ...existing,
      status: 'scheduled',
      scheduledAt,
      updatedAtMs: nowMs,
    })
    if (existing.confirmMessageId) {
      await this.host.patchOriginCard(
        existing.origin.botId,
        existing.confirmMessageId,
        buildReminderStatusCard(
          `已启用跟进提醒 · ${existing.title}`,
          `将于 **${formatFriendlyLocalTime(scheduledAt)}** 自动跟进执行。`,
          'green',
        ),
      )
    }
    this.rearmNextDueTimer()
    return updated
  }

  async cancel(
    id: string,
    resolution: 'cancelled' | 'rejected' = 'cancelled',
    nowMs = Date.now(),
  ): Promise<LarkReminderItem> {
    const existing = this.host.store.getReminder(id)
    if (!existing) throw new Error('未找到该提醒事项')
    const updated = this.host.store.upsertReminder({
      ...existing,
      status: 'archived',
      resolution,
      resultSummary: resolution === 'rejected' ? '已忽略未启用' : '已取消并归档',
      updatedAtMs: nowMs,
      archivedAtMs: nowMs,
    })
    if (existing.confirmMessageId) {
      await this.host.patchOriginCard(
        existing.origin.botId,
        existing.confirmMessageId,
        buildReminderStatusCard(
          `已取消跟进提醒 · ${existing.title}`,
          resolution === 'rejected' ? '已忽略本次跟进提醒建议。' : '该提醒事项已取消并归档。',
          'grey',
        ),
      )
    }
    this.rearmNextDueTimer()
    return updated
  }

  async handleCardAction(
    actionValue: Record<string, unknown>,
    options: { readonly operatorOpenId?: string } = {},
  ): Promise<string | undefined> {
    const kind = actionValue.kind
    const reminderId = typeof actionValue.reminderId === 'string' ? actionValue.reminderId : ''
    if (!reminderId) return undefined
    if (kind !== 'lark_reminder_confirm' && kind !== 'lark_reminder_cancel') {
      return undefined
    }

    const existing = this.host.store.getReminder(reminderId)
    if (!existing) {
      return '该提醒事项不存在或已删除'
    }
    const authError = this.authorizeCardAction(existing, options.operatorOpenId)
    if (authError) {
      return authError
    }

    if (kind === 'lark_reminder_confirm') {
      const decision = actionValue.decision === 'approve' ? 'approve' : 'reject'
      if (decision === 'approve') {
        await this.approve(reminderId)
        return '已确认开启跟进提醒'
      }
      await this.cancel(reminderId, 'rejected')
      return '已忽略该提醒事项'
    }
    await this.cancel(reminderId, 'cancelled')
    return '已取消该提醒事项'
  }

  private authorizeCardAction(
    item: LarkReminderItem,
    operatorOpenId: string | undefined,
  ): string | undefined {
    const operator = operatorOpenId?.trim()
    if (!operator) {
      return '无法确认操作者身份，请在 WorkMate 控制台处理提醒事项'
    }
    const bot = this.host.store.getBot(item.origin.botId)
    const admins = bot?.adminUsers ?? []
    if (admins.includes(operator)) {
      return undefined
    }
    if (item.origin.chatType === 'p2p') {
      if (item.origin.userOpenId && item.origin.userOpenId === operator) {
        return undefined
      }
      return '仅本人或智能体管理员可操作该私聊提醒'
    }
    if (admins.length === 0) {
      return '未配置数字伙伴管理员，请在 WorkMate 控制台处理提醒事项'
    }
    return '仅智能体管理员可操作群内提醒事项'
  }

  async tick(nowMs = Date.now()): Promise<void> {
    if (this.scope.isShuttingDown() || this.dispatchPaused) return
    const due = this.host.store
      .listReminders('active')
      .filter(
        (item) =>
          item.status === 'scheduled' &&
          !this.runningIds.has(item.id) &&
          !this.staggerPendingIds.has(item.id) &&
          Date.parse(item.scheduledAt) <= nowMs,
      )
      .sort((a, b) => Date.parse(a.scheduledAt) - Date.parse(b.scheduledAt))

    const slots = Math.max(
      0,
      MAX_CONCURRENT_REMINDERS - (this.runningIds.size + this.staggerPendingIds.size),
    )
    const batch = due.slice(0, slots)
    const staggerMs = Math.max(0, this.host.dispatchStaggerMs ?? 0)

    const launchItem = async (item: LarkReminderItem, triggerNowMs: number) => {
      if (this.scope.isShuttingDown() || this.dispatchPaused || this.runningIds.has(item.id)) return
      const fresh = this.host.store.getReminder(item.id)
      if (!fresh || fresh.status !== 'scheduled') return
      const { completion } = await this.startReminderExecution(fresh, triggerNowMs)
      void completion
        .finally(() => {
          if (!this.scope.isShuttingDown()) {
            this.runTickSafely(Math.max(Date.now(), triggerNowMs))
          }
        })
        .catch(() => {})
    }

    // Launch the first due reminder immediately and stagger simultaneous siblings so a
    // cluster of same-minute reminders never bursts upstream rate limits together.
    const immediate: LarkReminderItem[] = []
    batch.forEach((item, idx) => {
      if (idx === 0 || staggerMs <= 0) {
        immediate.push(item)
        return
      }
      this.staggerPendingIds.add(item.id)
      const timer = this.scope.scheduleTimeout(
        idx * staggerMs,
        'staggered reminder launch',
        async () => {
          if (timer) this.staggerTimers.delete(timer)
          this.staggerPendingIds.delete(item.id)
          await launchItem(item, Math.max(Date.now(), nowMs))
        },
      )
      if (timer) this.staggerTimers.add(timer)
    })

    await Promise.all(immediate.map((item) => launchItem(item, nowMs)))

    this.rearmNextDueTimer(nowMs)
  }

  /**
   * Starts reminder execution immediately and resolves as soon as the session is
   * created, attached to its workspace, and `lastSessionId` is persisted.
   */
  async triggerNow(id: string, nowMs = Date.now()): Promise<LarkReminderItem> {
    const item = this.host.store.getReminder(id)
    if (!item) throw new Error('未找到该提醒事项')
    if (item.status === 'pending_confirm') {
      throw new Error('该提醒事项尚未确认，请先确认后再执行')
    }
    if (this.runningIds.has(id)) throw new Error('该提醒事项正在执行中')
    const { runningItem } = await this.startReminderExecution(item, nowMs)
    return runningItem
  }

  async runNow(id: string, nowMs = Date.now()): Promise<LarkReminderItem> {
    const item = this.host.store.getReminder(id)
    if (!item) throw new Error('未找到该提醒事项')
    if (item.status === 'pending_confirm') {
      throw new Error('该提醒事项尚未确认，请先确认后再执行')
    }
    if (this.runningIds.has(id)) throw new Error('该提醒事项正在执行中')
    const { completion } = await this.startReminderExecution(item, nowMs)
    return completion
  }

  private resolveReminderExecutionContext(
    item: LarkReminderItem,
    bot: LarkBotConfig,
    nowMs: number,
  ) {
    const group =
      item.origin.chatType === 'group' && item.origin.chatId
        ? (typeof this.host.store.getEffectiveGroup === 'function'
            ? this.host.store.getEffectiveGroup(bot.id, item.origin.chatId)
            : this.host.store.getGroup(bot.id, item.origin.chatId))
        : undefined
    const runtime = resolveEffectiveAgentRuntime(bot, group)
    const defaultWorkingDir = resolveEffectiveWorkingDir(bot, group)
    const rawCwd = item.workingDir || defaultWorkingDir
    const workingDir = expandWorkingDir(rawCwd) || rawCwd
    const groupChatName =
      item.origin.chatType === 'group'
        ? item.origin.chatName ||
          (item.origin.chatId
            ? this.host.store.resolveChatName(bot.id, item.origin.chatId)
            : undefined)
        : undefined
    const hasCustomDir = Boolean(item.workingDir && workingDir !== defaultWorkingDir)
    const workspaceName = hasCustomDir
      ? leafDirectoryName(workingDir) || resolveEffectiveWorkspaceName(bot, group)
      : item.origin.chatType === 'group'
        ? this.host.store.resolveGroupWorkspaceName(bot, group, groupChatName)
        : typeof this.host.store.resolveBotWorkspaceName === 'function'
          ? this.host.store.resolveBotWorkspaceName(bot)
          : resolveEffectiveWorkspaceName(bot)

    const siblingActiveReminders = this.host.store
      .listReminders('active')
      .filter(
        (r) =>
          r.id !== item.id &&
          r.status === 'scheduled' &&
          r.origin.botId === item.origin.botId &&
          (item.origin.chatType === 'p2p'
            ? r.origin.userOpenId === item.origin.userOpenId
            : r.origin.chatId === item.origin.chatId),
      )
      .map((r) => ({
        id: r.id,
        title: r.title,
        scheduledAt: formatFriendlyLocalTime(r.scheduledAt),
      }))

    const roleReminder = composeRoleReminder(bot, group)
    const memoryQueryText =
      [item.title, item.prompt, item.reason]
        .map((s) => s?.trim() ?? '')
        .filter(Boolean)
        .join('\n') || undefined
    const memoryReminder = this.host.memory?.composeFirstTurnReminder(
      {
        botId: bot.id,
        ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
        workingDir,
      },
      {
        includeWhenEmpty: false,
        ...(memoryQueryText ? { queryText: memoryQueryText } : {}),
        nowMs,
      },
    )
    const prompt = composeReminderTriggerPrompt({
      item,
      currentLocalTimeStr: formatFriendlyLocalTime(new Date(nowMs).toISOString()),
      ...(siblingActiveReminders.length > 0 ? { siblingActiveReminders } : {}),
      ...(roleReminder ? { roleReminder } : {}),
      ...(memoryReminder ? { memoryReminder } : {}),
    })
    return { group, runtime, workingDir, workspaceName, prompt }
  }

  private async startReminderExecution(
    item: LarkReminderItem,
    nowMs = Date.now(),
  ): Promise<{ readonly runningItem: LarkReminderItem; readonly completion: Promise<LarkReminderItem> }> {
    const bot = this.host.store.getBot(item.origin.botId)
    if (!bot) {
      const missingBot = this.host.store.upsertReminder({
        ...item,
        status: 'archived',
        resolution: 'error',
        resultSummary: `所属智能体 ${item.origin.botId} 不存在`,
        updatedAtMs: nowMs,
        archivedAtMs: nowMs,
      })
      return { runningItem: missingBot, completion: Promise.resolve(missingBot) }
    }

    this.runningIds.add(item.id)
    this.host.onActivityChange?.()
    this.host.store.upsertReminder({ ...item, status: 'running', updatedAtMs: nowMs })

    const startedMs = Date.now()
    const { group, runtime, workingDir, workspaceName, prompt } =
      this.resolveReminderExecutionContext(item, bot, nowMs)
    const sessionId = brandString<SessionId>(`session-${randomUUID()}`)
    let createdSession = false

    try {
      const launch = await this.host.runtimes.resolveAgentLaunch({
        agentPreset: runtime.agentPreset,
        ...(runtime.runtimeProfileId ? { runtimeProfileId: runtime.runtimeProfileId } : {}),
        ...(runtime.provider ? { explicitProvider: runtime.provider } : {}),
        ...(runtime.model ? { explicitModel: runtime.model } : {}),
        ...(runtime.reasoningEffort ? { explicitReasoningEffort: runtime.reasoningEffort } : {}),
        requireNativeModel: true,
      })
      this.scope.throwIfShuttingDown('提醒执行因服务重载或停机已中断')
      // Create reminder sessions on the host root `agents` service so cards bound into
      // group threads survive hot-reload seamlessly once adopted by `SessionCoordinator`.
      const handle = await resolveHostAgents(this.host.ctx).create({
        sessionId,
        meta: { cwd: workingDir, agentPreset: runtime.agentPreset },
        agentOptions: {
          ...(launch.provider ? { provider: launch.provider } : {}),
          ...(launch.model ? { model: launch.model } : {}),
          ...(launch.reasoningEffort ? { reasoningEffort: launch.reasoningEffort } : {}),
        },
        setup: async (agentCtx, agent) => {
          await launch.mountPreset(agentCtx, agent)
          appendPluginRecord(agent.session, LARK_ORIGIN_RECORD_TYPE, {
            botId: bot.id,
            botName: bot.name,
            larkAppId: bot.larkAppId,
            chatType: item.origin.chatType,
            chatId: item.origin.chatId ?? `p2p:${item.origin.userOpenId ?? ''}`,
            ...(item.origin.chatName ? { chatName: item.origin.chatName } : {}),
            ...(item.origin.replyToMessageId
              ? { replyToMessageId: item.origin.replyToMessageId }
              : {}),
            ...(item.origin.userOpenId ? { userOpenId: item.origin.userOpenId } : {}),
            ...(item.origin.userName ? { userName: item.origin.userName } : {}),
            workspaceName,
            routeKey: `reminder:${item.id}`,
            trigger: 'reminder',
          })
        },
      })
      createdSession = true
      this.sessionHandles.set(sessionId, handle)

      const titleSvc = this.host.ctx.get('sessionTitle' as never) as
        | { rename?: (s: Session, t: string) => unknown }
        | undefined
      try {
        titleSvc?.rename?.(handle.agent.session, `提醒 · ${item.title}`)
      } catch {
        // Ignore title errors.
      }
      await this.host.workspaces.attachSession(workingDir, workspaceName, sessionId)
      this.scope.throwIfShuttingDown('提醒执行因服务重载或停机已中断')

      const runningItem = this.host.store.upsertReminder({
        ...item,
        status: 'running',
        lastSessionId: sessionId,
        updatedAtMs: Date.now(),
      })

      const idleMinutes = group?.idleCloseMinutes ?? bot.idleCloseMinutes
      this.host.store.upsertManagedSession?.({
        sessionId,
        botId: bot.id,
        chatId: item.origin.chatId ?? `p2p:${item.origin.userOpenId ?? ''}`,
        routeKey: `reminder:${item.id}`,
        trigger: 'reminder',
        createdAtMs: startedMs,
        lastActivityMs: startedMs,
        ...(idleMinutes > 0 ? { idleCloseMs: idleMinutes * 60_000 } : {}),
      })
      this.host.store.recordEvent({
        botId: bot.id,
        ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
        sessionId,
        kind: 'lifecycle',
        summary: `提醒事项「${item.title}」开始执行`,
      })

      const concurrencyKey =
        typeof this.host.runtimes.resolveConcurrencyKey === 'function'
          ? this.host.runtimes.resolveConcurrencyKey(runtime.agentPreset, runtime.runtimeProfileId)
          : buildRuntimeConcurrencyKey(runtime.agentPreset, runtime.runtimeProfileId)
      const completion = this.finishReminderExecution({
        item: runningItem,
        bot,
        handle,
        sessionId,
        runtimeKey: concurrencyKey,
        prompt,
        startedMs,
      })
      completion.catch(() => {})
      return { runningItem, completion }
    } catch (err) {
      return this.handleReminderStartFailure(item, bot.id, sessionId, createdSession, err)
    }
  }

  private async handleReminderStartFailure(
    item: LarkReminderItem,
    botId: string,
    sessionId: string,
    createdSession: boolean,
    err: unknown,
  ): Promise<{ readonly runningItem: LarkReminderItem; readonly completion: Promise<LarkReminderItem> }> {
    this.runningIds.delete(item.id)
    this.host.onActivityChange?.()
    if (createdSession) {
      await this.disposeSessionHandle(sessionId)
    }
    // During graceful service shutdown or Cordis LIFO hot-reload disposal, leave the reminder
    // in `running` so the restarted instance recovers and retries it automatically.
    if (this.isShutdownInterruption(err)) {
      const snapshot = this.readReminderForShutdown(item)
      return { runningItem: snapshot, completion: Promise.resolve(snapshot) }
    }
    const msg = err instanceof Error ? err.message : String(err)
    const finishedMs = Date.now()
    const rescheduled = this.tryScheduleTransientRetry({
      item,
      botId,
      ...(createdSession ? { sessionId } : {}),
      err,
      finishedMs,
      outboundSent: false,
    })
    if (rescheduled) {
      return { runningItem: rescheduled, completion: Promise.resolve(rescheduled) }
    }
    const failed = this.host.store.upsertReminder({
      ...item,
      status: 'archived',
      resolution: 'error',
      ...(createdSession ? { lastSessionId: sessionId } : {}),
      resultSummary: `执行异常：${msg}`,
      updatedAtMs: finishedMs,
      archivedAtMs: finishedMs,
    })
    this.recordReminderFailureAudit({
      item,
      botId,
      ...(createdSession ? { sessionId } : {}),
      summary: `提醒事项「${item.title}」失败：${msg}`,
    })
    return { runningItem: failed, completion: Promise.resolve(failed) }
  }

  private tryScheduleTransientRetry(input: {
    readonly item: LarkReminderItem
    readonly botId: string
    readonly sessionId?: string
    readonly err: unknown
    readonly finishedMs: number
    readonly outboundSent: boolean
  }): LarkReminderItem | undefined {
    const { item, botId, sessionId, err, finishedMs, outboundSent } = input
    const priorRetries = item.retryCount ?? 0
    if (
      outboundSent ||
      priorRetries >= MAX_REMINDER_TRANSIENT_RETRIES ||
      !isTransientReminderError(err)
    ) {
      return undefined
    }
    const nextRetry = priorRetries + 1
    const msg = err instanceof Error ? err.message : String(err)
    const compactMsg = msg.replace(/\s+/g, ' ').trim().slice(0, 160)
    const retryAt = new Date(finishedMs + TRANSIENT_RETRY_DELAY_MS).toISOString()
    const rescheduled = this.host.store.upsertReminder({
      ...item,
      status: 'scheduled',
      resolution: undefined,
      archivedAtMs: undefined,
      scheduledAt: retryAt,
      retryCount: nextRetry,
      ...(sessionId ? { lastSessionId: sessionId } : {}),
      resultSummary: `遇到瞬时异常，已自动延后 2 分钟重试（第 ${nextRetry} 次）：${compactMsg}`,
      updatedAtMs: finishedMs,
    })
    this.host.store.recordEvent({
      botId,
      ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
      ...(sessionId ? { sessionId } : {}),
      kind: 'lifecycle',
      summary: `提醒事项「${item.title}」遇到瞬时异常，已自动延后 2 分钟重试（第 ${nextRetry} 次）：${compactMsg}`,
    })
    this.rearmNextDueTimer(finishedMs)
    return rescheduled
  }

  private recordReminderFailureAudit(input: {
    readonly item: LarkReminderItem
    readonly botId: string
    readonly sessionId?: string
    readonly summary: string
    readonly errorCode?: string
    readonly latencyMs?: number
  }): void {
    const { item, botId, sessionId, summary, latencyMs } = input
    const errorCode = input.errorCode?.trim() || inferErrorCodeFromSummary(summary)
    this.host.store.recordMetric({
      botId,
      ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
      chatType: item.origin.chatType,
      ...(sessionId ? { sessionId } : {}),
      trigger: 'reminder',
      errorCode,
      errorSummary: summary,
      kind: 'error',
      ...(latencyMs !== undefined ? { latencyMs } : {}),
    })
    this.host.store.recordEvent({
      botId,
      ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(latencyMs !== undefined ? { durationMs: latencyMs } : {}),
      kind: 'error',
      summary,
    })
  }

  private archiveSilentReminder(input: {
    readonly item: LarkReminderItem
    readonly botId: string
    readonly sessionId: string
    readonly finishedMs: number
    readonly durationMs: number
    readonly controlState: { readonly silenced: boolean; readonly reason?: string }
  }): LarkReminderItem {
    const { item, botId, sessionId, finishedMs, durationMs, controlState } = input
    const silentReason = controlState.silenced
      ? controlState.reason
        ? `工具显式静默：${controlState.reason}`
        : '工具显式静默，已归档'
      : '无需打扰，已静默归档'
    const silentArchived = this.host.store.upsertReminder({
      ...item,
      status: 'archived',
      resolution: 'silent_ok',
      lastSessionId: sessionId,
      resultSummary: silentReason,
      updatedAtMs: finishedMs,
      archivedAtMs: finishedMs,
    })
    this.host.store.recordMetric({
      botId,
      ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
      chatType: item.origin.chatType,
      sessionId,
      trigger: 'reminder',
      kind: 'silent_skip',
    })
    this.host.store.recordEvent({
      botId,
      ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
      sessionId,
      durationMs,
      kind: 'silent_skip',
      summary: `提醒事项「${item.title}」${silentReason}`,
    })
    return silentArchived
  }

  private async finishReminderExecution(input: {
    readonly item: LarkReminderItem
    readonly bot: LarkBotConfig
    readonly handle: AgentHandle
    readonly sessionId: string
    readonly runtimeKey: string
    readonly prompt: string
    readonly startedMs: number
  }): Promise<LarkReminderItem> {
    const { item, bot, handle, sessionId, runtimeKey, prompt, startedMs } = input
    const controlState: {
      reminderId: string
      silenced: boolean
      reason?: string
      outboundSent?: boolean
    } = {
      reminderId: item.id,
      silenced: false,
      outboundSent: false,
    }
    this.activeReminderSessions.set(sessionId, controlState)
    let runtimeLease: ConcurrencyLease | undefined
    try {
      if (this.host.runtimeLimiter) {
        const reminderPriority = item.urgency === 'high' ? 'interactive' : 'background'
        runtimeLease = await this.host.runtimeLimiter.acquire({
          runtimeKey,
          priority: reminderPriority,
          ...(reminderPriority === 'background'
            ? { maxBackgroundWaitMs: REMINDER_BACKGROUND_PROMOTE_WAIT_MS }
            : {}),
          ...(this.host.shutdownSignal ? { signal: this.host.shutdownSignal } : {}),
          isAborted: () => this.scope.isShuttingDown(),
        })
        if (!runtimeLease) {
          return this.readReminderForShutdown(item)
        }
      }
      const recentSnapshot = await fetchReminderRecentSnapshot(
        this.host.listRecentMessages,
        bot.id,
        item.origin,
      )
      if (this.isShutdownInterruption()) {
        return this.readReminderForShutdown(item)
      }
      const turnPrompt = recentSnapshot ? `${prompt}\n\n${recentSnapshot}` : prompt
      const execStartedMs = Date.now()
      const replyText = await this.host.runTurn(handle.agent, [{ type: 'text', text: turnPrompt }])
      if (this.isShutdownInterruption()) {
        return this.readReminderForShutdown(item)
      }
      const finishedMs = Date.now()
      const durationMs = finishedMs - startedMs
      const execMs = Math.max(0, finishedMs - execStartedMs)
      const queueWaitMs = Math.min(durationMs, Math.max(0, Math.round(runtimeLease?.waitMs ?? 0)))
      this.host.store.touchManagedSession?.(sessionId, finishedMs)

      const output = controlState.silenced ? undefined : extractReminderTriggerOutput(replyText)
      if (!output) {
        return this.archiveSilentReminder({
          item,
          botId: bot.id,
          sessionId,
          finishedMs,
          durationMs,
          controlState,
        })
      }

      const delivered = await this.host.deliverReminderOutput({
        item,
        sessionId,
        markdown: output,
        isError: false,
      })
      controlState.outboundSent = true
      if (this.isShutdownInterruption()) {
        return this.readReminderForShutdown(item)
      }

      const archived = this.host.store.upsertReminder({
        ...item,
        status: 'archived',
        resolution: 'reminded',
        lastSessionId: sessionId,
        resultSummary: (delivered.deliveredMarkdown ?? output).replace(/\s+/g, ' ').slice(0, 100),
        updatedAtMs: finishedMs,
        archivedAtMs: finishedMs,
      })
      this.host.store.recordMetric({
        botId: bot.id,
        ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
        chatType: item.origin.chatType,
        sessionId,
        trigger: 'reminder',
        kind: 'replied',
        latencyMs: durationMs,
        queueWaitMs,
        execMs,
      })
      this.host.store.recordEvent({
        botId: bot.id,
        ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
        sessionId,
        durationMs,
        kind: 'reply',
        summary: `提醒事项「${item.title}」已推送并归档`,
      })
      return archived
    } catch (err) {
      // During graceful service shutdown or Cordis LIFO hot-reload disposal, leave the
      // reminder in `running` so the restarted instance recovers and retries it automatically.
      if (this.isShutdownInterruption(err)) {
        return this.readReminderForShutdown(item)
      }
      const msg = err instanceof Error ? err.message : String(err)
      const finishedMs = Date.now()
      const rescheduled = this.tryScheduleTransientRetry({
        item,
        botId: bot.id,
        sessionId,
        err,
        finishedMs,
        outboundSent: Boolean(controlState.outboundSent),
      })
      if (rescheduled) {
        await this.disposeSessionHandle(sessionId)
        return rescheduled
      }
      const latencyMs = Math.max(0, finishedMs - startedMs)
      const failed = this.host.store.upsertReminder({
        ...item,
        status: 'archived',
        resolution: 'error',
        lastSessionId: sessionId,
        resultSummary: `执行异常：${msg}`,
        updatedAtMs: finishedMs,
        archivedAtMs: finishedMs,
      })
      this.recordReminderFailureAudit({
        item,
        botId: bot.id,
        sessionId,
        summary: `提醒事项「${item.title}」失败：${msg}`,
        latencyMs,
      })
      await this.disposeSessionHandle(sessionId)
      return failed
    } finally {
      runtimeLease?.release()
      this.activeReminderSessions.delete(sessionId)
      this.runningIds.delete(item.id)
      this.host.onActivityChange?.()
    }
  }

  private isShutdownInterruption(err?: unknown): boolean {
    return this.scope.isShuttingDown(err)
  }

  private readReminderForShutdown(fallback: LarkReminderItem): LarkReminderItem {
    if (this.host.store.isOpen === false) return fallback
    try {
      return this.host.store.getReminder(fallback.id) ?? fallback
    } catch {
      // Store may close concurrently during host plugin disposal.
      return fallback
    }
  }

  private rearmNextDueTimer(nowMs = Date.now()): void {
    this.scope.clearTimeoutTimer(this.nextDueTimer)
    this.nextDueTimer = null
    if (this.scope.isShuttingDown()) return
    const scheduled = this.host.store
      .listReminders('active')
      .filter((r) => r.status === 'scheduled')
    if (scheduled.length === 0) return
    const earliestMs = Math.min(...scheduled.map((r) => Date.parse(r.scheduledAt)))
    if (!Number.isFinite(earliestMs)) return
    const delay = Math.min(Math.max(50, earliestMs - nowMs), 60 * 60_000)
    this.nextDueTimer = this.scope.scheduleTimeout(delay, 'reminder tick', () => this.tick())
  }
}
