import {
  hasConfiguredTierRouting,
  resolveEffectiveRouterConfig,
  sanitizeHistoryImageKeys,
  shouldRunTriage,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type RecentContextImageRef,
} from '@workmate/channel-lark'
import { InboundMediaCache, type ImageRefTarget } from '../media-intake.js'
import type { PeerCollabOriginHuman } from '../peer/types.js'
import {
  buildRuntimeConcurrencyKey,
  type ConcurrencyLease,
} from '../runtime-concurrency.js'
import type { AcquiredAgent, AgentDecision } from '../session-coordinator.js'
import {
  deriveInitialCollabTaskTitle,
  extractNativeThreadFromBinding,
  resolveCanonicalTaskAnchor,
} from '../storage/collab-task-repo.js'
import {
  formatUnsupportedSwarmMessage,
  getLatestTeamModeEventSeq,
  getUserTeamModeToggleEpoch,
  isExternalAgentLike,
  isSessionTeamModeEnabled,
  setSessionTeamModeEnabled,
} from '../swarm-mode.js'
import { composeRestartRecoveryReminder } from '../turn-recovery.js'
import { TurnAbortedError, runTurnAndCollectReply } from '../turn-runner.js'
import { normalizeOriginHuman, resolveOriginHumanKey } from './origin-human.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import type { TurnReplyDelivery } from './reply-delivery.js'
import {
  applyPinnedBindingRuntime,
  type TurnRoutingCoordinator,
} from './routing-coordinator.js'
import { createUserCancelAbortError } from './turn-cancel.js'
import {
  assembleBatchExecutionEnvelope,
  buildEffectiveBatchDecision,
  extractOriginHumanFromExecutingContext,
} from './turn-execution-envelope.js'
import { createTurnExecutionHooks } from './turn-execution-hooks.js'
import {
  attemptMidTurnSteer,
  startQueuedTurnWaitFeedback,
  type QueuedTurnWaitFeedbackHandle,
} from './turn-steer.js'
import {
  disabledCancelSummary,
  isEligibleForNativeCot,
  linkAbortSignals,
  resolveTurnCancelOutcome,
  type ActiveTurnRecord,
  type DebouncedTurnRunOptions,
  type DisableCancelScope,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
  type RecoveryRunContext,
  type TurnStateRegistry,
} from './turn-state-registry.js'

function collectExtraImageTargets(
  debounced?: DebouncedTurnRunOptions,
  recovery?: RecoveryRunContext,
): readonly ImageRefTarget[] | undefined {
  const fromDebounced = debounced?.extraImageTargets ?? []
  const fromRecovery = recovery?.extraImageTargets ?? []
  if (fromDebounced.length === 0 && fromRecovery.length === 0) return undefined
  if (fromRecovery.length === 0) return fromDebounced
  if (fromDebounced.length === 0) return fromRecovery
  return [...fromRecovery, ...fromDebounced]
}

/**
 * Executes a single inbound Feishu agent turn from pre-acquire triage and session
 * binding through mid-turn steering, coalesced slot acquisition, concurrency
 * limiting, streamed runtime execution, delivery settlement, and cleanup.
 */
export class InboundTurnExecutor {
  constructor(
    private readonly host: InboundPipelineHost,
    private readonly registry: TurnStateRegistry,
    private readonly hydrator: InboundPayloadHydrator,
    private readonly delivery: TurnReplyDelivery,
    private readonly routing: TurnRoutingCoordinator,
  ) {}

  async runAgentTurn(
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

      if (!recovery && decision.swarmMode === 'one-shot') {
        const existingBinding = this.host.store.getBinding(preStage.routedDecision.routeKey)
        const effectivePreset = existingBinding?.agentPreset ?? preStage.routedDecision.agentPreset
        const swarmCap = this.host.runtimes.getSwarmCapability?.(effectivePreset)
        if (swarmCap?.supported === false) {
          const allRuntimes = await this.host.runtimes.list().catch(() => [])
          const supportedIds = allRuntimes
            .filter((r) => !r.broken && r.swarmCapability?.supported)
            .map((r) => r.id)
          const replyToMessageId = msg.threadId
            ? (msg.rootId ?? msg.replyAnchorMessageId ?? msg.messageId)
            : (msg.replyAnchorMessageId || msg.messageId)
          await transport
            .sendReply({
              chatId: msg.chatId,
              replyToMessageId,
              replyMode: decision.replyMode,
              text: formatUnsupportedSwarmMessage(effectivePreset, supportedIds),
            })
            .catch(() => {})
          this.host.store.recordEvent({
            botId: bot.id,
            chatId: msg.chatId,
            ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
            routeKey: preStage.routedDecision.routeKey,
            traceId,
            kind: 'command',
            summary: `/swarm 已拦截：运行时 ${effectivePreset} 不支持蜂群模式`,
          })
          return
        }
      }

      const reactionId = await this.addInitialReaction(transport, msg, decision, recovery)
      if (this.host.isDisposed()) {
        if (!recovery && reactionId) await transport.removeReaction(msg.messageId, reactionId)
        return
      }
      if (await cancelGuard.abortPreTurnIfCancelled(reactionId)) return

      if (!recovery && msg.chatType === 'group' && msg.senderType === 'user') {
        void this.host.topics
          ?.onHumanMessageInbound({
            msg,
            sessionMode: preStage.routedDecision.sessionMode,
            replyMode: preStage.routedDecision.replyMode,
            routeKey: preStage.routedDecision.routeKey,
          })
          .catch((err) => {
            // Non-fatal topic re-activation error must never block inbound turn execution.
            this.host.ctx.logger.warn(
              `[workmate][topics] onHumanMessageInbound failed: ${err instanceof Error ? err.message : String(err)}`,
            )
          })
      }

      const normalizedOriginHuman = normalizeOriginHuman(originHuman)
      const activeTurn = this.registerInboundActiveTurn({
        bot,
        transport,
        msg,
        decision,
        ...(resolvedChatName ? { resolvedChatName } : {}),
        traceId,
        startedMs,
        msgCancelController,
        ...(preStage.senderName ? { senderName: preStage.senderName } : {}),
        ...(reactionId ? { reactionId } : {}),
        ...(recovery ? { recovery } : {}),
        ...(normalizedOriginHuman ? { originHuman: normalizedOriginHuman } : {}),
      })

      await this.executeRegisteredTurn({
        bot,
        transport,
        msg,
        decision,
        routedDecision: preStage.routedDecision,
        groupConfig,
        routerConfig,
        ...(resolvedChatName ? { resolvedChatName } : {}),
        traceId,
        startedMs,
        activeTurn,
        msgCancelController,
        mediaCache,
        cancelGuard,
        ...(preStage.senderName ? { senderName: preStage.senderName } : {}),
        ...(preStage.prefetchedQuote ? { prefetchedQuote: preStage.prefetchedQuote } : {}),
        ...(preStage.recentContextImages ? { recentContextImages: preStage.recentContextImages } : {}),
        ...(preStage.triageNote ? { triageNote: preStage.triageNote } : {}),
        ...(preStage.triageSessionId ? { triageSessionId: preStage.triageSessionId } : {}),
        ...(recovery ? { recovery } : {}),
        ...(debounced ? { debounced } : {}),
        ...(normalizedOriginHuman ? { originHuman: normalizedOriginHuman } : {}),
      })
    } finally {
      untrackInflight()
    }
  }

  private async addInitialReaction(
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    recovery: RecoveryRunContext | undefined,
  ): Promise<string | undefined> {
    if (recovery?.existingReactionId) return recovery.existingReactionId
    const reaction = msg.localBusSynthetic ? undefined : decision.receivedReactionEmoji
    return reaction ? await transport.addReaction(msg.messageId, reaction) : undefined
  }

  private registerInboundActiveTurn(options: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly resolvedChatName?: string
    readonly traceId: string
    readonly startedMs: number
    readonly msgCancelController: AbortController
    readonly senderName?: string
    readonly reactionId?: string
    readonly recovery?: RecoveryRunContext
    readonly originHuman?: PeerCollabOriginHuman
  }): ActiveTurnRecord {
    const {
      bot,
      transport,
      msg,
      decision,
      resolvedChatName,
      traceId,
      startedMs,
      msgCancelController,
      senderName,
      reactionId,
      recovery,
      originHuman,
    } = options
    return this.registry.registerActiveTurn({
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
      ...(decision.peerCollab?.finalRound || recovery?.peerCollabFinalRound
        ? { peerCollabFinalRound: true }
        : {}),
      ...(recovery?.peerCollabHopIndex !== undefined
        ? { peerCollabHopIndex: recovery.peerCollabHopIndex }
        : decision.peerCollab?.hopCount !== undefined
          ? { peerCollabHopIndex: decision.peerCollab.hopCount }
          : {}),
      ...(originHuman ? { originHuman } : {}),
    })
  }

  private async executeRegisteredTurn(options: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly routedDecision: AgentDecision
    readonly groupConfig: LarkGroupConfig | undefined
    readonly routerConfig: ReturnType<typeof resolveEffectiveRouterConfig>
    readonly resolvedChatName?: string
    readonly traceId: string
    readonly startedMs: number
    readonly activeTurn: ActiveTurnRecord
    readonly msgCancelController: AbortController
    readonly mediaCache: InboundMediaCache
    readonly cancelGuard: ReturnType<InboundTurnExecutor['createPreTurnCancelGuard']>
    readonly senderName?: string
    readonly prefetchedQuote?: Awaited<ReturnType<InboundMediaCache['prefetchQuotedMessage']>>
    readonly recentContextImages?: readonly RecentContextImageRef[]
    readonly triageNote?: string
    readonly triageSessionId?: string
    readonly recovery?: RecoveryRunContext
    readonly debounced?: DebouncedTurnRunOptions
    readonly originHuman?: PeerCollabOriginHuman
  }): Promise<void> {
    const {
      bot,
      transport,
      msg,
      decision,
      routedDecision,
      groupConfig,
      routerConfig,
      resolvedChatName,
      traceId,
      startedMs,
      activeTurn,
      msgCancelController,
      mediaCache,
      cancelGuard,
      senderName,
      prefetchedQuote,
      recentContextImages,
      triageNote,
      triageSessionId,
      recovery,
      debounced,
      originHuman,
    } = options

    let trackedSessionId: string | undefined
    let slotSessionId: string | undefined
    let trackedRouteKey = routedDecision.routeKey
    let boundDecision: AgentDecision = routedDecision
    let acquiredRef: AcquiredAgent | undefined
    let leaderRegistered = false
    let releaseTurnSlot: (() => void) | undefined
    let runtimeLease: ConcurrencyLease | undefined
    let queueWaitFeedback: QueuedTurnWaitFeedbackHandle | undefined
    let disposeBatchCancel: (() => void) | undefined
    let finishBatch: (() => void) | undefined
    let shouldDisposeEphemeral = false
    let shouldArchiveEphemeral = false
    const extraImageTargets = collectExtraImageTargets(debounced, recovery)
    let batchItems: readonly QueuedWorkerTurnItem[] = [
      {
        msg,
        decision: routedDecision,
        activeTurn,
        cancelController: msgCancelController,
        mediaCache,
        ...(extraImageTargets ? { extraImageTargets } : {}),
        ...(recentContextImages?.length ? { recentContextImages } : {}),
        ...(prefetchedQuote ? { prefetchedQuote } : {}),
        traceId,
        ...(senderName ? { senderName } : {}),
        ...(recovery?.handoffTurns ? { handoffTurns: recovery.handoffTurns } : {}),
        ...(triageNote ? { triageNote } : {}),
        ...(originHuman ? { originHuman } : {}),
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
        ...(originHuman ? { originHuman } : {}),
        cancelGuard,
      })
      boundDecision = prepared.boundDecision
      trackedRouteKey = prepared.trackedRouteKey
      if (prepared.cancelled) {
        shouldDisposeEphemeral = prepared.disposeEphemeral
        shouldArchiveEphemeral = prepared.disposeEphemeral
        return
      }
      this.recordCollabTaskSessionOnAcquire({
        bot,
        msg,
        decision: boundDecision,
        groupConfig,
        acquired,
        startedMs,
        ...(senderName ? { senderName } : {}),
        ...(originHuman ? { originHuman } : {}),
      })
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

      slotSessionId = trackedSessionId
      queueWaitFeedback = startQueuedTurnWaitFeedback({
        transport,
        msg,
        decision: boundDecision,
        activeTurn,
        isDisposed: () => this.host.isDisposed(),
        isAborted: () =>
          activeTurn.settled ||
          activeTurn.cancelledByRecall ||
          activeTurn.cancelledByUser ||
          Boolean(activeTurn.cancelledByDisable) ||
          Boolean(cancelGuard.getSelfDisabledScope()) ||
          cancelGuard.isSelfUserCancelled() ||
          cancelGuard.isSelfRecalled(),
      })
      const slotOutcome = await this.acquireSessionBatchSlot({
        bot,
        msg,
        boundDecision,
        routerConfig,
        trackedSessionId: slotSessionId,
        trackedRouteKey,
        acquired,
        selfItem,
        activeTurn,
        msgCancelController,
        cancelGuard,
        ...(originHuman ? { originHuman } : {}),
        onLeaderRegistered: () => {
          leaderRegistered = true
        },
      })
      if (slotOutcome.kind === 'follower') {
        await queueWaitFeedback.stop()
        batchItems = []
        return
      }
      if (slotOutcome.kind === 'aborted') {
        await queueWaitFeedback.stop()
        batchItems = slotOutcome.orphanedItems
        shouldDisposeEphemeral = slotOutcome.disposeEphemeral
        shouldArchiveEphemeral = slotOutcome.archiveEphemeral
        return
      }

      releaseTurnSlot = slotOutcome.release
      finishBatch = slotOutcome.finishBatch
      batchItems = slotOutcome.items
      recovery?.onTurnSlotAcquired?.()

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
      await queueWaitFeedback.stop()
      assertBatchNotCancelled(true)

      const syncAcquired = (next: AcquiredAgent): void => {
        acquiredRef = next
        trackedSessionId = next.sessionId
      }

      let activeAcquired = acquired
      if (
        typeof this.host.sessions.isAgentLive === 'function' &&
        !this.host.sessions.isAgentLive(activeAcquired.sessionId, activeAcquired.agent)
      ) {
        activeAcquired = await this.reacquireEvictedAgent({
          bot,
          msg,
          decision: boundDecision,
          groupConfig,
          previous: activeAcquired,
          batchItems,
          startedMs,
          ...(senderName ? { senderName } : {}),
          ...(originHuman ? { originHuman } : {}),
          onAcquiredUpdated: syncAcquired,
        })
      }

      const settlement = await this.executeBatchAndDeliver({
        bot,
        transport,
        msg,
        groupConfig,
        ...(resolvedChatName ? { resolvedChatName } : {}),
        ...(senderName ? { senderName } : {}),
        acquired: activeAcquired,
        onAcquiredUpdated: syncAcquired,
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
        ...(originHuman ? { originHuman } : {}),
        startedMs,
        queueWaitMs: Math.max(0, Math.round(slotOutcome.sessionWaitMs + (runtimeLease?.waitMs ?? 0))),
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
      await queueWaitFeedback?.stop()
      await this.cleanupBatchTurnResources({
        transport,
        ...(disposeBatchCancel ? { disposeBatchCancel } : {}),
        ...(runtimeLease ? { runtimeLease } : {}),
        batchItems,
        ...(finishBatch ? { finishBatch } : {}),
        ...(slotSessionId ? { slotSessionId } : {}),
        ...(trackedSessionId ? { trackedSessionId } : {}),
        trackedRouteKey,
        leaderRegistered,
        shouldDisposeEphemeral,
        shouldArchiveEphemeral,
        ...(releaseTurnSlot ? { releaseTurnSlot } : {}),
      })
    }
  }

  private async acquireSessionBatchSlot(options: {
    readonly bot: LarkBotConfig
    readonly msg: InboundLarkMessage
    readonly boundDecision: AgentDecision
    readonly routerConfig: ReturnType<typeof resolveEffectiveRouterConfig>
    readonly trackedSessionId: string
    readonly trackedRouteKey: string
    readonly acquired: AcquiredAgent
    readonly selfItem: QueuedWorkerTurnItem
    readonly activeTurn: ActiveTurnRecord
    readonly msgCancelController: AbortController
    readonly cancelGuard: ReturnType<InboundTurnExecutor['createPreTurnCancelGuard']>
    readonly originHuman?: PeerCollabOriginHuman
    readonly onLeaderRegistered: () => void
  }): Promise<
    | { readonly kind: 'follower' }
    | {
        readonly kind: 'aborted'
        readonly orphanedItems: readonly QueuedWorkerTurnItem[]
        readonly disposeEphemeral: boolean
        readonly archiveEphemeral: boolean
      }
    | {
        readonly kind: 'leader'
        readonly items: readonly QueuedWorkerTurnItem[]
        readonly release: () => void
        readonly finishBatch: () => void
        readonly sessionWaitMs: number
      }
  > {
    const {
      bot,
      msg,
      boundDecision,
      routerConfig,
      trackedSessionId,
      trackedRouteKey,
      acquired,
      selfItem,
      activeTurn,
      msgCancelController,
      cancelGuard,
      originHuman,
      onLeaderRegistered,
    } = options
    const allowCoalesce =
      routerConfig.coalesceQueuedMessages && boundDecision.sessionMode !== 'per_message'
    const coalesceGroupKey = this.resolveCoalesceGroupKey(
      bot.id,
      msg,
      boundDecision,
      originHuman,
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
        onLeaderRegistered()
        this.host.sessions.markTurnRegistered(trackedSessionId)
      },
    })

    if (slot.role === 'follower') {
      return { kind: 'follower' }
    }
    if (slot.role === 'aborted') {
      const anyCancelled = this.registry.settleAbandonedQueueItems(
        bot.id,
        slot.orphanedItems,
        'orphaned',
      )
      const currentBinding = this.host.store.getBinding(trackedRouteKey)
      const disposeEphemeral = Boolean(
        acquired.disposeAfter ||
          (anyCancelled && acquired.isNew && currentBinding?.hasReplied === false),
      )
      return {
        kind: 'aborted',
        orphanedItems: slot.orphanedItems,
        disposeEphemeral,
        archiveEphemeral: Boolean(anyCancelled && disposeEphemeral),
      }
    }
    if (slot.abandonedItems && slot.abandonedItems.length > 0) {
      this.registry.settleAbandonedQueueItems(bot.id, slot.abandonedItems, 'abandoned')
    }
    return {
      kind: 'leader',
      items: slot.items,
      release: slot.release,
      finishBatch: slot.finishBatch,
      sessionWaitMs: Math.max(0, Date.now() - sessionSlotWaitStartMs),
    }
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
      !msg.localBusSynthetic &&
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
      !msg.localBusSynthetic &&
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

    if (
      !recovery &&
      decision.swarmMode === 'one-shot' &&
      !this.host.store.getBinding(decision.routeKey) &&
      hasConfiguredTierRouting(routerConfig)
    ) {
      const heavyPicked = await this.routing.selectTierRoutedTarget('heavy', routerConfig, {
        requireSwarm: true,
      })
      if (heavyPicked) {
        routedDecision = {
          ...decision,
          agentPreset: heavyPicked.agentPreset,
          ...(heavyPicked.runtimeProfileId
            ? { runtimeProfileId: heavyPicked.runtimeProfileId }
            : { runtimeProfileId: undefined }),
          ...(heavyPicked.model ? { model: heavyPicked.model } : { model: undefined }),
          ...(heavyPicked.reasoningEffort
            ? { reasoningEffort: heavyPicked.reasoningEffort }
            : { reasoningEffort: undefined }),
          runtimePinned: true,
          routedTier: heavyPicked.tier,
        }
        triageNote = `蜂群任务直通深度档（${heavyPicked.summary}）`
      }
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
    readonly cancelGuard: ReturnType<InboundTurnExecutor['createPreTurnCancelGuard']>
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

    const extraImageTargets = collectExtraImageTargets(debounced, recovery)
    const selfItem: QueuedWorkerTurnItem = {
      msg,
      decision: boundDecision,
      activeTurn,
      cancelController: msgCancelController,
      mediaCache,
      ...(extraImageTargets ? { extraImageTargets } : {}),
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

  private recordCollabTaskSessionOnAcquire(options: {
    readonly bot: LarkBotConfig
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly groupConfig: LarkGroupConfig | undefined
    readonly acquired: AcquiredAgent
    readonly startedMs: number
    readonly senderName?: string
    readonly originHuman?: PeerCollabOriginHuman
  }): void {
    const { bot, msg, decision, groupConfig, acquired, startedMs, senderName, originHuman } = options
    if (msg.chatType !== 'group') return

    if (msg.messageId) {
      this.host.store.backfillPeerCollabTargetSession?.({
        chatId: msg.chatId,
        toBotId: bot.id,
        triggerMessageId: msg.messageId,
        toSessionId: acquired.sessionId,
        ...(msg.threadId?.startsWith('omt_') ? { threadId: msg.threadId } : {}),
      })
    }

    const activeBinding =
      this.host.store.getBinding(acquired.routeKey) ??
      this.host.store.getBindingBySessionId?.(acquired.sessionId)
    const isDeferredFirstTurnListener =
      decision.trigger === 'listener' && (acquired.isNew || activeBinding?.hasReplied === false)
    if (isDeferredFirstTurnListener) return

    const existingAnchor =
      extractNativeThreadFromBinding(activeBinding) ??
      this.host.store.findCollabTaskAnchorBySession?.(acquired.sessionId, msg.chatId)
    const resolved = resolveCanonicalTaskAnchor({
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      ...(existingAnchor ? { existingAnchor } : {}),
      ...(msg.rootId ? { rootId: msg.rootId } : {}),
      ...(msg.replyAnchorMessageId ? { replyAnchorMessageId: msg.replyAnchorMessageId } : {}),
      ...(msg.messageId ? { messageId: msg.messageId } : {}),
    })
    if (!resolved) return

    const admitted = this.host.store.isCollabTaskSessionAdmitted?.({
      chatId: msg.chatId,
      chatType: msg.chatType,
      taskAnchor: resolved.taskAnchor,
      ...(groupConfig ? { groupConfig } : {}),
      trigger: decision.trigger,
    })
    if (!admitted) return

    const initialTitle = deriveInitialCollabTaskTitle(decision.userText || msg.text, {
      hasImages: msg.imageKeys.length > 0,
    })
    const originSenderName =
      msg.senderType === 'user' ? senderName?.trim() || undefined : originHuman?.name?.trim() || undefined

    this.host.store.upsertCollabTaskSession?.({
      chatId: msg.chatId,
      taskAnchor: resolved.taskAnchor,
      sessionId: acquired.sessionId,
      botId: bot.id,
      roleKind: 'member',
      sessionScope: decision.sessionMode,
      ...(msg.messageId ? { triggerMessageId: msg.messageId } : {}),
      ...(resolved.threadId ? { threadId: resolved.threadId } : {}),
      ...(initialTitle ? { title: initialTitle } : {}),
      agentPreset: decision.agentPreset,
      ...(decision.model ? { model: decision.model } : {}),
      ...(originSenderName ? { originSenderName } : {}),
      firstTurnAtMs: startedMs,
      lastActivityMs: Date.now(),
    })
  }

  private async reacquireEvictedAgent(options: {
    readonly bot: LarkBotConfig
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly groupConfig?: LarkGroupConfig
    readonly previous: AcquiredAgent
    readonly batchItems: readonly QueuedWorkerTurnItem[]
    readonly startedMs: number
    readonly senderName?: string
    readonly originHuman?: PeerCollabOriginHuman
    readonly onAcquiredUpdated: (next: AcquiredAgent) => void
  }): Promise<AcquiredAgent> {
    const {
      bot,
      msg,
      decision,
      groupConfig,
      previous,
      batchItems,
      startedMs,
      senderName,
      originHuman,
      onAcquiredUpdated,
    } = options
    const nextAcquired = await this.host.sessions.acquireAgent(bot, msg, decision, {
      forceResumeSessionId: previous.sessionId,
      ...(senderName ? { senderName } : {}),
      signal: this.host.shutdownSignal,
    })
    onAcquiredUpdated(nextAcquired)
    if (nextAcquired.sessionId !== previous.sessionId) {
      for (const item of batchItems) {
        item.activeTurn.sessionId = nextAcquired.sessionId
        this.registry.persistActiveTurn(item.activeTurn)
      }
      this.recordCollabTaskSessionOnAcquire({
        bot,
        msg,
        decision,
        groupConfig,
        acquired: nextAcquired,
        startedMs,
        ...(senderName ? { senderName } : {}),
        ...(originHuman ? { originHuman } : {}),
      })
    }
    return nextAcquired
  }

  private async executeBatchAndDeliver(options: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly groupConfig: LarkGroupConfig | undefined
    readonly resolvedChatName?: string
    readonly senderName?: string
    readonly acquired: AcquiredAgent
    readonly onAcquiredUpdated: (next: AcquiredAgent) => void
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
      senderName,
      acquired,
      onAcquiredUpdated,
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
    let activeAcquired = acquired
    let batchItems = getBatchItems()
    let latestItem = batchItems[batchItems.length - 1] ?? selfItem
    let effectiveDecision = buildEffectiveBatchDecision(batchItems, selfItem)

    this.host.titleGuard.ensureCleanSessionTitle(
      activeAcquired.agent.session,
      latestItem.msg,
      latestItem.decision.userText,
      activeAcquired.isNew,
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
      sessionId: activeAcquired.sessionId,
      traceId: latestItem.traceId,
      kind: 'inbound',
      summary:
        inboundTags.length > 0
          ? `${inboundBaseSummary}（${inboundTags.join('；')}）`
          : inboundBaseSummary,
    })

    const initialOneShotSwarm = effectiveDecision.swarmMode === 'one-shot'
    const initialPeerCollabSuppress =
      effectiveDecision.trigger === 'peer-collab' && !initialOneShotSwarm
    const initialSwarmCap = this.host.runtimes.getSwarmCapability?.(effectiveDecision.agentPreset)
    const initialSessionTeamEnabled = isSessionTeamModeEnabled(this.host.ctx, activeAcquired.agent)
    const initialEffectiveSwarmActive =
      (initialOneShotSwarm || (initialSessionTeamEnabled && !initialPeerCollabSuppress)) &&
      initialSwarmCap?.supported !== false
    const leadingSlashCommand =
      initialEffectiveSwarmActive && initialSwarmCap?.requiresLeadingSlashPrompt
        ? '/swarm'
        : undefined

    const content = await this.hydrator.buildBatchPrompt(
      bot,
      transport,
      batchItems,
      effectiveDecision,
      activeAcquired.isNew,
      resolvedChatName,
      activeAcquired.sessionId,
      activeAcquired.agent.session,
      leadingSlashCommand ? { leadingSlashCommand } : undefined,
    )
    assertBatchNotCancelled(true)
    batchItems = getBatchItems()
    latestItem = batchItems[batchItems.length - 1] ?? latestItem
    effectiveDecision = buildEffectiveBatchDecision(batchItems, selfItem)
    if (batchItems.every((i) => i.activeTurn.settled) || this.host.isDisposed()) {
      return { dispose: activeAcquired.disposeAfter, archive: false }
    }

    // Final synchronous live-agent guard right after async prompt hydration: if a
    // hot-reload upgrade recycled or disposed the idle agent during `buildBatchPrompt`,
    // re-acquire before synchronously invoking `agent.followup()` with zero `await` gap.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (
        typeof this.host.sessions.isAgentLive !== 'function' ||
        this.host.sessions.isAgentLive(activeAcquired.sessionId, activeAcquired.agent)
      ) {
        break
      }
      const prevSessionId = activeAcquired.sessionId
      activeAcquired = await this.reacquireEvictedAgent({
        bot,
        msg: latestItem.msg,
        decision: effectiveDecision,
        groupConfig,
        previous: activeAcquired,
        batchItems,
        startedMs,
        ...(senderName ? { senderName } : {}),
        ...(originHuman ? { originHuman } : {}),
        onAcquiredUpdated,
      })
      assertBatchNotCancelled(true)
      batchItems = getBatchItems()
      latestItem = batchItems[batchItems.length - 1] ?? latestItem
      effectiveDecision = buildEffectiveBatchDecision(batchItems, selfItem)
      if (batchItems.every((i) => i.activeTurn.settled) || this.host.isDisposed()) {
        return { dispose: activeAcquired.disposeAfter, archive: false }
      }
      if (activeAcquired.sessionId !== prevSessionId) {
        this.host.titleGuard.ensureCleanSessionTitle(
          activeAcquired.agent.session,
          latestItem.msg,
          latestItem.decision.userText,
          activeAcquired.isNew,
        )
      }
    }

    const envelope = assembleBatchExecutionEnvelope({
      bot,
      batchItems,
      latestItem,
      effectiveDecision,
      ...(resolvedChatName ? { resolvedChatName } : {}),
      cancelSignal: linkedCancel.signal,
      fallbackOriginForItem: (bi) => (bi === selfItem ? originHuman : undefined),
      ...(recovery?.originHumanConflict ? { forceOriginHumanConflict: true } : {}),
      ...(recovery?.batchSourceMsgs?.length ? { extraSourceMsgs: recovery.batchSourceMsgs } : {}),
      resolveCanonicalUnionId: (query) =>
        this.host.identity?.resolveCanonicalMemberId(query).unionId,
    })
    const { executingTurnCtx } = envelope
    const unregisterExecCtx = this.registry.registerExecutingTurnContext(
      activeAcquired.sessionId,
      executingTurnCtx,
    )
    const cotController = isEligibleForNativeCot(effectiveDecision)
      ? this.delivery.createTurnCotController({
          bot,
          transport,
          msg: latestItem.msg,
          decision: effectiveDecision,
          activeTurn: latestItem.activeTurn,
          sessionId: activeAcquired.sessionId,
          session: activeAcquired.agent.session,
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
      const isOneShotSwarm = effectiveDecision.swarmMode === 'one-shot'
      const isPeerCollabSuppress =
        effectiveDecision.trigger === 'peer-collab' && !isOneShotSwarm
      const finalSwarmCap = this.host.runtimes.getSwarmCapability?.(effectiveDecision.agentPreset)
      const isExternalAgent = isExternalAgentLike(activeAcquired.agent)
      let nativeTempToggle:
        | { readonly restoreTo: boolean; readonly seq?: number; readonly userEpoch: number }
        | undefined

      try {
        if (!isExternalAgent) {
          const teamEnabledNow = isSessionTeamModeEnabled(this.host.ctx, activeAcquired.agent)
          if (isOneShotSwarm && !teamEnabledNow && finalSwarmCap?.supported !== false) {
            const userEpoch = getUserTeamModeToggleEpoch(activeAcquired.agent.session)
            await setSessionTeamModeEnabled(this.host.ctx, activeAcquired.agent, true)
            const seq = getLatestTeamModeEventSeq(activeAcquired.agent.session)
            nativeTempToggle = {
              restoreTo: false,
              ...(seq !== undefined ? { seq } : {}),
              userEpoch,
            }
          } else if (isPeerCollabSuppress && teamEnabledNow) {
            const userEpoch = getUserTeamModeToggleEpoch(activeAcquired.agent.session)
            await setSessionTeamModeEnabled(this.host.ctx, activeAcquired.agent, false)
            const seq = getLatestTeamModeEventSeq(activeAcquired.agent.session)
            nativeTempToggle = {
              restoreTo: true,
              ...(seq !== undefined ? { seq } : {}),
              userEpoch,
            }
          }
        }
        const turnHooks = createTurnExecutionHooks({
          host: this.host,
          registry: this.registry,
          delivery: this.delivery,
          bot,
          transport,
          decision: effectiveDecision,
          sessionId: activeAcquired.sessionId,
          session: activeAcquired.agent.session,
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
              item.activeTurn.sessionId = activeAcquired.sessionId
              item.activeTurn.userMessageId = userMessageId
              this.registry.persistActiveTurn(item.activeTurn)
            }
          },
        })
        replyText = await runTurnAndCollectReply(
          this.host.ctx,
          activeAcquired.agent,
          content,
          {
            ...turnHooks,
            ...(isExternalAgent && isOneShotSwarm ? { swarmMode: 'one-shot' as const } : {}),
            ...(isExternalAgent && isPeerCollabSuppress ? { suppressSessionSwarm: true } : {}),
          },
        )
        execMs = Math.max(0, Date.now() - execStartedMs)
      } finally {
        if (nativeTempToggle) {
          const latestSeq = getLatestTeamModeEventSeq(activeAcquired.agent.session)
          const latestUserEpoch = getUserTeamModeToggleEpoch(activeAcquired.agent.session)
          if (
            latestSeq === nativeTempToggle.seq &&
            latestUserEpoch === nativeTempToggle.userEpoch
          ) {
            await setSessionTeamModeEnabled(
              this.host.ctx,
              activeAcquired.agent,
              nativeTempToggle.restoreTo,
            ).catch(() => {})
          }
        }
        linkedCancel.dispose()
        clearBatchCancelDispose()
      }

      await this.delivery.closeBatchCot(
        batchItems,
        envelope.resolveCotCloseStatus(isBatchCancelled(), replyText),
        isBatchCancelled() ? { notice: '执行已取消' } : {},
      )

      const liveExecCtx =
        this.registry.getExecutingTurnContext(activeAcquired.sessionId) ?? executingTurnCtx
      const handoffOriginHuman = extractOriginHumanFromExecutingContext(liveExecCtx)

      return await this.delivery.settleBatchReply({
        bot,
        transport,
        groupConfig,
        ...(resolvedChatName ? { resolvedChatName } : {}),
        acquired: activeAcquired,
        batchItems,
        effectiveDecision,
        replyText,
        startedMs,
        queueWaitMs,
        execMs,
        ...(handoffOriginHuman ? { originHuman: handoffOriginHuman } : {}),
      })
    } finally {
      unregisterExecCtx()
    }
  }

  private async cleanupBatchTurnResources(options: {
    readonly transport: LarkBotTransport
    readonly disposeBatchCancel?: () => void
    readonly runtimeLease?: ConcurrencyLease
    readonly batchItems: readonly QueuedWorkerTurnItem[]
    readonly finishBatch?: () => void
    readonly slotSessionId?: string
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
        if (
          this.host.topics?.isManagedStatusReaction(
            item.activeTurn.botId,
            item.msg.messageId,
            item.activeTurn.reactionId,
          )
        ) {
          continue
        }
        await options.transport
          .removeReaction(item.msg.messageId, item.activeTurn.reactionId)
          .catch(() => {})
      }
    }
    options.finishBatch?.()
    const finishSessionId = options.slotSessionId ?? options.trackedSessionId
    let otherTurnsInFlight = false
    if (finishSessionId && options.leaderRegistered) {
      otherTurnsInFlight = this.host.sessions.markTurnFinished(finishSessionId)
    }
    const disposeSessionId = options.trackedSessionId ?? options.slotSessionId
    const disposeHasOtherInFlight =
      disposeSessionId && disposeSessionId !== finishSessionId
        ? (this.host.sessions.inFlightTurns.get(disposeSessionId) ?? 0) > 0
        : otherTurnsInFlight
    if (
      disposeSessionId &&
      !disposeHasOtherInFlight &&
      !this.registry.hasUnsettledTurnForSession(disposeSessionId) &&
      options.shouldDisposeEphemeral
    ) {
      await this.host.sessions
        .disposeEphemeral(disposeSessionId, options.trackedRouteKey, {
          archive: options.shouldArchiveEphemeral,
        })
        .catch(() => {})
    }
    options.releaseTurnSlot?.()
  }
}
