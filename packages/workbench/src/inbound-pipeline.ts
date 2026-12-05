import {
  MessageDeduplicator,
  buildRouteKey,
  composeMultiMentionCoordinatorReminder,
  composeTurnPrompt,
  isCollabPeerSender,
  isPurePoliteClosingText,
  normalizeReplyText,
  resolveEffectiveRouterConfig,
  resolvePeerCollabThreadAnchor,
  sanitizeHistoryImageKeys,
  shouldRunTriage,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type RecalledLarkMessageEvent,
  type RecentContextImageRef,
} from '@workmate/channel-lark'
import { InboundPayloadHydrator } from './inbound/payload-hydrator.js'
import {
  shouldAuditIgnoredDecision,
  shouldRecordIgnoredGroupContext,
} from './inbound/ignore-policy.js'
import {
  mergeOriginHuman,
  normalizeOriginHuman,
  resolveBatchOriginHuman,
  resolveOriginHumanKey,
} from './inbound/origin-human.js'
import { TurnRecoveryCoordinator } from './inbound/recovery-coordinator.js'
import { TurnReplyDelivery } from './inbound/reply-delivery.js'
import {
  TurnRoutingCoordinator,
  applyPinnedBindingRuntime,
} from './inbound/routing-coordinator.js'
import {
  cancelTurnsByUserRequest,
  createUserCancelAbortError,
} from './inbound/turn-cancel.js'
import { createTurnExecutionHooks } from './inbound/turn-execution-hooks.js'
import { attemptMidTurnSteer } from './inbound/turn-steer.js'
import {
  TurnStateRegistry,
  buildExecutingTurnContext,
  canSilenceTurnBatch,
  canSilenceTurnByControl,
  createTraceId,
  disabledCancelSummary,
  isEligibleForNativeCot,
  linkAbortSignals,
  resolveTurnCancelOutcome,
  type ActiveTurnRecord,
  type DebouncedInboundItem,
  type DebouncedTurnRunOptions,
  type DisableCancelScope,
  type ExecutingTurnContext,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
  type RecoveryRunContext,
} from './inbound/turn-state-registry.js'
import {
  ListenerDebounceBuffer,
  type DebouncedListenerEntry,
} from './listener-debounce.js'
import { InboundMediaCache } from './media-intake.js'
import { PeerHopTracker } from './peer/hop-tracker.js'
import type { PeerCollabOriginHuman, PendingPeerHandoff } from './peer/types.js'
import {
  buildRuntimeConcurrencyKey,
  type ConcurrencyLease,
} from './runtime-concurrency.js'
import type { AcquiredAgent, AgentDecision } from './session-coordinator.js'
import { handleSlashCommand } from './slash-commands.js'
import { composeRestartRecoveryReminder } from './turn-recovery.js'
import { TurnAbortedError, runTurnAndCollectReply } from './turn-runner.js'
import type { ActiveTurnSummary } from './types.js'

export type { ActiveTurnRecord, ExecutingTurnContext, InboundPipelineHost }

function buildEffectiveBatchDecision(
  items: readonly QueuedWorkerTurnItem[],
  fallbackItem: QueuedWorkerTurnItem,
): AgentDecision {
  const tail = items[items.length - 1] ?? fallbackItem
  if (items.length === 1) return tail.decision
  // Preserve non-silent trigger semantics when a trailing active-thread follow-up
  // coalesces behind an explicit @mention (or other non-silent trigger) in the same batch.
  const nonSilentItem =
    items.find((i) => i.decision.trigger === 'mention') ??
    items.find((i) => !canSilenceTurnByControl(i.decision))
  return {
    ...tail.decision,
    ...(nonSilentItem && canSilenceTurnByControl(tail.decision)
      ? { trigger: nonSilentItem.decision.trigger }
      : {}),
    allowSilentEmptyReply: items.every((i) => i.decision.allowSilentEmptyReply),
    autoCloseAfterCompletion: items.every((i) => i.decision.autoCloseAfterCompletion),
    cotEnabled: items.some((i) => i.decision.cotEnabled),
  }
}

/**
 * Top-level orchestrator for Feishu inbound message handling.
 * Delegates orthogonal concerns to cohesive collaborators under `./inbound/`:
 * - `TurnStateRegistry` (active turns, recall/disable cancellation, persistence)
 * - `InboundPayloadHydrator` (sender/quote/media hydration, dedup & prompt assembly)
 * - `TurnReplyDelivery` (settlement, failure fallback, CoT & Feishu delivery)
 * - `TurnRoutingCoordinator` (rule routing, Smart Triage, 3-tier weighted targets)
 * - `TurnRecoveryCoordinator` (shutdown suspension, hot-reload reattach, replay)
 */
export class InboundPipeline {
  private readonly dedup = new MessageDeduplicator()
  private readonly peerHops = new PeerHopTracker()
  private readonly listenerDebounce: ListenerDebounceBuffer<DebouncedInboundItem>
  private readonly registry: TurnStateRegistry
  private readonly hydrator: InboundPayloadHydrator
  private readonly delivery: TurnReplyDelivery
  private readonly routing: TurnRoutingCoordinator
  private readonly recovery: TurnRecoveryCoordinator

  constructor(private readonly host: InboundPipelineHost) {
    this.dedup.hydrate(host.store.listSeenMessages?.() ?? [])
    this.registry = new TurnStateRegistry(host)
    this.hydrator = new InboundPayloadHydrator(host)
    this.delivery = new TurnReplyDelivery(host, this.registry, this.hydrator)
    this.routing = new TurnRoutingCoordinator(
      host,
      this.registry,
      this.hydrator,
      this.delivery,
      this.peerHops,
    )
    this.recovery = new TurnRecoveryCoordinator(
      host,
      this.registry,
      this.hydrator,
      this.delivery,
      this.routing,
      (bot, transport, msg, decision, groupConfig, traceId, recoveryCtx, originHuman) =>
        this.runAgentTurn(
          bot,
          transport,
          msg,
          decision,
          groupConfig,
          traceId,
          recoveryCtx,
          undefined,
          originHuman,
        ),
    )
    this.listenerDebounce = new ListenerDebounceBuffer<DebouncedInboundItem>((entries) =>
      this.flushDebouncedListeners(entries),
    )
  }

  /** Preserved getter for white-box resilience tests inspecting active turn timestamps. */
  private get activeTurns(): Map<string, ActiveTurnRecord> {
    return this.registry.activeTurns
  }

  /** Preserved delegate for white-box observability tests exercising sender resolution. */
  private resolveSenderName(
    botId: string,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
  ): Promise<string | undefined> {
    return this.hydrator.resolveSenderName(botId, transport, msg)
  }

  getExecutingTurnContext(sessionId: string): ExecutingTurnContext | undefined {
    return this.registry.getExecutingTurnContext(sessionId)
  }

  registerEphemeralExecutingContext(
    sessionId: string,
    ctx: ExecutingTurnContext,
  ): () => void {
    return this.registry.registerEphemeralExecutingContext(sessionId, ctx)
  }

  getSessionCancelSignal(sessionId: string): AbortSignal | undefined {
    return this.registry.getSessionCancelSignal(sessionId)
  }

  async cancelThreadForBot(input: {
    readonly botId: string
    readonly chatId: string
    readonly threadId?: string
    readonly rootId?: string
    readonly senderOpenId?: string
  }): Promise<number> {
    const bot = this.host.store.getBot(input.botId)
    if (!bot) return 0
    const scope = input.rootId || input.threadId || 'chat'
    const routeKey = buildRouteKey(bot.larkAppId, input.chatId, scope)
    const res = await cancelTurnsByUserRequest(this.host, this.registry, this.delivery, {
      botId: input.botId,
      chatId: input.chatId,
      chatType: 'group',
      routeKey,
      ...(input.threadId ? { threadId: input.threadId } : {}),
      ...(input.rootId ? { rootId: input.rootId } : {}),
      ...(input.senderOpenId ? { senderOpenId: input.senderOpenId } : {}),
    })
    return res.cancelledTurns + (res.cancelledAgent && res.cancelledTurns === 0 ? 1 : 0)
  }

  flushListenerDebounce(): void {
    this.listenerDebounce.flushAll()
  }

  getActiveCount(): number {
    return (
      this.registry.countActiveUnsettled() +
      this.recovery.recoveringCount +
      this.listenerDebounce.pendingCount
    )
  }

  listActiveTurnSummaries(nowMs = Date.now()): ActiveTurnSummary[] {
    return this.registry.listActiveTurnSummaries(nowMs)
  }

  async waitForRecoveries(): Promise<void> {
    await this.recovery.waitForRecoveries()
  }

  markSessionTurnSilent(
    sessionId: string,
    reason?: string,
    options?: { readonly force?: boolean },
  ): {
    readonly matched: boolean
    readonly turnId?: string
    readonly allowSilent: boolean
    readonly blockedByUnsentReply?: boolean
    readonly unsentReplyText?: string
  } {
    return options
      ? this.registry.markSessionTurnSilent(sessionId, reason, options)
      : this.registry.markSessionTurnSilent(sessionId, reason)
  }

  stagePendingHandoff(
    sessionId: string,
    handoff: PendingPeerHandoff,
  ): {
    readonly matched: boolean
    readonly finalRoundBlocked: boolean
    readonly turnId?: string
  } {
    return this.registry.stagePendingHandoff(sessionId, handoff)
  }

  isSessionInFinalCollabRound(sessionId: string): boolean {
    return this.registry.isSessionInFinalCollabRound(sessionId)
  }

  cancelDisabledTurns(botId: string, chatId?: string): number {
    return this.registry.cancelDisabledTurns(botId, chatId, this.listenerDebounce)
  }

  handleMessageRecalled(
    botId: string,
    transport: LarkBotTransport,
    event: RecalledLarkMessageEvent,
  ): void {
    this.registry.handleMessageRecalled(botId, transport, event, this.listenerDebounce)
  }

  async recoverStalePendingTurns(botId?: string, nowMs = Date.now()): Promise<number> {
    return await this.recovery.recoverStalePendingTurns(botId, nowMs)
  }

  async suspendActiveTurnsForShutdown(
    options: { readonly preserveLiveAgents?: boolean } = {},
  ): Promise<void> {
    this.listenerDebounce.dispose()
    await this.recovery.suspendActiveTurnsForShutdown(options)
  }

  async cleanupActiveTurnsOnShutdown(): Promise<void> {
    await this.suspendActiveTurnsForShutdown()
  }

  async handleInbound(
    botId: string,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    options?: { readonly localHandoffOriginHuman?: PeerCollabOriginHuman },
  ): Promise<void> {
    if (this.host.isDisposed() || this.host.isDraining?.()) return
    if (!this.host.connections.isActiveTransport(botId, transport)) return
    const bot = this.host.store.getBot(botId)
    if (!bot) return

    const dedupKey = `${bot.larkAppId}:${msg.messageId}`
    if (!this.dedup.claim(dedupKey)) return
    if (this.registry.isMessageRecalled(bot.id, msg.messageId)) {
      this.host.store.rememberSeenMessage?.(dedupKey)
      return
    }
    const traceId = createTraceId()

    if (msg.chatType === 'group' && msg.senderType === 'user') {
      this.peerHops.recordHumanMessage(bot.id, msg.chatId, msg)
    } else if (msg.chatType === 'group' && msg.senderType === 'bot') {
      this.host.peerCollab?.observeInboundBotMessage?.(msg)
    }

    const groupConfig =
      msg.chatType === 'group' ? this.host.store.getGroup(bot.id, msg.chatId) : undefined
    const knownChatName =
      msg.chatType === 'group' ? this.host.store.resolveChatName(bot.id, msg.chatId) : undefined
    const collabSnapshot =
      msg.chatType === 'group' &&
      msg.senderType === 'bot' &&
      groupConfig?.collab?.enabled &&
      isCollabPeerSender(groupConfig.collab, msg.senderOpenId) &&
      this.host.peerCollab
        ? await this.host.peerCollab.resolveInboundCollabSnapshot(bot, transport, msg, groupConfig)
        : undefined
    const decision = this.routing.resolveDecisionForMessage(
      bot,
      msg,
      groupConfig,
      knownChatName,
      collabSnapshot?.remotePriorHops !== undefined
        ? { remotePriorHops: collabSnapshot.remotePriorHops }
        : undefined,
    )

    if (decision.action === 'ignore') {
      this.handleIgnoredInboundDecision(bot, transport, msg, decision.reason, groupConfig, traceId)
      return
    }

    if (decision.action === 'command') {
      this.host.store.rememberSeenMessage?.(dedupKey)
      await this.handleCommandInboundDecision(bot, transport, msg, decision, groupConfig, traceId)
      return
    }

    this.host.store.rememberSeenMessage?.(dedupKey)
    const preTurn = await this.runPreTurnCollabStages({
      bot,
      transport,
      msg,
      decision,
      groupConfig,
      knownChatName,
      traceId,
      remotePriorHops: collabSnapshot?.remotePriorHops,
    })
    if (preTurn.kind === 'stop') return
    const effectiveDecisionForTurn = preTurn.decision

    const effectiveDebounceMs = this.resolveEffectiveListenerDebounceMs(effectiveDecisionForTurn)
    if (effectiveDecisionForTurn.trigger === 'listener' && !msg.threadId && effectiveDebounceMs > 0) {
      const bucketKey = `${bot.id}:${msg.chatId}:${msg.senderType}:listener`
      const pending = this.listenerDebounce.enqueue({
        bucketKey,
        botId: bot.id,
        chatId: msg.chatId,
        messageId: msg.messageId,
        debounceMs: effectiveDebounceMs,
        payload: {
          bot,
          transport,
          msg,
          decision: effectiveDecisionForTurn,
          groupConfig,
          traceId,
          receivedAtMs: Date.now(),
        },
      })
      this.host.onActivityChange?.()
      await pending
      return
    }
    const mergedOriginHuman = mergeOriginHuman(
      collabSnapshot?.originHuman,
      options?.localHandoffOriginHuman,
    )
    await this.runAgentTurn(
      bot,
      transport,
      msg,
      effectiveDecisionForTurn,
      groupConfig,
      traceId,
      undefined,
      undefined,
      mergedOriginHuman,
    )
  }

  private handleIgnoredInboundDecision(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    reason: string,
    groupConfig: LarkGroupConfig | undefined,
    traceId: string,
  ): void {
    if (reason === 'peer_collab_hop_limit') {
      this.host.store.recordPeerCollabEvent?.({
        kind: 'blocked',
        mode: 'feishu',
        fromBotId: bot.id,
        ...(msg.senderOpenId ? { fromOpenId: msg.senderOpenId } : {}),
        chatId: msg.chatId,
        threadAnchor: resolvePeerCollabThreadAnchor(msg),
        traceId,
        hopCount: groupConfig?.collab?.maxHops ?? 4,
        maxHops: groupConfig?.collab?.maxHops ?? 4,
        status: 'cancelled',
        summary: '达到多智能体协作轮次上限，已停止接力',
      })
    }
    if (shouldRecordIgnoredGroupContext(msg, reason)) {
      this.routing.recordIgnoredGroupContext(bot, transport, msg, groupConfig)
    }
    if (shouldAuditIgnoredDecision(msg, reason)) {
      const senderMeta = this.hydrator.resolveTelemetrySender(bot.id, transport, msg)
      this.host.store.recordMetric({
        botId: bot.id,
        chatId: msg.chatId,
        chatType: msg.chatType,
        ...senderMeta,
        kind: 'ignored',
      })
      this.host.store.recordEvent({
        botId: bot.id,
        chatId: msg.chatId,
        traceId,
        kind: 'ignored',
        summary: `规则过滤（${reason}）`,
      })
    }
  }

  private async handleCommandInboundDecision(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    decision: Extract<ReturnType<TurnRoutingCoordinator['resolveDecisionForMessage']>, { action: 'command' }>,
    groupConfig: LarkGroupConfig | undefined,
    traceId: string,
  ): Promise<void> {
    const reply = (text: string) =>
      transport.sendReply({
        chatId: msg.chatId,
        replyToMessageId: msg.messageId,
        replyMode: decision.replyMode,
        text,
      })

    if (!decision.silentIfIdle) {
      this.host.store.recordEvent({
        botId: bot.id,
        chatId: msg.chatId,
        routeKey: decision.routeKey,
        traceId,
        kind: 'command',
        summary: `/${decision.command.name} ${decision.command.args}`.trim(),
      })
    }

    await handleSlashCommand(
      {
        ctx: this.host.ctx,
        store: this.host.store,
        runtimes: this.host.runtimes,
        unbindRoute: (key, opts) => this.host.sessions.unbindRoute(key, opts),
        cancelRouteTurns: (req) =>
          cancelTurnsByUserRequest(this.host, this.registry, this.delivery, req),
        ...(this.host.peerCollab?.stopSinglePeer
          ? { stopTargetPeer: (req) => this.host.peerCollab!.stopSinglePeer!(req) }
          : {}),
        sessionWebUrl: (sid) => this.host.sessionWebUrl(sid),
        ...(this.host.identity ? { identity: this.host.identity } : {}),
        ...(this.host.issueConsoleLoginLink
          ? { issueConsoleLoginLink: (req) => this.host.issueConsoleLoginLink!(req) }
          : {}),
        runTurn: (agent, content) =>
          runTurnAndCollectReply(this.host.ctx, agent, content, {
            signal: this.host.shutdownSignal,
          }),
      },
      {
        bot,
        ...(groupConfig ? { group: groupConfig } : {}),
        chatType: msg.chatType,
        chatId: msg.chatId,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(msg.rootId ? { rootId: msg.rootId } : {}),
        ...(msg.parentId ? { parentId: msg.parentId } : {}),
        ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
        ...(msg.senderUnionId ? { senderUnionId: msg.senderUnionId } : {}),
        senderType: msg.senderType,
        command: decision.command,
        routeKey: decision.routeKey,
        workingDir: decision.workingDir,
        workspaceName: decision.workspaceName,
        ...(decision.silentIfIdle ? { silentIfIdle: true } : {}),
        ...(decision.silentIfIdle
          ? {
              onCancelResult: (res) => {
                void this.host.peerCollab
                  ?.cancelThreadCollabCascade?.({
                    excludeBotId: bot.id,
                    chatId: msg.chatId,
                    ...(msg.threadId ? { threadId: msg.threadId } : {}),
                    ...(msg.rootId ? { rootId: msg.rootId } : {}),
                    ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
                  })
                  .catch(() => {})
                if (res.cancelledTurns <= 0 && !res.cancelledAgent) return
                this.host.store.recordEvent({
                  botId: bot.id,
                  chatId: msg.chatId,
                  routeKey: decision.routeKey,
                  traceId,
                  kind: 'command',
                  summary: '/cancel（协作话题全员刹车）',
                })
                this.host.store.recordPeerCollabEvent?.({
                  kind: 'cancel',
                  mode: 'feishu',
                  fromBotId: bot.id,
                  ...(msg.senderOpenId ? { fromOpenId: msg.senderOpenId } : {}),
                  chatId: msg.chatId,
                  threadAnchor: resolvePeerCollabThreadAnchor(msg),
                  traceId,
                  status: 'cancelled',
                  summary: `裸 /cancel 停止 ${Math.max(1, res.cancelledTurns)} 个协作轮次`,
                })
              },
            }
          : {}),
        reply: async (text) => {
          await reply(text)
        },
        react: async (emojiType) => {
          if (!msg.messageId) return false
          const reactionId = await transport.addReaction(msg.messageId, emojiType)
          return Boolean(reactionId)
        },
        sendDirectMessage: async (openId, text) => {
          await transport.sendProactiveMessage({
            receiveIdType: 'open_id',
            receiveId: openId,
            msgType: 'text',
            content: JSON.stringify({ text }),
          })
        },
      },
    )
  }

  private async runPreTurnCollabStages(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly groupConfig: LarkGroupConfig | undefined
    readonly knownChatName: string | undefined
    readonly traceId: string
    readonly remotePriorHops?: number
  }): Promise<{ readonly kind: 'stop' } | { readonly kind: 'proceed'; readonly decision: AgentDecision }> {
    const { bot, transport, msg, decision, groupConfig, knownChatName, traceId } = input
    let effectiveDecision: AgentDecision = decision

    if (
      msg.chatType === 'group' &&
      msg.senderType === 'user' &&
      groupConfig?.collab?.enabled &&
      this.host.peerCollab?.arbitrateMultiMention
    ) {
      const arbitration = await this.host.peerCollab.arbitrateMultiMention(
        bot,
        transport,
        msg,
        groupConfig,
        this.host.shutdownSignal,
      )
      if (arbitration.action === 'yield') {
        const senderMeta = this.hydrator.resolveTelemetrySender(bot.id, transport, msg)
        this.host.store.recordMetric({
          botId: bot.id,
          chatId: msg.chatId,
          chatType: msg.chatType,
          trigger: decision.trigger,
          silenceSource: 'control',
          ...senderMeta,
          kind: 'silent_skip',
        })
        this.host.store.recordEvent({
          botId: bot.id,
          chatId: msg.chatId,
          ...(knownChatName ? { chatName: knownChatName } : {}),
          routeKey: decision.routeKey,
          traceId,
          kind: 'lifecycle',
          summary: `多 @ 协同退让（${arbitration.reason}）`,
        })
        this.host.store.recordPeerCollabEvent?.({
          kind: 'backoff',
          mode: arbitration.mode,
          fromBotId: bot.id,
          ...(transport.state?.botOpenId ? { fromOpenId: transport.state.botOpenId } : {}),
          toOpenId: arbitration.coordinatorOpenId,
          chatId: msg.chatId,
          threadAnchor: resolvePeerCollabThreadAnchor(msg),
          traceId,
          status: 'silenced',
          summary: arbitration.reason,
        })
        return { kind: 'stop' }
      }
      if (arbitration.action === 'lead' && arbitration.coMentionedPeers.length > 0) {
        const coordReminder = composeMultiMentionCoordinatorReminder(arbitration.coMentionedPeers)
        const nextReminders = [...decision.turnReminders, coordReminder]
        effectiveDecision = {
          ...decision,
          turnReminders: nextReminders,
          promptText: composeTurnPrompt(nextReminders, decision.userText),
          ...(!decision.receivedReactionEmoji ? { receivedReactionEmoji: 'OnIt' } : {}),
        }
      }
    }

    if (decision.trigger === 'peer-collab') {
      const canFastSkipPolite =
        (msg.msgType === 'text' || msg.msgType === 'post') &&
        msg.imageKeys.length === 0 &&
        isPurePoliteClosingText(decision.userText)
      if (canFastSkipPolite) {
        const senderMeta = this.hydrator.resolveTelemetrySender(bot.id, transport, msg)
        this.host.store.recordMetric({
          botId: bot.id,
          chatId: msg.chatId,
          chatType: msg.chatType,
          trigger: 'peer-collab',
          silenceSource: 'control',
          ...senderMeta,
          kind: 'silent_skip',
        })
        this.host.store.recordEvent({
          botId: bot.id,
          chatId: msg.chatId,
          ...(knownChatName ? { chatName: knownChatName } : {}),
          routeKey: decision.routeKey,
          traceId,
          kind: 'silent_skip',
          summary: '协作伙伴客套收尾，零 LLM 快速静默跳过',
        })
        this.host.store.recordPeerCollabEvent?.({
          kind: 'handoff',
          mode: 'feishu',
          fromBotId: bot.id,
          ...(msg.senderOpenId ? { fromOpenId: msg.senderOpenId } : {}),
          chatId: msg.chatId,
          threadAnchor: resolvePeerCollabThreadAnchor(msg),
          traceId,
          ...(decision.peerCollab
            ? { hopCount: decision.peerCollab.hopCount, maxHops: decision.peerCollab.maxHops }
            : {}),
          status: 'silenced',
          summary: `客套收尾静默跳过：${decision.userText.slice(0, 60)}`,
        })
        return { kind: 'stop' }
      }
      this.peerHops.recordPeerHop(
        bot.id,
        msg.chatId,
        resolvePeerCollabThreadAnchor(msg),
        Date.now(),
        input.remotePriorHops ?? 0,
      )
    }

    return { kind: 'proceed', decision: effectiveDecision }
  }

  private resolveEffectiveListenerDebounceMs(decision: AgentDecision): number {
    if (decision.trigger !== 'listener') return 0
    const ruleMs = decision.listenerDebounceMs ?? 0
    if (ruleMs <= 0) return 0
    if (this.host.listenerDebounceOverrideMs !== undefined) {
      return Math.max(0, Math.floor(this.host.listenerDebounceOverrideMs))
    }
    if (this.host.listenerDebounceEnabled === false) return 0
    return ruleMs
  }

  private async flushDebouncedListeners(
    entries: readonly DebouncedListenerEntry<DebouncedInboundItem>[],
  ): Promise<void> {
    this.host.onActivityChange?.()
    if (entries.length === 0 || this.host.isDisposed()) return

    const live: DebouncedInboundItem[] = []
    for (const entry of entries) {
      const item = entry.payload
      if (!this.host.connections.isActiveTransport(item.bot.id, item.transport)) continue
      if (this.registry.isMessageRecalled(item.bot.id, item.msg.messageId)) continue
      if (this.registry.getDisabledScope(item.bot.id, item.msg.chatType, item.msg.chatId)) continue
      live.push(item)
    }
    if (live.length === 0) return

    if (live.length === 1) {
      const single = live[0]!
      await this.runAgentTurn(
        single.bot,
        single.transport,
        single.msg,
        single.decision,
        single.groupConfig,
        single.traceId,
        undefined,
        { startedAtMs: single.receivedAtMs },
      )
      return
    }

    const tail = live[live.length - 1]!
    const { mergedMsg, mergedDecision, debouncedOptions, resolvedChatName } =
      await this.hydrator.mergeDebouncedListenerBatch(live)
    this.host.store.recordEvent({
      botId: tail.bot.id,
      chatId: tail.msg.chatId,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      routeKey: mergedDecision.routeKey,
      traceId: tail.traceId,
      kind: 'lifecycle',
      summary: `主动监听防抖合并 ${live.length} 条连续消息`,
    })

    await this.runAgentTurn(
      tail.bot,
      tail.transport,
      mergedMsg,
      mergedDecision,
      tail.groupConfig,
      tail.traceId,
      undefined,
      debouncedOptions,
    )
  }

  private recordInitialTurnInboundMetric(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    resolvedChatName: string | undefined,
    startedMs: number,
  ): void {
    const chatName = resolvedChatName ? { chatName: resolvedChatName } : {}
    const inboundSender = this.hydrator.resolveTelemetrySender(bot.id, transport, msg)
    this.host.store.recordMetric({
      botId: bot.id,
      chatId: msg.chatId,
      chatType: msg.chatType,
      trigger: decision.trigger,
      ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
      ...inboundSender,
      ...chatName,
      kind: 'inbound',
      now: startedMs,
    })
    if (decision.trigger === 'listener') {
      this.host.store.recordMetric({
        botId: bot.id,
        chatId: msg.chatId,
        kind: 'listener',
        now: startedMs,
      })
    }
  }

  private createPreTurnCancelGuard(options: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly resolvedChatName?: string
    readonly traceId: string
    readonly msgCancelController: AbortController
    readonly recovery?: RecoveryRunContext
  }) {
    const { bot, transport, msg, decision, resolvedChatName, traceId, msgCancelController, recovery } =
      options
    const chatName = resolvedChatName ? { chatName: resolvedChatName } : {}
    const getSelfDisabledScope = (): DisableCancelScope | undefined =>
      this.registry.getDisabledScope(bot.id, msg.chatType, msg.chatId)
    const isSelfUserCancelled = () =>
      this.registry.isSignalUserCancelled(msgCancelController.signal)
    const isSelfRecalled = () =>
      this.registry.isMessageRecalled(bot.id, msg.messageId) ||
      (msgCancelController.signal.aborted &&
        !this.registry.isSignalDisabled(msgCancelController.signal) &&
        !this.registry.isSignalUserCancelled(msgCancelController.signal))

    const abortPreTurnIfCancelled = async (addedReactionId?: string): Promise<boolean> => {
      const outcome = resolveTurnCancelOutcome({
        disabledScope: getSelfDisabledScope(),
        userCancelled: isSelfUserCancelled(),
        recalled: isSelfRecalled(),
      })
      if (!outcome) return false
      if (outcome.kind !== 'recalled') {
        const reactionToRemove =
          addedReactionId && !recovery ? addedReactionId : recovery?.existingReactionId
        if (reactionToRemove) {
          await transport.removeReaction(msg.messageId, reactionToRemove).catch(() => {})
        }
      }
      const summary =
        outcome.kind === 'disabled'
          ? disabledCancelSummary(outcome.scope, '已取消当前轮次并停止执行')
          : outcome.kind === 'user'
            ? '用户手动停止，已取消当前轮次并停止执行'
            : '原消息已撤回，已取消当前轮次并停止执行'
      this.host.store.recordEvent({
        botId: bot.id,
        chatId: msg.chatId,
        ...chatName,
        routeKey: decision.routeKey,
        traceId,
        kind: 'lifecycle',
        summary,
      })
      return true
    }

    return { getSelfDisabledScope, isSelfUserCancelled, isSelfRecalled, abortPreTurnIfCancelled }
  }

  private async runPreAcquireTriageStage(options: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly groupConfig: LarkGroupConfig | undefined
    readonly routerConfig: ReturnType<typeof resolveEffectiveRouterConfig>
    readonly mediaCache: InboundMediaCache
    readonly resolvedChatName?: string
    readonly traceId: string
    readonly startedMs: number
    readonly cancelSignal: AbortSignal
    readonly recovery?: RecoveryRunContext
    readonly debounced?: DebouncedTurnRunOptions
    readonly abortPreTurnIfCancelled: () => Promise<boolean>
  }): Promise<
    | { readonly abortedOrHandled: true }
    | {
        readonly abortedOrHandled: false
        readonly senderName?: string
        readonly prefetchedQuote?: Awaited<ReturnType<InboundMediaCache['prefetchQuotedMessage']>>
        readonly triageNote?: string
        readonly triageSessionId?: string
        readonly recentContextImages?: readonly RecentContextImageRef[]
        readonly routedDecision: AgentDecision
      }
  > {
    const {
      bot,
      transport,
      msg,
      decision,
      groupConfig,
      routerConfig,
      mediaCache,
      resolvedChatName,
      traceId,
      startedMs,
      cancelSignal,
      recovery,
      debounced,
      abortPreTurnIfCancelled,
    } = options
    const hasExistingBindingForTriage = Boolean(this.host.store.getBinding(decision.routeKey))
    const needsTriage =
      !recovery &&
      Boolean(this.host.triage) &&
      shouldRunTriage(decision, routerConfig, { hasActiveWorker: hasExistingBindingForTriage })
    const skipQuotePrefetch = Boolean(
      msg.parentId &&
        !needsTriage &&
        this.hydrator.isMessageAlreadyInRouteSession(decision.routeKey, msg.parentId),
    )

    const [senderName, prefetchedQuote] = await Promise.all([
      this.hydrator.resolveSenderName(bot.id, transport, msg),
      msg.parentId && !skipQuotePrefetch
        ? mediaCache.prefetchQuotedMessage(transport, msg.parentId, { signal: cancelSignal })
        : Promise.resolve(undefined),
    ])
    if (await abortPreTurnIfCancelled()) return { abortedOrHandled: true }

    const chatScopeKey = `chat:${bot.id}:${msg.chatId}`
    let triageNote: string | undefined
    let triageSessionId: string | undefined
    let recentContextImages: readonly RecentContextImageRef[] | undefined
    let routedDecision: AgentDecision = decision

    if (
      !recovery &&
      this.host.triage &&
      shouldRunTriage(decision, routerConfig, {
        hasActiveWorker: Boolean(this.host.store.getBinding(decision.routeKey)),
      })
    ) {
      const triageOutcome = await this.routing.evaluateAndHandleTriage({
        bot,
        transport,
        msg,
        decision,
        groupConfig,
        routerConfig,
        mediaCache,
        ...(debounced?.extraImageTargets?.length
          ? { extraImageTargets: debounced.extraImageTargets }
          : {}),
        ...(prefetchedQuote ? { prefetchedQuote } : {}),
        ...(senderName ? { senderName } : {}),
        ...(resolvedChatName ? { resolvedChatName } : {}),
        chatScopeKey,
        traceId,
        startedMs,
        cancelSignal,
      })
      if (triageOutcome.handled || this.host.isDisposed()) return { abortedOrHandled: true }
      if (await abortPreTurnIfCancelled()) return { abortedOrHandled: true }
      triageNote = triageOutcome.triageNote
      triageSessionId = triageOutcome.triageSessionId
      recentContextImages = triageOutcome.recentContextImages
      if (triageOutcome.routedRuntime) {
        const rt = triageOutcome.routedRuntime
        routedDecision = {
          ...decision,
          agentPreset: rt.agentPreset,
          ...(rt.runtimeProfileId
            ? { runtimeProfileId: rt.runtimeProfileId }
            : { runtimeProfileId: undefined }),
          ...(rt.model ? { model: rt.model } : { model: undefined }),
          ...(rt.reasoningEffort
            ? { reasoningEffort: rt.reasoningEffort }
            : { reasoningEffort: undefined }),
          runtimePinned: true,
          routedTier: rt.tier,
        }
      }
    } else if (!recovery && this.host.triage && msg.chatType === 'group') {
      const excludeIds = this.hydrator.collectRouteSessionMessageIds(decision.routeKey)
      const picked = this.routing.selectRecentContextImagesForTurn({
        msg,
        decision,
        routerConfig,
        chatScopeKey,
        nowMs: startedMs,
        ...(senderName ? { senderName } : {}),
        ...(debounced?.extraImageTargets?.length
          ? { extraImageTargets: debounced.extraImageTargets }
          : {}),
        ...(prefetchedQuote ? { prefetchedQuote } : {}),
        ...(excludeIds.size > 0 ? { excludeMessageIds: excludeIds } : {}),
      })
      if (picked.length > 0) recentContextImages = picked
      const inboundImageKeys = sanitizeHistoryImageKeys(msg.imageKeys)
      this.host.triage.context.recordInboundMessage(chatScopeKey, decision.routeKey, {
        role: 'user',
        ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
        ...(senderName ? { senderName } : {}),
        text: decision.userText,
        timestampMs: startedMs,
        messageId: msg.messageId,
        ...(inboundImageKeys ? { imageKeys: inboundImageKeys } : {}),
      })
    }

    if (await abortPreTurnIfCancelled()) return { abortedOrHandled: true }
    return {
      abortedOrHandled: false,
      ...(senderName ? { senderName } : {}),
      ...(prefetchedQuote ? { prefetchedQuote } : {}),
      ...(triageNote ? { triageNote } : {}),
      ...(triageSessionId ? { triageSessionId } : {}),
      ...(recentContextImages ? { recentContextImages } : {}),
      routedDecision,
    }
  }

  private resolveCoalesceGroupKey(
    botId: string,
    msg: InboundLarkMessage,
    decision: Pick<AgentDecision, 'trigger'>,
    originHuman: PeerCollabOriginHuman | undefined,
    allowCoalesce: boolean,
  ): string | undefined {
    const identityConfig = this.host.identity?.getConfig()
    if (!allowCoalesce || !identityConfig?.enabled || !identityConfig.splitBatchBySender) {
      return undefined
    }
    if (decision.trigger === 'peer-collab' || (msg.senderType === 'bot' && originHuman)) {
      const originKey = resolveOriginHumanKey(originHuman, (origin) =>
        this.host.identity?.resolveCanonicalMemberId({
          botId,
          ...(origin.openId ? { openId: origin.openId } : {}),
          ...(origin.unionId ? { unionId: origin.unionId } : {}),
        }).unionId,
      )
      return originKey ? `peer-collab:${originKey}` : `peer-collab:unknown:${msg.messageId}`
    }
    return (
      msg.senderUnionId?.trim() ||
      this.host.identity?.resolveCanonicalMemberId({
        botId,
        ...(msg.senderOpenId ? { openId: msg.senderOpenId } : {}),
      }).unionId ||
      msg.senderOpenId?.trim() ||
      `type:${msg.senderType}`
    )
  }

  private async acquireRuntimeConcurrencyLease(options: {
    readonly effectiveDecision: AgentDecision
    readonly batchCancelSignal: AbortSignal
    readonly isBatchCancelled: () => boolean
    readonly assertBatchNotCancelled: (pruneRecalled?: boolean) => void
  }): Promise<ConcurrencyLease | undefined> {
    if (!this.host.runtimeLimiter) return undefined
    const { effectiveDecision, batchCancelSignal, isBatchCancelled, assertBatchNotCancelled } = options
    const limiterSignal = linkAbortSignals([this.host.shutdownSignal, batchCancelSignal])
    let lease: ConcurrencyLease | undefined
    try {
      const concurrencyKey =
        typeof this.host.runtimes.resolveConcurrencyKey === 'function'
          ? this.host.runtimes.resolveConcurrencyKey(
              effectiveDecision.agentPreset,
              effectiveDecision.runtimeProfileId,
            )
          : buildRuntimeConcurrencyKey(
              effectiveDecision.agentPreset,
              effectiveDecision.runtimeProfileId,
            )
      lease = await this.host.runtimeLimiter.acquire({
        runtimeKey: concurrencyKey,
        priority: effectiveDecision.trigger === 'listener' ? 'background' : 'interactive',
        signal: limiterSignal.signal,
        isAborted: () => isBatchCancelled() || this.host.isDisposed(),
      })
    } finally {
      limiterSignal.dispose()
    }
    if (!lease) {
      assertBatchNotCancelled(false)
      throw new TurnAbortedError('disposed', '服务正在关闭，已取消排队轮次')
    }
    return lease
  }

  private prepareBoundSessionItem(options: {
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly routedDecision: AgentDecision
    readonly acquired: AcquiredAgent
    readonly activeTurn: ActiveTurnRecord
    readonly msgCancelController: AbortController
    readonly mediaCache: InboundMediaCache
    readonly traceId: string
    readonly senderName?: string
    readonly prefetchedQuote?: Awaited<ReturnType<InboundMediaCache['prefetchQuotedMessage']>>
    readonly recentContextImages?: readonly RecentContextImageRef[]
    readonly triageNote?: string
    readonly triageSessionId?: string
    readonly recovery?: RecoveryRunContext
    readonly debounced?: DebouncedTurnRunOptions
    readonly originHuman?: PeerCollabOriginHuman
    readonly cancelGuard: ReturnType<InboundPipeline['createPreTurnCancelGuard']>
  }):
    | {
        readonly cancelled: true
        readonly boundDecision: AgentDecision
        readonly trackedRouteKey: string
        readonly disposeEphemeral: boolean
      }
    | {
        readonly cancelled: false
        readonly boundDecision: AgentDecision
        readonly trackedRouteKey: string
        readonly selfItem: QueuedWorkerTurnItem
      } {
    const {
      msg,
      decision,
      routedDecision,
      acquired,
      activeTurn,
      msgCancelController,
      mediaCache,
      traceId,
      senderName,
      prefetchedQuote,
      recentContextImages,
      triageNote,
      triageSessionId,
      recovery,
      debounced,
      originHuman,
      cancelGuard,
    } = options
    activeTurn.sessionId = acquired.sessionId
    const activeBinding = this.host.store.getBinding(acquired.routeKey)
    const boundDecision = applyPinnedBindingRuntime(routedDecision, acquired.routeKey, activeBinding)
    const trackedRouteKey = boundDecision !== routedDecision ? acquired.routeKey : routedDecision.routeKey
    if (boundDecision !== routedDecision) {
      activeTurn.routeKey = acquired.routeKey
    }

    const postAcquireCancel = resolveTurnCancelOutcome({
      disabledScope: activeTurn.cancelledByDisable ?? cancelGuard.getSelfDisabledScope(),
      userCancelled: activeTurn.cancelledByUser || cancelGuard.isSelfUserCancelled(),
      recalled: cancelGuard.isSelfRecalled() || activeTurn.cancelledByRecall,
    })
    if (postAcquireCancel) {
      if (postAcquireCancel.kind === 'disabled') {
        this.registry.settleDisabledTurn(
          activeTurn,
          postAcquireCancel.scope,
          disabledCancelSummary(postAcquireCancel.scope, '已取消当前轮次并停止执行'),
        )
      } else if (postAcquireCancel.kind === 'user') {
        this.registry.settleUserCancelledTurn(activeTurn, '用户手动停止，已取消当前轮次并停止执行')
      } else {
        this.registry.settleRecalledTurn(activeTurn, '原消息已撤回，已取消当前轮次并停止执行')
      }
      return {
        cancelled: true,
        boundDecision,
        trackedRouteKey,
        disposeEphemeral: Boolean(acquired.disposeAfter || acquired.isNew),
      }
    }

    const peekedHandoff = boundDecision.ephemeralHandoffRouteKey
      ? this.host.triage?.context.peekEphemeralHandoff(boundDecision.ephemeralHandoffRouteKey)
      : undefined
    const consumedHandoff = !boundDecision.ephemeralHandoffRouteKey
      ? this.host.triage?.context.consumeEphemeralHandoff(boundDecision.routeKey)
      : undefined
    if (
      consumedHandoff &&
      boundDecision.sessionMode === 'thread' &&
      boundDecision.routeKey === decision.routeKey
    ) {
      for (const aliasKey of consumedHandoff.aliasRouteKeys) {
        this.host.store.bindRouteAlias(boundDecision.routeKey, aliasKey)
      }
    }
    const handoff = peekedHandoff ?? consumedHandoff
    const effectiveHandoffTurns = handoff?.turns.length ? handoff.turns : recovery?.handoffTurns
    if (effectiveHandoffTurns && effectiveHandoffTurns.length > 0) {
      activeTurn.handoffTurns = effectiveHandoffTurns
    }
    this.registry.persistActiveTurn(activeTurn)
    if (triageSessionId) {
      this.host.store.linkTriageHandoffSession?.(triageSessionId, acquired.sessionId)
    }

    const recoveryReminder =
      recovery &&
      recovery.previousSessionId &&
      acquired.sessionId === recovery.previousSessionId &&
      !acquired.isNew
        ? composeRestartRecoveryReminder({
            attempt: recovery.totalRecoveryAttempts,
            intermediateSentCount: recovery.previousIntermediateSentCount,
          })
        : undefined

    const selfItem: QueuedWorkerTurnItem = {
      msg,
      decision: boundDecision,
      activeTurn,
      cancelController: msgCancelController,
      mediaCache,
      ...(debounced?.extraImageTargets?.length
        ? { extraImageTargets: debounced.extraImageTargets }
        : {}),
      ...(recentContextImages?.length ? { recentContextImages } : {}),
      ...(prefetchedQuote ? { prefetchedQuote } : {}),
      traceId,
      ...(senderName ? { senderName } : {}),
      ...(effectiveHandoffTurns?.length ? { handoffTurns: effectiveHandoffTurns } : {}),
      ...(triageNote ? { triageNote } : {}),
      ...(recoveryReminder ? { recoveryReminder } : {}),
      ...(originHuman ? { originHuman } : {}),
    }

    return { cancelled: false, boundDecision, trackedRouteKey, selfItem }
  }

  private async executeBatchAndDeliver(options: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly groupConfig: LarkGroupConfig | undefined
    readonly resolvedChatName?: string
    readonly acquired: AcquiredAgent
    readonly getBatchItems: () => readonly QueuedWorkerTurnItem[]
    readonly selfItem: QueuedWorkerTurnItem
    readonly batchSize: number
    readonly linkedCancel: ReturnType<TurnStateRegistry['createBatchCancelBinding']>
    readonly clearBatchCancelDispose: () => void
    readonly isSilenced: () => boolean
    readonly isBatchCancelled: () => boolean
    readonly assertBatchNotCancelled: (pruneRecalled?: boolean) => void
    readonly onRoutePromoted: (nextRouteKey: string) => void
    readonly runtimeLease?: ConcurrencyLease
    readonly recovery?: RecoveryRunContext
    readonly debounced?: DebouncedTurnRunOptions
    readonly triageNote?: string
    readonly originHuman?: PeerCollabOriginHuman
    readonly startedMs: number
    readonly queueWaitMs: number
  }): Promise<{ readonly dispose: boolean; readonly archive: boolean }> {
    const {
      bot,
      transport,
      msg,
      groupConfig,
      resolvedChatName,
      acquired,
      getBatchItems,
      selfItem,
      batchSize,
      linkedCancel,
      clearBatchCancelDispose,
      isSilenced,
      isBatchCancelled,
      assertBatchNotCancelled,
      onRoutePromoted,
      runtimeLease,
      recovery,
      debounced,
      triageNote,
      originHuman,
      startedMs,
      queueWaitMs,
    } = options
    const chatName = resolvedChatName ? { chatName: resolvedChatName } : {}
    let batchItems = getBatchItems()
    let latestItem = batchItems[batchItems.length - 1] ?? selfItem
    let effectiveDecision = buildEffectiveBatchDecision(batchItems, selfItem)

    this.host.titleGuard.ensureCleanSessionTitle(
      acquired.agent.session,
      latestItem.msg,
      latestItem.decision.userText,
      acquired.isNew,
    )

    const inboundBaseSummary = `${effectiveDecision.listenerName ? `监听「${effectiveDecision.listenerName}」` : effectiveDecision.trigger} → ${effectiveDecision.agentPreset} · ${effectiveDecision.workspaceName}`
    const inboundTags = [
      ...(recovery ? [`重启自动恢复 #${recovery.totalRecoveryAttempts}`] : []),
      ...(debounced?.debouncedCount && debounced.debouncedCount > 1
        ? [`防抖合并 ${debounced.debouncedCount} 条消息`]
        : []),
      ...(triageNote ? [triageNote] : []),
      ...(batchSize > 1 ? [`合并 ${batchSize} 条排队消息`] : []),
      ...(runtimeLease && runtimeLease.waitMs >= 1_000
        ? [`并发排队 ${Math.round(runtimeLease.waitMs / 1000)}s`]
        : []),
    ]
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: msg.chatId,
      ...chatName,
      routeKey: effectiveDecision.routeKey,
      sessionId: acquired.sessionId,
      traceId: latestItem.traceId,
      kind: 'inbound',
      summary:
        inboundTags.length > 0
          ? `${inboundBaseSummary}（${inboundTags.join('；')}）`
          : inboundBaseSummary,
    })

    const content = await this.hydrator.buildBatchPrompt(
      bot,
      transport,
      batchItems,
      effectiveDecision,
      acquired.isNew,
      resolvedChatName,
      acquired.sessionId,
      acquired.agent.session,
    )
    assertBatchNotCancelled(true)
    batchItems = getBatchItems()
    latestItem = batchItems[batchItems.length - 1] ?? latestItem
    effectiveDecision = buildEffectiveBatchDecision(batchItems, selfItem)
    if (batchItems.every((i) => i.activeTurn.settled) || this.host.isDisposed()) {
      return { dispose: acquired.disposeAfter, archive: false }
    }

    const batchOrigin = resolveBatchOriginHuman(
      batchItems.map((bi) => bi.originHuman ?? (bi === selfItem ? originHuman : undefined)),
      (origin) =>
        this.host.identity?.resolveCanonicalMemberId({
          botId: bot.id,
          ...(origin.openId ? { openId: origin.openId } : {}),
          ...(origin.unionId ? { unionId: origin.unionId } : {}),
        }).unionId,
    )
    const executingTurnCtx = buildExecutingTurnContext(
      bot,
      latestItem.msg,
      effectiveDecision,
      resolvedChatName,
      latestItem.senderName,
      batchOrigin.conflict ? undefined : batchOrigin.originHuman,
      batchItems.map((bi) => bi.msg),
      {
        activeTurnIds: batchItems.map((bi) => bi.activeTurn.id),
        cancelSignal: linkedCancel.signal,
        ...(batchOrigin.conflict ? { originHumanAmbiguous: true } : {}),
      },
    )
    const unregisterExecCtx = this.registry.registerExecutingTurnContext(
      acquired.sessionId,
      executingTurnCtx,
    )
    const cotController = isEligibleForNativeCot(effectiveDecision)
      ? this.delivery.createTurnCotController({
          bot,
          transport,
          msg: latestItem.msg,
          decision: effectiveDecision,
          activeTurn: latestItem.activeTurn,
          sessionId: acquired.sessionId,
          session: acquired.agent.session,
          canPublish: () => !isSilenced() && !isBatchCancelled() && !this.host.isDisposed(),
        })
      : undefined
    if (cotController) {
      latestItem.activeTurn.cotController = cotController
    }

    const execStartedMs = Date.now()
    let replyText: string
    let execMs = 0
    try {
      const turnHooks = createTurnExecutionHooks({
        host: this.host,
        registry: this.registry,
        delivery: this.delivery,
        bot,
        transport,
        decision: effectiveDecision,
        sessionId: acquired.sessionId,
        session: acquired.agent.session,
        batchItems,
        latestItem,
        executingTurnCtx,
        cancelSignal: linkedCancel.signal,
        ...(cotController ? { cotController } : {}),
        isSilenced,
        isBatchCancelled,
        onRoutePromoted,
        onUserMessageSubmitted: (userMessageId) => {
          for (const item of batchItems) {
            item.activeTurn.sessionId = acquired.sessionId
            item.activeTurn.userMessageId = userMessageId
            this.registry.persistActiveTurn(item.activeTurn)
          }
        },
      })
      replyText = await runTurnAndCollectReply(this.host.ctx, acquired.agent, content, turnHooks)
      execMs = Math.max(0, Date.now() - execStartedMs)
    } finally {
      unregisterExecCtx()
      linkedCancel.dispose()
      clearBatchCancelDispose()
    }

    const willSilentSkip =
      canSilenceTurnBatch(batchItems.map((i) => i.activeTurn)) &&
      !normalizeReplyText(replyText, { allowSilentSentinel: true }) &&
      batchItems.every((i) => i.activeTurn.intermediateSentCount === 0)
    await this.delivery.closeBatchCot(
      batchItems,
      isBatchCancelled() ? 'interrupted' : isSilenced() || willSilentSkip ? 'silent' : 'done',
      isBatchCancelled() ? { notice: '执行已取消' } : {},
    )

    return this.delivery.settleBatchReply({
      bot,
      transport,
      groupConfig,
      ...(resolvedChatName ? { resolvedChatName } : {}),
      acquired,
      batchItems,
      effectiveDecision,
      replyText,
      startedMs,
      queueWaitMs,
      execMs,
    })
  }

  private async cleanupBatchTurnResources(options: {
    readonly transport: LarkBotTransport
    readonly disposeBatchCancel?: () => void
    readonly runtimeLease?: ConcurrencyLease
    readonly batchItems: readonly QueuedWorkerTurnItem[]
    readonly finishBatch?: () => void
    readonly trackedSessionId?: string
    readonly trackedRouteKey: string
    readonly leaderRegistered: boolean
    readonly shouldDisposeEphemeral: boolean
    readonly shouldArchiveEphemeral: boolean
    readonly releaseTurnSlot?: () => void
  }): Promise<void> {
    options.disposeBatchCancel?.()
    options.runtimeLease?.release()
    for (const item of options.batchItems) {
      if (!item.activeTurn.reactionRemoved && item.activeTurn.reactionId) {
        item.activeTurn.reactionRemoved = true
        await options.transport
          .removeReaction(item.msg.messageId, item.activeTurn.reactionId)
          .catch(() => {})
      }
    }
    options.finishBatch?.()
    let otherTurnsInFlight = false
    if (options.trackedSessionId && options.leaderRegistered) {
      otherTurnsInFlight = this.host.sessions.markTurnFinished(options.trackedSessionId)
    }
    if (
      options.trackedSessionId &&
      !otherTurnsInFlight &&
      !this.registry.hasUnsettledTurnForSession(options.trackedSessionId) &&
      options.shouldDisposeEphemeral
    ) {
      await this.host.sessions
        .disposeEphemeral(options.trackedSessionId, options.trackedRouteKey, {
          archive: options.shouldArchiveEphemeral,
        })
        .catch(() => {})
    }
    options.releaseTurnSlot?.()
  }

  private async runAgentTurn(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    groupConfig: LarkGroupConfig | undefined,
    traceId: string,
    recovery?: RecoveryRunContext,
    debounced?: DebouncedTurnRunOptions,
    originHuman?: PeerCollabOriginHuman,
  ): Promise<void> {
    const startedMs = recovery?.startedAtMs ?? debounced?.startedAtMs ?? Date.now()
    const resolvedChatName =
      decision.chatName || this.host.store.resolveChatName(bot.id, msg.chatId)
    if (!recovery) {
      this.recordInitialTurnInboundMetric(bot, transport, msg, decision, resolvedChatName, startedMs)
    }

    const routerConfig = resolveEffectiveRouterConfig(bot, groupConfig)
    const mediaCache = new InboundMediaCache()
    const msgCancelController = new AbortController()
    const untrackInflight = this.registry.trackInflightController(
      bot.id,
      msg.chatId,
      msg.chatType,
      msg.messageId,
      msgCancelController,
      {
        routeKey: decision.routeKey,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(msg.rootId ? { rootId: msg.rootId } : {}),
        ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
      },
    )
    const cancelGuard = this.createPreTurnCancelGuard({
      bot,
      transport,
      msg,
      decision,
      ...(resolvedChatName ? { resolvedChatName } : {}),
      traceId,
      msgCancelController,
      ...(recovery ? { recovery } : {}),
    })

    try {
      if (await cancelGuard.abortPreTurnIfCancelled()) return

      const preStage = await this.runPreAcquireTriageStage({
        bot,
        transport,
        msg,
        decision,
        groupConfig,
        routerConfig,
        mediaCache,
        ...(resolvedChatName ? { resolvedChatName } : {}),
        traceId,
        startedMs,
        cancelSignal: msgCancelController.signal,
        ...(recovery ? { recovery } : {}),
        ...(debounced ? { debounced } : {}),
        abortPreTurnIfCancelled: () => cancelGuard.abortPreTurnIfCancelled(),
      })
      if (preStage.abortedOrHandled) return

      const {
        senderName,
        prefetchedQuote,
        triageNote,
        triageSessionId,
        recentContextImages,
        routedDecision,
      } = preStage

      const reaction = msg.localBusSynthetic ? undefined : decision.receivedReactionEmoji
      const reactionId = recovery?.existingReactionId
        ? recovery.existingReactionId
        : reaction
          ? await transport.addReaction(msg.messageId, reaction)
          : undefined
      if (this.host.isDisposed()) {
        if (!recovery && reactionId) await transport.removeReaction(msg.messageId, reactionId)
        return
      }
      if (await cancelGuard.abortPreTurnIfCancelled(reactionId)) return

      const normalizedOriginHuman = normalizeOriginHuman(originHuman)
      const activeTurn = this.registry.registerActiveTurn({
        ...(recovery ? { id: recovery.pendingTurnId } : {}),
        traceId,
        botId: bot.id,
        chatId: msg.chatId,
        ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
        messageId: msg.messageId,
        routeKey: decision.routeKey,
        replyMode: decision.replyMode,
        trigger: decision.trigger,
        ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
        allowSilentEmptyReply: decision.allowSilentEmptyReply,
        ...(reactionId ? { reactionId } : {}),
        startedAtMs: startedMs,
        transport,
        inboundMsg: msg,
        ...(senderName ? { senderName } : {}),
        cancelController: msgCancelController,
        ...(recovery?.handoffTurns ? { handoffTurns: recovery.handoffTurns } : {}),
        intermediateSentCount: recovery?.previousIntermediateSentCount ?? 0,
        recoveryAttempts: recovery?.recoveryAttempts ?? 0,
        gracefulRecoveryAttempts: recovery?.gracefulRecoveryAttempts ?? 0,
        ...(decision.peerCollab?.finalRound ? { peerCollabFinalRound: true } : {}),
        ...(decision.peerCollab?.hopCount !== undefined
          ? { peerCollabHopIndex: decision.peerCollab.hopCount }
          : {}),
        ...(normalizedOriginHuman ? { originHuman: normalizedOriginHuman } : {}),
      })

      let trackedSessionId: string | undefined
      let trackedRouteKey = routedDecision.routeKey
      let boundDecision: AgentDecision = routedDecision
      let acquiredRef: AcquiredAgent | undefined
      let leaderRegistered = false
      let releaseTurnSlot: (() => void) | undefined
      let runtimeLease: ConcurrencyLease | undefined
      let disposeBatchCancel: (() => void) | undefined
      let finishBatch: (() => void) | undefined
      let shouldDisposeEphemeral = false
      let shouldArchiveEphemeral = false
      let batchItems: readonly QueuedWorkerTurnItem[] = [
        {
          msg,
          decision: routedDecision,
          activeTurn,
          cancelController: msgCancelController,
          mediaCache,
          ...(debounced?.extraImageTargets?.length
            ? { extraImageTargets: debounced.extraImageTargets }
            : {}),
          ...(recentContextImages?.length ? { recentContextImages } : {}),
          ...(prefetchedQuote ? { prefetchedQuote } : {}),
          traceId,
          ...(senderName ? { senderName } : {}),
          ...(recovery?.handoffTurns ? { handoffTurns: recovery.handoffTurns } : {}),
          ...(triageNote ? { triageNote } : {}),
          ...(normalizedOriginHuman ? { originHuman: normalizedOriginHuman } : {}),
        },
      ]

      try {
        const acquired = await this.host.sessions.acquireAgent(bot, msg, routedDecision, {
          ...(recovery?.forceResumeSessionId
            ? { forceResumeSessionId: recovery.forceResumeSessionId }
            : {}),
          ...(senderName ? { senderName } : {}),
          signal: this.host.shutdownSignal,
        })
        recovery?.onSessionAcquired?.({
          ...(recovery.previousSessionId ? { previousSessionId: recovery.previousSessionId } : {}),
          acquiredSessionId: acquired.sessionId,
          isNew: acquired.isNew,
        })
        acquiredRef = acquired
        trackedSessionId = acquired.sessionId

        const prepared = this.prepareBoundSessionItem({
          msg,
          decision,
          routedDecision,
          acquired,
          activeTurn,
          msgCancelController,
          mediaCache,
          traceId,
          ...(senderName ? { senderName } : {}),
          ...(prefetchedQuote ? { prefetchedQuote } : {}),
          ...(recentContextImages ? { recentContextImages } : {}),
          ...(triageNote ? { triageNote } : {}),
          ...(triageSessionId ? { triageSessionId } : {}),
          ...(recovery ? { recovery } : {}),
          ...(debounced ? { debounced } : {}),
          ...(normalizedOriginHuman ? { originHuman: normalizedOriginHuman } : {}),
          cancelGuard,
        })
        boundDecision = prepared.boundDecision
        trackedRouteKey = prepared.trackedRouteKey
        if (prepared.cancelled) {
          shouldDisposeEphemeral = prepared.disposeEphemeral
          shouldArchiveEphemeral = prepared.disposeEphemeral
          return
        }
        const { selfItem } = prepared
        batchItems = [selfItem]

        if (activeTurn.settled || this.host.isDisposed()) {
          shouldDisposeEphemeral = acquired.disposeAfter
          return
        }

        const steered = await attemptMidTurnSteer({
          host: this.host,
          registry: this.registry,
          hydrator: this.hydrator,
          bot,
          transport,
          msg,
          decision: boundDecision,
          acquired,
          selfItem,
          activeTurn,
          ...(resolvedChatName ? { resolvedChatName } : {}),
          isRecovery: Boolean(recovery),
        })
        if (steered) {
          batchItems = []
          return
        }

        const allowCoalesce =
          routerConfig.coalesceQueuedMessages && boundDecision.sessionMode !== 'per_message'
        const coalesceGroupKey = this.resolveCoalesceGroupKey(
          bot.id,
          msg,
          boundDecision,
          normalizedOriginHuman,
          allowCoalesce,
        )
        const sessionSlotWaitStartMs = Date.now()
        const slot = await this.host.sessions.acquireCoalescedTurnSlot(trackedSessionId, selfItem, {
          coalesce: allowCoalesce,
          ...(coalesceGroupKey !== undefined ? { coalesceGroupKey } : {}),
          signal: this.host.shutdownSignal,
          itemSignal: msgCancelController.signal,
          isAborted: () =>
            activeTurn.settled ||
            activeTurn.cancelledByRecall ||
            activeTurn.cancelledByUser ||
            Boolean(activeTurn.cancelledByDisable) ||
            Boolean(cancelGuard.getSelfDisabledScope()) ||
            cancelGuard.isSelfUserCancelled() ||
            cancelGuard.isSelfRecalled() ||
            this.host.isDisposed(),
          onLeaderRegistered: () => {
            leaderRegistered = true
            this.host.sessions.markTurnRegistered(trackedSessionId!)
          },
        })

        if (slot.role === 'follower') {
          batchItems = []
          return
        }
        if (slot.role === 'aborted') {
          batchItems = slot.orphanedItems
          const anyCancelled = this.registry.settleAbandonedQueueItems(
            bot.id,
            slot.orphanedItems,
            'orphaned',
          )
          const currentBinding = this.host.store.getBinding(trackedRouteKey)
          shouldDisposeEphemeral = Boolean(
            acquired.disposeAfter ||
              (anyCancelled && acquired.isNew && currentBinding?.hasReplied === false),
          )
          shouldArchiveEphemeral = Boolean(anyCancelled && shouldDisposeEphemeral)
          return
        }
        if (slot.abandonedItems && slot.abandonedItems.length > 0) {
          this.registry.settleAbandonedQueueItems(bot.id, slot.abandonedItems, 'abandoned')
        }

        releaseTurnSlot = slot.release
        finishBatch = slot.finishBatch
        batchItems = slot.items
        recovery?.onTurnSlotAcquired?.()
        const sessionWaitMs = Math.max(0, Date.now() - sessionSlotWaitStartMs)

        const assertBatchNotCancelled = (pruneRecalled = true): void => {
          const check = this.registry.evaluateBatchCancellation(bot.id, batchItems, {
            createUserCancelError: createUserCancelAbortError,
            pruneRecalled,
          })
          if (check.abortedError) throw check.abortedError
          batchItems = check.surviving
        }
        assertBatchNotCancelled(true)

        const batchSize = batchItems.length
        const linkedCancel = this.registry.createBatchCancelBinding(bot.id, () => batchItems)
        disposeBatchCancel = linkedCancel.dispose
        const isSilenced = () => batchItems.some((i) => i.activeTurn.silencedByControl)
        const isBatchCancelled = () =>
          linkedCancel.signal.aborted ||
          Boolean(
            this.registry.evaluateBatchCancellation(bot.id, batchItems, {
              createUserCancelError: createUserCancelAbortError,
              pruneRecalled: false,
            }).abortedError,
          )

        runtimeLease = await this.acquireRuntimeConcurrencyLease({
          effectiveDecision: buildEffectiveBatchDecision(batchItems, selfItem),
          batchCancelSignal: linkedCancel.signal,
          isBatchCancelled,
          assertBatchNotCancelled,
        })
        assertBatchNotCancelled(true)

        const settlement = await this.executeBatchAndDeliver({
          bot,
          transport,
          msg,
          groupConfig,
          ...(resolvedChatName ? { resolvedChatName } : {}),
          acquired,
          getBatchItems: () => batchItems,
          selfItem,
          batchSize,
          linkedCancel,
          clearBatchCancelDispose: () => {
            disposeBatchCancel = undefined
          },
          isSilenced,
          isBatchCancelled,
          assertBatchNotCancelled,
          onRoutePromoted: (nextRouteKey) => {
            trackedRouteKey = nextRouteKey
          },
          ...(runtimeLease ? { runtimeLease } : {}),
          ...(recovery ? { recovery } : {}),
          ...(debounced ? { debounced } : {}),
          ...(triageNote ? { triageNote } : {}),
          ...(normalizedOriginHuman ? { originHuman: normalizedOriginHuman } : {}),
          startedMs,
          queueWaitMs: Math.max(0, Math.round(sessionWaitMs + (runtimeLease?.waitMs ?? 0))),
        })
        shouldDisposeEphemeral = settlement.dispose
        shouldArchiveEphemeral = settlement.archive
      } catch (err) {
        if (!(err instanceof TurnAbortedError)) {
          this.routing.markTierTargetCooldown(
            boundDecision.agentPreset,
            boundDecision.runtimeProfileId,
            boundDecision.model,
          )
        }
        const failure = await this.delivery.handleBatchFailure({
          bot,
          transport,
          msg,
          decision: boundDecision,
          ...(resolvedChatName ? { resolvedChatName } : {}),
          activeTurn,
          batchItems,
          acquiredRef,
          trackedSessionId,
          err,
        })
        shouldDisposeEphemeral = failure.dispose
        shouldArchiveEphemeral = failure.archive
      } finally {
        await this.cleanupBatchTurnResources({
          transport,
          ...(disposeBatchCancel ? { disposeBatchCancel } : {}),
          ...(runtimeLease ? { runtimeLease } : {}),
          batchItems,
          ...(finishBatch ? { finishBatch } : {}),
          ...(trackedSessionId ? { trackedSessionId } : {}),
          trackedRouteKey,
          leaderRegistered,
          shouldDisposeEphemeral,
          shouldArchiveEphemeral,
          ...(releaseTurnSlot ? { releaseTurnSlot } : {}),
        })
      }
    } finally {
      untrackInflight()
    }
  }
}
