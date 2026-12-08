import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import {
  appendPluginRecord,
  pluginRecordOf,
  type Session,
  type SessionEvent,
  type SessionId,
} from '@deepseek-ai/dsh-session'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import {
  buildRouteKey,
  composeRoleReminder,
  composeScheduleContextReminder,
  composeSystemReminder,
  describeWorkdayReason,
  expandWorkingDir,
  inspectWorkday,
  isNonWorkday,
  isSilentReplySentinel,
  normalizeReplyText,
  resolveEffectiveAgentRuntime,
  resolveEffectiveWorkingDir,
  type ScheduleTargetContextItem,
} from '@workmate/channel-lark'
import { assertExistingWorkingDirectory } from './fs-browser.js'
import { BackgroundTaskScope } from './lifecycle/background-task-scope.js'
import type { MemoryService } from './memory-service.js'
import { EXTERNAL_LAUNCH_RECORD_TYPE } from './runtime-catalog.js'
import type { LarkBridgeStore } from './store.js'
import { TurnFinalReplyTracker } from './turn-runner.js'
import {
  isOriginPluginRecordType,
  LARK_ORIGIN_RECORD_TYPE,
  type LarkOriginRecord,
  type LarkScheduleBinding,
  type LarkScheduleDeliveryMode,
  type LarkScheduleDeliveryRecord,
  type LarkScheduleHistoryPage,
  type LarkScheduleNotifyOn,
  type LarkScheduleOriginHint,
  type LarkScheduleTarget,
  type LarkScheduleView,
} from './types.js'
import type { WorkspaceGrouping } from './workspace-grouping.js'

/** Minimal structural contract of `@deepseek-ai/dsh-schedule`'s `ctx.schedule`. */
export interface ScheduleEntryLike {
  readonly id: string
  readonly kind: string
  readonly title: string
  readonly prompt: string
  readonly status: 'active' | 'paused' | 'ended'
  readonly scheduledAt: string
  readonly afterSeconds?: number
  readonly everySeconds?: number
  readonly time?: string
  readonly timeZone?: string
  readonly weekdays?: readonly number[]
  readonly expression?: string
  readonly rrule?: string
  readonly updatedAt?: string
  readonly deliveryFloorEndsAt?: string
  readonly executionActive?: boolean
  readonly target:
    | { readonly kind: 'session'; readonly sessionId: string }
    | { readonly kind: 'new_once'; readonly sessionId: string; readonly create?: { readonly cwd?: string; readonly agentPreset?: string } }
    | { readonly kind: 'new'; readonly create?: { readonly cwd?: string; readonly agentPreset?: string } }
  readonly involvedSessionIds: readonly string[]
  readonly lastDelivery?: {
    readonly scheduledAt: string
    readonly deliveredAt: string
    readonly messageId: string
    readonly targetSessionId: string
  }
}

export interface ScheduleCreateInputLike {
  readonly title: string
  readonly prompt: string
  readonly timing:
    | { readonly kind: 'cron'; readonly cron: { readonly expression: string; readonly time_zone: string } }
    | { readonly kind: 'weekly'; readonly weekly: { readonly time: string; readonly time_zone: string; readonly weekdays: readonly number[] } }
    | { readonly kind: 'daily'; readonly daily: { readonly time: string; readonly time_zone: string } }
    | { readonly kind: 'every'; readonly every_seconds: number }
    | { readonly kind: 'after'; readonly after_seconds: number }
    | { readonly kind: 'at'; readonly at: string | { readonly date: string; readonly time: string; readonly time_zone: string } }
    | { readonly kind: 'rrule'; readonly rrule: string }
  readonly target?:
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'new' | 'new_once'
        readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
      }
}

export interface ScheduleUpdatePatchLike {
  readonly title?: string
  readonly prompt?: string
  readonly timing?: ScheduleCreateInputLike['timing']
  readonly target?:
    | { readonly kind: 'session'; readonly sessionId: string }
    | {
        readonly kind: 'new' | 'new_once'
        readonly create?: { readonly cwd?: string; readonly agentPreset?: string }
      }
  readonly active?: boolean
}

export type ScheduleEditRequestLike =
  | {
      readonly id: string
      readonly action: 'update'
      readonly patch: ScheduleUpdatePatchLike
      readonly expectedUpdatedAt?: string | null
    }
  | {
      readonly id: string
      readonly action: 'delete'
      readonly expectedUpdatedAt?: string | null
    }

export type ScheduleEditResultLike =
  | ScheduleEntryLike
  | { readonly id: string; readonly deleted: true }
  | { readonly id?: string; readonly code: string }

export interface HostScheduleService {
  catalog(): Promise<readonly ScheduleEntryLike[]>
  create?(request: ScheduleCreateInputLike): Promise<ScheduleEntryLike>
  edit?(request: ScheduleEditRequestLike): Promise<ScheduleEditResultLike>
  view(request: { readonly id: string }): Promise<ScheduleEntryLike | { readonly code: string }>
  history?(request: {
    readonly id: string
    readonly limit: number
    readonly before?: string
  }): Promise<
    | {
        readonly id?: string
        readonly records: readonly (LarkScheduleDeliveryRecord | { readonly messageId: string; readonly targetSessionId: string; readonly scheduledAt?: string; readonly deliveredAt?: string; readonly prompt?: string })[]
        readonly earlierRecordsUnavailable?: boolean
        readonly earlierRecordsPruned?: boolean
        readonly retention?: { readonly days: number; readonly records: number }
        readonly nextBefore?: string
      }
    | { readonly code: string }
  >
  deleteInactive?(): Promise<{ readonly deleted: number }>
  run(request: { readonly id: string }): Promise<ScheduleEntryLike | { readonly code: string }>
}

export interface ScheduleDeliveryHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly workspaces: WorkspaceGrouping
  readonly memory?: MemoryService
  getBotOpenId?(botId: string): string | undefined
  getCachedUserName?(botId: string, openId: string): string | undefined
  sendScheduleMessage(input: {
    readonly botId: string
    readonly chatId: string
    readonly deliveryMode: LarkScheduleDeliveryMode
    readonly replyToMessageId?: string
    readonly scheduleTitle: string
    readonly markdown: string
    readonly isError: boolean
    readonly isIntermediate?: boolean
    readonly sessionId: string
  }): Promise<void>
}

export interface ActiveScheduleSessionContext {
  readonly scheduleId: string
  readonly title: string
  readonly deliveryMode: LarkScheduleDeliveryMode
  readonly notifyOn: LarkScheduleNotifyOn
  readonly sendIntermediateMessages?: boolean
  readonly targets: readonly LarkScheduleTarget[]
}

interface ActiveScheduleTurn {
  readonly sessionId: string
  readonly turn: number
  readonly messageId: string
  readonly replyTracker: TurnFinalReplyTracker
  readonly startedMs: number
  sentMidTurnCount: number
  fallbackStandaloneText?: string
}

const WEEKDAY_NAMES = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日']
const RRULE_WEEKDAY_MAP: Record<string, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
}

function formatClockShort(hhmmss?: string): string {
  return hhmmss ? hhmmss.slice(0, 5) : ''
}

function formatRRuleSummary(rrule?: string): string {
  if (!rrule) return '自定义日历规则'
  const startMatch = /^DTSTART(?:;TZID=([^:]+))?:(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?/m.exec(rrule)
  const rruleLine = rrule
    .split(/\r?\n/)
    .find((line) => line.startsWith('RRULE:'))
    ?.slice('RRULE:'.length)
  if (!rruleLine) return '自定义日历规则'
  const fields = new Map<string, string>()
  for (const part of rruleLine.split(';')) {
    const idx = part.indexOf('=')
    if (idx > 0) fields.set(part.slice(0, idx).toUpperCase(), part.slice(idx + 1))
  }
  const freq = fields.get('FREQ')?.toUpperCase()
  const interval = Math.max(1, Number.parseInt(fields.get('INTERVAL') ?? '1', 10) || 1)
  const count = fields.get('COUNT')
  if (count === '1') return '单次定时'
  const hour = (fields.get('BYHOUR') ?? startMatch?.[5] ?? '00').padStart(2, '0')
  const minute = (fields.get('BYMINUTE') ?? startMatch?.[6] ?? '00').padStart(2, '0')
  const clock = `${hour}:${minute}`
  switch (freq) {
    case 'MINUTELY':
      return interval === 1 ? '每分钟' : `每 ${interval} 分钟`
    case 'HOURLY':
      return interval === 1 ? '每小时' : `每 ${interval} 小时`
    case 'DAILY':
      return interval === 1 ? `每天 ${clock}` : `每 ${interval} 天 ${clock}`
    case 'WEEKLY': {
      const wd = (fields.get('BYDAY') ?? '')
        .split(',')
        .map((code) => RRULE_WEEKDAY_MAP[code.trim().toUpperCase()])
        .filter((n): n is number => typeof n === 'number')
        .sort((a, b) => a - b)
      if (interval === 1 && wd.length === 5 && wd[0] === 1 && wd[4] === 5) {
        return `每周一至周五 ${clock}`
      }
      const prefix = interval === 1 ? '每' : `每 ${interval} 周`
      const days = wd.length > 0 ? wd.map((d) => WEEKDAY_NAMES[d] ?? String(d)).join('、') : ''
      return days ? `${prefix}${days} ${clock}` : `${prefix}周 ${clock}`
    }
    case 'MONTHLY': {
      const rawDay = fields.get('BYMONTHDAY')?.split(',')[0]
      const day = Number.parseInt(rawDay ?? startMatch?.[4] ?? '1', 10) || 1
      const prefix = interval === 1 ? '每月' : `每 ${interval} 月`
      return `${prefix} ${day} 日 ${clock}`
    }
    default:
      return '自定义日历规则'
  }
}

export function formatScheduleRuleSummary(entry: ScheduleEntryLike): string {
  switch (entry.kind) {
    case 'daily':
      return `每天 ${formatClockShort(entry.time)}`
    case 'weekly': {
      const wd = entry.weekdays ?? []
      if (wd.length === 5 && wd[0] === 1 && wd[4] === 5) {
        return `每周一至周五 ${formatClockShort(entry.time)}`
      }
      const days = wd.map((d) => WEEKDAY_NAMES[d] ?? String(d)).join('、')
      return `每${days} ${formatClockShort(entry.time)}`
    }
    case 'every': {
      const sec = entry.everySeconds ?? 0
      if (sec % 3600 === 0 && sec >= 3600) return `每 ${sec / 3600} 小时`
      if (sec % 60 === 0 && sec >= 60) return `每 ${sec / 60} 分钟`
      return `每 ${sec} 秒`
    }
    case 'cron':
      return `Cron ${entry.expression ?? ''}`.trim()
    case 'rrule':
      return formatRRuleSummary(entry.rrule)
    case 'after':
    case 'at':
      return '单次定时'
    default:
      return entry.kind
  }
}

function extractReplyToMessageId(
  routeKey: string,
  aliasRouteKeys?: readonly string[],
): string | undefined {
  if (aliasRouteKeys) {
    for (let i = aliasRouteKeys.length - 1; i >= 0; i -= 1) {
      const candidate = extractReplyToMessageId(aliasRouteKeys[i]!)
      if (candidate) return candidate
    }
  }
  const idx = routeKey.indexOf(':')
  if (idx < 0) return undefined
  const secondIdx = routeKey.indexOf(':', idx + 1)
  if (secondIdx < 0) return undefined
  const scope = routeKey.slice(secondIdx + 1)
  return scope.startsWith('om_') ? scope : undefined
}

function extractScheduleIdsFromFraming(text: string): string[] {
  if (!text || text.startsWith('[SCHEDULE CHANGE]')) return []
  const ids: string[] = []
  const singleMatch = /schedule_id_json:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (singleMatch?.[1]) {
    try {
      const parsed = JSON.parse(singleMatch[1])
      if (typeof parsed === 'string' && parsed) ids.push(parsed)
    } catch {
      // Ignore malformed id.
    }
  }
  const batchMatch = /reminders_json:\s*(\[[\s\S]*\])\s*$/.exec(text)
  if (batchMatch?.[1]) {
    try {
      const arr = JSON.parse(batchMatch[1]) as Array<{ schedule_id?: unknown }>
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item?.schedule_id === 'string' && item.schedule_id && !ids.includes(item.schedule_id)) {
            ids.push(item.schedule_id)
          }
        }
      }
    } catch {
      // Ignore malformed batch payload.
    }
  }
  return ids
}

function extractSchedulePromptTextsFromFraming(text: string): string[] {
  if (!text || text.startsWith('[SCHEDULE CHANGE]')) return []
  const prompts: string[] = []
  const singleMatch = /reminder_prompt_json:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (singleMatch?.[1]) {
    try {
      const parsed = JSON.parse(singleMatch[1])
      if (typeof parsed === 'string' && parsed.trim()) prompts.push(parsed.trim())
    } catch {
      // Ignore malformed prompt.
    }
  }
  const batchMatch = /reminders_json:\s*(\[[\s\S]*\])\s*$/.exec(text)
  if (batchMatch?.[1]) {
    try {
      const arr = JSON.parse(batchMatch[1]) as Array<{ reminder_prompt?: unknown }>
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item?.reminder_prompt === 'string' && item.reminder_prompt.trim()) {
            prompts.push(item.reminder_prompt.trim())
          }
        }
      }
    } catch {
      // Ignore malformed batch payload.
    }
  }
  return prompts
}

const MAX_IDENTITY_INJECTED_SESSIONS = 2000
const MAX_ACTIVE_SESSION_CONTEXTS = 500
const MAX_ORIGIN_CACHE_ENTRIES = 1000

function setBoundedMapEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key)
  }
  map.set(key, value)
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

/**
 * Bridges DSH's `schedule` service to Lark notification groups:
 * 1. Injects two-level `<system_reminder>` (`<role>`, `<memory>` on fresh single-bot sessions,
 *    plus `<schedule ...>...</schedule>` with target bot, chat, and delivery rules) into every
 *    scheduled turn.
 * 2. Automatically pushes scheduled turn output as a Lark card to bound groups.
 */
export class ScheduleNotifier {
  private readonly activeTurns = new Map<string, ActiveScheduleTurn>()
  private readonly currentTurnBySession = new Map<string, number>()
  private readonly activeSessionContexts = new Map<string, ActiveScheduleSessionContext>()
  private readonly sessionScheduleIds = new Map<string, string>()
  private readonly catalogById = new Map<string, ScheduleEntryLike>()
  private readonly inferredOriginById = new Map<string, LarkScheduleOriginHint>()
  private refreshContextEpoch = 0
  private readonly originCache = new Map<string, LarkOriginRecord | null>()
  private readonly identityInjectedSessions = new Set<string>()
  private readonly instrumentedAgents = new WeakSet<object>()
  private readonly instrumentRestorers: Array<() => void> = []
  private readonly disposers: Array<() => void> = []
  private readonly scope: BackgroundTaskScope

  constructor(private readonly host: ScheduleDeliveryHost) {
    this.scope = new BackgroundTaskScope({
      store: host.store,
      onError: (taskLabel, err) => {
        this.host.ctx.logger.warn(
          `[workmate] ${taskLabel} warning: ${err instanceof Error ? err.message : String(err)}`,
        )
      },
    })
  }

  private isStopped(): boolean {
    return this.scope.isShuttingDown()
  }

  private runBackground(label: string, task: () => Promise<void>): void {
    this.scope.runDetached(label, task)
  }

  start(): void {
    this.scope.reset()
    const offEvent = this.host.ctx.on(
      'session/event',
      (session: Session, event: SessionEvent) => {
        this.onSessionEvent(session, event)
      },
      { global: true },
    )
    const offChanged = this.host.ctx.on(
      'schedule/changed' as never,
      (() => {
        this.runBackground('schedule context cache refresh', () => this.refreshScheduleContextCache())
        this.runBackground('schedule binding prune', () => this.pruneDeletedBindings())
      }) as never,
      { global: true },
    )
    const offResolve = this.host.ctx.on(
      'schedule/resolve-agent' as never,
      (async (sessionId: string, next: () => Promise<Agent>) => {
        const agent = await next()
        if (agent && !this.isStopped()) {
          await this.prepareAgentForScheduleDelivery(sessionId, agent)
        }
        return agent
      }) as never,
      { global: true },
    )
    this.disposers.push(offEvent, offChanged, offResolve)

    this.runBackground('schedule context cache refresh', () => this.refreshScheduleContextCache())
  }

  stop(): void {
    this.scope.prepareShutdown()
    this.refreshContextEpoch += 1
    while (this.disposers.length > 0) {
      this.disposers.pop()?.()
    }
    // Unwrap patched `agent.followup` hooks on surviving host agents so hot-reloaded
    // agents never invoke stale closures backed by this instance's closed SQLite store.
    while (this.instrumentRestorers.length > 0) {
      try {
        this.instrumentRestorers.pop()?.()
      } catch {
        // Ignore restore errors on already-disposed agents.
      }
    }
    this.activeTurns.clear()
    this.currentTurnBySession.clear()
    this.activeSessionContexts.clear()
    this.sessionScheduleIds.clear()
    this.originCache.clear()
    this.identityInjectedSessions.clear()
  }

  service(): HostScheduleService | undefined {
    return this.host.ctx.get('schedule' as never) as HostScheduleService | undefined
  }

  getActiveSessionContext(sessionId: string): ActiveScheduleSessionContext | undefined {
    return this.activeSessionContexts.get(sessionId)
  }

  /**
   * Resolves automation identity attribution for an executing scheduled session
   * so tool shims run under the explicit `runAsUnionId`, creator's `createdByUnionId`,
   * P2P owner, or target bot admin identity.
   */
  getScheduleIdentityContext(sessionId: string):
    | {
        readonly kind: 'schedule'
        readonly scheduleId?: string
        readonly botId?: string
        readonly chatId?: string
        readonly runAsUnionId?: string
        readonly creatorUnionId?: string
        readonly creatorOpenId?: string
        readonly creatorName?: string
        readonly label?: string
      }
    | undefined {
    const sid = sessionId.trim()
    if (!sid) return undefined

    let scheduleId = this.sessionScheduleIds.get(sid) ?? this.activeSessionContexts.get(sid)?.scheduleId
    if (!scheduleId) {
      for (const entry of this.catalogById.values()) {
        if (
          entry.lastDelivery?.targetSessionId === sid ||
          entry.involvedSessionIds.includes(sid)
        ) {
          scheduleId = entry.id
          break
        }
      }
    }

    if (!scheduleId) {
      const managed = this.host.store.getManagedSession?.(sid)
      if (managed?.trigger === 'schedule') {
        return {
          kind: 'schedule',
          ...(managed.botId ? { botId: managed.botId } : {}),
          ...(managed.chatId ? { chatId: managed.chatId } : {}),
        }
      }
      return undefined
    }

    const entry = this.catalogById.get(scheduleId)
    const explicit = this.host.store.getScheduleBinding(scheduleId)
    const inferred = this.inferredOriginById.get(scheduleId)
    const primaryTarget =
      explicit?.targets[0] ??
      (inferred
        ? {
            botId: inferred.botId,
            chatId: inferred.chatId,
            ...(inferred.chatType ? { chatType: inferred.chatType } : {}),
            ...(inferred.userOpenId ? { userOpenId: inferred.userOpenId } : {}),
            ...(inferred.userName ? { userName: inferred.userName } : {}),
          }
        : undefined)
    const managedFallback = !primaryTarget ? this.host.store.getManagedSession?.(sid) : undefined
    const botId = primaryTarget?.botId ?? managedFallback?.botId
    const chatId = primaryTarget?.chatId ?? managedFallback?.chatId
    const p2pCreatorOpenId =
      primaryTarget?.chatType === 'p2p' ? primaryTarget.userOpenId?.trim() || undefined : undefined
    const p2pCreatorName =
      primaryTarget?.chatType === 'p2p' ? primaryTarget.userName?.trim() || undefined : undefined

    return {
      kind: 'schedule',
      scheduleId,
      ...(botId ? { botId } : {}),
      ...(chatId ? { chatId } : {}),
      ...(explicit?.runAsUnionId ? { runAsUnionId: explicit.runAsUnionId } : {}),
      ...(explicit?.createdByUnionId ? { creatorUnionId: explicit.createdByUnionId } : {}),
      ...(p2pCreatorOpenId ? { creatorOpenId: p2pCreatorOpenId } : {}),
      ...(explicit?.createdByName || p2pCreatorName
        ? { creatorName: explicit?.createdByName ?? p2pCreatorName }
        : {}),
      ...(entry?.title ? { label: entry.title } : {}),
    }
  }

  async prepareAgentForScheduleDelivery(_sessionId: string, agent: Agent): Promise<void> {
    await this.refreshScheduleContextCache()
    this.instrumentAgent(agent)
  }

  instrumentAgent(agent: Pick<Agent, 'session' | 'followup'> & Partial<Pick<Agent, 'send'>>): void {
    const ref = agent as unknown as object
    if (this.instrumentedAgents.has(ref)) return
    this.instrumentedAgents.add(ref)

    const hadOwnFollowup = Object.prototype.hasOwnProperty.call(agent, 'followup')
    const rawFollowup = agent.followup
    const origFollowup = rawFollowup.bind(agent)
    const wrapped = ((message: UserMessage) => {
      const enriched = this.enrichScheduleUserMessage(agent.session.id, message, agent.session)
      return origFollowup(enriched)
    }) as Agent['followup']
    agent.followup = wrapped
    this.instrumentRestorers.push(() => {
      if (agent.followup !== wrapped) return
      if (hadOwnFollowup) {
        agent.followup = rawFollowup
      } else {
        delete (agent as { followup?: Agent['followup'] }).followup
      }
    })
  }

  enrichScheduleUserMessage(
    sessionId: string,
    message: UserMessage,
    session?: Session,
  ): UserMessage {
    const sourceKind = (message as { source?: { kind?: string } }).source?.kind
    if (sourceKind !== 'schedule') return message

    const rawText = message.content
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    if (
      !rawText ||
      rawText.startsWith('[SCHEDULE CHANGE]') ||
      rawText.includes('<schedule ') ||
      rawText.includes('source="lark_schedule"')
    ) {
      return message
    }

    const scheduleIds = extractScheduleIdsFromFraming(rawText)
    if (scheduleIds.length > 0) {
      setBoundedMapEntry(
        this.sessionScheduleIds,
        sessionId,
        scheduleIds[0]!,
        MAX_ACTIVE_SESSION_CONTEXTS,
      )
    }
    if (session && scheduleIds.length > 0) {
      this.maybeAttachLaunchProfileRecord(session, scheduleIds)
      this.maybeAttachScheduleOriginRecord(session, scheduleIds)
    }
    const identityBlocks = this.buildFirstTurnIdentityRemindersSync(
      sessionId,
      scheduleIds,
      rawText,
      session,
    )
    const reminderBlocks: string[] = []
    for (const scheduleId of scheduleIds) {
      const built = this.buildScheduleReminderSync(sessionId, scheduleId)
      if (built) reminderBlocks.push(built)
    }

    const systemBlock = composeSystemReminder([...identityBlocks, ...reminderBlocks])
    if (!systemBlock) return message
    const prefix = `${systemBlock}\n\n`
    let injected = false
    const nextContent = message.content.map((block) => {
      if (!injected && block.type === 'text') {
        injected = true
        return { ...block, text: `${prefix}${block.text}` }
      }
      return block
    })
    return { ...message, content: nextContent }
  }

  private buildFirstTurnIdentityRemindersSync(
    sessionId: string,
    scheduleIds: readonly string[],
    rawText: string,
    session?: Session,
  ): string[] {
    if (scheduleIds.length === 0 || this.identityInjectedSessions.has(sessionId)) return []
    if (session && typeof session.snapshotEvents === 'function') {
      if (session.snapshotEvents().some((ev) => ev.type === 'user/message')) return []
    }

    const allTargets: LarkScheduleTarget[] = []
    const queryParts: string[] = []
    let entryCwd: string | undefined

    for (const scheduleId of scheduleIds) {
      const entry = this.catalogById.get(scheduleId)
      if (entry?.target.kind === 'session') return []
      if (!entryCwd && entry?.target.create?.cwd) {
        entryCwd = entry.target.create.cwd
      }
      const explicit = this.host.store.getScheduleBinding(scheduleId)
      const inferred = this.inferredOriginById.get(scheduleId)
      const enabled = explicit ? explicit.enabled : Boolean(inferred)
      if (!enabled) continue

      const targets: readonly LarkScheduleTarget[] =
        explicit && explicit.targets.length > 0
          ? explicit.targets
          : inferred
            ? [{ botId: inferred.botId, chatId: inferred.chatId }]
            : []
      allTargets.push(...targets)
      if (entry?.title?.trim()) queryParts.push(entry.title.trim())
      if (entry?.prompt?.trim()) queryParts.push(entry.prompt.trim())
    }

    const distinctBotIds = new Set(allTargets.map((t) => t.botId))
    if (distinctBotIds.size !== 1) return []
    const botId = [...distinctBotIds][0]!
    const bot = this.host.store.getBot(botId)
    if (!bot) return []

    const distinctChatIds = new Set(allTargets.map((t) => t.chatId).filter(Boolean))
    const singleChatId = distinctChatIds.size === 1 ? [...distinctChatIds][0] : undefined
    const singleGroup = singleChatId ? this.host.store.getGroup(bot.id, singleChatId) : undefined

    const rawWorkingDir =
      session?.header?.cwd || entryCwd || resolveEffectiveWorkingDir(bot, singleGroup)
    const workingDir = rawWorkingDir ? expandWorkingDir(rawWorkingDir) || rawWorkingDir : undefined

    const roleReminder = composeRoleReminder(bot, singleGroup)
    if (queryParts.length === 0) {
      queryParts.push(...extractSchedulePromptTextsFromFraming(rawText))
    }
    const queryText = queryParts.join('\n').trim() || undefined
    const memoryReminder = this.host.memory?.composeFirstTurnReminder(
      {
        botId: bot.id,
        ...(singleChatId ? { chatId: singleChatId } : {}),
        ...(workingDir ? { workingDir } : {}),
      },
      {
        includeWhenEmpty: false,
        ...(queryText ? { queryText } : {}),
      },
    )

    this.identityInjectedSessions.add(sessionId)
    if (this.identityInjectedSessions.size > MAX_IDENTITY_INJECTED_SESSIONS) {
      const oldest = this.identityInjectedSessions.values().next().value
      if (oldest) this.identityInjectedSessions.delete(oldest)
    }

    return [roleReminder, memoryReminder].filter((s): s is string => Boolean(s))
  }

  private maybeAttachLaunchProfileRecord(session: Session, scheduleIds: readonly string[]): void {
    const sessionPreset = session.header?.agentPreset?.trim()
    if (!sessionPreset || typeof session.snapshotEvents !== 'function') return
    const events = session.snapshotEvents()
    for (const ev of events) {
      if (ev.type === 'user/message') return
      const rec = pluginRecordOf(ev as never) as { type?: string } | undefined
      if (rec?.type === EXTERNAL_LAUNCH_RECORD_TYPE) return
    }
    for (const scheduleId of scheduleIds) {
      const explicit = this.host.store.getScheduleBinding(scheduleId)
      const inferred = this.inferredOriginById.get(scheduleId)
      const primary =
        explicit?.targets[0] ??
        (inferred ? { botId: inferred.botId, chatId: inferred.chatId } : undefined)
      if (!primary) continue
      const bot = this.host.store.getBot(primary.botId)
      if (!bot) continue
      const group = this.host.store.getGroup(bot.id, primary.chatId)
      const effective = resolveEffectiveAgentRuntime(bot, group)
      if (effective.runtimeProfileId && effective.agentPreset === sessionPreset) {
        appendPluginRecord(session, EXTERNAL_LAUNCH_RECORD_TYPE, {
          runtimeId: sessionPreset,
          profileId: effective.runtimeProfileId,
        })
        return
      }
    }
  }

  /**
   * Attaches `LARK_ORIGIN_RECORD_TYPE` and registers `managed_sessions` before
   * Turn 1 executes so live observability captures Turn 1 token usage immediately
   * instead of dropping it until post-turn card delivery.
   */
  private maybeAttachScheduleOriginRecord(session: Session, scheduleIds: readonly string[]): void {
    for (const scheduleId of scheduleIds) {
      const entry = this.catalogById.get(scheduleId)
      if (entry?.target.kind === 'session') return
      const explicit = this.host.store.getScheduleBinding(scheduleId)
      const inferred = this.inferredOriginById.get(scheduleId)
      const enabled = explicit ? explicit.enabled : Boolean(inferred)
      if (!enabled) continue
      const primaryTarget: LarkScheduleTarget | undefined =
        explicit && explicit.targets.length > 0
          ? explicit.targets[0]
          : inferred
            ? { botId: inferred.botId, chatId: inferred.chatId }
            : undefined
      if (!primaryTarget) continue
      this.ensureScheduledSessionAttribution(session, primaryTarget, inferred)
      return
    }
  }

  private ensureScheduledSessionAttribution(
    session: Session,
    primaryTarget: LarkScheduleTarget,
    inferredOrigin?: LarkScheduleOriginHint,
    workspaceNameHint?: string,
  ): void {
    if (this.host.store.getBindingBySessionId?.(session.id)) return
    const bot = this.host.store.getBot(primaryTarget.botId)
    if (!bot) return

    const group = this.host.store.getGroup(bot.id, primaryTarget.chatId)
    const resolved = this.resolveTargetDisplay(primaryTarget)
    const isP2p = resolved.chatType === 'p2p'
    const chatName =
      resolved.chatName ||
      (inferredOrigin?.chatId === primaryTarget.chatId ? inferredOrigin.chatName : undefined)
    const routeKey = buildRouteKey(bot.larkAppId, primaryTarget.chatId, `schedule:${session.id}`)
    const existingOrigin =
      typeof session.snapshotEvents === 'function'
        ? this.scanEventsForOrigin(session.snapshotEvents())
        : undefined
    if (!existingOrigin && typeof session.append === 'function') {
      const sessionDir =
        expandWorkingDir(session.header?.cwd ?? '') || session.header?.cwd || ''
      const workspaceName =
        workspaceNameHint ??
        this.host.store.resolveGroupWorkspaceName?.(
          bot,
          group ??
            ({
              key: `${bot.id}:${primaryTarget.chatId}`,
              botId: bot.id,
              chatId: primaryTarget.chatId,
              chatName: chatName ?? '',
              enabled: true,
              workingDir: sessionDir,
              workspaceName: '',
            } as never),
          chatName,
        ) ??
        ''
      appendPluginRecord(session, LARK_ORIGIN_RECORD_TYPE, {
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        chatType: isP2p ? 'p2p' : 'group',
        chatId: primaryTarget.chatId,
        ...(chatName ? { chatName } : {}),
        ...(isP2p && resolved.userOpenId ? { userOpenId: resolved.userOpenId } : {}),
        ...(isP2p && resolved.userName ? { userName: resolved.userName } : {}),
        workspaceName,
        routeKey,
        trigger: 'schedule',
      })
    }

    if (!this.host.store.getManagedSession?.(session.id)) {
      const now = Date.now()
      const idleMinutes = group?.idleCloseMinutes ?? bot.idleCloseMinutes
      this.host.store.upsertManagedSession?.({
        sessionId: session.id,
        botId: bot.id,
        chatId: primaryTarget.chatId,
        routeKey,
        trigger: 'schedule',
        createdAtMs: now,
        lastActivityMs: now,
        ...(idleMinutes > 0 ? { idleCloseMs: idleMinutes * 60_000 } : {}),
      })
    }
  }

  async refreshScheduleContextCache(): Promise<void> {
    if (this.isStopped()) return
    const service = this.service()
    if (!service) return
    const epoch = ++this.refreshContextEpoch
    let entries: readonly ScheduleEntryLike[] = []
    try {
      entries = await service.catalog()
    } catch {
      return
    }
    if (this.refreshContextEpoch !== epoch || this.isStopped()) return

    const nextCatalog = new Map<string, ScheduleEntryLike>()
    const nextInferred = new Map<string, LarkScheduleOriginHint>()
    for (const entry of entries) {
      if (this.refreshContextEpoch !== epoch || this.isStopped()) return
      nextCatalog.set(entry.id, entry)
      const inferred = await this.resolveInferredOrigin(entry)
      if (this.refreshContextEpoch !== epoch || this.isStopped()) return
      if (inferred) nextInferred.set(entry.id, inferred)
    }

    this.catalogById.clear()
    for (const [id, entry] of nextCatalog) {
      this.catalogById.set(id, entry)
    }
    this.inferredOriginById.clear()
    for (const [id, inferred] of nextInferred) {
      this.inferredOriginById.set(id, inferred)
    }
  }

  private buildScheduleReminderSync(sessionId: string, scheduleId: string): string | undefined {
    const entry = this.catalogById.get(scheduleId)
    const explicit = this.host.store.getScheduleBinding(scheduleId)
    const inferred = this.inferredOriginById.get(scheduleId)
    const title = entry?.title ?? scheduleId
    const deliveryMode: LarkScheduleDeliveryMode =
      explicit?.deliveryMode ??
      (entry?.kind === 'after' || entry?.kind === 'at' ? 'thread' : 'chat')
    const notifyOn: LarkScheduleNotifyOn = explicit?.notifyOn ?? 'non_empty'
    const enabled = explicit ? explicit.enabled : Boolean(inferred)

    const rawTargets: readonly LarkScheduleTarget[] =
      explicit && explicit.targets.length > 0
        ? explicit.targets
        : inferred
          ? [{ botId: inferred.botId, chatId: inferred.chatId }]
          : []

    if (enabled && rawTargets.length > 0) {
      setBoundedMapEntry(
        this.activeSessionContexts,
        sessionId,
        {
          scheduleId,
          title,
          deliveryMode,
          notifyOn,
          sendIntermediateMessages: Boolean(explicit?.sendIntermediateMessages),
          targets: rawTargets,
        },
        MAX_ACTIVE_SESSION_CONTEXTS,
      )
    }

    const richTargets: ScheduleTargetContextItem[] = []
    for (const t of rawTargets) {
      const bot = this.host.store.getBot(t.botId)
      if (!bot) continue
      const resolved = this.resolveTargetDisplay(t)
      const isP2p = resolved.chatType === 'p2p'
      const chatName = isP2p
        ? resolved.userName
          ? `私聊 · ${resolved.userName}`
          : '私聊'
        : resolved.chatName ||
          (inferred?.chatId === t.chatId ? inferred.chatName : undefined) ||
          t.chatId
      const botOpenId = this.host.getBotOpenId?.(t.botId)
      const replyToMessageId =
        deliveryMode === 'thread' && inferred?.botId === t.botId && inferred.chatId === t.chatId
          ? inferred.replyToMessageId
          : undefined
      richTargets.push({
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        ...(botOpenId ? { botOpenId } : {}),
        ...(resolved.chatType ? { chatType: resolved.chatType } : {}),
        chatId: t.chatId,
        chatName,
        ...(isP2p && resolved.userName ? { userName: resolved.userName } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
      })
    }

    return composeScheduleContextReminder({
      scheduleId,
      title,
      enabled,
      deliveryMode,
      notifyOn,
      ...(explicit?.skipNonWorkdays ? { skipNonWorkdays: true } : {}),
      workday: inspectWorkday(new Date()),
      targets: richTargets,
    })
  }

  async listViews(): Promise<{ readonly available: boolean; readonly schedules: LarkScheduleView[] }> {
    const service = this.service()
    if (!service) return { available: false, schedules: [] }
    const entries = await service.catalog()
    const views: LarkScheduleView[] = []
    for (const entry of entries) {
      this.catalogById.set(entry.id, entry)
      const explicit = this.host.store.getScheduleBinding(entry.id)
      const inferredOrigin = await this.resolveInferredOrigin(entry)
      if (inferredOrigin) this.inferredOriginById.set(entry.id, inferredOrigin)
      const rawBinding: LarkScheduleBinding = explicit ?? {
        scheduleId: entry.id,
        enabled: Boolean(inferredOrigin),
        targets: [],
        deliveryMode: entry.kind === 'after' || entry.kind === 'at' ? 'thread' : 'chat',
        notifyOn: 'non_empty',
      }
      const binding: LarkScheduleBinding =
        rawBinding.targets.length > 0
          ? { ...rawBinding, targets: rawBinding.targets.map((t) => this.resolveTargetDisplay(t)) }
          : rawBinding
      views.push({
        id: entry.id,
        title: entry.title,
        prompt: entry.prompt,
        kind: entry.kind,
        ruleSummary: formatScheduleRuleSummary(entry),
        status: entry.status,
        scheduledAt: entry.scheduledAt,
        executionActive: Boolean(entry.executionActive),
        ...(entry.time !== undefined ? { time: entry.time } : {}),
        ...(entry.timeZone !== undefined ? { timeZone: entry.timeZone } : {}),
        ...(entry.weekdays !== undefined ? { weekdays: [...entry.weekdays] } : {}),
        ...(entry.everySeconds !== undefined ? { everySeconds: entry.everySeconds } : {}),
        ...(entry.afterSeconds !== undefined ? { afterSeconds: entry.afterSeconds } : {}),
        ...(entry.expression !== undefined ? { expression: entry.expression } : {}),
        ...(entry.rrule !== undefined ? { rrule: entry.rrule } : {}),
        ...(entry.target ? { target: entry.target } : {}),
        ...(entry.updatedAt !== undefined ? { updatedAt: entry.updatedAt } : {}),
        ...(entry.deliveryFloorEndsAt !== undefined ? { deliveryFloorEndsAt: entry.deliveryFloorEndsAt } : {}),
        ...(entry.lastDelivery?.deliveredAt ? { lastDeliveredAt: entry.lastDelivery.deliveredAt } : {}),
        ...(entry.lastDelivery?.targetSessionId ? { lastTargetSessionId: entry.lastDelivery.targetSessionId } : {}),
        ...(entry.lastDelivery?.messageId ? { lastDeliveryMessageId: entry.lastDelivery.messageId } : {}),
        ...(inferredOrigin ? { inferredOrigin } : {}),
      configured: Boolean(explicit),
      binding,
    })
    }
    return { available: true, schedules: views }
  }

  async resolveEffectiveTargets(scheduleId: string): Promise<readonly LarkScheduleTarget[]> {
    const id = scheduleId.trim()
    if (!id) return []
    const explicit = this.host.store.getScheduleBinding(id)
    if (explicit && explicit.targets.length > 0) {
      return explicit.targets
    }
    const cachedInferred = this.inferredOriginById.get(id)
    if (cachedInferred) {
      return [{ botId: cachedInferred.botId, chatId: cachedInferred.chatId }]
    }
    const service = this.service()
    if (service?.view) {
      const entry = await service.view({ id })
      if (!('code' in entry)) {
        const inferred = await this.resolveInferredOrigin(entry)
        if (inferred) {
          return [{ botId: inferred.botId, chatId: inferred.chatId }]
        }
      }
    }
    return []
  }

  async createAndBind(input: {
    readonly title: string
    readonly prompt: string
    readonly timing: ScheduleCreateInputLike['timing']
    readonly targetKind?: 'new' | 'new_once'
    readonly cwd?: string
    readonly agentPreset?: string
    readonly botId?: string
    readonly targets?: readonly LarkScheduleTarget[]
    readonly deliveryMode?: LarkScheduleDeliveryMode
    readonly notifyOn?: LarkScheduleNotifyOn
    readonly sendIntermediateMessages?: boolean
    readonly skipNonWorkdays?: boolean
    readonly bindingEnabled?: boolean
    readonly createdByUnionId?: string
    readonly createdByName?: string
    readonly runAsUnionId?: string
  }): Promise<{ readonly entry: ScheduleEntryLike; readonly binding?: LarkScheduleBinding }> {
    const service = this.service()
    if (!service?.create) {
      throw new Error('当前宿主未启用自动化任务创建能力')
    }
    const primaryTarget = input.targets?.[0]
    const resolvedBotId = input.botId?.trim() || primaryTarget?.botId
    const bot = resolvedBotId ? this.host.store.getBot(resolvedBotId) : undefined
    const group =
      bot && primaryTarget && primaryTarget.botId === bot.id
        ? this.host.store.getGroup(bot.id, primaryTarget.chatId)
        : undefined
    const rawCwd =
      input.cwd?.trim() || (bot ? resolveEffectiveWorkingDir(bot, group) : undefined)
    const resolvedCwd = rawCwd ? assertExistingWorkingDirectory(rawCwd) : undefined
    const resolvedPreset =
      input.agentPreset?.trim() ||
      (bot ? resolveEffectiveAgentRuntime(bot, group).agentPreset : undefined)
    const createSpec =
      resolvedCwd || resolvedPreset
        ? {
            ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
            ...(resolvedPreset ? { agentPreset: resolvedPreset } : {}),
          }
        : undefined
    const targetKind = input.targetKind === 'new_once' ? 'new_once' : 'new'
    const entry = await service.create({
      title: input.title,
      prompt: input.prompt,
      timing: input.timing,
      target: {
        kind: targetKind,
        ...(createSpec ? { create: createSpec } : {}),
      },
    })
    this.refreshContextEpoch += 1
    this.catalogById.set(entry.id, entry)
    let binding: LarkScheduleBinding | undefined
    const shouldBind =
      input.bindingEnabled === true ||
      (input.bindingEnabled !== false && Boolean(input.targets && input.targets.length > 0))
    const hasNotifyTargets = shouldBind && Boolean(input.targets && input.targets.length > 0)
    const hasIdentityMeta = Boolean(input.createdByUnionId?.trim() || input.runAsUnionId?.trim())
    if (hasNotifyTargets || hasIdentityMeta) {
      binding = this.host.store.upsertScheduleBinding({
        scheduleId: entry.id,
        enabled: hasNotifyTargets,
        targets: hasNotifyTargets ? input.targets! : [],
        deliveryMode: input.deliveryMode ?? 'chat',
        notifyOn: input.notifyOn ?? 'non_empty',
        ...(input.sendIntermediateMessages ? { sendIntermediateMessages: true } : {}),
        ...(input.skipNonWorkdays ? { skipNonWorkdays: true } : {}),
        ...(input.createdByUnionId?.trim() ? { createdByUnionId: input.createdByUnionId.trim() } : {}),
        ...(input.createdByName?.trim() ? { createdByName: input.createdByName.trim() } : {}),
        ...(input.runAsUnionId?.trim() ? { runAsUnionId: input.runAsUnionId.trim() } : {}),
      })
      this.runBackground('schedule context cache refresh', () => this.refreshScheduleContextCache())
    }
    return { entry, ...(binding ? { binding } : {}) }
  }

  async updateSchedule(
    scheduleId: string,
    input: {
      readonly title?: string
      readonly prompt?: string
      readonly timing?: ScheduleCreateInputLike['timing']
      readonly targetKind?: 'new' | 'new_once' | 'session'
      readonly sessionId?: string
      readonly cwd?: string
      readonly agentPreset?: string
      readonly active?: boolean
      readonly expectedUpdatedAt?: string | null
    },
  ): Promise<
    | {
        readonly ok: true
        readonly entry: ScheduleEntryLike
        readonly ruleSummary: string
        readonly binding?: LarkScheduleBinding
      }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const id = scheduleId.trim()
    if (!id) throw new Error('scheduleId 不能为空')
    const service = this.service()
    if (!service?.edit) {
      throw new Error('当前宿主未启用自动化任务编辑能力')
    }

    let title: string | undefined
    if (input.title !== undefined) {
      title = input.title.trim()
      if (!title) throw new Error('标题不能为空')
    }

    let prompt: string | undefined
    if (input.prompt !== undefined) {
      prompt = input.prompt.trim()
      if (!prompt) throw new Error('提示词不能为空')
    }

    let target: ScheduleUpdatePatchLike['target']
    if (input.targetKind !== undefined || input.cwd !== undefined || input.agentPreset !== undefined) {
      const current = await service.view({ id })
      if ('code' in current) {
        return {
          ok: false,
          code: current.code,
          error: current.code === 'schedule_not_found' ? '未找到该自动化任务' : current.code,
        }
      }
      const nextKind = input.targetKind ?? current.target.kind
      if (nextKind === 'session') {
        const sid = input.sessionId?.trim() || (current.target.kind === 'session' ? current.target.sessionId : '')
        if (!sid) {
          throw new Error('复用已有会话的自动化任务不支持直接修改 cwd 或 agentPreset')
        }
        if (input.targetKind === undefined && (input.cwd !== undefined || input.agentPreset !== undefined)) {
          throw new Error('复用已有会话的自动化任务不支持直接修改 cwd 或 agentPreset')
        }
        target = { kind: 'session', sessionId: sid }
      } else {
        const prevCreate = current.target.kind === 'session' ? undefined : current.target.create
        const nextCwd =
          input.cwd !== undefined
            ? input.cwd.trim()
              ? assertExistingWorkingDirectory(input.cwd)
              : undefined
            : prevCreate?.cwd
        const nextPreset =
          input.agentPreset !== undefined
            ? input.agentPreset.trim() || undefined
            : prevCreate?.agentPreset
        target = {
          kind: nextKind,
          create: {
            ...(nextCwd ? { cwd: nextCwd } : {}),
            ...(nextPreset ? { agentPreset: nextPreset } : {}),
          },
        }
      }
    }

    const patch: ScheduleUpdatePatchLike = {
      ...(title !== undefined ? { title } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      ...(input.timing !== undefined ? { timing: input.timing } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(input.active !== undefined ? { active: input.active } : {}),
    }
    if (Object.keys(patch).length === 0) {
      throw new Error('请至少指定一个要更新的字段（title、prompt、timing、active、cwd 或 agentPreset）')
    }

    const res = await service.edit({
      id,
      action: 'update',
      patch,
      ...(input.expectedUpdatedAt !== undefined ? { expectedUpdatedAt: input.expectedUpdatedAt } : {}),
    })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_not_found'
          ? '未找到该自动化任务'
          : res.code === 'schedule_conflict'
            ? '自动化任务已被其他操作修改，请重试'
            : res.code
      return { ok: false, code: res.code, error: friendly }
    }
    if ('deleted' in res) {
      throw new Error('意外的删除响应')
    }
    this.catalogById.set(res.id, res)
    this.runBackground('schedule context cache refresh', () => this.refreshScheduleContextCache())
    const binding = this.host.store.getScheduleBinding(res.id)
    return {
      ok: true,
      entry: res,
      ruleSummary: formatScheduleRuleSummary(res),
      ...(binding ? { binding } : {}),
    }
  }

  async deleteSchedule(
    scheduleId: string,
  ): Promise<
    | { readonly ok: true; readonly id: string; readonly deleted: true; readonly bindingDeleted: boolean }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const id = scheduleId.trim()
    if (!id) throw new Error('scheduleId 不能为空')
    const service = this.service()
    if (!service?.edit) {
      throw new Error('当前宿主未启用自动化任务删除能力')
    }
    const res = await service.edit({ id, action: 'delete' })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_not_found'
          ? '未找到该自动化任务'
          : res.code === 'schedule_conflict'
            ? '自动化任务已被其他操作修改，请重试'
            : res.code
      return { ok: false, code: res.code, error: friendly }
    }
    this.refreshContextEpoch += 1
    this.catalogById.delete(id)
    this.inferredOriginById.delete(id)
    const bindingDeleted = this.host.store.deleteScheduleBinding(id)
    return { ok: true, id, deleted: true, bindingDeleted }
  }

  async deleteInactive(): Promise<
    | { readonly ok: true; readonly deleted: number }
    | { readonly ok: false; readonly error: string }
  > {
    const service = this.service()
    if (!service?.deleteInactive) {
      return { ok: false, error: '当前宿主未启用清理已结束任务能力' }
    }
    const res = await service.deleteInactive()
    await this.pruneDeletedBindings().catch(() => {})
    this.runBackground('schedule context cache refresh', () => this.refreshScheduleContextCache())
    return { ok: true, deleted: res.deleted }
  }

  async getHistory(
    scheduleId: string,
    opts?: { readonly limit?: number; readonly before?: string },
  ): Promise<
    | { readonly ok: true; readonly page: LarkScheduleHistoryPage }
    | { readonly ok: false; readonly code: string; readonly error: string }
  > {
    const id = scheduleId.trim()
    if (!id) return { ok: false, code: 'invalid_id', error: 'scheduleId 不能为空' }
    const service = this.service()
    if (!service?.history) {
      return { ok: false, code: 'unavailable', error: '当前宿主未启用执行记录查询能力' }
    }
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)))
    const res = await service.history({
      id,
      limit,
      ...(opts?.before ? { before: opts.before } : {}),
    })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_not_found'
          ? '未找到该自动化任务'
          : res.code === 'delivery_cursor_not_found'
            ? '执行记录已更新，请重新刷新'
            : res.code
      return { ok: false, code: res.code, error: friendly }
    }
    const records: LarkScheduleDeliveryRecord[] = res.records.map((r) => ({
      scheduledAt: r.scheduledAt ?? r.deliveredAt ?? '',
      deliveredAt: r.deliveredAt ?? r.scheduledAt ?? '',
      messageId: r.messageId,
      targetSessionId: r.targetSessionId,
      ...(r.prompt !== undefined ? { prompt: r.prompt } : {}),
    }))
    return {
      ok: true,
      page: {
        id: res.id ?? id,
        records,
        earlierRecordsUnavailable: Boolean(res.earlierRecordsUnavailable),
        earlierRecordsPruned: Boolean(res.earlierRecordsPruned),
        retention: res.retention ?? { days: 30, records: 100 },
        ...(res.nextBefore ? { nextBefore: res.nextBefore } : {}),
      },
    }
  }

  async runNow(scheduleId: string): Promise<{ readonly ok: boolean; readonly error?: string }> {
    const service = this.service()
    if (!service) return { ok: false, error: '当前宿主未启用自动化任务服务' }
    await this.refreshScheduleContextCache()
    const res = await service.run({ id: scheduleId })
    if ('code' in res) {
      const friendly =
        res.code === 'schedule_execution_pending'
          ? '任务正在执行或处于 60 秒触发冷却期内，请稍后再试'
          : res.code === 'schedule_not_found'
            ? '未找到该自动化任务'
            : res.code
      return { ok: false, error: friendly }
    }
    return { ok: true }
  }

  private onSessionEvent(session: Session, event: SessionEvent): void {
    const sid = session.id
    if (event.type === 'turn/start') {
      this.currentTurnBySession.set(sid, event.data.turn)
      return
    }
    if (event.type === 'user/message') {
      const source = (event.data as { source?: { kind?: string }; id?: string }).source
      const messageId = (event.data as { id?: string }).id
      const turn = this.currentTurnBySession.get(sid)
      if (source?.kind === 'schedule' && messageId && turn !== undefined) {
        const activeTurn: ActiveScheduleTurn = {
          sessionId: sid,
          turn,
          messageId,
          replyTracker: new TurnFinalReplyTracker({
            onIntermediate: (stepText) =>
              this.deliverIntermediateScheduledStep(session, activeTurn, stepText, 'intermediate'),
            onStandaloneReply: (stepText) =>
              this.deliverIntermediateScheduledStep(session, activeTurn, stepText, 'standalone'),
          }),
          startedMs: Date.now(),
          sentMidTurnCount: 0,
        }
        this.activeTurns.set(`${sid}:${turn}`, activeTurn)
        void this.attachScheduledSessionEarly(session, messageId).catch(() => {})
      }
      return
    }
    if (
      event.type === 'assistant/message' ||
      event.type === 'tool/call' ||
      event.type === 'tool/result'
    ) {
      const turnNum = (event.data as { turn?: number }).turn
      if (turnNum === undefined) return
      const active = this.activeTurns.get(`${sid}:${turnNum}`)
      if (!active) return
      active.replyTracker.onEvent(event)
      return
    }
    if (event.type === 'turn/end') {
      if (this.currentTurnBySession.get(sid) === event.data.turn) {
        this.currentTurnBySession.delete(sid)
      }
      const key = `${sid}:${event.data.turn}`
      const active = this.activeTurns.get(key)
      if (!active) return
      this.activeTurns.delete(key)
      const reasonKind = event.data.reason.kind
      if (
        reasonKind === 'aborted' ||
        reasonKind === 'interrupted' ||
        reasonKind === 'blocked' ||
        reasonKind === 'forked'
      ) {
        return
      }
      const errorMessage =
        reasonKind === 'error'
          ? event.data.reason.error.message || '自动化任务执行失败'
          : undefined
      this.runBackground('schedule turn finalization', () =>
        this.finalizeScheduledTurn(session, active, errorMessage),
      )
    }
  }

  private async deliverIntermediateScheduledStep(
    session: Session,
    turn: ActiveScheduleTurn,
    stepText: string,
    kind: 'intermediate' | 'standalone',
  ): Promise<void> {
    if (this.isStopped()) return
    const entry = await this.findMatchingSchedule(turn.messageId, session.id)
    if (!entry || this.isStopped()) return
    const explicit = this.host.store.getScheduleBinding(entry.id)
    if (explicit && !explicit.enabled) return
    if (!explicit?.sendIntermediateMessages) {
      if (kind === 'standalone') {
        const cleanFallback = normalizeReplyText(stepText, {
          allowSilentSentinel: true,
        })
        if (cleanFallback) {
          turn.fallbackStandaloneText = cleanFallback
        }
      }
      return
    }
    if (explicit?.notifyOn === 'error_only') return
    if (explicit?.skipNonWorkdays && isNonWorkday(new Date())) return
    const cleanStep = normalizeReplyText(stepText, {
      allowSilentSentinel: true,
    })
    if (!cleanStep) return

    const inferredOrigin = await this.resolveInferredOrigin(entry)
    const targets: readonly LarkScheduleTarget[] =
      explicit && explicit.targets.length > 0
        ? explicit.targets
        : inferredOrigin
          ? [{ botId: inferredOrigin.botId, chatId: inferredOrigin.chatId }]
          : []
    if (targets.length === 0) return

    const deliveryMode: LarkScheduleDeliveryMode =
      explicit?.deliveryMode ?? (entry.kind === 'after' || entry.kind === 'at' ? 'thread' : 'chat')
    let deliveredCount = 0
    let lastError: unknown
    for (const target of targets) {
      const replyToMessageId =
        deliveryMode === 'thread' &&
        inferredOrigin?.botId === target.botId &&
        inferredOrigin.chatId === target.chatId
          ? inferredOrigin.replyToMessageId
          : undefined
      try {
        await this.host.sendScheduleMessage({
          botId: target.botId,
          chatId: target.chatId,
          deliveryMode,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          scheduleTitle: entry.title,
          markdown: cleanStep,
          isError: false,
          isIntermediate: true,
          sessionId: session.id,
        })
        turn.sentMidTurnCount += 1
        deliveredCount += 1
      } catch (err) {
        lastError = err
        const msg = err instanceof Error ? err.message : String(err)
        this.host.ctx.logger.warn(
          `[workmate] intermediate schedule step notify failed (${entry.title}): ${msg}`,
        )
      }
    }
    if (kind === 'standalone' && deliveredCount === 0 && lastError) {
      throw lastError
    }
  }

  private async finalizeScheduledTurn(
    session: Session,
    turn: ActiveScheduleTurn,
    errorMessage?: string,
  ): Promise<void> {
    if (this.isStopped()) return
    await turn.replyTracker.flush()
    if (this.isStopped()) return

    const entry = await this.findMatchingSchedule(turn.messageId, turn.sessionId)
    if (!entry || this.isStopped()) return

    const inferredOrigin = await this.resolveInferredOrigin(entry)
    if (this.isStopped()) return
    const explicit = this.host.store.getScheduleBinding(entry.id)
    if (explicit && !explicit.enabled) return

    const targets: readonly LarkScheduleTarget[] =
      explicit && explicit.targets.length > 0
        ? explicit.targets
        : inferredOrigin
          ? [{ botId: inferredOrigin.botId, chatId: inferredOrigin.chatId }]
          : []
    if (targets.length === 0) return

    const deliveryMode: LarkScheduleDeliveryMode =
      explicit?.deliveryMode ?? (entry.kind === 'after' || entry.kind === 'at' ? 'thread' : 'chat')
    const notifyOn = explicit?.notifyOn ?? 'non_empty'

    const primaryTarget = targets[0]!
    await this.attachScheduledSessionWorkspace(session, primaryTarget, inferredOrigin)
    if (this.isStopped()) return
    this.maybeTitleScheduleSession(session, entry.title)

    const rawTerminal = turn.replyTracker.result()
    const terminalText = normalizeReplyText(rawTerminal, {
      allowSilentSentinel: true,
    })
    const replyText =
      terminalText ||
      (turn.sentMidTurnCount === 0 && !isSilentReplySentinel(rawTerminal)
        ? (turn.fallbackStandaloneText ?? '')
        : '')
    const isError = Boolean(errorMessage)
    const latencyMs = Date.now() - turn.startedMs

    const schedulePreset =
      (entry.target.kind !== 'session' ? entry.target.create?.agentPreset : undefined) ||
      session.header?.agentPreset ||
      undefined

    if (!isError) {
      if (explicit?.skipNonWorkdays) {
        const dayInfo = inspectWorkday(new Date())
        if (dayInfo.isNonWorkday) {
          this.host.store.recordMetric({
            botId: primaryTarget.botId,
            chatId: primaryTarget.chatId,
            sessionId: session.id,
            trigger: 'schedule',
            ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
            kind: 'silent_skip',
          })
          this.host.store.recordEvent({
            botId: primaryTarget.botId,
            chatId: primaryTarget.chatId,
            sessionId: session.id,
            durationMs: latencyMs,
            kind: 'silent_skip',
            summary: `自动化任务「${entry.title}」命中非工作日免打扰（${describeWorkdayReason(dayInfo)}），已静默跳过通知`,
          })
          if (entry.target.kind === 'new') {
            await this.host.workspaces.archiveSession(session.id)
          }
          return
        }
      }
      if (notifyOn === 'error_only') return
      if (replyText.length === 0 && turn.sentMidTurnCount > 0) {
        return
      }
      if (notifyOn === 'non_empty' && replyText.length === 0) {
        this.host.store.recordMetric({
          botId: primaryTarget.botId,
          chatId: primaryTarget.chatId,
          sessionId: session.id,
          trigger: 'schedule',
          ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
          kind: 'silent_skip',
        })
        this.host.store.recordEvent({
          botId: primaryTarget.botId,
          chatId: primaryTarget.chatId,
          sessionId: session.id,
          durationMs: latencyMs,
          kind: 'silent_skip',
          summary: `自动化任务「${entry.title}」输出为空，已静默`,
        })
        if (entry.target.kind === 'new') {
          await this.host.workspaces.archiveSession(session.id)
        }
        return
      }
    }

    const markdown = isError
      ? `**执行异常**：${errorMessage}${replyText ? `\n\n${replyText}` : ''}`
      : replyText || '（已完成执行，无文本输出）'

    for (const target of targets) {
      const replyToMessageId =
        deliveryMode === 'thread' &&
        inferredOrigin?.botId === target.botId &&
        inferredOrigin.chatId === target.chatId
          ? inferredOrigin.replyToMessageId
          : undefined
      try {
        await this.host.sendScheduleMessage({
          botId: target.botId,
          chatId: target.chatId,
          deliveryMode,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          scheduleTitle: entry.title,
          markdown,
          isError,
          sessionId: session.id,
        })
        this.host.store.recordMetric({
          botId: target.botId,
          chatId: target.chatId,
          sessionId: session.id,
          trigger: 'schedule',
          ...(schedulePreset ? { agentPreset: schedulePreset } : {}),
          kind: isError ? 'error' : 'replied',
          latencyMs,
        })
        this.host.store.recordEvent({
          botId: target.botId,
          chatId: target.chatId,
          sessionId: session.id,
          durationMs: latencyMs,
          kind: isError ? 'error' : 'reply',
          summary: `自动化任务「${entry.title}」已推送通知`,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        this.host.ctx.logger.error(`[workmate] schedule notify failed (${entry.title}): ${msg}`)
        this.host.store.recordEvent({
          botId: target.botId,
          chatId: target.chatId,
          sessionId: session.id,
          kind: 'error',
          summary: `自动化任务「${entry.title}」推送失败：${msg}`,
        })
      }
    }
  }

  private async findMatchingSchedule(
    messageId: string,
    sessionId: string,
  ): Promise<ScheduleEntryLike | undefined> {
    const service = this.service()
    if (!service) return undefined

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const entries = await service.catalog()
      const direct = entries.find((e) => e.lastDelivery?.messageId === messageId)
      if (direct) return direct

      if (service.history) {
        for (const entry of entries) {
          if (
            entry.lastDelivery?.targetSessionId !== sessionId &&
            !entry.involvedSessionIds.includes(sessionId) &&
            entry.target.kind !== 'new'
          ) {
            continue
          }
          const hist = await service.history({ id: entry.id, limit: 5 })
          if ('records' in hist && hist.records.some((r) => r.messageId === messageId)) {
            return entry
          }
        }
      }

      if (attempt === 0) {
        await new Promise((r) => setTimeout(r, 80))
      }
    }
    return undefined
  }

  private resolveTargetDisplay(target: LarkScheduleTarget): LarkScheduleTarget {
    const resolved =
      typeof this.host.store.resolveChatTarget === 'function'
        ? this.host.store.resolveChatTarget(target.botId, target.chatId, target)
        : undefined
    if (resolved) {
      let userName = resolved.userName
      if (resolved.chatType === 'p2p' && !userName && resolved.userOpenId) {
        const cached = this.host.getCachedUserName?.(target.botId, resolved.userOpenId)?.trim()
        if (cached && cached !== resolved.userOpenId) userName = cached
      }
      return {
        botId: target.botId,
        chatId: target.chatId,
        chatType: resolved.chatType,
        ...(resolved.chatName ? { chatName: resolved.chatName } : {}),
        ...(resolved.userOpenId ? { userOpenId: resolved.userOpenId } : {}),
        ...(userName ? { userName } : {}),
      }
    }
    const fallbackName =
      this.host.store.resolveChatName?.(target.botId, target.chatId) || target.chatName
    return {
      ...target,
      ...(fallbackName && fallbackName !== target.chatId ? { chatName: fallbackName } : {}),
    }
  }

  private async resolveInferredOrigin(
    entry: ScheduleEntryLike,
  ): Promise<LarkScheduleOriginHint | undefined> {
    const candidates: string[] = []
    if (entry.target.kind === 'session' || entry.target.kind === 'new_once') {
      candidates.push(entry.target.sessionId)
    }
    for (const sid of entry.involvedSessionIds) {
      if (!candidates.includes(sid)) candidates.push(sid)
    }

    for (const sid of candidates) {
      const origin = await this.readSessionOrigin(sid)
      if (!origin) continue
      const bot = this.host.store.getBot(origin.botId)
      if (!bot) continue
      const resolved = this.resolveTargetDisplay({
        botId: origin.botId,
        chatId: origin.chatId,
        ...(origin.chatType === 'p2p' || origin.trigger === 'p2p'
          ? { chatType: 'p2p' as const }
          : origin.chatType
            ? { chatType: origin.chatType }
            : {}),
        ...(origin.chatName ? { chatName: origin.chatName } : {}),
        ...(origin.userOpenId ? { userOpenId: origin.userOpenId } : {}),
        ...(origin.userName ? { userName: origin.userName } : {}),
      })
      const isP2p = resolved.chatType === 'p2p' || origin.chatType === 'p2p' || origin.trigger === 'p2p'
      const chatName = isP2p
        ? resolved.userName
          ? `私聊 · ${resolved.userName}`
          : '飞书私聊'
        : resolved.chatName || origin.chatName || origin.chatId
      const replyToMessageId =
        origin.replyToMessageId || extractReplyToMessageId(origin.routeKey)
      return {
        botId: origin.botId,
        botName: bot.name,
        chatType: isP2p ? 'p2p' : 'group',
        chatId: origin.chatId,
        chatName,
        ...(isP2p && resolved.userOpenId ? { userOpenId: resolved.userOpenId } : {}),
        ...(isP2p && resolved.userName ? { userName: resolved.userName } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
      }
    }
    return undefined
  }

  private async readSessionOrigin(sessionId: string): Promise<LarkOriginRecord | undefined> {
    if (this.originCache.has(sessionId)) {
      return this.originCache.get(sessionId) ?? undefined
    }

    const fromBinding = this.host.store.listBindings().find((b) => b.sessionId === sessionId)
    if (fromBinding) {
      const isP2p = fromBinding.chatType === 'p2p' || fromBinding.trigger === 'p2p'
      const replyToMessageId = extractReplyToMessageId(
        fromBinding.routeKey,
        fromBinding.aliasRouteKeys,
      )
      const rec: LarkOriginRecord = {
        botId: fromBinding.botId,
        botName: fromBinding.botName ?? fromBinding.botId,
        larkAppId: fromBinding.larkAppId,
        chatType: isP2p ? 'p2p' : 'group',
        chatId: fromBinding.chatId,
        ...(fromBinding.chatName ? { chatName: fromBinding.chatName } : {}),
        ...(replyToMessageId ? { replyToMessageId } : {}),
        ...(fromBinding.userOpenId ? { userOpenId: fromBinding.userOpenId } : {}),
        ...(fromBinding.userName ? { userName: fromBinding.userName } : {}),
        workspaceName: fromBinding.workspaceName,
        routeKey: fromBinding.routeKey,
        trigger: fromBinding.trigger,
      }
      setBoundedMapEntry(this.originCache, sessionId, rec, MAX_ORIGIN_CACHE_ENTRIES)
      return rec
    }

    const liveSession = (
      this.host.ctx.sessions as unknown as
        | { get?: (id: SessionId) => Session | undefined }
        | undefined
    )?.get?.(brandString<SessionId>(sessionId))
    if (liveSession) {
      const found = this.scanEventsForOrigin(liveSession.snapshotEvents())
      if (found) {
        setBoundedMapEntry(this.originCache, sessionId, found, MAX_ORIGIN_CACHE_ENTRIES)
        return found
      }
    }

    const persistence = this.host.ctx.get('sessionPersistence') as SessionPersistence | undefined
    if (persistence) {
      try {
        const handle = await persistence.open(brandString<SessionId>(sessionId), 'read')
        try {
          const cold = await handle.read(0, 30)
          const found = this.scanEventsForOrigin(cold.events)
          setBoundedMapEntry(this.originCache, sessionId, found ?? null, MAX_ORIGIN_CACHE_ENTRIES)
          return found
        } finally {
          await handle.close().catch(() => {})
        }
      } catch {
        // Session log unavailable or not yet created.
      }
    }
    return undefined
  }

  private scanEventsForOrigin(events: readonly SessionEvent[]): LarkOriginRecord | undefined {
    for (const ev of events) {
      const rec = pluginRecordOf(ev as never) as { type?: string; data?: Record<string, unknown> } | undefined
      if (rec && isOriginPluginRecordType(rec.type) && rec.data) {
        return rec.data as unknown as LarkOriginRecord
      }
    }
    return undefined
  }

  private async attachScheduledSessionEarly(session: Session, messageId: string): Promise<void> {
    if (!session.header.cwd) return
    const entry = await this.findMatchingSchedule(messageId, session.id)
    if (!entry) {
      await this.host.workspaces.attachSession(session.header.cwd, '', session.id)
      return
    }
    setBoundedMapEntry(
      this.sessionScheduleIds,
      session.id,
      entry.id,
      MAX_ACTIVE_SESSION_CONTEXTS,
    )
    const inferredOrigin = await this.resolveInferredOrigin(entry)
    const explicit = this.host.store.getScheduleBinding(entry.id)
    const targets: readonly LarkScheduleTarget[] =
      explicit && explicit.targets.length > 0
        ? explicit.targets
        : inferredOrigin
          ? [{ botId: inferredOrigin.botId, chatId: inferredOrigin.chatId }]
          : []
    await this.attachScheduledSessionWorkspace(session, targets[0], inferredOrigin)
    this.maybeTitleScheduleSession(session, entry.title)
  }

  private async attachScheduledSessionWorkspace(
    session: Session,
    primaryTarget: LarkScheduleTarget | undefined,
    inferredOrigin: LarkScheduleOriginHint | undefined,
  ): Promise<void> {
    if (!session.header.cwd) return
    if (!primaryTarget) {
      await this.host.workspaces.attachSession(session.header.cwd, '', session.id)
      return
    }
    const primaryBot = this.host.store.getBot(primaryTarget.botId)
    if (!primaryBot) {
      await this.host.workspaces.attachSession(session.header.cwd, '', session.id)
      return
    }
    const primaryGroup = this.host.store.getGroup(primaryTarget.botId, primaryTarget.chatId)
    const chatName =
      this.host.store.resolveChatName(primaryTarget.botId, primaryTarget.chatId) ||
      (inferredOrigin?.chatId === primaryTarget.chatId ? inferredOrigin.chatName : undefined)
    const sessionDir = expandWorkingDir(session.header.cwd) || session.header.cwd
    const syntheticGroup =
      primaryGroup ??
      ({
        key: `${primaryBot.id}:${primaryTarget.chatId}`,
        botId: primaryBot.id,
        chatId: primaryTarget.chatId,
        chatName: chatName ?? '',
        enabled: true,
        workingDir: sessionDir,
        workspaceName: '',
      } as never)
    const workspaceName = this.host.store.resolveGroupWorkspaceName(
      primaryBot,
      syntheticGroup,
      chatName,
    )
    this.ensureScheduledSessionAttribution(session, primaryTarget, inferredOrigin, workspaceName)
    await this.host.workspaces.attachSession(session.header.cwd, workspaceName, session.id)
  }

  private maybeTitleScheduleSession(session: Session, scheduleTitle: string): void {
    const titleService = this.host.ctx.get('sessionTitle' as never) as
      | {
          get?: (s: Session) => { source?: { kind?: string } } | undefined
          rename?: (s: Session, t: string) => unknown
        }
      | undefined
    if (!titleService?.rename) return
    const existing = titleService.get?.(session)
    if (existing?.source?.kind === 'user') return
    try {
      titleService.rename(session, `定时 · ${scheduleTitle}`.slice(0, 60))
    } catch {
      // Ignore if session is already closed.
    }
  }

  private async pruneDeletedBindings(): Promise<void> {
    if (this.isStopped()) return
    const service = this.service()
    if (!service) return
    for (const binding of this.host.store.listScheduleBindings()) {
      if (this.isStopped()) return
      try {
        const res = await service.view({ id: binding.scheduleId })
        if (this.isStopped()) return
        if ('code' in res && res.code === 'schedule_not_found') {
          this.host.store.deleteScheduleBinding(binding.scheduleId)
        }
      } catch {
        // Keep binding on transient error.
      }
    }
  }
}
