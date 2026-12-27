import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import {
  PEER_COLLAB_FINAL_ROUND_GUIDANCE,
  buildAttachedRecentContextImageSummaries,
  composeCoalescedUserText,
  composeCollabPeersFollowupNote,
  composeCollabPeersReminder,
  composeLarkContextReminder,
  composeMultiMentionCoordinatorReminder,
  composePeerCollabTurnReminder,
  composeProactiveSessionReminder,
  composeRouterHandoffReminder,
  composeTurnPrompt,
  extractInjectedLarkMessageIdsFromText,
  extractRecentContextImageMessageIdsFromText,
  sanitizeHistoryImageKeys,
  type EffectiveRouterConfig,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type RecentContextImageRef,
  type TriageHistoryEntry,
} from '@workmate/channel-lark'
import { liveReminder } from '../live.js'
import {
  quoteRecalled,
  type ImageRefTarget,
  type InboundMediaCache,
  type PrefetchedQuotedMessage,
} from '../media-intake.js'
import type { AgentDecision } from '../session-coordinator.js'
import { isSentMessagePluginRecordType, LARK_SENT_MESSAGE_RECORD_TYPE } from '../types.js'
import type {
  DebouncedInboundItem,
  DebouncedTurnRunOptions,
  InboundPipelineHost,
  QueuedWorkerTurnItem,
} from './turn-state-registry.js'
import { composeDebouncedListenerUserText } from './turn-state-registry.js'

const TRIAGE_HISTORY_BACKFILL_TIMEOUT_MS = 1_200
const MAX_BATCH_IMAGES = 10
const MAX_TRACKED_SESSIONS = 1_000

function collectBatchReminders(items: readonly QueuedWorkerTurnItem[], effectiveDecision: AgentDecision) {
  const finalTurn = effectiveDecision.peerCollab?.finalRound
    ? effectiveDecision.peerCollab
    : items.find((item) => item.decision.peerCollab?.finalRound)?.decision.peerCollab
  const isFinalCollabRound = Boolean(
    finalTurn || items.some((item) => item.activeTurn?.peerCollabFinalRound),
  )
  const staticListenerReminders = new Set<string>()
  const dynamicTurnReminders = new Set<string>()
  for (const { decision } of items) {
    for (const reminder of decision.turnReminders) {
      if (isFinalCollabRound && reminder.startsWith('<peer_collab ')) continue
      if (reminder.trimStart().startsWith('<listener')) staticListenerReminders.add(reminder)
      else dynamicTurnReminders.add(reminder)
    }
    if (decision.coMentionedPeers?.length) {
      dynamicTurnReminders.add(
        composeMultiMentionCoordinatorReminder(decision.coMentionedPeers, isFinalCollabRound),
      )
    }
  }
  if (isFinalCollabRound) {
    dynamicTurnReminders.add(
      finalTurn ? composePeerCollabTurnReminder(finalTurn) : PEER_COLLAB_FINAL_ROUND_GUIDANCE,
    )
  }
  return { isFinalCollabRound, staticListenerReminders, dynamicTurnReminders }
}

export function collectSessionInjectedMessageIds(session?: Session): Set<string> {
  const ids = new Set<string>()
  if (!session || typeof session.snapshotEvents !== 'function') return ids
  for (const ev of session.snapshotEvents()) {
    const raw = ev as { type?: unknown; data?: Record<string, unknown> }
    if (raw.type === 'user/message') {
      const data = raw.data as
        | {
            content?: ReadonlyArray<{ type?: unknown; text?: unknown }>
            message?: { content?: ReadonlyArray<{ type?: unknown; text?: unknown }> }
          }
        | undefined
      const blocks = data?.content ?? data?.message?.content ?? []
      for (const b of blocks) {
        if (b && b.type === 'text' && typeof b.text === 'string') {
          extractInjectedLarkMessageIdsFromText(b.text, ids)
        }
      }
      continue
    }
    if (isSentMessagePluginRecordType(raw.type)) {
      const msgId = raw.data?.messageId
      if (typeof msgId === 'string' && msgId.trim()) ids.add(msgId.trim())
      continue
    }
    if (raw.type === 'plugin/record' && isSentMessagePluginRecordType(raw.data?.type)) {
      const payload = raw.data?.data as { messageId?: unknown } | undefined
      if (typeof payload?.messageId === 'string' && payload.messageId.trim()) {
        ids.add(payload.messageId.trim())
      }
    }
  }
  return ids
}

export function collectSessionRecentContextImageIds(session?: Session): Set<string> {
  const ids = new Set<string>()
  if (!session || typeof session.snapshotEvents !== 'function') return ids
  for (const ev of session.snapshotEvents()) {
    const raw = ev as { type?: unknown; data?: Record<string, unknown> }
    if (raw.type !== 'user/message') continue
    const data = raw.data as
      | {
          content?: ReadonlyArray<{ type?: unknown; text?: unknown }>
          message?: { content?: ReadonlyArray<{ type?: unknown; text?: unknown }> }
        }
      | undefined
    const blocks = data?.content ?? data?.message?.content ?? []
    for (const b of blocks) {
      if (b && b.type === 'text' && typeof b.text === 'string') {
        extractRecentContextImageMessageIdsFromText(b.text, ids)
      }
    }
  }
  return ids
}

export const MAX_SENT_MESSAGE_IDS_PER_SESSION = 500

/**
 * Hydrates inbound turn payloads: resolves sender identity/telemetry, backfills
 * cold triage history, tracks injected/sent Feishu message IDs for quote dedup,
 * enforces bounded image admission, and assembles prompt blocks.
 */
export class InboundPayloadHydrator {
  private readonly sentMessageIdsBySession = new Map<string, Set<string>>()

  constructor(private readonly host: InboundPipelineHost) {}

  resolveTelemetrySender(
    botId: string,
    transport: LarkBotTransport,
    msg?: InboundLarkMessage,
    resolvedName?: string,
  ): {
    readonly senderId?: string
    readonly senderName?: string
    readonly senderType?: 'user' | 'bot'
  } {
    if (!msg) {
      const fallbackName = resolvedName?.trim()
      return fallbackName ? { senderName: fallbackName, senderType: 'user' } : {}
    }
    const openId = msg.senderOpenId?.trim() || ''
    const cached =
      openId && typeof transport.getCachedUserProfile === 'function'
        ? transport.getCachedUserProfile(openId)
        : undefined
    const stored =
      openId && (!cached?.name || !cached?.unionId || !cached?.avatarUrl)
        ? this.host.store.getSenderProfile?.(botId, openId)
        : undefined
    const unionId = msg.senderUnionId?.trim() || cached?.unionId?.trim() || stored?.unionId?.trim() || ''
    const senderType: 'user' | 'bot' = msg.senderType === 'bot' ? 'bot' : 'user'
    const peerBot =
      senderType === 'bot' && openId
        ? this.host.connections.listBotStatuses?.().find((s) => s.botOpenId === openId)
        : undefined
    const cleanName =
      resolvedName?.trim() ||
      cached?.name?.trim() ||
      stored?.name?.trim() ||
      peerBot?.name?.trim() ||
      ''
    const avatarUrl = cached?.avatarUrl || stored?.avatarUrl || peerBot?.avatarUrl
    const senderId = unionId || openId
    if (openId && (unionId || cleanName || avatarUrl || senderType === 'bot')) {
      this.host.store.upsertSenderProfile?.({
        botId,
        openId,
        ...(unionId ? { unionId } : {}),
        ...(cleanName ? { name: cleanName } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        senderType,
      })
    }
    return {
      ...(senderId ? { senderId } : {}),
      ...(cleanName ? { senderName: cleanName } : {}),
      ...(senderId || cleanName ? { senderType } : {}),
    }
  }

  async resolveSenderName(
    botId: string,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
  ): Promise<string | undefined> {
    const openId = msg.senderOpenId?.trim()
    if (!openId) return undefined
    const isGroupChat = msg.chatType !== 'p2p' && Boolean(msg.chatId?.trim())

    if (msg.senderType === 'bot') {
      const groupProfile =
        isGroupChat && typeof this.host.connections.resolveGroupMemberProfile === 'function'
          ? await this.host.connections
              .resolveGroupMemberProfile(botId, msg.chatId, openId, { includeAvatars: false })
              .catch(() => undefined)
          : undefined
      const peerBot = this.host.connections
        .listBotStatuses?.()
        .find((s) => s.botOpenId === openId)
      const cleanName = groupProfile?.name?.trim() || peerBot?.name?.trim() || undefined
      const avatarUrl = groupProfile?.avatarUrl || peerBot?.avatarUrl
      const unionId = msg.senderUnionId?.trim() || undefined
      if (unionId || cleanName || avatarUrl) {
        this.host.store.upsertSenderProfile?.({
          botId,
          openId,
          ...(unionId ? { unionId } : {}),
          ...(cleanName ? { name: cleanName } : {}),
          ...(avatarUrl ? { avatarUrl } : {}),
          senderType: 'bot',
        })
      }
      return cleanName
    }

    const summary =
      typeof transport.resolveUserSummary === 'function'
        ? await transport.resolveUserSummary(openId).catch(() => undefined)
        : undefined
    let cleanName = summary?.name && summary.name !== openId ? summary.name.trim() : undefined
    let avatarUrl = summary?.avatarUrl
    const unionId = msg.senderUnionId?.trim() || summary?.unionId?.trim() || undefined

    // Fallback to group member directory when Contact API is outside app scope (e.g. 41050)
    if (
      !cleanName &&
      isGroupChat &&
      typeof this.host.connections.resolveGroupMemberProfile === 'function'
    ) {
      const groupProfile = await this.host.connections
        .resolveGroupMemberProfile(botId, msg.chatId, openId, { includeAvatars: false })
        .catch(() => undefined)
      if (groupProfile?.name?.trim()) {
        cleanName = groupProfile.name.trim()
      }
      if (!avatarUrl && groupProfile?.avatarUrl) {
        avatarUrl = groupProfile.avatarUrl
      }
    }

    if (unionId || cleanName || avatarUrl) {
      this.host.store.upsertSenderProfile?.({
        botId,
        openId,
        ...(unionId ? { unionId } : {}),
        ...(cleanName ? { name: cleanName } : {}),
        ...(avatarUrl ? { avatarUrl } : {}),
        senderType: 'user',
      })
    }
    return cleanName
  }

  async hydrateTriageContextIfNeeded(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly routerConfig: EffectiveRouterConfig
    readonly chatScopeKey: string
  }): Promise<void> {
    const triage = this.host.triage
    if (!triage || input.routerConfig.recentMessageCount <= 0) return
    if (typeof input.transport.listMessages !== 'function') return

    const ttlMs = input.routerConfig.contextTtlMinutes * 60_000
    const maxCount = input.routerConfig.recentMessageCount
    const botOpenId = input.transport.state?.botOpenId ?? input.msg.botOpenId
    const threadAnchor = input.msg.threadId ?? input.msg.rootId
    const targetScopeKey = threadAnchor ? input.decision.routeKey : input.chatScopeKey

    if (triage.context.hasHydratedScope(targetScopeKey)) return
    const existing = triage.context.getRecentMessages(
      threadAnchor ? input.decision.routeKey : '',
      threadAnchor ? '' : input.chatScopeKey,
      { ttlMs, maxCount },
    )
    if (existing.length >= maxCount) {
      triage.context.markScopeHydrated(targetScopeKey)
      return
    }

    const fetchWithTimeout = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        return await Promise.race([
          input.transport.listMessages({
            chatId: input.msg.chatId,
            ...(threadAnchor ? { threadId: threadAnchor } : {}),
            limit: Math.min(maxCount + 4, 20),
          }),
          new Promise<undefined>((resolve) => {
            timer = setTimeout(() => resolve(undefined), TRIAGE_HISTORY_BACKFILL_TIMEOUT_MS)
            timer.unref?.()
          }),
        ])
      } catch {
        return undefined
      } finally {
        if (timer) clearTimeout(timer)
      }
    }

    const fetched = await fetchWithTimeout()
    triage.context.markScopeHydrated(targetScopeKey)
    if (!fetched || fetched.length === 0) return

    const nowMs = Date.now()
    const entries: TriageHistoryEntry[] = []
    for (const item of fetched) {
      if (!item.messageId || item.messageId === input.msg.messageId) continue
      const text = item.text?.trim()
      if (!text) continue
      const ts = item.createTimeMs || nowMs
      if (nowMs - ts > 24 * 60 * 60_000) continue
      const isSelfBot =
        item.senderType === 'bot' &&
        Boolean(
          (botOpenId && item.senderOpenId === botOpenId) ||
            item.senderOpenId === input.bot.larkAppId,
        )
      const imageKeys = sanitizeHistoryImageKeys(
        (item.resources ?? [])
          .filter((r) => r.type === 'image' && typeof r.key === 'string')
          .map((r) => r.key),
      )
      entries.push({
        role: isSelfBot ? 'worker' : 'user',
        ...(!isSelfBot && item.senderOpenId ? { senderOpenId: item.senderOpenId } : {}),
        ...(!isSelfBot && item.senderName ? { senderName: item.senderName } : {}),
        text,
        timestampMs: ts,
        messageId: item.messageId,
        ...(imageKeys ? { imageKeys } : {}),
      })
    }
    if (entries.length > 0) {
      triage.context.hydrateScopeHistory(targetScopeKey, entries, nowMs)
    }
  }

  collectInjectedMessageIds(sessionId?: string, session?: Session): Set<string> {
    const ids = collectSessionInjectedMessageIds(session)
    if (sessionId) {
      const mem = this.sentMessageIdsBySession.get(sessionId)
      if (mem) {
        for (const id of mem) ids.add(id)
      }
    }
    return ids
  }

  isMessageAlreadyInRouteSession(routeKey: string, messageId: string): boolean {
    const cleanId = messageId.trim()
    if (!cleanId) return false
    const binding = this.host.store.getBinding(routeKey)
    if (!binding) return false
    const liveAgent = this.host.ctx.agents?.get?.(binding.sessionId as never)
    const ids = this.collectInjectedMessageIds(binding.sessionId, liveAgent?.session)
    return ids.has(cleanId)
  }

  /** Collects all Feishu message IDs already present in a route's active session (including prior auto-attached context images). */
  collectRouteSessionMessageIds(routeKey: string): Set<string> {
    const binding = this.host.store.getBinding(routeKey)
    if (!binding) return new Set()
    const liveAgent = this.host.ctx.agents?.get?.(binding.sessionId as never)
    const ids = this.collectInjectedMessageIds(binding.sessionId, liveAgent?.session)
    for (const id of collectSessionRecentContextImageIds(liveAgent?.session)) {
      ids.add(id)
    }
    return ids
  }

  recordSentLarkMessage(
    sessionId: string | undefined,
    session: Session | undefined,
    messageId: string | undefined,
  ): void {
    const cleanId = messageId?.trim()
    if (!cleanId) return
    const sid = sessionId?.trim() || (session?.id as string | undefined)
    if (sid) {
      let bucket = this.sentMessageIdsBySession.get(sid)
      if (!bucket) {
        bucket = new Set<string>()
        this.sentMessageIdsBySession.set(sid, bucket)
        if (this.sentMessageIdsBySession.size > MAX_TRACKED_SESSIONS) {
          const oldest = this.sentMessageIdsBySession.keys().next().value
          if (oldest) this.sentMessageIdsBySession.delete(oldest)
        }
      } else {
        this.sentMessageIdsBySession.delete(sid)
        this.sentMessageIdsBySession.set(sid, bucket)
      }
      if (bucket.has(cleanId)) {
        bucket.delete(cleanId)
      }
      bucket.add(cleanId)
      while (bucket.size > MAX_SENT_MESSAGE_IDS_PER_SESSION) {
        const oldestId = bucket.values().next().value
        if (oldestId === undefined) break
        bucket.delete(oldestId)
      }
    }
    if (!session) return
    try {
      appendPluginRecord(session, LARK_SENT_MESSAGE_RECORD_TYPE, { messageId: cleanId })
    } catch {
      // Best-effort durable dedup tracking; never fail reply delivery.
    }
  }

  /**
   * Builds a clean user-only payload for mid-turn steering without repeating
   * `<system_reminder>`, `<lark_context>`, or `<user_message>` wrappers that
   * are already active for the running turn.
   */
  async buildMidTurnSteerContent(
    transport: LarkBotTransport,
    item: QueuedWorkerTurnItem,
    sessionId?: string,
    session?: Session,
  ): Promise<ContentBlock[]> {
    const sessionInjectedIds = this.collectInjectedMessageIds(sessionId, session)
    const quoteAlreadyInSession = Boolean(
      item.msg.parentId && sessionInjectedIds.has(item.msg.parentId),
    )
    const quote = item.prefetchedQuote
    const unseenQuote = quoteAlreadyInSession || quoteRecalled(transport, quote) ? undefined : quote

    const admittedQuoteBlocks: ContentBlock[] = []
    const admittedMessageBlocks: ContentBlock[] = []
    const seenImageKeys = new Set<string>()
    const admitTargets = async (
      targets: readonly ImageRefTarget[],
      dest: ContentBlock[],
    ): Promise<void> => {
      const remaining =
        MAX_BATCH_IMAGES - (admittedQuoteBlocks.length + admittedMessageBlocks.length)
      if (remaining <= 0) return
      const pending: ImageRefTarget[] = []
      for (const t of targets) {
        if (pending.length >= remaining) break
        const k = `${t.messageId}:${t.imageKey}`
        if (seenImageKeys.has(k)) continue
        seenImageKeys.add(k)
        pending.push(t)
      }
      if (pending.length === 0) return
      const admitted = await item.mediaCache.admitImages(this.host.ctx, transport, pending)
      dest.push(...admitted.blocks)
    }

    if (unseenQuote && unseenQuote.imageKeys.length > 0 && !sessionInjectedIds.has(unseenQuote.messageId)) {
      await admitTargets(
        unseenQuote.imageKeys.map((imageKey) => ({
          messageId: unseenQuote.messageId,
          imageKey,
        })),
        admittedQuoteBlocks,
      )
    }
    if (item.extraImageTargets && item.extraImageTargets.length > 0) {
      await admitTargets(item.extraImageTargets, admittedMessageBlocks)
    }
    if (item.msg.imageKeys.length > 0) {
      await admitTargets(
        item.msg.imageKeys.map((imageKey) => ({
          messageId: item.msg.messageId,
          imageKey,
        })),
        admittedMessageBlocks,
      )
    }

    const activeQuote = quoteRecalled(transport, unseenQuote) ? undefined : unseenQuote
    const rawUserText = item.decision.userText.trim()
    const rawQuoteText = activeQuote?.text?.trim() ?? ''
    const maxQuoteChars = 4000
    const quoteBody =
      rawQuoteText.length > maxQuoteChars
        ? `${rawQuoteText.slice(0, maxQuoteChars)}…`
        : rawQuoteText
    const quotePrefix = quoteBody
      ? activeQuote?.senderName
        ? `> ${activeQuote.senderName}: ${quoteBody}`
        : `> ${quoteBody}`
      : ''

    let text = rawUserText
    if (quotePrefix) {
      text =
        rawUserText && rawUserText !== '[引用补充]'
          ? `${quotePrefix}\n\n${rawUserText}`
          : quotePrefix
    }
    const imageBlocks = activeQuote ? [...admittedQuoteBlocks, ...admittedMessageBlocks] : admittedMessageBlocks
    if (imageBlocks.length > 0 && (text === '[图片消息]' || text === '[引用补充]')) {
      text = ''
    }
    if (!text && imageBlocks.length === 0) {
      text = rawUserText || '[空消息]'
    }

    return [...(text ? [{ type: 'text' as const, text }] : []), ...imageBlocks]
  }

  private resolveCollabPromptHints(input: {
    readonly botId: string
    readonly chatType: InboundLarkMessage['chatType']
    readonly chatId: string
    readonly selfBotOpenId?: string
    readonly trigger: AgentDecision['trigger']
    readonly isNewSession: boolean
    readonly isFinalCollabRound: boolean
  }): {
    readonly firstTurnReminder?: string
    readonly followupNote?: string
    readonly teamManaged?: boolean
  } {
    if (input.chatType !== 'group' || input.trigger === 'peer-ask') return {}
    const roster = this.host.peerCollab?.resolvePromptCollabRoster?.({
      botId: input.botId,
      chatId: input.chatId,
      ...(input.selfBotOpenId ? { selfBotOpenId: input.selfBotOpenId } : {}),
    })
    if (!roster) return {}
    const promptInput = { ...roster, finalRound: input.isFinalCollabRound }
    if (input.isNewSession) {
      const firstTurnReminder = composeCollabPeersReminder(promptInput)
      return { firstTurnReminder, teamManaged: roster.teamManaged }
    }
    const followupNote = composeCollabPeersFollowupNote(promptInput)
    return followupNote ? { followupNote } : {}
  }

  private async loadBatchMedia(
    transport: LarkBotTransport,
    items: readonly QueuedWorkerTurnItem[],
    sessionInjectedIds: ReadonlySet<string>,
    batchOwnMessageIds: ReadonlySet<string>,
    sessionRecentContextImageIds: ReadonlySet<string>,
  ) {
    const admittedContextBlocks: ContentBlock[] = []
    let remaining = MAX_BATCH_IMAGES
    const admittedMessageBlocks: ContentBlock[] = []
    const seenImageKeys = new Set<string>()

    const collectFromCache = async (
      cache: InboundMediaCache,
      targets: readonly ImageRefTarget[],
      dest: ContentBlock[],
    ): Promise<ReadonlyMap<string, number>> => {
      if (remaining <= 0) return new Map()
      const pending: ImageRefTarget[] = []
      for (const t of targets) {
        if (pending.length >= remaining) break
        const k = `${t.messageId}:${t.imageKey}`
        if (seenImageKeys.has(k)) continue
        seenImageKeys.add(k)
        pending.push(t)
      }
      if (pending.length === 0) return new Map()
      const admitted = await cache.admitImages(this.host.ctx, transport, pending)
      remaining -= admitted.blocks.length
      dest.push(...admitted.blocks)
      return admitted.attachedByMessageId
    }

    const quoteImages = new Map<PrefetchedQuotedMessage, ContentBlock[]>()
    for (const item of items) {
      const quote = item.prefetchedQuote
      if (!quote?.imageKeys.length || quoteRecalled(transport, quote)) continue
      const { messageId } = quote
      if (sessionInjectedIds.has(messageId) || batchOwnMessageIds.has(messageId)) continue
      const blocks: ContentBlock[] = []
      await collectFromCache(
        item.mediaCache,
        quote.imageKeys.map(imageKey => ({ messageId, imageKey })),
        blocks,
      )
      if (blocks.length) quoteImages.set(quote, blocks)
    }
    for (const item of items) {
      if (item.extraImageTargets && item.extraImageTargets.length > 0) {
        await collectFromCache(item.mediaCache, item.extraImageTargets, admittedMessageBlocks)
      }
      if (item.msg.imageKeys.length > 0) {
        await collectFromCache(
          item.mediaCache,
          item.msg.imageKeys.map((imageKey) => ({
            messageId: item.msg.messageId,
            imageKey,
          })),
          admittedMessageBlocks,
        )
      }
    }

    const recentContextRefs: RecentContextImageRef[] = []
    const recentContextAttachedByMessageId = new Map<string, number>()
    for (const item of items) {
      if (!item.recentContextImages || item.recentContextImages.length === 0) continue
      const eligibleRefs = item.recentContextImages.filter(
        (ref) =>
          !sessionInjectedIds.has(ref.messageId) &&
          !sessionRecentContextImageIds.has(ref.messageId) &&
          !batchOwnMessageIds.has(ref.messageId),
      )
      if (eligibleRefs.length === 0) continue
      recentContextRefs.push(...eligibleRefs)
      const attachedByMessageId = await collectFromCache(
        item.mediaCache,
        eligibleRefs,
        admittedContextBlocks,
      )
      for (const [msgId, count] of attachedByMessageId) {
        recentContextAttachedByMessageId.set(
          msgId,
          (recentContextAttachedByMessageId.get(msgId) ?? 0) + count,
        )
      }
    }
    const recentContextImageSummaries = buildAttachedRecentContextImageSummaries(
      recentContextRefs,
      recentContextAttachedByMessageId,
    )

    return { quoteImages, admittedContextBlocks, admittedMessageBlocks, recentContextImageSummaries }
  }

  async buildBatchPrompt(
    ...args: Parameters<InboundPayloadHydrator['prepareBatchPrompt']>
  ): Promise<ContentBlock[]> {
    const render = await this.prepareBatchPrompt(...args)
    return render()
  }

  async prepareBatchPrompt(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    items: readonly QueuedWorkerTurnItem[],
    effectiveDecision: AgentDecision,
    isNewSession: boolean,
    resolvedChatName?: string,
    sessionId?: string,
    session?: Session,
    options?: { readonly leadingSlashCommand?: string },
  ): Promise<() => ContentBlock[]> {
    const primary = items[items.length - 1]!
    const sessionInjectedIds = isNewSession
      ? new Set<string>()
      : this.collectInjectedMessageIds(sessionId, session)
    const batchOwnMessageIds = new Set<string>(
      items.map((item) => item.msg.messageId).filter((id): id is string => Boolean(id)),
    )
    const earlierBatchMessageIds = new Set<string>(
      items
        .slice(0, -1)
        .map((item) => item.msg.messageId)
        .filter((id): id is string => Boolean(id)),
    )
    const primaryQuoteAlreadyInSession = Boolean(
      primary.msg.parentId &&
        (sessionInjectedIds.has(primary.msg.parentId) ||
          earlierBatchMessageIds.has(primary.msg.parentId)),
    )

    const media = await this.loadBatchMedia(
      transport, items, sessionInjectedIds, batchOwnMessageIds,
      isNewSession ? new Set() : collectSessionRecentContextImageIds(session),
    )

    // Agent reacquisition and swarm setup may still await after media is ready.
    return () => this.renderBatchPrompt({
      bot, transport, items, effectiveDecision, isNewSession, resolvedChatName, sessionId,
      leadingSlashCommand: options?.leadingSlashCommand, primaryQuoteAlreadyInSession, media,
    })
  }

  private renderBatchPrompt(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly items: readonly QueuedWorkerTurnItem[]
    readonly effectiveDecision: AgentDecision
    readonly isNewSession: boolean
    readonly resolvedChatName?: string
    readonly sessionId?: string
    readonly leadingSlashCommand?: string
    readonly primaryQuoteAlreadyInSession: boolean
    readonly media: Awaited<ReturnType<InboundPayloadHydrator['loadBatchMedia']>>
  }): ContentBlock[] {
    const { bot, transport, items, effectiveDecision, isNewSession, resolvedChatName, sessionId,
      leadingSlashCommand, primaryQuoteAlreadyInSession, media } = input
    const { quoteImages, admittedContextBlocks, admittedMessageBlocks, recentContextImageSummaries } = media
    const primary = items[items.length - 1]!
    const source = primary.prefetchedQuote ?? (primary.msg.parentId ? { messageId: primary.msg.parentId } : undefined)
    const recalled = quoteRecalled(transport, source)
    const currentQuote = recalled ? undefined : primary.prefetchedQuote
    const primaryQuote = primaryQuoteAlreadyInSession ? undefined : currentQuote
    const visibleQuoteImages = [...quoteImages].flatMap(([quote, blocks]) =>
      (quote === primary.prefetchedQuote ? recalled : quoteRecalled(transport, quote)) ? [] : blocks,
    )
    const reminders: string[] = []
    const { isFinalCollabRound, staticListenerReminders, dynamicTurnReminders } =
      collectBatchReminders(items, effectiveDecision)

    const collabHints = this.resolveCollabPromptHints({
      botId: bot.id,
      trigger: effectiveDecision.trigger,
      chatType: primary.msg.chatType,
      chatId: primary.msg.chatId,
      ...(transport.state?.botOpenId ?? primary.msg.botOpenId
        ? { selfBotOpenId: transport.state?.botOpenId ?? primary.msg.botOpenId }
        : {}),
      isNewSession,
      isFinalCollabRound,
    })

    // First-turn prompt-cache layout: keep high-stability static blocks first
    // (<role> -> <proactive> -> <collab_peers> -> <listener>), followed by
    // per-session / per-turn dynamic blocks (<memory> -> handoff -> recovery -> <lark_context>).
    if (isNewSession && effectiveDecision.roleReminder) {
      reminders.push(effectiveDecision.roleReminder)
    }
    if (isNewSession) {
      const proactiveReminder = composeProactiveSessionReminder({
        botId: bot.id,
        workingDir: effectiveDecision.workingDir,
        config: bot.experimental.proactive,
      })
      if (proactiveReminder) reminders.push(proactiveReminder)
    }
    if (collabHints.firstTurnReminder) {
      reminders.push(collabHints.firstTurnReminder)
    }
    if (isNewSession && staticListenerReminders.size > 0) {
      reminders.push(...staticListenerReminders)
    }
    if (isNewSession) {
      const memoryQueryParts = [
        ...items.map((item) => item.decision.userText.trim()).filter(Boolean),
        currentQuote?.text?.trim() ?? '',
      ].filter(Boolean)
      const memoryQueryText = memoryQueryParts.join('\n') || undefined

      const inMultiTeamContext = Boolean(
        primary.msg.chatType === 'group' &&
          (collabHints.teamManaged ??
            this.host.store.inspectEffectiveGroup?.(bot.id, primary.msg.chatId)?.managed),
      )
      const memoryReminder = this.host.memory?.composeFirstTurnReminder(
        {
          botId: bot.id,
          chatId: primary.msg.chatId,
          workingDir: effectiveDecision.workingDir,
        },
        {
          includeWhenEmpty: Boolean(bot.experimental.dreaming.enabled),
          ...(memoryQueryText ? { queryText: memoryQueryText } : {}),
          ...(inMultiTeamContext ? { inMultiTeamContext: true } : {}),
        },
      )
      if (memoryReminder) reminders.push(memoryReminder)
    }

    const handoffTurns = items.flatMap((i) => i.handoffTurns ?? [])
    const handoffReminder = composeRouterHandoffReminder(handoffTurns)
    if (handoffReminder) reminders.push(handoffReminder)

    for (const item of items) {
      if (item.recoveryReminder) reminders.push(item.recoveryReminder)
    }

    const live = liveReminder(bot, sessionId, effectiveDecision.trigger, primary.decision.userText,
      primary.msg, this.host.store)
    if (live) reminders.push(live)
    reminders.push(
      composeLarkContextReminder({
        bot,
        botOpenId: transport.state?.botOpenId ?? primary.msg.botOpenId,
        ...(sessionId ? { sessionId } : {}),
        msg: recalled ? { ...primary.msg, parentId: undefined } : primary.msg,
        ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
        ...(primary.senderName ? { senderName: primary.senderName } : {}),
        trigger: effectiveDecision.trigger,
        allowSilentEmptyReply: effectiveDecision.allowSilentEmptyReply,
        replyMode: effectiveDecision.replyMode,
        useCard: effectiveDecision.useCard,
        includeFullGuide: isNewSession,
        finalCollabRound: isFinalCollabRound,
        ...(collabHints.followupNote ? { collabFollowupNote: collabHints.followupNote } : {}),
        ...(primaryQuoteAlreadyInSession ? { quoteAlreadyInSession: true } : {}),
        ...(primaryQuote
          ? {
              prefetchedQuote: {
                messageId: primaryQuote.messageId,
                msgType: primaryQuote.msgType,
                ...(primaryQuote.senderName ? { senderName: primaryQuote.senderName } : {}),
                ...(primaryQuote.senderType ? { senderType: primaryQuote.senderType } : {}),
                ...(primaryQuote.text ? { text: primaryQuote.text } : {}),
                imageCount: primaryQuote.imageKeys.length,
                attachedImageCount: quoteImages.get(primaryQuote)?.length ?? 0,
                hasUnfetchedResources: primaryQuote.hasNonImageResources,
              },
            }
          : {}),
        ...(recentContextImageSummaries.length > 0
          ? { recentContextImages: recentContextImageSummaries }
          : {}),
      }),
    )

    if (!isNewSession && staticListenerReminders.size > 0) {
      reminders.push(...staticListenerReminders)
    }
    reminders.push(...dynamicTurnReminders)

    const combinedUserText =
      items.length === 1
        ? primary.decision.userText
        : composeCoalescedUserText(
            items.map((item) => ({
              messageId: item.msg.messageId,
              ...(item.senderName ? { senderName: item.senderName } : {}),
              ...(item.msg.senderOpenId ? { senderOpenId: item.msg.senderOpenId } : {}),
              text: item.decision.userText,
              timestampMs: item.msg.createTimeMs,
            })),
          )

    const text = composeTurnPrompt(
      reminders,
      combinedUserText,
      leadingSlashCommand ? { leadingSlashCommand } : undefined,
    )
    return [
      { type: 'text', text },
      ...admittedContextBlocks,
      ...visibleQuoteImages,
      ...admittedMessageBlocks,
    ]
  }

  /**
   * Merges a debounced burst of passive-listener messages into a single
   * coalesced inbound payload, preserving mentions, reminders, extra images,
   * and triage context entries for earlier messages in the burst.
   */
  async mergeDebouncedListenerBatch(live: readonly DebouncedInboundItem[]): Promise<{
    readonly mergedMsg: InboundLarkMessage
    readonly mergedDecision: AgentDecision
    readonly debouncedOptions: DebouncedTurnRunOptions
    readonly resolvedChatName?: string
  }> {
    const head = live[0]!
    const tail = live[live.length - 1]!
    const senderNames = await Promise.all(
      live.map((item) => this.resolveSenderName(item.bot.id, item.transport, item.msg)),
    )

    const mergedUserText = composeDebouncedListenerUserText(
      live.map((item, idx) => ({
        messageId: item.msg.messageId,
        ...(senderNames[idx] ? { senderName: senderNames[idx] } : {}),
        ...(item.msg.senderOpenId ? { senderOpenId: item.msg.senderOpenId } : {}),
        text: item.decision.userText,
      })),
    )

    const seenReminders = new Set<string>()
    const mergedReminders: string[] = []
    for (const item of live) {
      for (const r of item.decision.turnReminders) {
        if (!seenReminders.has(r)) {
          seenReminders.add(r)
          mergedReminders.push(r)
        }
      }
    }

    const seenMentions = new Set<string>()
    const mergedMentions = [...tail.msg.mentions]
    for (const m of tail.msg.mentions) {
      seenMentions.add(m.openId || m.key)
    }
    for (let i = 0; i < live.length - 1; i += 1) {
      for (const m of live[i]!.msg.mentions) {
        const key = m.openId || m.key
        if (!seenMentions.has(key)) {
          seenMentions.add(key)
          mergedMentions.push(m)
        }
      }
    }

    const extraImageTargets: ImageRefTarget[] = []
    for (let i = 0; i < live.length - 1; i += 1) {
      const item = live[i]!
      for (const imageKey of item.msg.imageKeys) {
        extraImageTargets.push({ messageId: item.msg.messageId, imageKey })
      }
      if (this.host.triage && item.msg.chatType === 'group') {
        const earlierImageKeys = sanitizeHistoryImageKeys(item.msg.imageKeys)
        this.host.triage.context.recordChatMessage(
          `chat:${item.bot.id}:${item.msg.chatId}`,
          {
            role: 'user',
            ...(item.msg.senderOpenId ? { senderOpenId: item.msg.senderOpenId } : {}),
            ...(senderNames[i] ? { senderName: senderNames[i] } : {}),
            text: item.decision.userText,
            timestampMs: item.receivedAtMs,
            messageId: item.msg.messageId,
            ...(earlierImageKeys ? { imageKeys: earlierImageKeys } : {}),
          },
          { now: item.receivedAtMs },
        )
      }
    }

    const mergedMsg: InboundLarkMessage = {
      ...tail.msg,
      mentions: mergedMentions,
    }
    const mergedDecision: AgentDecision = {
      ...tail.decision,
      allowSilentEmptyReply: live.every((i) => i.decision.allowSilentEmptyReply),
      autoCloseAfterCompletion: live.every((i) => i.decision.autoCloseAfterCompletion),
      turnReminders: mergedReminders,
      userText: mergedUserText,
      promptText: composeTurnPrompt(mergedReminders, mergedUserText),
    }

    const resolvedChatName =
      mergedDecision.chatName || this.host.store.resolveChatName(tail.bot.id, tail.msg.chatId)
    return {
      mergedMsg,
      mergedDecision,
      ...(resolvedChatName ? { resolvedChatName } : {}),
      debouncedOptions: {
        ...(extraImageTargets.length > 0 ? { extraImageTargets } : {}),
        debouncedCount: live.length,
        startedAtMs: head.receivedAtMs,
      },
    }
  }
}
