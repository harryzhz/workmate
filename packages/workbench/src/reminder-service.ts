import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  appendPluginRecord,
  pluginRecordOf,
  type Session,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  MAX_REMINDER_CHAIN_DEPTH,
  MAX_REMINDER_CHAIN_WINDOW_MS,
  MAX_REMINDER_PROMPT_CHARS,
  MAX_REMINDER_RESTART_RETRIES,
  MIN_CHAINED_REMINDER_BACKOFF_SECONDS,
  RESTART_RETRY_DELAY_MS,
  STALE_REMINDER_RETRY_WINDOW_MS,
  applyQuietHoursDeferral,
  buildReminderConfirmCard,
  buildReminderNoticeCard,
  buildReminderStatusCard,
  composeReminderTriggerPrompt,
  composeRoleReminder,
  expandWorkingDir,
  extractReminderTriggerOutput,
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
import { classifyExecutingTurnActor } from './identity/turn-actor.js'
import type { MemoryService } from './memory-service.js'
import type { RuntimeCatalog } from './runtime-catalog.js'
import {
  buildRuntimeConcurrencyKey,
  type ConcurrencyLease,
  type RuntimeConcurrencyLimiter,
} from './runtime-concurrency.js'
import type { LarkBridgeStore } from './store.js'
import { TurnAbortedError, isShutdownInterruption as checkShutdownInterruption } from './turn-runner.js'
import { isOriginPluginRecordType, LARK_ORIGIN_RECORD_TYPE, type LarkOriginRecord } from './types.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

const SWEEP_INTERVAL_MS = 30_000
const MAX_CONCURRENT_REMINDERS = 3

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

export function parseReminderTargetIso(
  input: { readonly at?: string; readonly afterSeconds?: number },
  nowMs = Date.now(),
): string {
  if (input.afterSeconds !== undefined) {
    if (!Number.isFinite(input.afterSeconds) || input.afterSeconds <= 0) {
      throw new Error('afterSeconds 必须为正数')
    }
    return new Date(nowMs + Math.round(input.afterSeconds * 1000)).toISOString()
  }
  const raw = input.at?.trim() ?? ''
  if (!raw) throw new Error('必须提供触发时间（at 或 afterSeconds）')
  // Support "YYYY-MM-DD HH:mm" in local timezone as well as full ISO strings
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}(:\d{2})?$/.test(raw)
    ? raw.replace(/\s+/, 'T')
    : raw
  const parsedMs = Date.parse(normalized)
  if (!Number.isFinite(parsedMs)) {
    throw new Error(`无法解析触发时间 "${raw}"，请使用 YYYY-MM-DD HH:mm 或 ISO 格式`)
  }
  if (parsedMs <= nowMs - 5_000) {
    throw new Error('提醒触发时间必须在当前时间之后')
  }
  return new Date(parsedMs).toISOString()
}

function formatFriendlyLocalTime(iso: string): string {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return iso
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function extractThreadReplyId(
  routeKey: string,
  aliasRouteKeys?: readonly string[],
): string | undefined {
  if (aliasRouteKeys) {
    for (let i = aliasRouteKeys.length - 1; i >= 0; i -= 1) {
      const parts = aliasRouteKeys[i]!.split(':')
      const scope = parts.slice(2).join(':')
      if (scope.startsWith('om_')) return scope
    }
  }
  const parts = routeKey.split(':')
  const scope = parts.slice(2).join(':')
  return scope.startsWith('om_') ? scope : undefined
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
  private sweepTimer: ReturnType<typeof setInterval> | null = null
  private nextDueTimer: ReturnType<typeof setTimeout> | null = null
  private readonly runningIds = new Set<string>()
  private readonly staggerPendingIds = new Set<string>()
  private readonly staggerTimers = new Set<ReturnType<typeof setTimeout>>()
  private readonly sessionHandles = new Map<string, AgentHandle>()
  private readonly activeReminderSessions = new Map<
    string,
    { reminderId: string; silenced: boolean; reason?: string; unsentSubstantiveReply?: string }
  >()
  private readonly dreamingTrackersBySession = new Map<string, InternalDreamingReminderTracker>()
  private disposed = false
  private dispatchPaused = false

  constructor(private readonly host: ReminderServiceHost) {}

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
      clearTimeout(timer)
    }
    this.staggerTimers.clear()
    this.staggerPendingIds.clear()
  }

  pauseDispatch(): void {
    this.dispatchPaused = true
    if (this.nextDueTimer) {
      clearTimeout(this.nextDueTimer)
      this.nextDueTimer = null
    }
    this.clearStaggerTimers()
  }

  resumeDispatch(): void {
    if (this.disposed) return
    this.dispatchPaused = false
    this.rearmNextDueTimer()
  }

  start(sweepMs = SWEEP_INTERVAL_MS): void {
    this.rearmNextDueTimer()
    if (sweepMs > 0) {
      this.sweepTimer = setInterval(() => {
        this.runTickSafely()
      }, sweepMs)
      this.sweepTimer.unref?.()
    }
  }

  private runTickSafely(nowMs?: number): void {
    void this.tick(nowMs).catch((err) => {
      if (this.isShutdownInterruption(err)) return
      this.host.ctx.logger.error(
        `[workmate] reminder tick failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
  }

  /**
   * Synchronously marks the service as shutting down and clears pending timers
   * before `shutdownController.abort()` cancels in-flight reminder turns, so
   * interrupted turns remain `running` for `recoverStaleRunningReminders()`
   * instead of racing into `archived/error`.
   */
  prepareShutdown(): void {
    this.disposed = true
    this.clearStaggerTimers()
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer)
      this.sweepTimer = null
    }
    if (this.nextDueTimer) {
      clearTimeout(this.nextDueTimer)
      this.nextDueTimer = null
    }
  }

  async stop(): Promise<void> {
    this.prepareShutdown()
    const handles = [...this.sessionHandles.values()]
    this.sessionHandles.clear()
    await Promise.all(handles.map((h) => h.dispose().catch(() => {})))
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
      const sessionId = item.lastSessionId || (await this.findSessionIdForReminder(item.id))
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
      this.host.store.recordEvent({
        botId: item.origin.botId,
        ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
        ...(sessionId ? { sessionId } : {}),
        kind: 'error',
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
    let origin = await this.resolveOrigin(input)
    const bot = this.host.store.getBot(origin.botId)
    if (!bot) throw new Error(`未找到智能体 "${origin.botId}"`)

    const sourceSid = input.sessionId?.trim() || origin.sourceSessionId?.trim() || ''
    const dreamingTracker = sourceSid ? this.dreamingTrackersBySession.get(sourceSid) : undefined
    if (dreamingTracker) {
      if (dreamingTracker.maxPerRun <= 0) {
        throw new Error('已关闭 Dreaming 期间自动创建提醒（单次提醒上限为 0）')
      }
      if (dreamingTracker.items.length >= dreamingTracker.maxPerRun) {
        throw new Error(
          `本次 Dreaming 已达到单次提醒创建上限（${dreamingTracker.maxPerRun} 条），请优先保留最高优先级未闭环事项`,
        )
      }
    }

    const urgency: ReminderUrgency = input.urgency === 'high' ? 'high' : 'normal'
    const quietConfig =
      dreamingTracker && !bot.experimental.proactive.quietHoursEnabled
        ? {
            ...DREAMING_FALLBACK_QUIET_HOURS,
            skipNonWorkdays: bot.experimental.proactive.skipNonWorkdays,
          }
        : bot.experimental.proactive
    const quietAdjusted = applyQuietHoursDeferral(
      rawScheduledAt,
      quietConfig,
      urgency,
    )
    const scheduledAt = quietAdjusted.scheduledAt

    const chainInfo = this.validateReminderChainAndDedup({
      sourceSessionId: input.sessionId?.trim() || undefined,
      origin,
      rawScheduledAt,
      scheduledAt,
      nowMs,
    })
    const { chainMeta, parent } = chainInfo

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

    const hydrateMentionNames = async (
      list: readonly LarkReminderMention[],
    ): Promise<LarkReminderMention[]> => {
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
    const hydratedMentions = await hydrateMentionNames(normalizedMentions)
    const hydratedCcMentions = await hydrateMentionNames(normalizedCcMentions)

    const mode: ReminderCreationMode =
      input.creationMode ?? bot.experimental.proactive.reminderCreationMode ?? 'silent'
    const id = `rem-${randomUUID().slice(0, 12)}`
    const initialStatus = mode === 'confirm' ? 'pending_confirm' : 'scheduled'
    const validatedWorkingDir = input.workingDir?.trim()
      ? assertExistingWorkingDirectory(input.workingDir)
      : undefined

    let item: LarkReminderItem = this.host.store.upsertReminder({
      id,
      title,
      prompt,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      scheduledAt,
      status: initialStatus,
      origin,
      ...(validatedWorkingDir ? { workingDir: validatedWorkingDir } : {}),
      mentions: hydratedMentions,
      ccMentions: hydratedCcMentions,
      ...(input.worktree ? { worktree: input.worktree } : {}),
      ...(urgency === 'high' ? { urgency } : {}),
      ...(quietAdjusted.deferredFrom ? { deferredFromScheduledAt: quietAdjusted.deferredFrom } : {}),
      ...(quietAdjusted.deferredReason ? { deferredReason: quietAdjusted.deferredReason } : {}),
      ...(chainMeta
        ? {
            rootReminderId: chainMeta.rootReminderId,
            parentReminderId: chainMeta.parentReminderId,
            chainDepth: chainMeta.chainDepth,
            chainStartedAtMs: chainMeta.chainStartedAtMs,
          }
        : {}),
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    })

    const timeStr = formatFriendlyLocalTime(scheduledAt)
    if (mode === 'confirm') {
      const sent = await this.host
        .sendOriginCard(origin, buildReminderConfirmCard(item, timeStr))
        .catch(() => ({ messageId: undefined }))
      if (sent.messageId) {
        item = this.host.store.upsertReminder({ ...item, confirmMessageId: sent.messageId })
      }
    } else {
      if (mode === 'notify') {
        const sent = await this.host
          .sendOriginCard(origin, buildReminderNoticeCard(item, timeStr))
          .catch(() => ({ messageId: undefined }))
        if (sent.messageId) {
          item = this.host.store.upsertReminder({ ...item, confirmMessageId: sent.messageId })
        }
      }
      this.rearmNextDueTimer()
    }

    if (dreamingTracker) {
      dreamingTracker.items.push(item)
    }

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
      botId: bot.id,
      ...(origin.chatId ? { chatId: origin.chatId } : {}),
      kind: 'lifecycle',
      summary: `${mode === 'confirm' ? '待确认提醒事项' : '创建提醒事项'}「${title}」（${timeStr}${deferSuffix}）`,
    })
    return item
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

    const nextScheduledAt = patch.at
      ? parseReminderTargetIso({ at: patch.at }, nowMs)
      : existing.scheduledAt
    const nextStatus =
      existing.status === 'archived' && patch.at ? 'scheduled' : existing.status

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
      ...(patch.at ? { deferredFromScheduledAt: undefined, deferredReason: undefined } : {}),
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
    if (this.disposed || this.dispatchPaused) return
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
      if (this.disposed || this.dispatchPaused || this.runningIds.has(item.id)) return
      const fresh = this.host.store.getReminder(item.id)
      if (!fresh || fresh.status !== 'scheduled') return
      const { completion } = await this.startReminderExecution(fresh, triggerNowMs)
      void completion
        .finally(() => {
          if (!this.disposed) {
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
      const timer = setTimeout(() => {
        this.staggerTimers.delete(timer)
        this.staggerPendingIds.delete(item.id)
        void launchItem(item, Math.max(Date.now(), nowMs)).catch((err) => {
          if (this.isShutdownInterruption(err)) return
          this.host.ctx.logger.error(
            `[workmate] staggered reminder launch failed: ${err instanceof Error ? err.message : String(err)}`,
          )
        })
      }, idx * staggerMs)
      timer.unref?.()
      this.staggerTimers.add(timer)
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
    const group =
      item.origin.chatType === 'group' && item.origin.chatId
        ? this.host.store.getGroup(bot.id, item.origin.chatId)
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
    const sessionId = brandString<SessionId>(`session-${randomUUID()}`)
    let createdSession = false

    try {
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

      const launch = await this.host.runtimes.resolveAgentLaunch({
        agentPreset: runtime.agentPreset,
        ...(runtime.runtimeProfileId ? { runtimeProfileId: runtime.runtimeProfileId } : {}),
        ...(runtime.provider ? { explicitProvider: runtime.provider } : {}),
        ...(runtime.model ? { explicitModel: runtime.model } : {}),
        ...(runtime.reasoningEffort ? { explicitReasoningEffort: runtime.reasoningEffort } : {}),
        requireNativeModel: true,
      })
      if (this.isShutdownInterruption()) {
        throw new TurnAbortedError('disposed', '提醒执行因服务重载或停机已中断')
      }
      const handle = await this.host.ctx.agents.create({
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
      if (this.isShutdownInterruption()) {
        throw new TurnAbortedError('disposed', '提醒执行因服务重载或停机已中断')
      }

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
      this.runningIds.delete(item.id)
      this.host.onActivityChange?.()
      if (createdSession) {
        await this.disposeSessionHandle(sessionId)
      }
      // During graceful service shutdown or Cordis LIFO hot-reload disposal, leave the reminder
      // in `running` so the restarted instance recovers and retries it automatically.
      if (this.isShutdownInterruption(err)) {
        const snapshot = this.readReminderForShutdown(item)
        return {
          runningItem: snapshot,
          completion: Promise.resolve(snapshot),
        }
      }
      const msg = err instanceof Error ? err.message : String(err)
      const finishedMs = Date.now()
      const failed = this.host.store.upsertReminder({
        ...item,
        status: 'archived',
        resolution: 'error',
        ...(createdSession ? { lastSessionId: sessionId } : {}),
        resultSummary: `执行异常：${msg}`,
        updatedAtMs: finishedMs,
        archivedAtMs: finishedMs,
      })
      this.host.store.recordEvent({
        botId: bot.id,
        ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
        ...(createdSession ? { sessionId } : {}),
        kind: 'error',
        summary: `提醒事项「${item.title}」失败：${msg}`,
      })
      return { runningItem: failed, completion: Promise.resolve(failed) }
    }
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
    const controlState: { reminderId: string; silenced: boolean; reason?: string } = {
      reminderId: item.id,
      silenced: false,
    }
    this.activeReminderSessions.set(sessionId, controlState)
    let runtimeLease: ConcurrencyLease | undefined
    try {
      if (this.host.runtimeLimiter) {
        runtimeLease = await this.host.runtimeLimiter.acquire({
          runtimeKey,
          priority: 'background',
          ...(this.host.shutdownSignal ? { signal: this.host.shutdownSignal } : {}),
          isAborted: () => this.disposed,
        })
        if (!runtimeLease) {
          return this.readReminderForShutdown(item)
        }
      }
      const execStartedMs = Date.now()
      const replyText = await this.host.runTurn(handle.agent, [{ type: 'text', text: prompt }])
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
          botId: bot.id,
          ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
          chatType: item.origin.chatType,
          sessionId,
          trigger: 'reminder',
          kind: 'silent_skip',
        })
        this.host.store.recordEvent({
          botId: bot.id,
          ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
          sessionId,
          durationMs,
          kind: 'silent_skip',
          summary: `提醒事项「${item.title}」${silentReason}`,
        })
        return silentArchived
      }

      const delivered = await this.host.deliverReminderOutput({
        item,
        sessionId,
        markdown: output,
        isError: false,
      })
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
      // During graceful service shutdown or Cordis LIFO hot-reload disposal (where turn-runner's
      // `ctx.effect` cleanup rejects with `TurnAbortedError('disposed')` before `manager.stop()`
      // calls `prepareShutdown()`), leave the reminder in `running` so the restarted instance
      // recovers and retries it automatically via `recoverStaleRunningReminders()`.
      if (this.isShutdownInterruption(err)) {
        return this.readReminderForShutdown(item)
      }
      const msg = err instanceof Error ? err.message : String(err)
      const finishedMs = Date.now()
      const failed = this.host.store.upsertReminder({
        ...item,
        status: 'archived',
        resolution: 'error',
        lastSessionId: sessionId,
        resultSummary: `执行异常：${msg}`,
        updatedAtMs: finishedMs,
        archivedAtMs: finishedMs,
      })
      this.host.store.recordEvent({
        botId: bot.id,
        ...(item.origin.chatId ? { chatId: item.origin.chatId } : {}),
        sessionId,
        kind: 'error',
        summary: `提醒事项「${item.title}」失败：${msg}`,
      })
      return failed
    } finally {
      runtimeLease?.release()
      this.activeReminderSessions.delete(sessionId)
      this.runningIds.delete(item.id)
      this.host.onActivityChange?.()
    }
  }

  private isShutdownInterruption(err?: unknown): boolean {
    return checkShutdownInterruption({
      disposed: this.disposed,
      shutdownSignal: this.host.shutdownSignal,
      store: this.host.store,
      err,
    })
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

  private validateReminderChainAndDedup(input: {
    readonly sourceSessionId?: string
    readonly origin: LarkReminderOrigin
    readonly rawScheduledAt: string
    readonly scheduledAt: string
    readonly nowMs: number
  }): {
    readonly parent?: LarkReminderItem
    readonly chainMeta?: {
      readonly rootReminderId: string
      readonly parentReminderId: string
      readonly chainDepth: number
      readonly chainStartedAtMs: number
    }
  } {
    const { sourceSessionId, origin, rawScheduledAt, scheduledAt, nowMs } = input
    let parent: LarkReminderItem | undefined
    if (sourceSessionId) {
      const activeId = this.activeReminderSessions.get(sourceSessionId)?.reminderId
      parent = activeId
        ? this.host.store.getReminder(activeId)
        : this.host.store.listReminders('all').find((r) => r.lastSessionId === sourceSessionId)
    }

    let chainMeta:
      | {
          readonly rootReminderId: string
          readonly parentReminderId: string
          readonly chainDepth: number
          readonly chainStartedAtMs: number
        }
      | undefined

    if (parent) {
      const nextDepth = (parent.chainDepth ?? 0) + 1
      const rootReminderId = parent.rootReminderId ?? parent.id
      // Anchor chain window at first trigger time (not early creation time) so reminders
      // scheduled days/weeks ahead (e.g. "next week") can still be deferred once they fire.
      const parentScheduledMs = Date.parse(parent.scheduledAt)
      const chainStartedAtMs =
        parent.chainStartedAtMs ??
        (Number.isFinite(parentScheduledMs)
          ? Math.max(parent.createdAtMs, parentScheduledMs)
          : parent.createdAtMs)

      if (nextDepth > MAX_REMINDER_CHAIN_DEPTH) {
        throw new Error(
          `已达到单次提醒链式续查上限（最多 ${MAX_REMINDER_CHAIN_DEPTH} 次续查），禁止继续自动轮询；若事项仍未闭环请直接提醒负责人处理，或改用周期性任务（workmate schedule）`,
        )
      }

      const maxWindowMs = MAX_REMINDER_CHAIN_WINDOW_MS
      const rawScheduledMs = Date.parse(rawScheduledAt)
      const scheduledMs = Date.parse(scheduledAt)
      if (rawScheduledMs - chainStartedAtMs > maxWindowMs) {
        const days = Math.round(maxWindowMs / (24 * 3_600_000))
        throw new Error(
          `该提醒链已超过最长自动续查窗口（${days} 天），禁止继续自动续查；请直接向负责人同步现状并由人工决定后续动作`,
        )
      }

      const backoffSchedule = MIN_CHAINED_REMINDER_BACKOFF_SECONDS
      const minBackoffSec =
        backoffSchedule[Math.min(nextDepth - 1, backoffSchedule.length - 1)] ?? 600
      if (scheduledMs - nowMs < minBackoffSec * 1000 - 5_000) {
        const minMins = Math.round(minBackoffSec / 60)
        throw new Error(
          `第 ${nextDepth} 次链式续查间隔不得短于 ${minMins} 分钟（指数退避保护），请拉大复查间隔或直接向负责人汇报`,
        )
      }

      chainMeta = {
        rootReminderId,
        parentReminderId: parent.id,
        chainDepth: nextDepth,
        chainStartedAtMs,
      }
    }

    if (origin.chatType === 'group' && origin.chatId && origin.replyToMessageId) {
      const duplicate = this.host.store
        .listReminders('active')
        .find(
          (r) =>
            (r.status === 'scheduled' || r.status === 'pending_confirm') &&
            r.id !== parent?.id &&
            r.origin.botId === origin.botId &&
            r.origin.chatId === origin.chatId &&
            r.origin.replyToMessageId === origin.replyToMessageId,
        )
      if (duplicate) {
        throw new Error(
          `当前话题已存在待触发提醒 ${duplicate.id}「${duplicate.title}」（${formatFriendlyLocalTime(duplicate.scheduledAt)}），请使用 workmate reminder update ${duplicate.id} 更新或先取消原提醒，禁止重复创建`,
        )
      }
    }

    return {
      ...(parent ? { parent } : {}),
      ...(chainMeta ? { chainMeta } : {}),
    }
  }

  private resolveCreatorIdentityFromTurn(
    botId: string,
    input: CreateReminderInput,
    executingTurn:
      | NonNullable<ReturnType<NonNullable<ReminderServiceHost['getExecutingTurnContext']>>>
      | undefined,
  ): {
    readonly createdByUnionId?: string
    readonly createdByOpenId?: string
    readonly createdByName?: string
  } {
    const explicitUnion = input.createdByUnionId?.trim() || undefined
    const explicitOpen = input.createdByOpenId?.trim() || undefined
    const explicitName = input.createdByName?.trim() || undefined
    if (explicitUnion || explicitOpen) {
      const canonical = this.host.resolveCanonicalMemberId?.({
        botId,
        ...(explicitUnion ? { unionId: explicitUnion } : {}),
        ...(explicitOpen ? { openId: explicitOpen } : {}),
        ...(explicitName ? { displayName: explicitName } : {}),
      })
      return {
        ...(canonical?.unionId || explicitUnion
          ? { createdByUnionId: canonical?.unionId ?? explicitUnion }
          : {}),
        ...(explicitOpen ? { createdByOpenId: explicitOpen } : {}),
        ...(canonical?.displayName || explicitName
          ? { createdByName: canonical?.displayName ?? explicitName }
          : {}),
      }
    }

    if (!executingTurn) return {}
    const classified = classifyExecutingTurnActor(executingTurn)
    if (classified.kind !== 'human') return {}
    const sourceUnionId = classified.unionId
    const sourceOpenId = classified.openId
    const sourceName = classified.displayName

    if (!sourceUnionId && !sourceOpenId) return {}

    const canonical = this.host.resolveCanonicalMemberId?.({
      botId: executingTurn.botId || botId,
      ...(sourceUnionId ? { unionId: sourceUnionId } : {}),
      ...(sourceOpenId ? { openId: sourceOpenId } : {}),
      ...(sourceName ? { displayName: sourceName } : {}),
    })
    return {
      ...(canonical?.unionId || sourceUnionId
        ? { createdByUnionId: canonical?.unionId ?? sourceUnionId }
        : {}),
      ...(sourceOpenId ? { createdByOpenId: sourceOpenId } : {}),
      ...(canonical?.displayName || sourceName
        ? { createdByName: canonical?.displayName ?? sourceName }
        : {}),
    }
  }

  private async resolveOrigin(input: CreateReminderInput): Promise<LarkReminderOrigin> {
    const sid = input.sessionId?.trim() || undefined
    let sessionOrigin: LarkOriginRecord | undefined
    const executingTurn = sid ? this.host.getExecutingTurnContext?.(sid) : undefined

    if (sid) {
      const binding = this.host.store.listBindings().find((b) => b.sessionId === sid)
      if (executingTurn) {
        const bot = this.host.store.getBot(executingTurn.botId)
        const isP2p = executingTurn.chatType === 'p2p'
        sessionOrigin = {
          botId: executingTurn.botId,
          botName: bot?.name ?? binding?.botName ?? executingTurn.botId,
          larkAppId: bot?.larkAppId ?? executingTurn.larkAppId,
          chatType: isP2p ? 'p2p' : 'group',
          chatId: executingTurn.chatId,
          ...(executingTurn.chatName
            ? { chatName: executingTurn.chatName }
            : binding?.chatName
              ? { chatName: binding.chatName }
              : {}),
          ...(executingTurn.replyToMessageId
            ? { replyToMessageId: executingTurn.replyToMessageId }
            : {}),
          ...(binding?.userOpenId
            ? { userOpenId: binding.userOpenId }
            : isP2p && executingTurn.senderOpenId
              ? { userOpenId: executingTurn.senderOpenId }
              : {}),
          ...(binding?.userName
            ? { userName: binding.userName }
            : isP2p && executingTurn.senderName
              ? { userName: executingTurn.senderName }
              : {}),
          workspaceName: binding?.workspaceName ?? '',
          routeKey: executingTurn.routeKey,
          trigger: binding?.trigger ?? 'mention',
        }
      } else if (binding) {
        const isP2p = binding.chatType === 'p2p' || binding.trigger === 'p2p'
        const threadReply = extractThreadReplyId(binding.routeKey, binding.aliasRouteKeys)
        sessionOrigin = {
          botId: binding.botId,
          botName: binding.botName ?? binding.botId,
          larkAppId: binding.larkAppId,
          chatType: isP2p ? 'p2p' : 'group',
          chatId: binding.chatId,
          ...(binding.chatName ? { chatName: binding.chatName } : {}),
          ...(threadReply ? { replyToMessageId: threadReply } : {}),
          ...(binding.userOpenId ? { userOpenId: binding.userOpenId } : {}),
          ...(binding.userName ? { userName: binding.userName } : {}),
          workspaceName: binding.workspaceName,
          routeKey: binding.routeKey,
          trigger: binding.trigger,
        }
      } else {
        sessionOrigin = await this.readPersistedOrigin(sid)
      }
    }

    const dreamingBotId = sid ? this.dreamingTrackersBySession.get(sid)?.botId : undefined
    if (dreamingBotId && input.botId?.trim() && input.botId.trim() !== dreamingBotId) {
      throw new Error(
        `当前 Dreaming 会话归属智能体 "${dreamingBotId}"，禁止跨智能体创建归属 "${input.botId.trim()}" 的提醒事项`,
      )
    }

    if (sid && !sessionOrigin && !dreamingBotId && !input.botId?.trim()) {
      throw new Error(
        `无法解析会话 "${sid}" 对应的飞书来源上下文，已拒绝回退到默认智能体以防止串路；请显式指定 --bot 与 --chat/--user`,
      )
    }

    const botId =
      input.botId?.trim() ||
      dreamingBotId ||
      sessionOrigin?.botId ||
      this.host.store.listBots().find((b) => b.enabled)?.id ||
      this.host.store.listBots()[0]?.id
    if (!botId) throw new Error('未找到可用智能体（请指定 botId）')
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`未找到智能体 "${botId}"`)

    const explicitUser = input.userOpenId?.trim()
    const explicitChat =
      input.chatId?.trim() && input.chatId.trim() !== 'dream:internal'
        ? input.chatId.trim()
        : undefined

    if (
      explicitUser ||
      (!explicitChat && sessionOrigin?.chatType === 'p2p' && sessionOrigin.userOpenId)
    ) {
      const userOpenId = explicitUser || sessionOrigin!.userOpenId!
      const sameP2pSession =
        sessionOrigin?.chatType === 'p2p' && sessionOrigin.userOpenId === userOpenId
      const p2pBinding =
        typeof this.host.store.listBindings === 'function'
          ? this.host.store
              .listBindings()
              .find(
                (b) =>
                  b.botId === bot.id &&
                  (b.chatType === 'p2p' || b.trigger === 'p2p') &&
                  b.userOpenId === userOpenId &&
                  b.chatId &&
                  b.chatId !== 'dream:internal',
              )
          : undefined
      const p2pChatId =
        explicitChat ||
        (sameP2pSession && sessionOrigin?.chatId && sessionOrigin.chatId !== 'dream:internal'
          ? sessionOrigin.chatId
          : undefined) ||
        p2pBinding?.chatId
      const userName =
        input.userName?.trim() ||
        (sameP2pSession ? sessionOrigin?.userName : undefined) ||
        p2pBinding?.userName ||
        this.host.store.resolveSenderName?.(bot.id, userOpenId) ||
        (await this.host.resolveMemberName?.(bot.id, p2pChatId ?? '', userOpenId).catch(() => undefined))
      const creator = this.resolveCreatorIdentityFromTurn(bot.id, input, executingTurn)
      const p2pFallback =
        !creator.createdByUnionId && !creator.createdByOpenId
          ? this.host.resolveCanonicalMemberId?.({
              botId: bot.id,
              openId: userOpenId,
              ...(userName ? { displayName: userName } : {}),
            })
          : undefined
      const createdByUnionId = creator.createdByUnionId ?? p2pFallback?.unionId
      const createdByOpenId = creator.createdByOpenId ?? userOpenId
      const createdByName = creator.createdByName ?? p2pFallback?.displayName ?? userName
      return {
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        chatType: 'p2p',
        ...(p2pChatId ? { chatId: p2pChatId } : {}),
        deliveryMode: 'p2p',
        userOpenId,
        ...(userName ? { userName } : {}),
        ...(sid ? { sourceSessionId: sid } : {}),
        ...(createdByUnionId ? { createdByUnionId } : {}),
        ...(createdByOpenId ? { createdByOpenId } : {}),
        ...(createdByName ? { createdByName } : {}),
      }
    }

    const chatId =
      explicitChat ||
      (sessionOrigin?.chatId && sessionOrigin.chatId !== 'dream:internal'
        ? sessionOrigin.chatId
        : undefined)
    if (!chatId) {
      throw new Error('请指定目标群聊（--chat oc_xxx）或私聊成员（--user ou_xxx），或在飞书会话内创建')
    }
    const replyToMessageId =
      input.replyToMessageId?.trim() ||
      (!explicitChat ? sessionOrigin?.replyToMessageId : undefined)
    const deliveryMode: 'thread' | 'chat' =
      input.deliveryMode === 'chat'
        ? 'chat'
        : input.deliveryMode === 'thread' || replyToMessageId
          ? 'thread'
          : 'chat'
    const chatName =
      this.host.store.resolveChatName(bot.id, chatId) || sessionOrigin?.chatName || chatId
    const creator = this.resolveCreatorIdentityFromTurn(bot.id, input, executingTurn)

    return {
      botId: bot.id,
      botName: bot.name,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId,
      chatName,
      ...(replyToMessageId ? { replyToMessageId } : {}),
      deliveryMode,
      ...(sid ? { sourceSessionId: sid } : {}),
      ...(creator.createdByUnionId ? { createdByUnionId: creator.createdByUnionId } : {}),
      ...(creator.createdByOpenId ? { createdByOpenId: creator.createdByOpenId } : {}),
      ...(creator.createdByName ? { createdByName: creator.createdByName } : {}),
    }
  }

  private async readPersistedOrigin(sessionId: string): Promise<LarkOriginRecord | undefined> {
    const extractOrigin = (ev: unknown): LarkOriginRecord | undefined => {
      const rec = pluginRecordOf(ev as never) as
        | { type?: string; data?: unknown; payload?: unknown }
        | undefined
      if (rec && isOriginPluginRecordType(rec.type)) {
        const value = rec.data ?? rec.payload
        if (value && typeof value === 'object') return value as LarkOriginRecord
      }
      return undefined
    }

    const live = (
      this.host.ctx.sessions as unknown as { get?: (id: SessionId) => Session | undefined }
    )?.get?.(brandString<SessionId>(sessionId))
    if (live && typeof live.snapshotEvents === 'function') {
      for (const ev of live.snapshotEvents()) {
        const origin = extractOrigin(ev)
        if (origin) return origin
      }
    }
    const persistence = this.host.ctx.get('sessionPersistence') as SessionPersistence | undefined
    if (!persistence) return undefined
    try {
      const handle = await persistence.open(brandString<SessionId>(sessionId), 'read')
      try {
        const res = await handle.read(0, 30)
        for (const ev of res.events) {
          const origin = extractOrigin(ev)
          if (origin) return origin
        }
      } finally {
        await handle.close().catch(() => {})
      }
    } catch {
      // Ignore unreadable session.
    }
    return undefined
  }

  private async findSessionIdForReminder(reminderId: string): Promise<string | undefined> {
    const targetRoute = `reminder:${reminderId}`
    const candidateIds = this.host.workspaces.listWorkspaceSessionIds?.() ?? []
    for (const sid of candidateIds) {
      const origin = await this.readPersistedOrigin(sid)
      if (origin?.routeKey === targetRoute) return sid
    }
    return undefined
  }

  private rearmNextDueTimer(nowMs = Date.now()): void {
    if (this.nextDueTimer) {
      clearTimeout(this.nextDueTimer)
      this.nextDueTimer = null
    }
    if (this.disposed) return
    const scheduled = this.host.store
      .listReminders('active')
      .filter((r) => r.status === 'scheduled')
    if (scheduled.length === 0) return
    const earliestMs = Math.min(...scheduled.map((r) => Date.parse(r.scheduledAt)))
    if (!Number.isFinite(earliestMs)) return
    const delay = Math.min(Math.max(50, earliestMs - nowMs), 60 * 60_000)
    this.nextDueTimer = setTimeout(() => {
      this.runTickSafely()
    }, delay)
    this.nextDueTimer.unref?.()
  }
}
