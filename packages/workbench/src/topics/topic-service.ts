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
import { isQuestionReply } from '../ask-user-resume.js'
import { confirmedReplyId } from '../inbound/confirmed-reply.js'
import type { TopicInteraction } from '../approval-policy.js'
import type { ChatTopicRecord, ResolveChatTopicLookup } from '../storage/topic-repo.js'
import { classifyTopic, type TaskOutcome } from './topic-lifecycle.js'
import { readTopicWork, type TopicKey } from '../storage/topic-evidence.js'
import { hasTerminalHandoff, pendingHandoffTriggers, receiveHandoff, refuseLocalHandoff } from '../storage/topic-handoffs.js'
import { TopicExecutions, type ExecutionResult, type ExecutionReaction, type TopicExecution } from './topic-execution.js'
import {
  admitTurn, captureAdmissions, deliveredMessageIds, findAdmission, isLater, latestMember,
  releaseAdmission, remainsPending, type TopicAdmission,
} from '../storage/topic-admissions.js'
import type { LarkPendingTurn } from '../types.js'
import type { LarkBridgeStore } from '../store.js'

function isStaleTopicMessage(topic: ChatTopicRecord | undefined, msg: InboundLarkMessage): boolean {
  if (msg.skipTopicTracking) return true
  const cutoff = topic?.lastClosedAtMs
  if (cutoff === undefined) return topic?.status === 'done' && topic.statusReason !== 'auto_done'
  return Boolean(msg.createTimeEstimated) || !Number.isFinite(msg.createTimeMs) || msg.createTimeMs <= cutoff
}

function isPrivateContinuation(msg: { messageId?: string; localBusSynthetic?: boolean }): boolean {
  return !!msg.localBusSynthetic || !!msg.messageId &&
    (isQuestionReply(msg.messageId) || msg.messageId.startsWith('local_handoff_'))
}

function sameTopicSource(
  target: InboundLarkMessage, candidate: InboundLarkMessage,
  anchor: ResolvedTopicAnchorInfo, replyMode?: GroupReplyMode,
): boolean {
  if (candidate.botId !== target.botId || candidate.larkAppId !== target.larkAppId) return false
  if (candidate.chatId !== target.chatId || candidate.chatType !== 'group') return false
  if (candidate.threadId && target.threadId) {
    return candidate.threadId === target.threadId &&
      (!candidate.rootId || !target.rootId || candidate.rootId === target.rootId)
  }
  if (candidate.messageId === target.messageId) return true
  return resolveCanonicalTopicAnchor({ ...candidate, replyMode })?.topicAnchor === anchor.topicAnchor
}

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
  readonly hasLiveTopicMember?: () => boolean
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

interface TopicDelivery {
  readonly creditedSources?: readonly InboundLarkMessage[]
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
  readonly execution?: TopicExecution
  readonly adoptedReaction?: {
    readonly botId: string
    readonly messageId: string
    readonly reactionId: string
    readonly emojiType: string
  }
}

export interface TopicServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly getTransport: (botId: string) => LarkBotTransport | undefined
  readonly getCleanupTransport?: (bot: LarkBotConfig) => LarkBotTransport
  readonly getExecutingTurnContext?: (sessionId: string) => TopicExecutingTurnLike | undefined
  readonly claimActiveTurnReaction?: (input: {
    readonly sessionId: string
    readonly botId: string
    readonly messageId: string
  }) => { readonly reactionId: string } | undefined
  readonly isDisposed?: () => boolean
  readonly isRestoring?: () => boolean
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

  // A coalesced reply receipt may echo the last child message as its root.
  // Keep the inbound root unless this delivery actually starts a separate topic.
  const rootCandidates = spawnsIndependentTopicFromQuote
    ? [input.replyAnchorMessageId, input.messageId, input.sentMessageId]
    : input.rootId && (input.threadId || input.replyMode !== 'new-topic')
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
  private readonly retiringOwners = new Map<string, Promise<void>>()
  private readonly reactionWrites = new Map<Promise<void>, readonly string[]>()
  private readonly executions = new TopicExecutions()
  // Shares the lifetime of each question or approval, including restored questions.
  private readonly pendingTopics = new Map<string, {
    readonly chatId: string
    readonly topicAnchor: string
    readonly sessionId: string
    queued: boolean
  }>()
  private readonly recentReceipts = new Set<string>()
  private disposed = false

  private readonly unsubscribeWork?: () => void

  constructor(private readonly host: TopicServiceHost) {
    this.unsubscribeWork = host.store.onTopicWorkChanged?.(key => {
      if (this.disposed || this.host.isDisposed?.() || this.executions.has(key)) return
      const topic = host.store.topicRepo.getTopic(key.chatId, key.topicAnchor)
      if (!topic) return
      const result = this.refreshStatus(topic)
      if (!this.host.isRestoring?.() && result.status !== topic.status) {
        void this.syncStatusReaction(result).catch(err => this.logReactionError(err))
      }
    })
  }

  dispose(): void {
    this.disposed = true
    this.unsubscribeWork?.()
    this.listeners.clear()
    this.reactionQueues.clear()
    this.executions.clear()
    this.pendingTopics.clear()
    this.recentReceipts.clear()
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
    readonly localBusSynthetic?: boolean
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
    if (isPrivateContinuation(input)) return undefined
    const derived = deriveHeuristicTopicTitle(input.userText || input.rawText, {
      ...(input.hasImages ? { hasImages: true } : {}),
    })
    return derived || undefined
  }

  private admissionEvidence(topic?: ChatTopicRecord) {
    const last = topic && this.host.store.topicRepo.taskEvidence(topic)
    // A previously claimed row reinserted for recovery can mask auto_done as queued.
    const queuedReceipt = topic?.statusReason === 'queued' && last?.outcome === 'delivered'
    const guard = last?.followUpError || queuedReceipt || topic?.statusReason === 'auto_done'
    const isReplay = (msg: InboundLarkMessage) => {
      // An open interaction can resume its own input, and different bot
      // recipients can legitimately share a handoff trigger.
      if (last?.sourceId === msg.messageId) {
        return !!guard || (topic?.status === 'active' && msg.senderType === 'user' && last.outcome === 'delivered')
      }
      return !!guard && last?.sourceTime != null && !msg.createTimeEstimated && msg.createTimeMs < last.sourceTime
    }
    return { isReplay, followUpError: last?.followUpError }
  }

  captureAdmissions(turns: readonly LarkPendingTurn[]): TopicAdmission[] {
    return captureAdmissions(this.host.store.db, turns)
  }

  /** A definite pre-execution exit neither creates a task nor claims a reply. */
  endPeerHandoff(msg: InboundLarkMessage, sender: string): void {
    if (this.disposed || this.host.isDisposed?.() || !sender || sender === msg.botId) return
    const { db, topicRepo } = this.host.store
    if (this.host.store.getBot(msg.botId)?.larkAppId !== msg.larkAppId) return
    const anchor = resolveCanonicalTopicAnchor(msg)
    const topic = anchor && topicRepo.resolveTopic(msg.chatId, anchor)
    if (!topic || topic.closedAtMs != null || isStaleTopicMessage(topic, msg)) return
    if (msg.threadId && topic.threadId && msg.threadId !== topic.threadId) return
    if (msg.rootId && topic.rootMessageId && msg.rootId !== topic.rootMessageId) return
    if (this.executions.receiving(topic, msg).has(msg.messageId) ||
        deliveredMessageIds(db, topic, msg).has(msg.messageId)) return
    this.host.store.endPeerHandoff(topic, msg, sender)
  }

  /** Only admitted turns reach this point. Route discovery alone creates no task. */
  beginExecution(input: {
    readonly msg: InboundLarkMessage
    readonly startedAtMs: number
    readonly sessionMode?: GroupSessionMode
    readonly replyMode?: GroupReplyMode
    readonly routeKey?: string
    readonly sessionId?: string
    readonly recovery?: boolean
    readonly routedPeerTrigger?: string
    readonly reservation?: boolean
    readonly admissions?: readonly TopicAdmission[]
    readonly recoverySources?: () => readonly InboundLarkMessage[]
  }): TopicExecution | undefined {
    const { msg } = input
    if (this.disposed || !isGroupTopicEligible({
      chatType: msg.chatType, rootId: msg.rootId, threadId: msg.threadId,
      sessionMode: input.sessionMode, routeKey: input.routeKey,
    })) return undefined
    const anchor = resolveCanonicalTopicAnchor({ ...msg, replyMode: input.replyMode, routeKey: input.routeKey })
    if (!anchor) return undefined
    const existing = this.host.store.topicRepo.resolveTopic(msg.chatId, anchor)
    const topic = { chatId: msg.chatId, topicAnchor: existing?.topicAnchor ?? anchor.topicAnchor }
    const restored = input.recovery ? input.admissions : undefined
    // Freeze the replay boundary at admission. A recall can change the surviving
    // batch member, while a subsequent failure must not revoke an accepted retry.
    const { isReplay, followUpError } = this.admissionEvidence(existing)
    const { db, topicRepo } = this.host.store
    const batch = input.recoverySources
    const mayReceive = msg.senderType === 'bot' || !!batch
    const recipient = mayReceive ? this.host.store.getBot(msg.botId) : undefined
    const verified = !!msg.larkAppId && recipient?.larkAppId === msg.larkAppId
    const open = existing && verified ? pendingHandoffTriggers(db, topic, msg) : undefined
    const receiving = mayReceive ? this.executions.receiving(topic, msg) : undefined
    const credits = existing && (input.recovery || mayReceive)
      ? deliveredMessageIds(db, topic, msg) : undefined
    const admission = (candidate: InboundLarkMessage) => findAdmission(restored, topic, candidate)
    // The receiver can be admitted before the sender records an open handoff.
    // Both orders must use the same replay boundary and failure ownership.
    const routed = verified && !input.recovery && !batch && !input.reservation &&
      !!msg.messageId && input.routedPeerTrigger === msg.messageId
    const isHandoff = (candidate: InboundLarkMessage) =>
      candidate.senderType === 'bot' && (open?.has(candidate.messageId) || (routed && candidate === msg))
    const eligible = (candidate: InboundLarkMessage) => {
      if (isStaleTopicMessage(existing, candidate)) return false
      if (candidate.senderType === 'bot') {
        if ((recipient && !verified) || receiving?.has(candidate.messageId)) return false
        if (candidate.threadId && existing?.threadId && candidate.threadId !== existing.threadId) return false
      }
      if (credits?.has(candidate.messageId)) return false
      return !!admission(candidate) || isHandoff(candidate) || !isReplay(candidate)
    }
    const sources = batch && (() => batch().filter(candidate =>
      sameTopicSource(msg, candidate, anchor, input.replyMode) && eligible(candidate),
    ))
    const currentSource = sources && (() => latestMember(sources(), admission))
    const autoDone = existing?.status === 'done' && existing.statusReason === 'auto_done'
    const cannotReopen = existing?.status === 'done' && !autoDone && (input.recovery || msg.senderType !== 'user')
    const source = currentSource ? currentSource() : msg
    if (!source || cannotReopen || !eligible(source)) {
      // Delivery can still proceed. Never join the current execution group or publish its reaction.
      return { topic, outcome: 'stopped', isLive: () => false, finish: () => Promise.resolve() }
    }
    // Accepting a queued handoff does not retry an unrelated failed follow-up.
    const retryOf = input.recovery || isHandoff(source) ? undefined : followUpError
    const local = verified && source.localBusSynthetic && input.reservation
    if (!input.reservation) {
      this.admitTask(topic, existing, anchor, source, input.sessionId)
      for (const candidate of sources?.() ?? [source]) {
        if (!verified || candidate.senderType !== 'bot') continue
        receiveHandoff(db, topic, candidate)
      }
    }
    // A reservation guards the claim window. It is not a second admission.
    const fresh = !input.reservation && !input.recovery
      ? admitTurn(db, topic, source, input.startedAtMs, retryOf) : undefined
    const fallback = { startedAtMs: input.startedAtMs, order: fresh?.order ?? 0, retryOf }
    return this.executions.begin(topic, result => {
      if (fresh && !this.disposed) releaseAdmission(db, fresh.order)
      return this.finishTask(topic, result)
    }, {
      currentSource, reservation: input.reservation, source, sources, sessionId: input.sessionId,
      admission: candidate => admission(candidate) ?? fallback,
      superseded: position => isLater(topicRepo.taskEvidence(topic)?.position, position),
      onRefused: local ? () => refuseLocalHandoff(db, topic, source) : undefined,
    })
  }

  private admitTask(
    key: TopicKey, existing: ChatTopicRecord | undefined,
    anchor: ResolvedTopicAnchorInfo, msg: InboundLarkMessage, sessionId?: string,
  ): void {
    const { topicRepo: repo } = this.host.store
    if (existing) {
      if (existing.statusReason === 'running' && this.executions.has(key)) return
      void this.activateForExecution(existing, msg.botId).catch(err => this.logReactionError(err))
      return
    }

    // The transport owns the initial OnIt reaction until a receipt or a question adopts it.
    const topic = repo.upsertTopic({
      ...anchor, ...key, ownerBotId: this.resolveNewTopicOwnerBotId(key.chatId, msg.botId),
      title: msg.senderType === 'user' && !isPrivateContinuation(msg) ? deriveHeuristicTopicTitle(msg.text, { hasImages: !!msg.imageKeys?.length }) : '',
      latestSessionId: sessionId, status: 'active', statusReason: 'running', incrementTurnCount: false,
    })
    if (!topic) return
    repo.recordTaskOutcome(topic, 'running', { source: msg, sessionId })
    this.emitChange({ ...key, topic, kind: 'created', timestampMs: topic.updatedAtMs })
  }

  private async finishTask(
    key: TopicKey, result?: ExecutionResult,
  ): Promise<void> {
    if (this.disposed || this.host.isDisposed?.()) return
    const repo = this.host.store.topicRepo
    const current = repo.getTopic(key.chatId, key.topicAnchor)
    if (!current || current.status === 'done' && current.statusReason !== 'auto_done') return
    if (result?.position && remainsPending(this.host.store.db, result.position.order)) result = undefined
    const outcome = result?.outcome
    const independent = outcome === 'stopped' ? null : outcome === 'joined' ? undefined : outcome
    const updated = this.refreshStatus(current, independent, result)
    if (this.executions.has(key)) return
    await this.syncStatusReaction(updated, updated.statusReason === 'manual_reopen' ? null : 'active')
      .catch(err => this.logReactionError(err))
  }

  private refreshStatus(
    topic: ChatTopicRecord, outcome?: TaskOutcome | null, result?: ExecutionResult,
  ): ChatTopicRecord {
    if (topic.status === 'done' && topic.statusReason !== 'auto_done') return topic
    const { topicRepo: repo, db } = this.host.store
    const work = readTopicWork(db, topic)[0]
    const interaction = this.interactionState(topic)
    const previous = repo.taskEvidence(topic)
    if (result?.position && isLater(previous?.position, result.position)) {
      result = undefined
      outcome = undefined
    }
    if (outcome === 'handoff' && result && hasTerminalHandoff(db, topic, result.source.messageId, result.sessionId)) {
      outcome = 'silent'
    }
    // A successful answer may retire only a failure that existed when that retry began.
    const retrySucceeded = outcome === 'delivered' && result?.retryOf === previous?.followUpError
    if (previous?.followUpError && !retrySucceeded) outcome = 'failed'
    const executing = this.executions.has(topic)
    if (outcome === undefined && previous?.outcome === 'running' && !executing && !interaction && !work?.pending) {
      outcome = 'interrupted'
    }
    const next = classifyTopic({
      outcome: outcome === undefined ? previous?.outcome ?? undefined : outcome ?? undefined,
      waiting: interaction === 'waiting', executing,
      handoff: work?.handoff, missingHandoff: work?.missingHandoff,
      pending: interaction === 'queued' || !!work?.pending, followUp: !!work?.followUp,
    })
    const changed = topic.status !== next.status || topic.statusReason !== next.reason
    const updated = db.transaction(() => {
      if (outcome !== undefined) repo.recordTaskOutcome(topic, outcome, result)
      if (!changed) return topic
      // Only explicit closure advances the replay boundary or retires a session.
      return repo.updateStatus(topic.chatId, topic.topicAnchor, next.status, {
        reason: next.reason, closedAtMs: null,
      })
    })
    if (!updated) throw new Error('任务状态更新未生效')
    if (changed && !this.host.isRestoring?.()) this.emitChange({
      kind: 'status_changed', chatId: updated.chatId, topicAnchor: updated.topicAnchor,
      topic: updated, previousStatus: topic.status, timestampMs: updated.updatedAtMs,
    })
    return updated
  }

  private logReactionError(err: unknown): void {
    this.host.ctx.logger?.warn?.(
      `[workmate][topics] execution reaction failed: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  /** Use the card's original topic even if the session or latest responder has since changed. */
  pendingTopicAnchor(item: {
    readonly id: string
    readonly chatType?: string
    readonly chatId: string
    readonly sessionId: string
  }): string | undefined {
    const pending = this.pendingTopics.get(item.id)
    if (item.chatType !== 'group' || !pending || pending.chatId !== item.chatId ||
      pending.sessionId !== item.sessionId) return undefined
    return pending.topicAnchor
  }

  private interactionState(topic: Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>): 'waiting' | 'queued' | undefined {
    let queued = false
    for (const pending of this.pendingTopics.values()) {
      if (pending.chatId !== topic.chatId || pending.topicAnchor !== topic.topicAnchor) continue
      if (!pending.queued) return 'waiting'
      queued = true
    }
    return queued ? 'queued' : undefined
  }

  private async activateForExecution(
    existing: ChatTopicRecord, botId: string,
  ): Promise<void> {
    const waiting = this.interactionState(existing) === 'waiting'
    const next = waiting ? 'waiting' : 'active'
    if (existing.status === next && (waiting || existing.statusReason === 'running')) {
      await this.syncStatusReaction(existing)
      return
    }

    const previousStatus = existing.status
    const nowMs = Date.now()
    let updated = this.host.store.topicRepo.updateStatus(
      existing.chatId,
      existing.topicAnchor,
      next,
      {
        reason: waiting ? 'pending_interaction' : 'running',
        updatedAtMs: nowMs,
        closedAtMs: null,
      },
    )
    if (!updated) return undefined
    updated = this.ensureLiveTopicOwner(updated, botId)

    this.emitChange({
      kind: 'status_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      previousStatus,
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(updated)
  }

  /**
   * Upserts/updates the group topic ledger after a real (non-silent) Feishu reply
   * is delivered, and synchronizes the root-message status Emoji via `owner_bot_id`.
   */
  async recordReplyDelivery(input: TopicDelivery): Promise<ChatTopicRecord | undefined> {
    const { bot } = input
    const msg = input.execution?.currentSource?.() ?? input.msg
    const sent = confirmedReplyId(msg, input.sent) ? input.sent : undefined
    if (!isGroupTopicEligible({
      chatType: msg.chatType, sessionMode: input.sessionMode, routeKey: input.routeKey,
      threadId: sent?.threadId ?? msg.threadId, rootId: sent?.rootId ?? msg.rootId,
    })) return undefined
    const anchorInfo = resolveCanonicalTopicAnchor({
      ...msg, replyMode: input.replyMode, routeKey: input.routeKey,
      sentRootId: sent?.rootId, sentThreadId: sent?.threadId, sentMessageId: sent?.messageId,
    })
    if (!anchorInfo) return undefined

    const repo = this.host.store.topicRepo
    const existing = repo.resolveTopic(msg.chatId, anchorInfo) ??
      (input.execution && repo.getTopic(msg.chatId, input.execution.topic.topicAnchor))

    // Re-resolve the receipt's canonical topic, including untracked deliveries and restarts.
    if (input.execution && !input.execution.isLive()) return existing
    // Tracked sources already passed replay protection at admission.
    if (isStaleTopicMessage(existing, msg) || (!input.execution && this.admissionEvidence(existing).isReplay(msg))) return existing
    if (existing?.status === 'done' && existing.statusReason !== 'auto_done') return existing
    if (sent?.messageId) {
      const receipt = `${bot.id}:${msg.chatId}:${sent.messageId}`
      if (this.recentReceipts.has(receipt)) return existing
      this.recentReceipts.add(receipt)
      if (this.recentReceipts.size > 2048) this.recentReceipts.delete(this.recentReceipts.values().next().value!)
    }
    const ownerBotId =
      this.resolveLiveOwnerBotId(msg.chatId, existing?.ownerBotId, bot.id) ||
      this.resolveOwnerBotId(msg.chatId, bot.id)
    const heuristicTitle =
      isPrivateContinuation(msg) || existing?.title.trim() && (!input.execution || existing.turnCount || existing.titleSource !== 'heuristic')
        ? undefined
        : deriveHeuristicTopicTitle(input.userText || msg.text, {
            hasImages: (msg.imageKeys?.length ?? 0) > 0,
          })
    const hasPendingInteraction = this.interactionState(existing ?? {
      chatId: msg.chatId, topicAnchor: anchorInfo.topicAnchor,
    }) === 'waiting'
    const targetStatus: TopicStatus = hasPendingInteraction ? 'waiting' : 'active'

    if (input.execution && input.sessionId) input.execution.sessionId = input.sessionId
    const superseded = input.execution?.claimReceipt?.() === false
    const creatorOpenId =
      msg.senderType === 'user' ? msg.senderOpenId : input.originHumanOpenId
    const creatorName =
      msg.senderType === 'user' ? input.senderName : input.originHumanName
    const nowMs = Date.now()

    let saved = repo.creditReply({
      chatId: msg.chatId,
      topicAnchor: existing?.topicAnchor ?? anchorInfo.topicAnchor,
      // A reply receipt can name the last quoted message. Never move a managed reaction off its root.
      rootMessageId: existing?.rootMessageId ?? anchorInfo.rootMessageId,
      ...(anchorInfo.threadId ? { threadId: anchorInfo.threadId } : {}),
      ownerBotId,
      ...(input.sessionId && !superseded ? { latestSessionId: input.sessionId } : {}),
      ...(heuristicTitle ? { title: heuristicTitle, titleSource: 'heuristic' } : {}),
      status: targetStatus,
      statusReason: hasPendingInteraction ? 'pending_interaction' : 'running',
      ...(creatorOpenId ? { creatorOpenId } : {}),
      ...(creatorName ? { creatorName } : {}),
      ...(!superseded ? { lastActorBotId: bot.id, lastActorName: bot.name } : {}),
      incrementTurnCount: true,
      nowMs,
    }, sent ? input.creditedSources ?? input.execution?.currentSources?.() ?? [msg] : [])
    if (!saved) return undefined
    if (existing && ownerBotId && saved.ownerBotId !== ownerBotId) {
      saved =
        this.host.store.topicRepo.updateOwnerBotId(saved.chatId, saved.topicAnchor, ownerBotId) ??
        saved
    }

    if (msg.messageId === input.msg.messageId) saved = this.adoptInitialTurnReactionIfEligible(saved, input.adoptedReaction)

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

    // The caller still has to dispatch any staged handoff and clean up temporary
    // reactions. A tracked execution publishes its final state only when it drains.
    if (!input.execution && !this.executions.has(saved)) {
      const outcome = sent?.messageId?.trim() ? 'delivered' : 'unconfirmed'
      await this.finishTask(saved, { outcome, source: msg, sessionId: input.sessionId })
    } else if (saved.status === 'waiting') {
      await this.syncStatusReaction(saved)
    }
    return this.host.store.topicRepo.getTopic(saved.chatId, saved.topicAnchor) ?? saved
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
      this.retiringOwners.has(adopted.botId) ||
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
        status: 'unverified', statusReason: 'history',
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
    readonly interactionId: string
    readonly queued?: boolean
    readonly queueUpdate?: boolean
    readonly restoredTarget?: TopicInteraction['restoredTarget']
    readonly sessionId: string
    readonly botId?: string
    readonly chatId: string
    readonly chatType?: string
    readonly replyToMessageId?: string
    readonly reason: 'approval' | 'ask_user'
  }): Promise<ChatTopicRecord | undefined> {
    if (this.disposed || this.host.isDisposed?.()) return undefined
    if (input.chatType !== 'group' || !input.chatId.trim()) return undefined
    const known = this.pendingTopicAnchor({ ...input, id: input.interactionId })
    if (known) {
      const pending = this.pendingTopics.get(input.interactionId)!
      pending.queued = !!input.queued
      const saved = this.host.store.topicRepo.getTopic(input.chatId, known)
      if (!saved) return
      const updated = this.refreshStatus(saved)
      if (!input.restoredTarget && !this.host.isRestoring?.() && saved.status !== updated.status) await this.syncStatusReaction(updated)
      return updated
    }
    if (input.queueUpdate) return undefined
    const execTurn = input.restoredTarget ? undefined : this.host.getExecutingTurnContext?.(input.sessionId)
    if (execTurn && (execTurn.chatId !== input.chatId || execTurn.chatType !== 'group' ||
      execTurn.hasLiveTopicMember?.() === false)) return undefined
    const target = input.restoredTarget ?? execTurn
    if (target?.sessionMode === 'chat' || target?.sessionMode === 'per_message') return undefined
    const turnAnchor = resolveCanonicalTopicAnchor({
      ...target, replyAnchorMessageId: input.replyToMessageId ?? execTurn?.replyToMessageId,
    })
    const repo = this.host.store.topicRepo
    const existing = turnAnchor
      ? repo.resolveTopic(input.chatId, turnAnchor)
      : repo.findUniqueSessionTopic(input.chatId, input.sessionId)
    const remember = (topic: ChatTopicRecord) => {
      this.pendingTopics.set(input.interactionId, {
        chatId: topic.chatId, topicAnchor: topic.topicAnchor, sessionId: input.sessionId, queued: !!input.queued,
      })
    }
    if (!existing || (existing.turnCount === 0 && existing.statusReason === 'running' && execTurn)) {
      return await this.createWaitingTopicForFirstTurn(input, execTurn, turnAnchor, remember)
    }
    remember(existing)
    if (existing.status === 'done' && existing.statusReason !== 'auto_done') return existing
    if (input.restoredTarget || input.queued) {
      const state = this.interactionState(existing) === 'waiting' ? 'waiting' : 'active'
      return repo.updateStatus(existing.chatId, existing.topicAnchor, state, {
        reason: state === 'waiting' ? 'pending_interaction' : 'queued',
        updatedAtMs: existing.updatedAtMs, closedAtMs: null,
      })
    }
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
      readonly queued?: boolean
      readonly restoredTarget?: TopicInteraction['restoredTarget']
      readonly reason: 'approval' | 'ask_user'
    },
    execTurn: TopicExecutingTurnLike | undefined,
    precomputedAnchor: ResolvedTopicAnchorInfo | undefined,
    remember: (topic: ChatTopicRecord) => void,
  ): Promise<ChatTopicRecord | undefined> {
    const candidate = this.host.store.getBindingBySessionId?.(input.sessionId)
    const binding = candidate?.chatId === input.chatId && candidate.chatType !== 'p2p' ? candidate : undefined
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
      status: input.queued ? 'active' : 'waiting',
      statusReason: input.queued ? 'queued' : input.reason,
      ...(creatorOpenId ? { creatorOpenId } : {}),
      ...(creatorName ? { creatorName } : {}),
      incrementTurnCount: false,
      nowMs,
    })
    if (!saved) return undefined
    remember(saved)
    if (input.restoredTarget) return saved
    saved = this.ensureLiveTopicOwner(saved, botId)

    // Claim any same-owner in-flight received reaction on the root message before syncing
    // `OneSecond` so `syncStatusReaction` removes `OnIt` first and prevents dual reactions.
    const ownerBot = this.host.store.getBot(saved.ownerBotId)
    const ownerGroup = ownerBot ? this.loadEffectiveGroup(ownerBot.id, saved.chatId) : undefined
    if (
      saved.rootMessageId &&
      !saved.statusReactionId &&
      !this.retiringOwners.has(saved.ownerBotId) &&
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

  /** Settle the original card even when its session is now handling another topic. */
  async markActiveAfterInteractionBySession(input: {
    readonly interactionId: string
    readonly sessionId: string
    readonly chatId: string
    readonly chatType?: string
    readonly interrupted?: boolean
  }): Promise<ChatTopicRecord | undefined> {
    if (this.disposed || this.host.isDisposed?.()) return undefined
    const anchor = this.pendingTopicAnchor({ ...input, id: input.interactionId })
    if (!anchor) return undefined
    this.pendingTopics.delete(input.interactionId)
    const existing = this.host.store.topicRepo.getTopic(input.chatId, anchor)
    if (!existing || existing.status === 'done') return existing
    const updated = this.refreshStatus(existing, input.interrupted ? 'interrupted' : undefined)
    if (!this.host.isRestoring?.() && existing.status !== updated.status) await this.syncStatusReaction(updated)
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

    if (updated?.status !== 'done') return undefined
    this.executions.invalidate(updated)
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
    // A new human turn may have reopened the topic during the remote reaction write.
    const saved = this.host.store.topicRepo.getTopic(updated.chatId, updated.topicAnchor)
    return saved?.status === 'done' && saved.closedAtMs === updated.closedAtMs ? saved : undefined
  }

  /**
   * Reopens a `done` group topic without starting an execution, clearing `closed_at_ms`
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
    if (existing.status === 'waiting' || existing.status === 'active') {
      const healed = this.ensureLiveTopicOwner(existing)
      // Reopening an already open topic must not restart a finished execution.
      if (healed.status === 'waiting') await this.syncStatusReaction(healed)
      return healed
    }

    const nowMs = Date.now()
    const waiting = this.interactionState(existing) === 'waiting'
    let updated = this.host.store.topicRepo.updateStatus(
      existing.chatId,
      existing.topicAnchor,
      waiting ? 'waiting' : 'active',
      {
        reason: waiting ? 'pending_interaction' : (input.reason ?? 'reopened'),
        updatedAtMs: nowMs,
        closedAtMs: null,
      },
    )
    if (!updated) return undefined
    this.executions.invalidate(existing)
    this.host.store.topicRepo.recordTaskOutcome(existing, 'manual_reopen')
    updated = this.ensureLiveTopicOwner(updated)
    this.emitChange({
      kind: 'status_changed',
      chatId: updated.chatId,
      topicAnchor: updated.topicAnchor,
      topic: updated,
      previousStatus: existing.status,
      timestampMs: nowMs,
    })
    await this.syncStatusReaction(updated, null)
    return this.host.store.topicRepo.getTopic(updated.chatId, updated.topicAnchor)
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

  /** Freeze only this identity until the caller has committed or abandoned its removal. */
  beginOwnerRemoval(botId: string) {
    if (this.retiringOwners.has(botId)) return null
    let resolve!: () => void
    const gate = new Promise<void>(done => { resolve = done })
    this.retiringOwners.set(botId, gate)
    return {
      cleanup: () => this.cleanupOwnerReactions(botId),
      release: () => {
        this.retiringOwners.delete(botId)
        resolve()
      },
    }
  }

  private async cleanupOwnerReactions(botId: string): Promise<boolean> {
    const pending = [...this.reactionWrites].filter(([, owners]) => owners.includes(botId))
    await Promise.all(pending.map(([work]) => work))
    const repo = this.host.store.topicRepo
    let batch = repo.listManagedReactions(botId)
    if (!batch.length) return true
    const bot = this.host.store.getBot(botId)
    const transport = this.host.getTransport(botId) ?? (bot && this.host.getCleanupTransport?.(bot))
    if (!transport) return false
    while (batch.length) {
      for (const topic of batch) {
        if (this.disposed || this.host.isDisposed?.()) return false
        if (!(await this.removeManagedReaction(topic, transport))) return false
        const current = repo.getTopic(topic.chatId, topic.topicAnchor)
        if (!current?.statusReactionId) continue
        if (current.statusReactionId !== topic.statusReactionId ||
          current.rootMessageId !== topic.rootMessageId ||
          (current.statusReactionBotId ?? current.ownerBotId) !== botId) return false
        repo.updateReactionState(topic.chatId, topic.topicAnchor, {
          reactionId: null, botId: null, emoji: null,
        })
      }
      batch = repo.listManagedReactions(botId)
    }
    return true
  }

  private async removeManagedReaction(
    topic: { readonly rootMessageId?: string | null; readonly statusReactionId?: string },
    transport: LarkBotTransport,
  ): Promise<boolean> {
    if (!topic.rootMessageId || !topic.statusReactionId) return false
    try {
      await transport.removeReaction(topic.rootMessageId, topic.statusReactionId, { requireSuccess: true })
      return true
    } catch (err) {
      this.logReactionError(err)
      return false
    }
  }

  /**
   * Serializes root-message status Emoji synchronization per `(chatId, topicAnchor)`
   * and enforces that only `owner_bot_id` adds the topic status reaction.
   */
  syncStatusReaction(
    topic: Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>,
    activeReaction: ExecutionReaction = 'active',
  ): Promise<void> {
    if (this.disposed || this.host.isDisposed?.()) return Promise.resolve()
    const queueKey = `${topic.chatId}:${topic.topicAnchor}`
    const prev = this.reactionQueues.get(queueKey) ?? Promise.resolve()
    const next = prev
      .catch(() => {
        // Prior reaction error was already logged; continue serialized queue cleanly.
      })
      .then(() => this.performReactionSync(
        topic, activeReaction, () => this.reactionQueues.get(queueKey) === tracked,
      ))
    const tracked: Promise<void> = next.finally(() => {
      if (this.reactionQueues.get(queueKey) === tracked) {
        this.reactionQueues.delete(queueKey)
      }
    })
    this.reactionQueues.set(queueKey, tracked)
    return tracked
  }

  private async performReactionSync(
    { chatId, topicAnchor }: Pick<ChatTopicRecord, 'chatId' | 'topicAnchor'>,
    activeReaction: ExecutionReaction,
    isCurrent: () => boolean,
  ): Promise<void> {
    if (!isCurrent() || this.disposed || this.host.isDisposed?.()) return
    const latest = this.host.store.topicRepo.getTopic(chatId, topicAnchor)
    if (!latest || !latest.rootMessageId) return

    const effectiveOwnerBotId = this.ensureLiveTopicOwner(latest).ownerBotId
    const previousOwner = latest.statusReactionBotId ?? latest.ownerBotId
    const gate = this.retiringOwners.get(effectiveOwnerBotId) ?? this.retiringOwners.get(previousOwner)
    if (gate) {
      await gate
      return this.performReactionSync({ chatId, topicAnchor }, activeReaction, isCurrent)
    }
    const work = this.writeStatusReaction(latest, effectiveOwnerBotId, activeReaction, isCurrent)
    this.reactionWrites.set(work, [effectiveOwnerBotId, previousOwner])
    try {
      await work
    } finally {
      this.reactionWrites.delete(work)
    }
  }

  private async writeStatusReaction(
    latest: ChatTopicRecord, effectiveOwnerBotId: string,
    activeReaction: ExecutionReaction, isCurrent: () => boolean,
  ): Promise<void> {
    const { chatId, topicAnchor } = latest
    if (!latest.rootMessageId) return
    const ownerBot = this.host.store.getBot(effectiveOwnerBotId)
    if (!ownerBot || !ownerBot.enabled) return
    const ownerGroup = this.loadEffectiveGroup(ownerBot.id, latest.chatId)
    if (!resolveEffectiveTopicStatusReaction(ownerBot, ownerGroup)) return

    const state = latest.status === 'active' ? activeReaction : latest.status
    const targetEmoji = state && TOPIC_STATUS_EMOJI[state]
    if (!targetEmoji && !latest.statusReactionId) return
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
      const oldTransport = this.host.getTransport(oldBotId)
      if (!oldTransport) {
        this.host.ctx.logger?.warn?.('[workmate][topics] previous reaction owner offline')
        return
      }
      if (!(await this.removeManagedReaction(latest, oldTransport))) return
    }

    if (!targetEmoji || !isCurrent()) {
      this.host.store.topicRepo.updateReactionState(chatId, topicAnchor, {
        reactionId: null, botId: null, emoji: null,
      })
      return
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
