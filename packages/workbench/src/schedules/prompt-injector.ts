import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, UserMessage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, pluginRecordOf, type Session } from '@deepseek-ai/dsh-session'
import {
  buildRouteKey,
  composeCollabPeersReminder,
  composeRoleReminder,
  composeScheduleContextReminder,
  composeSystemReminder,
  expandWorkingDir,
  inspectWorkday,
  resolveEffectiveAgentRuntime,
  resolveEffectiveWorkingDir,
  type ScheduleTargetContextItem,
} from '@workmate/channel-lark'
import { EXTERNAL_LAUNCH_RECORD_TYPE } from '../runtime-catalog.js'
import {
  extractThreadReplyMessageId,
  readPersistedLarkOrigin,
  scanSessionEventsForOrigin,
} from '../session-origin.js'
import {
  LARK_ORIGIN_RECORD_TYPE,
  type LarkOriginRecord,
  type LarkScheduleDeliveryMode,
  type LarkScheduleNotifyOn,
  type LarkScheduleOriginHint,
  type LarkScheduleTarget,
} from '../types.js'
import {
  extractScheduleIdsFromFraming,
  extractSchedulePromptTextsFromFraming,
  setBoundedMapEntry,
} from './rule-format.js'
import type {
  ActiveScheduleSessionContext,
  HostScheduleService,
  ScheduleDeliveryHost,
  ScheduleEntryLike,
  ScheduleIdentityContext,
} from './types.js'

const MAX_IDENTITY_INJECTED_SESSIONS = 2000
export const MAX_ACTIVE_SESSION_CONTEXTS = 500
const MAX_ORIGIN_CACHE_ENTRIES = 1000

export interface SchedulePromptInjectorDeps {
  readonly host: ScheduleDeliveryHost
  readonly getService: () => HostScheduleService | undefined
  readonly isStopped: () => boolean
}

/**
 * Owns scheduled-session context caches, `agent.followup` instrumentation,
 * two-level `<system_reminder>` prompt injection, and session origin/workspace attribution.
 */
export class SchedulePromptInjector {
  readonly activeSessionContexts = new Map<string, ActiveScheduleSessionContext>()
  readonly sessionScheduleIds = new Map<string, string>()
  readonly catalogById = new Map<string, ScheduleEntryLike>()
  readonly inferredOriginById = new Map<string, LarkScheduleOriginHint>()
  private refreshContextEpoch = 0
  private readonly originCache = new Map<string, LarkOriginRecord | null>()
  private readonly identityInjectedSessions = new Set<string>()
  private readonly instrumentedAgents = new WeakSet<object>()
  private readonly instrumentRestorers: Array<() => void> = []

  constructor(private readonly deps: SchedulePromptInjectorDeps) {}

  private get host(): ScheduleDeliveryHost {
    return this.deps.host
  }

  bumpRefreshEpoch(): void {
    this.refreshContextEpoch += 1
  }

  recordSessionScheduleId(sessionId: string, scheduleId: string): void {
    setBoundedMapEntry(
      this.sessionScheduleIds,
      sessionId,
      scheduleId,
      MAX_ACTIVE_SESSION_CONTEXTS,
    )
  }

  dispose(): void {
    this.refreshContextEpoch += 1
    // Unwrap patched `agent.followup` hooks on surviving host agents so hot-reloaded
    // agents never invoke stale closures backed by this instance's closed SQLite store.
    while (this.instrumentRestorers.length > 0) {
      try {
        this.instrumentRestorers.pop()?.()
      } catch {
        // Ignore restore errors on already-disposed agents.
      }
    }
    this.activeSessionContexts.clear()
    this.sessionScheduleIds.clear()
    this.originCache.clear()
    this.identityInjectedSessions.clear()
  }

  getActiveSessionContext(sessionId: string): ActiveScheduleSessionContext | undefined {
    const ctx = this.activeSessionContexts.get(sessionId)
    if (!ctx) return undefined
    const explicit = this.host.store.getScheduleBinding(ctx.scheduleId)
    if (explicit && !explicit.enabled) return undefined
    if (explicit && explicit.targets.length > 0 && explicit.targets !== ctx.targets) {
      return {
        ...ctx,
        deliveryMode: explicit.deliveryMode,
        notifyOn: explicit.notifyOn,
        sendIntermediateMessages: Boolean(explicit.sendIntermediateMessages),
        targets: explicit.targets,
      }
    }
    return ctx
  }

  isTargetP2p(target: LarkScheduleTarget): boolean {
    return target.chatType === 'p2p' || this.resolveTargetDisplay(target).chatType === 'p2p'
  }

  /**
   * Resolves automation identity attribution for an executing scheduled session
   * so tool shims run under the explicit `runAsUnionId`, creator's `createdByUnionId`,
   * P2P owner, or target bot admin identity.
   */
  getScheduleIdentityContext(sessionId: string): ScheduleIdentityContext | undefined {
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
      ...(explicit?.delegateCreatorIdentity ? { delegateCreatorIdentity: true } : {}),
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
      this.recordSessionScheduleId(sessionId, scheduleIds[0]!)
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
    if (scheduleIds.length > 0) {
      this.activeSessionContexts.delete(sessionId)
    }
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

  async refreshScheduleContextCache(): Promise<void> {
    if (this.deps.isStopped()) return
    const service = this.deps.getService()
    if (!service) return
    const epoch = ++this.refreshContextEpoch
    let entries: readonly ScheduleEntryLike[] = []
    try {
      entries = await service.catalog()
    } catch {
      return
    }
    if (this.refreshContextEpoch !== epoch || this.deps.isStopped()) return

    const nextCatalog = new Map<string, ScheduleEntryLike>()
    const nextInferred = new Map<string, LarkScheduleOriginHint>()
    for (const entry of entries) {
      if (this.refreshContextEpoch !== epoch || this.deps.isStopped()) return
      nextCatalog.set(entry.id, entry)
      const inferred = await this.resolveInferredOrigin(entry)
      if (this.refreshContextEpoch !== epoch || this.deps.isStopped()) return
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

  buildScheduleReminderSync(sessionId: string, scheduleId: string): string | undefined {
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
          ? [
              {
                botId: inferred.botId,
                chatId: inferred.chatId,
                ...(inferred.chatType ? { chatType: inferred.chatType } : {}),
              },
            ]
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

  resolveTargetDisplay(target: LarkScheduleTarget): LarkScheduleTarget {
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

  async resolveInferredOrigin(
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
        origin.replyToMessageId || extractThreadReplyMessageId(origin.routeKey)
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

  async attachScheduledSessionWorkspace(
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
    const primaryGroup =
      typeof this.host.store.getEffectiveGroup === 'function'
        ? this.host.store.getEffectiveGroup(primaryTarget.botId, primaryTarget.chatId)
        : this.host.store.getGroup(primaryTarget.botId, primaryTarget.chatId)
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

  private resolveFirstTurnCollabReminder(
    botId: string,
    singleTarget: LarkScheduleTarget | undefined,
  ): string | undefined {
    if (!singleTarget?.chatId || this.isTargetP2p(singleTarget)) return undefined
    const botOpenId = this.host.getBotOpenId?.(botId)
    const roster = this.host.peerCollab?.resolvePromptCollabRoster?.({
      botId,
      chatId: singleTarget.chatId,
      ...(botOpenId ? { selfBotOpenId: botOpenId } : {}),
    })
    return roster ? composeCollabPeersReminder(roster) || undefined : undefined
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
            ? [
                {
                  botId: inferred.botId,
                  chatId: inferred.chatId,
                  ...(inferred.chatType ? { chatType: inferred.chatType } : {}),
                },
              ]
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
    const singleChatTargets = singleChatId ? allTargets.filter((t) => t.chatId === singleChatId) : []
    const singleTarget =
      singleChatTargets.length > 0 && !singleChatTargets.some((t) => this.isTargetP2p(t))
        ? singleChatTargets[0]
        : undefined
    const singleGroup = singleChatId
      ? (typeof this.host.store.getEffectiveGroup === 'function'
          ? this.host.store.getEffectiveGroup(bot.id, singleChatId)
          : this.host.store.getGroup(bot.id, singleChatId))
      : undefined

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
    const collabReminder = this.resolveFirstTurnCollabReminder(bot.id, singleTarget)

    this.identityInjectedSessions.add(sessionId)
    if (this.identityInjectedSessions.size > MAX_IDENTITY_INJECTED_SESSIONS) {
      const oldest = this.identityInjectedSessions.values().next().value
      if (oldest) this.identityInjectedSessions.delete(oldest)
    }

    return [roleReminder, memoryReminder, collabReminder].filter((s): s is string => Boolean(s))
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
      const group =
        typeof this.host.store.getEffectiveGroup === 'function'
          ? this.host.store.getEffectiveGroup(bot.id, primary.chatId)
          : this.host.store.getGroup(bot.id, primary.chatId)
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

    const group =
      typeof this.host.store.getEffectiveGroup === 'function'
        ? this.host.store.getEffectiveGroup(bot.id, primaryTarget.chatId)
        : this.host.store.getGroup(bot.id, primaryTarget.chatId)
    const resolved = this.resolveTargetDisplay(primaryTarget)
    const isP2p = resolved.chatType === 'p2p'
    const chatName =
      resolved.chatName ||
      (inferredOrigin?.chatId === primaryTarget.chatId ? inferredOrigin.chatName : undefined)
    const routeKey = buildRouteKey(bot.larkAppId, primaryTarget.chatId, `schedule:${session.id}`)
    const existingOrigin =
      typeof session.snapshotEvents === 'function'
        ? scanSessionEventsForOrigin(session.snapshotEvents())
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

  private async readSessionOrigin(sessionId: string): Promise<LarkOriginRecord | undefined> {
    if (this.originCache.has(sessionId)) {
      return this.originCache.get(sessionId) ?? undefined
    }

    const fromBinding = this.host.store.listBindings().find((b) => b.sessionId === sessionId)
    if (fromBinding) {
      const isP2p = fromBinding.chatType === 'p2p' || fromBinding.trigger === 'p2p'
      const replyToMessageId = extractThreadReplyMessageId(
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

    const found = await readPersistedLarkOrigin(this.host.ctx, sessionId)
    if (found) {
      setBoundedMapEntry(this.originCache, sessionId, found, MAX_ORIGIN_CACHE_ENTRIES)
      return found
    }
    if (this.host.ctx.get('sessionPersistence')) {
      setBoundedMapEntry(this.originCache, sessionId, null, MAX_ORIGIN_CACHE_ENTRIES)
    }
    return undefined
  }
}
