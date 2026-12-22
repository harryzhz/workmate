import type { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import {
  TOPIC_STATUS_EMOJI,
  deriveHeuristicTopicTitle,
  extractRouteScope,
  hasInjectedPromptMarkup,
  normalizeTopicTitle,
  resolveEffectiveReactionEmoji,
  resolveEffectiveTopicStatusReaction,
  type GroupReplyMode,
  type GroupSessionMode,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type SendLarkReplyResult,
  type TopicStatus,
} from '@workmate/channel-lark'
import type { ChatTopicRecord, ResolveChatTopicLookup } from '../storage/topic-repo.js'
import type { LarkBridgeStore } from '../store.js'

export type TopicChangeKind =
  | 'created'
  | 'updated'
  | 'title_changed'
  | 'status_changed'
  | 'summary_updated'

export interface TopicChangeEvent {
  readonly kind: TopicChangeKind
  readonly chatId: string
  readonly topicAnchor: string
  readonly topic: ChatTopicRecord
  readonly previousStatus?: TopicStatus
  readonly previousTitle?: string
  readonly timestampMs: number
}

export interface TopicExecutingTurnLike {
  readonly botId: string
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly routeKey: string
  readonly sessionMode?: GroupSessionMode | 'p2p' | string
  readonly replyMode?: GroupReplyMode
  readonly messageId?: string
  readonly rootId?: string
  readonly threadId?: string
  readonly replyToMessageId?: string
  readonly senderType?: 'user' | 'bot'
  readonly senderOpenId?: string
  readonly senderName?: string
  readonly originHumanOpenId?: string
  readonly originHumanName?: string
}

export interface TopicServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly getTransport: (botId: string) => LarkBotTransport | undefined
  readonly getExecutingTurnContext?: (sessionId: string) => TopicExecutingTurnLike | undefined
  readonly claimActiveTurnReaction?: (input: {
    readonly sessionId: string
    readonly botId: string
    readonly messageId: string
  }) => { readonly reactionId: string } | undefined
  readonly hasPendingInteractionForSession?: (sessionId: string) => boolean
  readonly isDisposed?: () => boolean
}

export interface TopicEligibilityInput {
  readonly chatType?: string
  readonly sessionMode?: GroupSessionMode | 'p2p' | string
  readonly routeKey?: string
  readonly threadId?: string
  readonly rootId?: string
}

export interface ResolvedTopicAnchorInfo {
  readonly topicAnchor: string
  readonly rootMessageId?: string
  readonly threadId?: string
}

interface TitleServiceLike {
  readonly rename?: (s: Session, nextTitle: string) => unknown
}

function isRealFeishuMessageId(raw: string | undefined): raw is string {
  const clean = raw?.trim() ?? ''
  if (!clean) return false
  if (clean.startsWith('local_handoff_')) return false
  if (clean.startsWith('omt_')) return false
  if (clean === 'chat' || clean === 'p2p' || clean.startsWith('msg:') || clean.startsWith('schedule:')) {
    return false
  }
  return true
}

function isNativeThreadId(raw: string | undefined): raw is string {
  const clean = raw?.trim() ?? ''
  return clean.startsWith('omt_')
}

/**
 * Pure check enforcing the topic scope boundary:
 * only Feishu group thread conversations enter `chat_topics` and reply footers;
 * P2P chats, chat-wide single-track (`sessionMode === 'chat'`), and stateless
 * `per_message` turns are excluded.
 */
export function isGroupTopicEligible(input: TopicEligibilityInput): boolean {
  if (input.chatType !== 'group') return false
  if (input.sessionMode === 'chat' || input.sessionMode === 'per_message') return false
  if (input.sessionMode === 'thread') return true

  const scope = input.routeKey ? extractRouteScope(input.routeKey).trim() : ''
  if (
    scope === 'chat' ||
    scope === 'p2p' ||
    scope.startsWith('msg:') ||
    scope.startsWith('schedule:')
  ) {
    return false
  }
  return Boolean(input.threadId?.trim() || input.rootId?.trim() || scope.startsWith('om_') || scope.startsWith('omt_'))
}

/**
 * Resolves canonical `(topicAnchor, rootMessageId, threadId)` for a group topic.
 * Always prefers the root message `om_*` as `topicAnchor` so first-turn creation
 * and follow-up replies converge on one row without duplication.
 */
export function resolveCanonicalTopicAnchor(input: {
  readonly sentRootId?: string
  readonly sentThreadId?: string
  readonly sentMessageId?: string
  readonly rootId?: string
  readonly threadId?: string
  readonly replyAnchorMessageId?: string
  readonly messageId?: string
  readonly replyMode?: GroupReplyMode
  readonly routeKey?: string
}): ResolvedTopicAnchorInfo | undefined {
  const threadId = [input.sentThreadId, input.threadId].find(isNativeThreadId)?.trim()

  // Replying `reply_in_thread: true` (`new-topic`) to a main-stream quote reply spawns a
  // brand-new Feishu thread rooted at `msg.messageId`, NOT the quoted `msg.rootId`.
  const spawnsIndependentTopicFromQuote =
    input.replyMode === 'new-topic' &&
    !input.threadId &&
    !input.sentRootId &&
    Boolean(input.rootId)

  const rootCandidates = spawnsIndependentTopicFromQuote
    ? [input.replyAnchorMessageId, input.messageId, input.sentMessageId]
    : input.threadId && input.rootId
      ? [input.rootId, input.sentRootId, input.replyAnchorMessageId, input.messageId]
      : [input.sentRootId, input.rootId, input.replyAnchorMessageId, input.messageId]

  const rootMessageId = rootCandidates.find(isRealFeishuMessageId)?.trim()
  const routeScope = input.routeKey ? extractRouteScope(input.routeKey).trim() : ''
  const routeScopeMsg = isRealFeishuMessageId(routeScope) ? routeScope : undefined
  const routeScopeThread = isNativeThreadId(routeScope) ? routeScope : undefined

  const effectiveRoot = rootMessageId ?? routeScopeMsg
  const effectiveThread = threadId ?? routeScopeThread
  const topicAnchor = effectiveRoot ?? effectiveThread ?? (isRealFeishuMessageId(input.sentMessageId) ? input.sentMessageId.trim() : undefined)
  if (!topicAnchor) return undefined

  return {
    topicAnchor,
    ...(effectiveRoot ? { rootMessageId: effectiveRoot } : {}),
    ...(effectiveThread ? { threadId: effectiveThread } : {}),
  }
}

/**
 * Coordinates Feishu group topic lifecycle:
 * - SSOT persistence via `TopicRepo`
 * - Heuristic / LLM / manual title precedence (`manual > llm > heuristic`)
 * - Single-owner (`owner_bot_id`) root-message status Emoji (`OnIt` / `OneSecond` / `DONE`)
 *   serialized per `(chatId, topicAnchor)` to eliminate reaction races
 * - `onTopicChanged` event hook for Phase 2 live topic boards
 */
export class TopicService {
  private readonly listeners = new Set<(event: TopicChangeEvent) => void>()
  private readonly reactionQueues = new Map<string, Promise<void>>()
  // One entry per live approval/question. Settlement releases the exact key,
  // even if another session has since become the latest one for this topic.
  private readonly pendingTopics = new Map<string, {
    chatId: string; topicAnchor: string; sessionId: string
  }>()
  private disposed = false

  constructor(private readonly host: TopicServiceHost) {}

  dispose(): void {
    this.disposed = true
    this.listeners.clear()
    this.reactionQueues.clear()
    this.pendingTopics.clear()
  }

  onTopicChanged(listener: (event: TopicChangeEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emitChange(event: TopicChangeEvent): void {
    if (this.disposed || this.listeners.size === 0) return
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (err) {
        this.host.ctx.logger?.warn?.(
          `[workmate][topics] onTopicChanged listener failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  /**
   * Resolves the unique owner bot responsible for root-message status reactions
   * (and Phase 2 group boards). In team-managed collaboration chats, the enabled
   * coordinator bot always owns the topic; otherwise the first responding bot owns it.
   */
  resolveOwnerBotId(chatId: string, fallbackBotId: string): string {
    const cleanChatId = chatId.trim()
    const cleanFallback = fallbackBotId.trim()
    const teamRepo = this.host.store.collabTeamRepo
    if (!cleanChatId || !teamRepo) return cleanFallback

    const binding = teamRepo.getBindingByChatId(cleanChatId)
    if (!binding?.enabled) return cleanFallback
    const team = teamRepo.getTeam(binding.teamId)
    if (!team) return cleanFallback

    const coordMemberId = binding.coordinatorMemberId.trim() || team.coordinatorMemberId.trim()
    if (!coordMemberId) return cleanFallback
    const coordMember = team.members.find(
      (m) => m.memberId === coordMemberId && binding.memberOverrides?.[m.memberId]?.enabled !== false,
    )
    if (!coordMember?.botId) return cleanFallback
    const coordBot = this.host.store.getBot(coordMember.botId)
    if (coordBot && coordBot.enabled) {
      return coordBot.id
    }
    return cleanFallback
  }

  /**
   * Keeps `existingOwnerBotId` only while that bot still exists and is enabled;
   * otherwise automatically re-resolves a live enabled owner bot for `chatId`
   * so deleted/disabled historical owners never permanently deadlock emoji sync.
   */
  resolveLiveOwnerBotId(
    chatId: string,
    existingOwnerBotId: string | undefined,
    fallbackBotId = '',
  ): string | undefined {
    const existingId = existingOwnerBotId?.trim() || ''
    if (existingId) {
      const existingBot = this.host.store.getBot(existingId)
      if (existingBot && existingBot.enabled) {
        return existingBot.id
      }
    }

    const cleanChatId = chatId.trim()
    const cleanFallback = fallbackBotId.trim()
    const resolved = this.resolveOwnerBotId(cleanChatId, cleanFallback)
    if (resolved) {
      const resolvedBot = this.host.store.getBot(resolved)
      if (resolvedBot && resolvedBot.enabled) {
        return resolvedBot.id
      }
    }

    if (cleanFallback) {
      const fallbackBot = this.host.store.getBot(cleanFallback)
      if (fallbackBot && fallbackBot.enabled) {
        return fallbackBot.id
      }
    }

    if (cleanChatId) {
      const chatGroups = this.host.store
        .listGroups()
        .filter((g) => g.chatId === cleanChatId)
        .sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.botId.localeCompare(b.botId))
      for (const grp of chatGroups) {
        const candidate = this.host.store.getBot(grp.botId)
        if (candidate && candidate.enabled) {
          return candidate.id
        }
      }
    }

    return undefined
  }

  /**
   * Ensures `topic.ownerBotId` points to a currently existing & enabled bot,
   * persisting any healed owner to SQLite before emitting change events or syncing emoji.
   */
  private ensureLiveTopicOwner(
    topic: ChatTopicRecord,
    fallbackBotId?: string,
  ): ChatTopicRecord {
    const liveOwnerBotId = this.resolveLiveOwnerBotId(
      topic.chatId,
      topic.ownerBotId,
      fallbackBotId || topic.lastActorBotId || '',
    )
    if (!liveOwnerBotId || liveOwnerBotId === topic.ownerBotId) {
      return topic
    }
    return (
      this.host.store.topicRepo.updateOwnerBotId(
        topic.chatId,
        topic.topicAnchor,
        liveOwnerBotId,
      ) ?? { ...topic, ownerBotId: liveOwnerBotId }
    )
  }

  private resolveNewTopicOwnerBotId(chatId: string, fallbackBotId: string): string {
    return (
      this.resolveLiveOwnerBotId(chatId, undefined, fallbackBotId) ||
      this.resolveOwnerBotId(chatId, fallbackBotId)
    )
  }

  resolveTopic(chatId: string, lookup: ResolveChatTopicLookup): ChatTopicRecord | undefined {
    return this.host.store.topicRepo.resolveTopic(chatId, lookup)
  }

  isManagedStatusReaction(botId: string, messageId: string, reactionId: string): boolean {
    if (!botId || !messageId || !reactionId) return false
    return this.host.store.topicRepo.hasManagedStatusReaction(botId, messageId, reactionId)
  }

  /**
   * Resolves the compact topic title to display in a reply card/post footer BEFORE
   * sending the Feishu reply. Pure read + heuristic derivation (no DB write, so
   * silent skips or failed deliveries never pollute `chat_topics`).
   */
  resolveFooterTopicTitle(input: {
    readonly chatId: string
    readonly chatType?: string
    readonly sessionMode?: GroupSessionMode | string
    readonly replyMode?: GroupReplyMode
    readonly routeKey?: string
    readonly rootId?: string
    readonly threadId?: string
    readonly messageId?: string
    readonly replyAnchorMessageId?: string
    readonly sessionId?: string
    readonly userText?: string
    readonly rawText?: string
    readonly hasImages?: boolean
  }): string | undefined {
    if (
      !isGroupTopicEligible({
        ...(input.chatType ? { chatType: input.chatType } : {}),
        ...(input.sessionMode ? { sessionMode: input.sessionMode } : {}),
        ...(input.routeKey ? { routeKey: input.routeKey } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.rootId ? { rootId: input.rootId } : {}),
      })
    ) {
      return undefined
    }

    const anchorInfo = resolveCanonicalTopicAnchor({
      ...(input.rootId ? { rootId: input.rootId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.replyAnchorMessageId ? { replyAnchorMessageId: input.replyAnchorMessageId } : {}),
      ...(input.messageId ? { messageId: input.messageId } : {}),
      ...(input.replyMode ? { replyMode: input.replyMode } : {}),
      ...(input.routeKey ? { routeKey: input.routeKey } : {}),
    })

    const existing = this.host.store.topicRepo.resolveTopic(input.chatId, {
      ...(anchorInfo?.topicAnchor ? { topicAnchor: anchorInfo.topicAnchor } : {}),
      ...(anchorInfo?.rootMessageId ? { rootMessageId: anchorInfo.rootMessageId } : {}),
      ...(anchorInfo?.threadId ? { threadId: anchorInfo.threadId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    })
    if (existing?.title.trim()) {
      return existing.title.trim()
    }
    const derived = deriveHeuristicTopicTitle(input.userText || input.rawText, {
      ...(input.hasImages ? { hasImages: true } : {}),
    })
    return derived || undefined
  }

  private hasPending(chatId: string, topicAnchor: string): boolean {
    for (const [key, pending] of this.pendingTopics) {
      if (pending.chatId !== chatId || pending.topicAnchor !== topicAnchor) continue
      if (this.host.hasPendingInteractionForSession?.(pending.sessionId) !== false) return true
      this.pendingTopics.delete(key)
    }
    return false
  }

  /** Only a new, routed human message can implicitly reopen a completed topic. */
  async onHumanMessageInbound(input: {
    readonly msg: InboundLarkMessage
    readonly sessionMode?: GroupSessionMode
    readonly replyMode?: GroupReplyMode
    readonly routeKey?: string
    readonly sessionId?: string
  }): Promise<ChatTopicRecord | undefined> {
    const { msg } = input
    if (msg.senderType !== 'user') return undefined
    if (
      !isGroupTopicEligible({
        chatType: msg.chatType,
        ...(input.sessionMode ? { sessionMode: input.sessionMode } : {}),
        ...(input.routeKey ? { routeKey: input.routeKey } : {}),
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(msg.rootId ? { rootId: msg.rootId } : {}),
      })
    ) {
      return undefined
    }

    const anchorInfo = resolveCanonicalTopicAnchor({
      ...(msg.rootId ? { rootId: msg.rootId } : {}),
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      ...(msg.replyAnchorMessageId ? { replyAnchorMessageId: msg.replyAnchorMessageId } : {}),
      messageId: msg.messageId,
      ...(input.replyMode ? { replyMode: input.replyMode } : {}),
      ...(input.routeKey ? { routeKey: input.routeKey } : {}),
    })
    const existing = this.host.store.topicRepo.resolveTopic(msg.chatId, {
      ...(anchorInfo?.topicAnchor ? { topicAnchor: anchorInfo.topicAnchor } : {}),
      ...(anchorInfo?.rootMessageId ? { rootMessageId: anchorInfo.rootMessageId } : {}),
      ...(anchorInfo?.threadId ? { threadId: anchorInfo.threadId } : {}),
      ...(!anchorInfo && input.sessionId ? { sessionId: input.sessionId } : {}),
    })
    if (!existing || existing.status === 'active') return existing

    if (existing.status === 'done' && (
      !Number.isFinite(msg.createTimeMs) ||
      msg.createTimeMs <= (existing.closedAtMs ?? existing.updatedAtMs)
    )) return existing
    const waiting = this.hasPending(existing.chatId, existing.topicAnchor)
    if (existing.status === 'waiting' && waiting) return existing
    const previousStatus = existing.status
    const nowMs = Date.now()
    let updated = this.host.store.topicRepo.updateStatus(
      existing.chatId,
      existing.topicAnchor,
      waiting ? 'waiting' : 'active',
      { reason: waiting ? 'pending_interaction' : 'user_followup', updatedAtMs: nowMs, closedAtMs: null },
    )
    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated, msg.botId)

    this.emitChange({
      kind: 'status_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      previousStatus,
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(updated)
    return updated
  }

  /**
   * Upserts/updates the group topic ledger after a real (non-silent) Feishu reply
   * is delivered, and synchronizes the root-message status Emoji via `owner_bot_id`.
   */
  async recordReplyDelivery(input: {
    readonly bot: LarkBotConfig
    readonly msg: InboundLarkMessage
    readonly sessionMode?: GroupSessionMode
    readonly replyMode?: GroupReplyMode
    readonly routeKey?: string
    readonly sessionId?: string
    readonly sent?: SendLarkReplyResult
    readonly userText?: string
    readonly senderName?: string
    readonly originHumanOpenId?: string
    readonly originHumanName?: string
    readonly adoptedReaction?: {
      readonly botId: string
      readonly messageId: string
      readonly reactionId: string
      readonly emojiType: string
    }
  }): Promise<ChatTopicRecord | undefined> {
    const { bot, msg, sent } = input
    if (
      !isGroupTopicEligible({
        chatType: msg.chatType,
        ...(input.sessionMode ? { sessionMode: input.sessionMode } : {}),
        ...(input.routeKey ? { routeKey: input.routeKey } : {}),
        ...(sent?.threadId ?? msg.threadId ? { threadId: sent?.threadId ?? msg.threadId } : {}),
        ...(sent?.rootId ?? msg.rootId ? { rootId: sent?.rootId ?? msg.rootId } : {}),
      })
    ) {
      return undefined
    }

    const anchorInfo = resolveCanonicalTopicAnchor({
      ...(sent?.rootId ? { sentRootId: sent.rootId } : {}),
      ...(sent?.threadId ? { sentThreadId: sent.threadId } : {}),
      ...(sent?.messageId ? { sentMessageId: sent.messageId } : {}),
      ...(msg.rootId ? { rootId: msg.rootId } : {}),
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      ...(msg.replyAnchorMessageId ? { replyAnchorMessageId: msg.replyAnchorMessageId } : {}),
      messageId: msg.messageId,
      ...(input.replyMode ? { replyMode: input.replyMode } : {}),
      ...(input.routeKey ? { routeKey: input.routeKey } : {}),
    })
    if (!anchorInfo) return undefined

    const existing = this.host.store.topicRepo.resolveTopic(msg.chatId, {
      topicAnchor: anchorInfo.topicAnchor,
      ...(anchorInfo.rootMessageId ? { rootMessageId: anchorInfo.rootMessageId } : {}),
      ...(anchorInfo.threadId ? { threadId: anchorInfo.threadId } : {}),
      // Coalesced follow-ups can have a reply-specific root in the receipt.
      // Never use a session fallback across explicit inbound threads.
      ...(!msg.threadId && input.sessionId ? { sessionId: input.sessionId } : {}),
    })

    const ownerBotId =
      this.resolveLiveOwnerBotId(msg.chatId, existing?.ownerBotId, bot.id) ||
      this.resolveOwnerBotId(msg.chatId, bot.id)
    const heuristicTitle =
      existing?.title.trim()
        ? undefined
        : deriveHeuristicTopicTitle(input.userText || msg.text, {
            hasImages: msg.imageKeys.length > 0,
          })
    const hasPendingInteraction = this.hasPending(
      msg.chatId, existing?.topicAnchor ?? anchorInfo.topicAnchor,
    )
    // A delivery acknowledges an earlier turn. The inbound event owns reopening.
    const targetStatus: TopicStatus = existing?.status === 'done'
      ? 'done'
      : hasPendingInteraction ? 'waiting' : 'active'

    const creatorOpenId =
      msg.senderType === 'user' ? msg.senderOpenId : input.originHumanOpenId
    const creatorName =
      msg.senderType === 'user' ? input.senderName : input.originHumanName
    const nowMs = Date.now()

    let saved = this.host.store.topicRepo.upsertTopic({
      chatId: msg.chatId,
      topicAnchor: existing?.topicAnchor ?? anchorInfo.topicAnchor,
      ...(anchorInfo.rootMessageId ? { rootMessageId: anchorInfo.rootMessageId } : {}),
      ...(anchorInfo.threadId ? { threadId: anchorInfo.threadId } : {}),
      ownerBotId,
      ...(input.sessionId ? { latestSessionId: input.sessionId } : {}),
      ...(heuristicTitle ? { title: heuristicTitle, titleSource: 'heuristic' } : {}),
      status: targetStatus,
      ...(targetStatus === 'done' ? {} : { statusReason: hasPendingInteraction ? 'pending_interaction' : null }),
      ...(creatorOpenId ? { creatorOpenId } : {}),
      ...(creatorName ? { creatorName } : {}),
      lastActorBotId: bot.id,
      lastActorName: bot.name,
      incrementTurnCount: true,
      nowMs,
    })
    if (!saved) return undefined
    if (existing && ownerBotId && saved.ownerBotId !== ownerBotId) {
      saved =
        this.host.store.topicRepo.updateOwnerBotId(saved.chatId, saved.topicAnchor, ownerBotId) ??
        saved
    }

    saved = this.adoptInitialTurnReactionIfEligible(saved, input.adoptedReaction)

    const changeKind: TopicChangeKind = !existing
      ? 'created'
      : existing.status !== saved.status
        ? 'status_changed'
        : 'updated'
    this.emitChange({
      kind: changeKind,
      chatId: saved.chatId,
      topicAnchor: saved.topicAnchor,
      topic: saved,
      ...(existing && existing.status !== saved.status ? { previousStatus: existing.status } : {}),
      timestampMs: nowMs,
    })

    await this.syncStatusReaction(saved)
    return saved
  }

  private adoptInitialTurnReactionIfEligible(
    saved: ChatTopicRecord,
    adopted:
      | {
          readonly botId: string
          readonly messageId: string
          readonly reactionId: string
          readonly emojiType: string
        }
      | undefined,
  ): ChatTopicRecord {
    // If the turn already placed an identical received-reaction on the topic root
    // message under `ownerBotId`, adopt it directly to avoid redundant Feishu API
    // calls and prevent turn cleanup from deleting the status reaction.
    if (
      !adopted ||
      saved.statusReactionId ||
      !saved.rootMessageId ||
      adopted.botId !== saved.ownerBotId ||
      adopted.messageId !== saved.rootMessageId ||
      adopted.emojiType !== TOPIC_STATUS_EMOJI[saved.status]
    ) {
      return saved
    }
    const ownerBot = this.host.store.getBot(saved.ownerBotId)
    const ownerGroup = ownerBot ? this.loadEffectiveGroup(ownerBot.id, saved.chatId) : undefined
    if (!ownerBot || !resolveEffectiveTopicStatusReaction(ownerBot, ownerGroup)) {
      return saved
    }
    return (
      this.host.store.topicRepo.updateReactionState(saved.chatId, saved.topicAnchor, {
        reactionId: adopted.reactionId,
        botId: adopted.botId,
        emoji: adopted.emojiType,
      }) ?? saved
    )
  }

  /**
   * Syncs an LLM-generated session title from `SessionTitleGuard` into `chat_topics`
   * unless the topic already carries a higher-priority `manual` title.
   */
  syncGeneratedTitle(sessionId: string, rawTitle: string): ChatTopicRecord | undefined {
    const cleanSid = sessionId.trim()
    if (!cleanSid || hasInjectedPromptMarkup(rawTitle)) return undefined
    const cleanTitle = normalizeTopicTitle(rawTitle)
    if (!cleanTitle) return undefined

    const existing = this.host.store.topicRepo.findTopicBySession(cleanSid)
    if (!existing || existing.titleSource === 'manual' || existing.title === cleanTitle) {
      return existing
    }
    const nowMs = Date.now()
    let updated = this.host.store.topicRepo.updateTitle(
      existing.chatId,
      existing.topicAnchor,
      cleanTitle,
      'llm',
      { updatedAtMs: nowMs },
    )
    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated)
    this.emitChange({
      kind: 'title_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      previousTitle: existing.title,
      timestampMs: nowMs,
    })
    return updated
  }

  /**
   * Manually renames a group topic (`/title`), persisting `titleSource = 'manual'`
   * and keeping DSH `sessionTitle` and `collab_task_sessions` consistent.
   */
  renameTopic(input: {
    readonly chatId: string
    readonly botId: string
    readonly rawTitle: string
    readonly topicAnchor?: string
    readonly rootMessageId?: string
    readonly threadId?: string
    readonly sessionId?: string
    readonly createIfMissing?: boolean
  }): { readonly ok: true; readonly topic: ChatTopicRecord } | { readonly ok: false; readonly error: string } {
    const cleanTitle = normalizeTopicTitle(input.rawTitle)
    if (!cleanTitle) {
      return { ok: false, error: '话题标题不能为空，请提供有效文字。' }
    }

    const existing = this.host.store.topicRepo.resolveTopic(input.chatId, {
      ...(input.topicAnchor ? { topicAnchor: input.topicAnchor } : {}),
      ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    })

    const nowMs = Date.now()
    let updated: ChatTopicRecord | undefined
    if (existing) {
      updated = this.host.store.topicRepo.updateTitle(
        existing.chatId,
        existing.topicAnchor,
        cleanTitle,
        'manual',
        { forceManual: true, updatedAtMs: nowMs },
      )
    } else if (input.createIfMissing) {
      const anchor = input.topicAnchor?.trim() || input.rootMessageId?.trim() || input.threadId?.trim()
      if (!anchor) {
        return { ok: false, error: '未找到当前话题上下文，请在具体群聊话题内使用 /title。' }
      }
      updated = this.host.store.topicRepo.upsertTopic({
        chatId: input.chatId,
        topicAnchor: anchor,
        ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ownerBotId: this.resolveNewTopicOwnerBotId(input.chatId, input.botId),
        ...(input.sessionId ? { latestSessionId: input.sessionId } : {}),
        title: cleanTitle,
        titleSource: 'manual',
        status: 'active',
        nowMs,
      })
    } else {
      return { ok: false, error: '未找到当前话题记录，请在具体群聊话题内使用 /title。' }
    }

    if (!updated) {
      return { ok: false, error: '更新话题标题失败，请重试。' }
    }
    updated = this.ensureLiveTopicOwner(updated, input.botId)

    const targetSessionId = input.sessionId?.trim() || updated.latestSessionId?.trim()
    if (targetSessionId) {
      this.syncExternalSessionTitle(targetSessionId, cleanTitle)
    }

    this.emitChange({
      kind: 'title_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      ...(existing ? { previousTitle: existing.title } : {}),
      timestampMs: nowMs,
    })
    return { ok: true, topic: updated }
  }

  /**
   * Marks a group topic as `waiting` (`OneSecond`) when an approval or ask-user card
   * is issued for its session. On Turn 1 (before any reply has been delivered), creates
   * an initial `waiting` ledger row after verifying group-thread eligibility and claims
   * any same-owner in-flight received reaction on the root message so `OneSecond`
   * cleanly replaces `OnIt` instead of stacking two reactions.
   */
  async markWaitingBySession(input: {
    readonly interactionId?: string
    readonly sessionId: string
    readonly botId?: string
    readonly chatId: string
    readonly chatType?: string
    readonly replyToMessageId?: string
    readonly reason: 'approval' | 'ask_user'
  }): Promise<ChatTopicRecord | undefined> {
    if (this.disposed || this.host.isDisposed?.()) return undefined
    if (input.chatType !== 'group' || !input.chatId.trim()) return undefined
    const { execTurn, turnAnchor, existing } = this.resolveTopicForSessionInteraction(input)

    const key = input.interactionId ?? input.sessionId
    const remember = (topic: ChatTopicRecord) => {
      this.pendingTopics.set(key, {
        chatId: topic.chatId, topicAnchor: topic.topicAnchor, sessionId: input.sessionId,
      })
    }
    if (!existing) {
      return await this.createWaitingTopicForFirstTurn(input, execTurn, turnAnchor, remember)
    }
    remember(existing)
    if (existing.status === 'done') return existing
    if (existing.status === 'waiting') {
      const healed = this.ensureLiveTopicOwner(existing, input.botId)
      await this.syncStatusReaction(healed)
      return healed
    }

    const nowMs = Date.now()
    let updated = this.host.store.topicRepo.updateStatus(
      existing.chatId,
      existing.topicAnchor,
      'waiting',
      {
        reason: input.reason,
        updatedAtMs: nowMs,
      },
    )
    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated, input.botId)
    this.emitChange({
      kind: 'status_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      previousStatus: existing.status,
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(updated)
    return updated
  }

  private async createWaitingTopicForFirstTurn(
    input: {
      readonly sessionId: string
      readonly botId?: string
      readonly chatId: string
      readonly replyToMessageId?: string
      readonly reason: 'approval' | 'ask_user'
    },
    execTurn: TopicExecutingTurnLike | undefined,
    precomputedAnchor: ResolvedTopicAnchorInfo | undefined,
    remember: (topic: ChatTopicRecord) => void,
  ): Promise<ChatTopicRecord | undefined> {
    const binding = this.host.store.getBindingBySessionId?.(input.sessionId)
    const botId = input.botId?.trim() || execTurn?.botId?.trim() || binding?.botId?.trim() || ''
    if (!botId) return undefined

    const bot = this.host.store.getBot(botId)
    const effectiveGroup = bot ? this.loadEffectiveGroup(bot.id, input.chatId) : undefined
    const effectiveSessionMode =
      execTurn?.sessionMode ??
      (effectiveGroup && effectiveGroup.sessionMode !== 'inherit'
        ? effectiveGroup.sessionMode
        : bot?.groupSessionMode)
    const routeKey = execTurn?.routeKey ?? binding?.routeKey
    if (
      !isGroupTopicEligible({
        chatType: 'group',
        ...(effectiveSessionMode ? { sessionMode: effectiveSessionMode } : {}),
        ...(routeKey ? { routeKey } : {}),
        ...(execTurn?.threadId ? { threadId: execTurn.threadId } : {}),
        ...(execTurn?.rootId ?? input.replyToMessageId
          ? { rootId: execTurn?.rootId ?? input.replyToMessageId }
          : {}),
      })
    ) {
      return undefined
    }

    const anchorInfo =
      precomputedAnchor ??
      resolveCanonicalTopicAnchor({
        ...(input.replyToMessageId ? { replyAnchorMessageId: input.replyToMessageId } : {}),
        ...(routeKey ? { routeKey } : {}),
      })
    if (!anchorInfo?.topicAnchor || !anchorInfo.rootMessageId) return undefined

    const ownerBotId = this.resolveNewTopicOwnerBotId(input.chatId, botId)
    const creatorOpenId =
      execTurn?.senderType === 'user' ? execTurn.senderOpenId : execTurn?.originHumanOpenId
    const creatorName =
      execTurn?.senderType === 'user' ? execTurn.senderName : execTurn?.originHumanName
    const nowMs = Date.now()

    let saved = this.host.store.topicRepo.upsertTopic({
      chatId: input.chatId,
      topicAnchor: anchorInfo.topicAnchor,
      rootMessageId: anchorInfo.rootMessageId,
      ...(anchorInfo.threadId ? { threadId: anchorInfo.threadId } : {}),
      ownerBotId,
      latestSessionId: input.sessionId,
      title: '',
      titleSource: 'heuristic',
      status: 'waiting',
      statusReason: input.reason,
      ...(creatorOpenId ? { creatorOpenId } : {}),
      ...(creatorName ? { creatorName } : {}),
      incrementTurnCount: false,
      nowMs,
    })
    if (!saved) return undefined
    remember(saved)
    saved = this.ensureLiveTopicOwner(saved, botId)

    // Claim any same-owner in-flight received reaction on the root message before syncing
    // `OneSecond` so `syncStatusReaction` removes `OnIt` first and prevents dual reactions.
    const ownerBot = this.host.store.getBot(saved.ownerBotId)
    const ownerGroup = ownerBot ? this.loadEffectiveGroup(ownerBot.id, saved.chatId) : undefined
    if (
      saved.rootMessageId &&
      !saved.statusReactionId &&
      ownerBot &&
      resolveEffectiveTopicStatusReaction(ownerBot, ownerGroup) &&
      this.host.getTransport(saved.ownerBotId)
    ) {
      const claimed = this.host.claimActiveTurnReaction?.({
        sessionId: input.sessionId,
        botId: saved.ownerBotId,
        messageId: saved.rootMessageId,
      })
      if (claimed?.reactionId) {
        const claimedEmoji = resolveEffectiveReactionEmoji(ownerBot, ownerGroup) ?? 'OnIt'
        saved =
          this.host.store.topicRepo.updateReactionState(saved.chatId, saved.topicAnchor, {
            reactionId: claimed.reactionId,
            botId: saved.ownerBotId,
            emoji: claimedEmoji,
          }) ?? saved
      }
    }

    this.emitChange({
      kind: 'created',
      chatId: saved.chatId,
      topicAnchor: saved.topicAnchor,
      topic: saved,
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(saved)
    return this.host.store.topicRepo.getTopic(saved.chatId, saved.topicAnchor) ?? saved
  }

  private resolveTopicForSessionInteraction(input: {
    readonly sessionId: string
    readonly chatId: string
    readonly replyToMessageId?: string
  }): {
    readonly execTurn: TopicExecutingTurnLike | undefined
    readonly turnAnchor: ResolvedTopicAnchorInfo | undefined
    readonly existing: ChatTopicRecord | undefined
  } {
    const execTurn = this.host.getExecutingTurnContext?.(input.sessionId)
    const turnAnchor = execTurn
      ? resolveCanonicalTopicAnchor({
          ...(execTurn.rootId ? { rootId: execTurn.rootId } : {}),
          ...(execTurn.threadId ? { threadId: execTurn.threadId } : {}),
          ...(input.replyToMessageId ?? execTurn.replyToMessageId
            ? { replyAnchorMessageId: input.replyToMessageId ?? execTurn.replyToMessageId }
            : {}),
          ...(execTurn.messageId ? { messageId: execTurn.messageId } : {}),
          ...(execTurn.replyMode ? { replyMode: execTurn.replyMode } : {}),
          routeKey: execTurn.routeKey,
        })
      : undefined
    const existing = this.host.store.topicRepo.resolveTopic(input.chatId, {
      ...(turnAnchor?.topicAnchor ? { topicAnchor: turnAnchor.topicAnchor } : {}),
      ...(turnAnchor?.rootMessageId ?? input.replyToMessageId
        ? { rootMessageId: turnAnchor?.rootMessageId ?? input.replyToMessageId }
        : {}),
      ...(turnAnchor?.threadId ? { threadId: turnAnchor.threadId } : {}),
      ...(!turnAnchor && !input.replyToMessageId ? { sessionId: input.sessionId } : {}),
    })
    return { execTurn, turnAnchor, existing }
  }

  /**
   * Transitions a `waiting` group topic back to `active` (`OnIt`) once all pending
   * approvals/questions on its session have settled.
   */
  async markActiveAfterInteractionBySession(input: {
    readonly interactionId?: string
    readonly sessionId: string
    readonly chatId: string
    readonly chatType?: string
    readonly replyToMessageId?: string
  }): Promise<ChatTopicRecord | undefined> {
    if (this.disposed || this.host.isDisposed?.()) return undefined
    if (input.chatType !== 'group' || !input.chatId.trim()) return undefined
    const key = input.interactionId ?? input.sessionId
    const pending = this.pendingTopics.get(key)
    if (input.interactionId && !pending) return undefined
    if (pending && (pending.chatId !== input.chatId || pending.sessionId !== input.sessionId)) return undefined
    if (!input.interactionId && this.host.hasPendingInteractionForSession?.(input.sessionId)) return undefined
    this.pendingTopics.delete(key)
    const existing = pending
      ? this.host.store.topicRepo.getTopic(pending.chatId, pending.topicAnchor)
      : this.resolveTopicForSessionInteraction(input).existing
    if (!existing || existing.status !== 'waiting') return existing
    if (this.hasPending(input.chatId, existing.topicAnchor)) return existing

    const nowMs = Date.now()
    let updated = this.host.store.topicRepo.updateStatus(
      existing.chatId,
      existing.topicAnchor,
      'active',
      {
        reason: null,
        updatedAtMs: nowMs,
      },
    )
    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated)
    this.emitChange({
      kind: 'status_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      previousStatus: 'waiting',
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(updated)
    return updated
  }

  /**
   * Explicitly marks a group topic as `done` (`DONE`) from `/done` or `/close`.
   * Idle timeout archival (`sweepIdleBindings`) intentionally never invokes this.
   */
  async markDone(input: {
    readonly chatId: string
    readonly botId: string
    readonly topicAnchor?: string
    readonly rootMessageId?: string
    readonly threadId?: string
    readonly sessionId?: string
    readonly reason?: string
    readonly createIfMissing?: boolean
  }): Promise<ChatTopicRecord | undefined> {
    const existing = this.host.store.topicRepo.resolveTopic(input.chatId, {
      ...(input.topicAnchor ? { topicAnchor: input.topicAnchor } : {}),
      ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    })

    const nowMs = Date.now()
    let updated: ChatTopicRecord | undefined
    if (existing) {
      updated = this.host.store.topicRepo.updateStatus(
        existing.chatId,
        existing.topicAnchor,
        'done',
        {
          reason: input.reason ?? 'manual_done',
          updatedAtMs: nowMs,
          closedAtMs: nowMs,
        },
      )
    } else if (input.createIfMissing) {
      const anchor = input.topicAnchor?.trim() || input.rootMessageId?.trim() || input.threadId?.trim()
      if (!anchor) return undefined
      updated = this.host.store.topicRepo.upsertTopic({
        chatId: input.chatId,
        topicAnchor: anchor,
        ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ownerBotId: this.resolveNewTopicOwnerBotId(input.chatId, input.botId),
        ...(input.sessionId ? { latestSessionId: input.sessionId } : {}),
        status: 'done',
        statusReason: input.reason ?? 'manual_done',
        nowMs,
      })
    }

    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated, input.botId)
    this.emitChange({
      kind: existing ? 'status_changed' : 'created',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      ...(existing && existing.status !== 'done' ? { previousStatus: existing.status } : {}),
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(updated)
    return updated
  }

  /**
   * Reopens a completed topic, retaining any live interactions and clearing `closed_at_ms`
   * and emitting a `status_changed` event for board/UI subscribers.
   */
  async reopenTopic(input: {
    readonly chatId: string
    readonly topicAnchor?: string
    readonly rootMessageId?: string
    readonly threadId?: string
    readonly sessionId?: string
    readonly reason?: string
  }): Promise<ChatTopicRecord | undefined> {
    const existing = this.host.store.topicRepo.resolveTopic(input.chatId, {
      ...(input.topicAnchor ? { topicAnchor: input.topicAnchor } : {}),
      ...(input.rootMessageId ? { rootMessageId: input.rootMessageId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    })
    if (!existing) return undefined
    if (existing.status !== 'done') {
      const healed = this.ensureLiveTopicOwner(existing)
      await this.syncStatusReaction(healed)
      return healed
    }

    const waiting = this.hasPending(existing.chatId, existing.topicAnchor)
    const nowMs = Date.now()
    let updated = this.host.store.topicRepo.updateStatus(
      existing.chatId,
      existing.topicAnchor,
      waiting ? 'waiting' : 'active',
      {
        reason: waiting ? 'pending_interaction' : input.reason ?? 'reopened',
        updatedAtMs: nowMs,
        closedAtMs: null,
      },
    )
    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated)
    this.emitChange({
      kind: 'status_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      previousStatus: 'done',
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(updated)
    return updated
  }

  saveSummary(
    chatId: string,
    topicAnchor: string,
    summaryText: string,
  ): ChatTopicRecord | undefined {
    const nowMs = Date.now()
    let updated = this.host.store.topicRepo.updateSummary(chatId, topicAnchor, summaryText, nowMs)
    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated)
    this.emitChange({
      kind: 'summary_updated',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      timestampMs: nowMs,
    })
    return updated
  }

  /**
   * Serializes root-message status Emoji synchronization per `(chatId, topicAnchor)`
   * and enforces that only `owner_bot_id` adds the topic status reaction.
   */
  syncStatusReaction(topic: Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>): Promise<void> {
    if (this.disposed || this.host.isDisposed?.()) return Promise.resolve()
    const queueKey = `${topic.chatId}:${topic.topicAnchor}`
    const prev = this.reactionQueues.get(queueKey) ?? Promise.resolve()
    const next = prev
      .catch(() => {
        // Prior reaction error was already logged; continue serialized queue cleanly.
      })
      .then(() => this.performReactionSync(topic.chatId, topic.topicAnchor))
    const tracked = next.finally(() => {
      if (this.reactionQueues.get(queueKey) === tracked) {
        this.reactionQueues.delete(queueKey)
      }
    })
    this.reactionQueues.set(queueKey, tracked)
    return tracked
  }

  private async performReactionSync(chatId: string, topicAnchor: string): Promise<void> {
    if (this.disposed || this.host.isDisposed?.()) return
    const latest = this.host.store.topicRepo.getTopic(chatId, topicAnchor)
    if (!latest || !latest.rootMessageId) return

    const healed = this.ensureLiveTopicOwner(latest)
    const effectiveOwnerBotId = healed.ownerBotId
    const ownerBot = this.host.store.getBot(effectiveOwnerBotId)
    if (!ownerBot || !ownerBot.enabled) return
    const ownerGroup = this.loadEffectiveGroup(ownerBot.id, latest.chatId)
    if (!resolveEffectiveTopicStatusReaction(ownerBot, ownerGroup)) return

    const targetEmoji = TOPIC_STATUS_EMOJI[latest.status]
    if (
      latest.statusReactionEmoji === targetEmoji &&
      latest.statusReactionId &&
      latest.statusReactionBotId === effectiveOwnerBotId
    ) {
      return
    }

    const ownerTransport = this.host.getTransport(effectiveOwnerBotId)
    if (!ownerTransport) {
      this.host.ctx.logger?.warn?.(
        `[workmate][topics] owner bot "${effectiveOwnerBotId}" transport offline; skipped status emoji ${targetEmoji}`,
      )
      return
    }

    if (latest.statusReactionId) {
      const oldBotId = latest.statusReactionBotId || latest.ownerBotId
      const oldTransport = this.host.getTransport(oldBotId) ?? ownerTransport
      try {
        await oldTransport.removeReaction(latest.rootMessageId, latest.statusReactionId)
      } catch (err) {
        // Graceful degradation: old reaction may already be removed or message recalled.
        this.host.ctx.logger?.warn?.(
          `[workmate][topics] removeReaction(${latest.statusReactionEmoji ?? 'unknown'}) failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }

    let newReactionId: string | undefined
    try {
      newReactionId = await ownerTransport.addReaction(latest.rootMessageId, targetEmoji)
    } catch (err) {
      // Graceful degradation: permission errors or recalled root messages must never block replies.
      this.host.ctx.logger?.warn?.(
        `[workmate][topics] addReaction(${targetEmoji}) failed on root message: ${err instanceof Error ? err.message : String(err)}`,
      )
    }

    this.host.store.topicRepo.updateReactionState(latest.chatId, latest.topicAnchor, {
      reactionId: newReactionId ?? null,
      botId: newReactionId ? effectiveOwnerBotId : null,
      emoji: newReactionId ? targetEmoji : null,
    })
  }

  private loadEffectiveGroup(botId: string, chatId: string): LarkGroupConfig | undefined {
    return typeof this.host.store.getEffectiveGroup === 'function'
      ? this.host.store.getEffectiveGroup(botId, chatId)
      : this.host.store.getGroup(botId, chatId)
  }

  private syncExternalSessionTitle(sessionId: string, cleanTitle: string): void {
    try {
      const live = this.host.ctx.agents?.get?.(brandString<SessionId>(sessionId))
      if (live?.session) {
        const titleSvc = this.host.ctx.get?.('sessionTitle' as never) as TitleServiceLike | undefined
        titleSvc?.rename?.(live.session, cleanTitle)
      }
    } catch {
      // Non-fatal side effect: ignore if live session is closing.
    }
    try {
      this.host.store.updateCollabTaskTitleBySessionId?.(sessionId, cleanTitle)
    } catch {
      // Non-fatal side effect: keep topic rename intact if collab task table has no row.
    }
  }
}
