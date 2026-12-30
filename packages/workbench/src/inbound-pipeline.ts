import {
  DEFAULT_COLLAB_MAX_HOPS,
  MessageDeduplicator,
  buildRouteKey,
  extractRouteScope,
  isNativeThreadRouteKey,
  requiresThreadParticipation,
  isCollabPeerSender,
  isGroupEnabled,
  isPurePoliteClosingText,
  isUsageCommandMessage,
  normalizeReplyText,
  resolveEffectiveRouterConfig,
  resolvePeerCollabThreadAnchor,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkContactRequest,
  type LarkGroupConfig,
  type RecalledLarkMessageEvent,
} from '@workmate/channel-lark'
import { prepareQuestionResume, type QuestionResume } from './ask-user-resume.js'
import { InboundPayloadHydrator } from './inbound/payload-hydrator.js'
import {
  inferIgnoredTrigger,
  shouldAuditIgnoredDecision,
  shouldRecordIgnoredAuditDetail,
  shouldRecordIgnoredGroupContext,
} from './inbound/ignore-policy.js'
import { mergeOriginHuman } from './inbound/origin-human.js'
import { TurnRecoveryCoordinator } from './inbound/recovery-coordinator.js'
import { TurnReplyDelivery } from './inbound/reply-delivery.js'
import { TurnRoutingCoordinator } from './inbound/routing-coordinator.js'
import { cancelTurnsByUserRequest } from './inbound/turn-cancel.js'
import { beginImmediateHandoff } from './inbound/topic-settlement.js'
import { InboundTurnExecutor } from './inbound/turn-executor.js'
import {
  TurnStateRegistry,
  createTraceId,
  type ActiveTurnRecord,
  type DebouncedInboundItem,
  type DebouncedTurnRunOptions,
  type ExecutingTurnContext,
  type InboundPipelineHost,
  type RecoveryRunContext,
} from './inbound/turn-state-registry.js'
import {
  ListenerDebounceBuffer,
  type DebouncedListenerEntry,
} from './listener-debounce.js'
import { isPlaceholderLocalOpenId, waitForPeerResult } from './peer/helpers.js'
import { PeerHopTracker } from './peer/hop-tracker.js'
import type { PeerCollabInboundSnapshot, PeerCollabOriginHuman, PendingPeerHandoff } from './peer/types.js'
import type { AgentDecision } from './session-coordinator.js'
import { handleSlashCommand } from './slash-commands.js'
import { runTurnAndCollectReply } from './turn-runner.js'
import type { ActiveTurnSummary } from './types.js'

export type { ActiveTurnRecord, ExecutingTurnContext, InboundPipelineHost }

/**
 * Top-level orchestrator for Feishu inbound message handling.
 * Delegates orthogonal concerns to cohesive collaborators under `./inbound/`:
 * - `TurnStateRegistry` (active turns, recall/disable cancellation, persistence)
 * - `InboundPayloadHydrator` (sender/quote/media hydration, dedup & prompt assembly)
 * - `TurnReplyDelivery` (settlement, failure fallback, CoT & Feishu delivery)
 * - `TurnRoutingCoordinator` (rule routing, Smart Triage, 3-tier weighted targets)
 * - `InboundTurnExecutor` (pre-acquire triage, session binding, steer/coalesce, runtime execution)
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
  private readonly turnExecutor: InboundTurnExecutor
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
    this.turnExecutor = new InboundTurnExecutor(
      host,
      this.registry,
      this.hydrator,
      this.delivery,
      this.routing,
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

  retireThreadParticipation(
    botId: string, chatId: string, routes: ReadonlySet<string>, keepSessionId?: string,
  ): boolean {
    const nativeKey = [...routes].find(isNativeThreadRouteKey)
    const threadId = nativeKey && extractRouteScope(nativeKey)
    this.registry.retireThread(botId, chatId, routes, threadId, keepSessionId)
    return this.host.triage?.context.retireQuickReplies(routes, nativeKey) ?? false
  }

  getExecutingTurnContext(sessionId: string): ExecutingTurnContext | undefined {
    return this.registry.getExecutingTurnContext(sessionId)
  }

  claimActiveTurnReaction(input: {
    readonly sessionId: string
    readonly botId: string
    readonly messageId: string
  }): { readonly reactionId: string } | undefined {
    return this.registry.claimActiveTurnReaction(input)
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

  beginImmediateHandoff(sessionId: string) {
    return beginImmediateHandoff(this.registry, sessionId)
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

  resumeQuestion(input: QuestionResume): boolean {
    const prepared = prepareQuestionResume(this.host, input)
    if (!prepared) return false
    const { bot, transport, msg, decision, group } = prepared
    let accepted = false
    const questionReply = {
      ...input,
      onAccepted: (previous?: boolean) => {
        accepted = true
        input.onAccepted(previous)
      },
    }
    void this.runAgentTurn(bot, transport, msg, decision, group, createTraceId(), {
      pendingTurnId: msg.messageId, forceResumeSessionId: input.view.sessionId, questionReply,
      startedAtMs: Date.now(), recoveryAttempts: 0, gracefulRecoveryAttempts: 0,
      totalRecoveryAttempts: 0, previousIntermediateSentCount: 0,
    }).catch((err) => {
      this.host.ctx.logger.warn(`[workmate] question resume failed: ${String(err)}`)
    }).finally(() => {
      if (!accepted && !this.host.isDisposed()) input.onRejected()
    })
    return true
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
    if (this.host.isDisposed()) return
    // Reserve the source topic before local admission starts. An ignored or
    // rejected synthetic input would otherwise leave its sender waiting forever.
    const reservation = msg.localBusSynthetic && (msg.rootId || msg.threadId)
      ? this.host.topics?.beginExecution({
          msg, startedAtMs: msg.createTimeMs ?? Date.now(), sessionMode: 'thread', reservation: true,
        })
      : undefined
    try {
      await this.processInbound(botId, transport, msg, options)
    } finally {
      if (reservation) {
        reservation.outcome = reservation.hasSuccessor?.() ? 'joined' : 'failed'
        await reservation.finish()
      }
    }
  }

  private async processInbound(
    botId: string,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    options?: { readonly localHandoffOriginHuman?: PeerCollabOriginHuman },
  ): Promise<void> {
    if (this.host.isDraining?.()) return
    if (!this.host.connections.isActiveTransport(botId, transport)) return
    const bot = this.host.store.getBot(botId)
    if (!bot) return

    const dedupKey = `${bot.larkAppId}:${msg.messageId}`
    if (!this.dedup.claim(dedupKey)) return
    if (this.registry.isMessageRecalled(bot.id, msg.messageId, Date.now(), msg.chatId)) {
      this.host.store.rememberSeenMessage?.(dedupKey)
      return
    }
    const traceId = createTraceId()

    if (msg.chatType === 'group' && msg.senderType === 'user') {
      this.peerHops.recordHumanMessage(msg.chatId, msg)
    } else if (msg.chatType === 'group' && msg.senderType === 'bot') {
      this.host.peerCollab?.observeInboundBotMessage?.(msg)
    }

    const loadGroupConfig = (): LarkGroupConfig | undefined =>
      msg.chatType === 'group'
        ? (typeof this.host.store.getEffectiveGroup === 'function'
            ? this.host.store.getEffectiveGroup(bot.id, msg.chatId)
            : this.host.store.getGroup(bot.id, msg.chatId))
        : undefined
    let groupConfig = loadGroupConfig()
    const isActiveGroup = msg.chatType === 'group' && bot.enabled && isGroupEnabled(bot, groupConfig)
    const wait = isActiveGroup ? this.registry.trackInboundWait(bot, msg) : undefined
    const signal = wait?.signal ?? this.host.shutdownSignal
    let collabSnapshot: PeerCollabInboundSnapshot | undefined
    let effectiveDecisionForTurn: AgentDecision
    try {
      const needsLazyPeerOpenIdHeal =
        isActiveGroup &&
        Boolean(groupConfig?.collab?.enabled) &&
        Boolean(groupConfig?.collab?.peers.some((p) => isPlaceholderLocalOpenId(p.openId))) &&
        ((msg.senderType === 'bot' && !msg.localBusSynthetic) ||
          (msg.senderType === 'user' && msg.mentions.length >= 2)) &&
        typeof this.host.peerCollab?.ensureLocalPeerOpenIds === 'function'
      if (needsLazyPeerOpenIdHeal) {
        // The lookup is shared by the group. Only stop waiting for this input.
        const lookup = this.host.peerCollab!.ensureLocalPeerOpenIds!(bot.id, msg.chatId).catch(() => undefined)
        await waitForPeerResult(lookup, { signal })
        if (!signal.aborted) groupConfig = loadGroupConfig()
      }
      collabSnapshot =
        !signal.aborted &&
        isActiveGroup &&
        isGroupEnabled(bot, groupConfig) &&
        msg.senderType === 'bot' &&
        !msg.localBusSynthetic &&
        groupConfig?.collab?.enabled &&
        isCollabPeerSender(groupConfig.collab, msg.senderOpenId) &&
        this.host.peerCollab
          ? await this.host.peerCollab.resolveInboundCollabSnapshot(bot, transport, msg, groupConfig, signal)
          : undefined
      if (signal.aborted) {
        if (wait?.retired()) this.host.store.rememberSeenMessage?.(dedupKey)
        return
      }
      const knownChatName =
        msg.chatType === 'group' ? this.host.store.resolveChatName(bot.id, msg.chatId) : undefined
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
        if (decision.reason === 'peer_collab_hop_limit') {
          this.routing.endPeerHandoff(bot, transport, msg, groupConfig, decision.reason)
        }
        this.handleIgnoredInboundDecision(bot, transport, msg, decision.reason, groupConfig, traceId)
        return
      }

      if (decision.action === 'command') {
        this.host.store.rememberSeenMessage?.(dedupKey)
        // /stop and /new must not see their own command as pending work.
        wait?.untrack()
        return this.handleCommandInboundDecision(bot, transport, msg, decision, groupConfig, traceId)
      }

      if (decision.trigger === 'peer-collab' && collabSnapshot?.historyIncomplete) {
        this.routing.endPeerHandoff(bot, transport, msg, groupConfig, decision)
        this.handleIgnoredInboundDecision(
          bot,
          transport,
          msg,
          'peer_collab_history_incomplete',
          groupConfig,
          traceId,
        )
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
        signal,
      })
      if (signal.aborted || preTurn.kind === 'stop') return
      effectiveDecisionForTurn = preTurn.decision
    } finally {
      wait?.untrack()
    }

    // No await between releasing the wait and the executor registering its own controller.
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

  private resolveInboundPeerCollabRoute(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    groupConfig: LarkGroupConfig | undefined,
  ): {
    readonly mode: 'local' | 'feishu'
    readonly fromBotId: string
    readonly fromOpenId?: string
    readonly toBotId: string
    readonly toOpenId?: string
  } {
    const mode: 'local' | 'feishu' = msg.localBusSynthetic ? 'local' : 'feishu'
    const senderOpenId = msg.senderOpenId?.trim() || ''
    let fromBotId = ''

    if (senderOpenId) {
      const matchedPeer = groupConfig?.collab?.peers?.find(
        (p) => p.openId.trim() === senderOpenId,
      )
      if (matchedPeer?.localBotId?.trim()) {
        fromBotId = matchedPeer.localBotId.trim()
      }
      if (!fromBotId && typeof this.host.connections.listBotStatuses === 'function') {
        const byOpenId = this.host.connections
          .listBotStatuses()
          .find((s) => s.botOpenId?.trim() === senderOpenId)
        if (byOpenId?.botId) {
          fromBotId = byOpenId.botId
        }
      }
      if (
        !fromBotId &&
        matchedPeer?.larkAppId?.trim() &&
        typeof this.host.store.listBots === 'function'
      ) {
        const peerAppId = matchedPeer.larkAppId.trim()
        const byAppId = this.host.store
          .listBots()
          .find((b) => b.larkAppId.trim() === peerAppId)
        if (byAppId?.id) {
          fromBotId = byAppId.id
        }
      }
    }

    // Never misattribute the receiving bot itself as the inbound peer initiator.
    if (fromBotId === bot.id) {
      fromBotId = ''
    }

    const toOpenId = transport.state?.botOpenId?.trim() || msg.botOpenId?.trim() || ''
    return {
      mode,
      fromBotId,
      ...(senderOpenId ? { fromOpenId: senderOpenId } : {}),
      toBotId: bot.id,
      ...(toOpenId ? { toOpenId } : {}),
    }
  }

  private handleIgnoredInboundDecision(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    reason: string,
    groupConfig: LarkGroupConfig | undefined,
    traceId: string,
  ): void {
    const incomplete = reason === 'peer_collab_history_incomplete'
    if (incomplete || reason === 'peer_collab_hop_limit') {
      const maxHops = groupConfig?.collab?.maxHops ?? DEFAULT_COLLAB_MAX_HOPS
      const route = this.resolveInboundPeerCollabRoute(bot, transport, msg, groupConfig)
      this.host.store.recordPeerCollabEvent?.({
        kind: 'blocked',
        ...route,
        chatId: msg.chatId,
        threadAnchor: resolvePeerCollabThreadAnchor(msg),
        traceId,
        ...(incomplete ? {} : { hopCount: maxHops }),
        maxHops,
        status: 'cancelled',
        summary: incomplete
          ? '话题历史不完整，无法确认协作轮次，已停止本次接力'
          : '达到多智能体协作轮次上限，已停止接力',
      })
    }
    if (shouldRecordIgnoredGroupContext(msg, reason) && !isUsageCommandMessage(msg)) {
      this.routing.recordIgnoredGroupContext(bot, transport, msg, groupConfig)
    }
    if (shouldAuditIgnoredDecision(msg, reason)) {
      const senderMeta = this.hydrator.resolveTelemetrySender(bot.id, transport, msg)
      this.host.store.recordMetric({
        botId: bot.id,
        chatId: msg.chatId,
        chatType: msg.chatType,
        trigger: inferIgnoredTrigger(msg, reason),
        ...senderMeta,
        kind: 'ignored',
      })
      if (shouldRecordIgnoredAuditDetail(msg, reason)) {
        this.host.store.recordEvent({
          botId: bot.id,
          chatId: msg.chatId,
          traceId,
          kind: 'ignored',
          summary: `规则过滤（${reason}）`,
        })
      }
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
    const reply = (text: string, request?: LarkContactRequest) =>
      transport.sendReply({
        ...(request ? { signal: request.signal, httpDeadlineMs: request.deadlineMs } : {}),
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
        summary: decision.command.name === 'usage' ? '/usage' : `/${decision.command.name} ${decision.command.args}`.trim(),
      })
    }

    await handleSlashCommand(
      {
        ctx: this.host.ctx,
        store: this.host.store,
        runtimes: this.host.runtimes,
        ...(this.host.topics ? { topics: this.host.topics } : {}),
        ...(this.host.topicBoard ? { topicBoard: this.host.topicBoard } : {}),
        shutdownSignal: this.host.shutdownSignal,
        unbindRoute: async (key, opts) => {
          if (opts?.archive && msg.chatType === 'group' && (msg.rootId || msg.threadId) &&
              requiresThreadParticipation(groupConfig, () => this.host.store.hasOtherGroupBot(bot, msg.chatId))) {
            const routes = new Set([key])
            if (msg.threadId) routes.add(buildRouteKey(bot.larkAppId, msg.chatId, msg.threadId))
            const quick = this.retireThreadParticipation(bot.id, msg.chatId, routes)
            return await this.host.sessions.unbindRoute(key, { ...opts, finishRunning: true }) || quick
          }
          return this.host.sessions.unbindRoute(key, opts)
        },
        cancelRouteTurns: (req) =>
          cancelTurnsByUserRequest(this.host, this.registry, this.delivery, req),
        ...(this.host.peerCollab?.stopSinglePeer
          ? { stopTargetPeer: (req) => this.host.peerCollab!.stopSinglePeer!(req) }
          : {}),
        listThreadMessages: async (targetBotId, chatId, threadOrRootId, limit) => {
          const targetTransport = this.host.connections.getTransport(targetBotId) ?? transport
          return await targetTransport.listMessages({
            chatId,
            threadId: threadOrRootId,
            limit,
          })
        },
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
        messageId: msg.messageId,
        ...(msg.threadId ? { threadId: msg.threadId } : {}),
        ...(msg.rootId ? { rootId: msg.rootId } : {}),
        ...(msg.parentId ? { parentId: msg.parentId } : {}),
        ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
        ...(msg.senderUnionId ? { senderUnionId: msg.senderUnionId } : {}),
        senderType: msg.senderType,
        command: decision.command,
        usageTransport: transport,
        routeKey: decision.routeKey,
        workingDir: decision.workingDir,
        workspaceName: decision.workspaceName,
        ...(decision.silentIfIdle ? { silentIfIdle: true } : {}),
        ...(decision.silentIfIdle
          ? {
              onCancelResult: async (res) => {
                const cascadeCancelled =
                  (await this.host.peerCollab
                    ?.cancelThreadCollabCascade?.({
                      excludeBotId: bot.id,
                      chatId: msg.chatId,
                      ...(msg.threadId ? { threadId: msg.threadId } : {}),
                      ...(msg.rootId ? { rootId: msg.rootId } : {}),
                      ...(msg.parentId ? { replyToMessageId: msg.parentId } : {}),
                      ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
                      ...(msg.senderUnionId ? { senderUnionId: msg.senderUnionId } : {}),
                    })
                    .catch(() => 0)) ?? 0
                const selfAsks = res.cancelledAsks ?? 0
                const selfCancelled =
                  res.cancelledTurns +
                  selfAsks +
                  (res.cancelledAgent && res.cancelledTurns === 0 && selfAsks === 0 ? 1 : 0)
                const totalCancelled = selfCancelled + cascadeCancelled
                if (totalCancelled <= 0) return { cascadeCancelled: 0 }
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
                  summary: `裸 /cancel 停止 ${totalCancelled} 个协作轮次`,
                })
                return { cascadeCancelled }
              },
            }
          : {}),
        reply: async (text, request) => {
          const receipt = await reply(text, request)
          if (request && !receipt?.messageId?.trim()) throw Error('命令提示发送回执未确认')
        },
        replyCard: async (card) => {
          await transport.sendReply({
            chatId: msg.chatId,
            replyToMessageId: msg.messageId,
            replyMode: decision.replyMode,
            card,
          })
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
    readonly signal: AbortSignal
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
        input.signal,
      )
      // An aborted claim wait returns "proceed" just like a genuine timeout.
      if (input.signal.aborted) return { kind: 'stop' }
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
        effectiveDecision = {
          ...decision,
          coMentionedPeers: arbitration.coMentionedPeers,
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
        this.routing.endPeerHandoff(bot, transport, msg, groupConfig, decision)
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
        const route = this.resolveInboundPeerCollabRoute(bot, transport, msg, groupConfig)
        this.host.store.recordPeerCollabEvent?.({
          kind: 'handoff',
          ...route,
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
      if (this.registry.isMessageRecalled(item.bot.id, item.msg.messageId, Date.now(), item.msg.chatId)) continue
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

  private runAgentTurn(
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
    return this.turnExecutor.runAgentTurn(
      bot,
      transport,
      msg,
      decision,
      groupConfig,
      traceId,
      recovery,
      debounced,
      originHuman,
    )
  }
}
