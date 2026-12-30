import { isExplicitApps, appsTurn } from '../apps/turn.js'
import { directApps, routeApps } from '../apps.js'
import { prepareQuestionRetry } from '../question-admission.js'
import { isQuestionReply } from '../ask-user-resume.js'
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
import { InboundMediaCache } from '../media-intake.js'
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
  isExternalAgentLike,
  isSessionTeamModeEnabled,
} from '../swarm-mode.js'
import type { TopicExecution } from '../topics/topic-execution.js'
import { composeRestartRecoveryReminder } from '../turn-recovery.js'
import { TurnAbortedError, runTurnAndCollectReply } from '../turn-runner.js'
import { normalizeOriginHuman, resolveOriginHumanKey } from './origin-human.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import { isHumanThreadMention } from './thread-participation.js'
import { routedPeerTrigger } from './topic-settlement.js'
import type { TurnReplyDelivery } from './reply-delivery.js'
import {
  applyPinnedBindingRuntime,
  type TurnRoutingCoordinator,
} from './routing-coordinator.js'
import {
  applyNativeTempSwarmToggle,
  collectExtraImageTargets,
  formatBatchInboundAuditSummary,
  needsNativeTempSwarmToggle,
  resolveBatchSwarmPolicy,
  restoreNativeTempSwarmToggle,
  type BatchSwarmPolicy,
  type NativeTempTeamModeToggle,
} from './turn-batch-helpers.js'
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
  ThreadRetiredError,
  type ActiveTurnRecord,
  type DebouncedTurnRunOptions,
  type DisableCancelScope,
  type ExecutingTurnContext,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
  type RecoveryRunContext,
  type TurnExecutionEnvelope,
  type TurnStateRegistry,
} from './turn-state-registry.js'

export { resolveBatchSwarmPolicy, type BatchSwarmPolicy }

type PreTurnCancelGuard = ReturnType<InboundTurnExecutor['createPreTurnCancelGuard']>
type BatchCancelBinding = ReturnType<TurnStateRegistry['createBatchCancelBinding']>
type RenderBatchPrompt = Awaited<ReturnType<InboundPayloadHydrator['prepareBatchPrompt']>>
type TurnCotControllerHandle = ReturnType<TurnReplyDelivery['createTurnCotController']>

interface ExecuteRegisteredTurnOptions {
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
  readonly cancelGuard: PreTurnCancelGuard
  readonly senderName?: string
  readonly prefetchedQuote?: Awaited<ReturnType<InboundMediaCache['prefetchQuotedMessage']>>
  readonly recentContextImages?: readonly RecentContextImageRef[]
  readonly triageNote?: string
  readonly triageSessionId?: string
  readonly recovery?: RecoveryRunContext
  readonly debounced?: DebouncedTurnRunOptions
  readonly originHuman?: PeerCollabOriginHuman
}

interface RegisteredTurnState {
  trackedSessionId?: string
  slotSessionId?: string
  trackedRouteKey: string
  boundDecision: AgentDecision
  acquiredRef?: AcquiredAgent
  leaderRegistered: boolean
  releaseTurnSlot?: () => void
  runtimeLease?: ConcurrencyLease
  queueWaitFeedback?: QueuedTurnWaitFeedbackHandle
  disposeBatchCancel?: () => void
  finishBatch?: () => void
  shouldDisposeEphemeral: boolean
  shouldArchiveEphemeral: boolean
  batchItems: readonly QueuedWorkerTurnItem[]
}

interface BatchCancellationHelpers {
  readonly batchSize: number
  readonly linkedCancel: BatchCancelBinding
  readonly assertBatchNotCancelled: (pruneRecalled?: boolean) => void
  readonly isSilenced: () => boolean
  readonly isBatchCancelled: () => boolean
}

interface BatchExecutionSnapshot {
  readonly acquired: AcquiredAgent
  readonly batchItems: readonly QueuedWorkerTurnItem[]
  readonly latestItem: QueuedWorkerTurnItem
  readonly effectiveDecision: AgentDecision
}

interface ExecuteBatchAndDeliverOptions {
  readonly admission: AbortSignal
  readonly turn: ExecuteRegisteredTurnOptions
  readonly acquired: AcquiredAgent
  readonly onAcquiredUpdated: (next: AcquiredAgent) => void
  readonly getBatchItems: () => readonly QueuedWorkerTurnItem[]
  readonly selfItem: QueuedWorkerTurnItem
  readonly cancelHelpers: BatchCancellationHelpers
  readonly clearBatchCancelDispose: () => void
  readonly onRoutePromoted: (nextRouteKey: string) => void
  readonly runtimeLease?: ConcurrencyLease
  readonly queueWaitMs: number
}

function buildInitialQueuedTurnItem(options: ExecuteRegisteredTurnOptions): QueuedWorkerTurnItem {
  const extraImageTargets = collectExtraImageTargets(options.debounced, options.recovery)
  return {
    msg: options.msg,
    decision: options.routedDecision,
    activeTurn: options.activeTurn,
    cancelController: options.msgCancelController,
    mediaCache: options.mediaCache,
    ...(extraImageTargets ? { extraImageTargets } : {}),
    ...(options.recentContextImages?.length
      ? { recentContextImages: options.recentContextImages }
      : {}),
    ...(options.prefetchedQuote ? { prefetchedQuote: options.prefetchedQuote } : {}),
    traceId: options.traceId,
    ...(options.senderName ? { senderName: options.senderName } : {}),
    ...(options.recovery?.handoffTurns ? { handoffTurns: options.recovery.handoffTurns } : {}),
    ...(options.triageNote ? { triageNote: options.triageNote } : {}),
    ...(options.originHuman ? { originHuman: options.originHuman } : {}),
  }
}

function createRegisteredTurnState(options: ExecuteRegisteredTurnOptions): RegisteredTurnState {
  return {
    trackedRouteKey: options.routedDecision.routeKey,
    boundDecision: options.routedDecision,
    leaderRegistered: false,
    shouldDisposeEphemeral: false,
    shouldArchiveEphemeral: false,
    batchItems: [buildInitialQueuedTurnItem(options)],
  }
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

    const apps = routeApps(bot, msg, decision, resolveEffectiveRouterConfig(bot, groupConfig),
      this.host.store, recovery?.appsDelivery)
    decision = apps.decision
    const routerConfig = apps.router
    const mediaCache = new InboundMediaCache()
    const msgCancelController = new AbortController()
    const requested = directApps(bot, msg, decision, this.host.store)
    const appsDelivery = recovery?.appsDelivery ??
      (isExplicitApps(requested) ? appsTurn(requested, decision) : undefined)
    const untrackInflight = this.registry.trackInflightController(
      bot.id,
      msg.chatId,
      msg.chatType,
      msg.messageId,
      msgCancelController,
      {
        routeKey: decision.routeKey,
        humanThreadMention: decision.sessionMode === 'thread' && isHumanThreadMention(msg, decision.trigger),
        replayMentionIds: recovery?.replayMentionIds,
        ...((requested || appsDelivery) && { routingApps: { msg, replyMode: decision.replyMode, apps: appsDelivery } }),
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

    let execution: TopicExecution | undefined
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
      if (cancelGuard.admission.aborted && await cancelGuard.abortPreTurnIfCancelled()) return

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

      const replaySources = recovery?.batchSourceMsgs
      execution = this.host.topics?.beginExecution({
        msg,
        startedAtMs: startedMs,
        sessionMode: preStage.routedDecision.sessionMode,
        replyMode: preStage.routedDecision.replyMode,
        routeKey: preStage.routedDecision.routeKey,
        recovery: Boolean(recovery),
        routedPeerTrigger: recovery ? undefined : routedPeerTrigger(bot, msg, decision),
        admissions: recovery?.admissions,
        ...(replaySources ? {
          recoverySources: () => replaySources.filter(source =>
            !this.registry.isMessageRecalled(bot.id, source.messageId, Date.now(), source.chatId)),
        } : {}),
      })
      const reactionId = execution && !execution.isLive()
        ? recovery?.existingReactionId
        : await this.addInitialReaction(transport, msg, decision, recovery)
      if (this.host.isDisposed()) {
        if (!recovery && reactionId) await transport.removeReaction(msg.messageId, reactionId)
        return
      }
      if (await cancelGuard.abortPreTurnIfCancelled(reactionId)) return

      const normalizedOriginHuman = normalizeOriginHuman(originHuman)
      const activeTurn = this.registerInboundActiveTurn({
        appsDelivery,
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

      activeTurn.topicExecution = execution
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
    } catch (error) {
      if (execution?.outcome === 'stopped') execution.outcome = error instanceof TurnAbortedError ? 'interrupted' : 'failed'
      throw error
    } finally {
      if (execution?.outcome === 'stopped' && msgCancelController.signal.aborted) execution.outcome = 'interrupted'
      untrackInflight()
      await execution?.finish()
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
    readonly appsDelivery?: ActiveTurnRecord['appsDelivery']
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
    const { appsDelivery } = options
    return this.registry.registerActiveTurn({
      ...(appsDelivery ? { appsDelivery, silenceForbidden: isExplicitApps(appsDelivery.mode) } : {}),
      ...(recovery ? { id: recovery.pendingTurnId, mergedInput: recovery.mergedInput } : {}),
      replayMentionIds: recovery?.replayMentionIds,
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

  private async executeRegisteredTurn(options: ExecuteRegisteredTurnOptions): Promise<void> {
    const state = createRegisteredTurnState(options)
    try {
      const bound = await this.acquireAndBindTurnSession(options, state)
      if (!bound) return
      options.cancelGuard.admission.throwIfAborted()
      if (await this.tryMidTurnSteerForSession(options, state, bound.acquired, bound.selfItem)) {
        return
      }

      options.cancelGuard.admission.throwIfAborted()
      const slotOutcome = await this.waitForSessionBatchSlot(
        options,
        state,
        bound.acquired,
        bound.selfItem,
      )
      if (!slotOutcome) return

      const admission = this.batchAdmission(state.batchItems)
      admission.throwIfAborted()
      const cancelHelpers = this.buildBatchCancellationHelpers(
        options.bot.id,
        () => state.batchItems,
        (next) => {
          state.batchItems = next
        },
      )
      state.disposeBatchCancel = cancelHelpers.linkedCancel.dispose

      state.runtimeLease = await this.acquireRuntimeConcurrencyLease({
        effectiveDecision: buildEffectiveBatchDecision(state.batchItems, bound.selfItem),
        admission,
        batchCancelSignal: cancelHelpers.linkedCancel.signal,
        isBatchCancelled: cancelHelpers.isBatchCancelled,
        assertBatchNotCancelled: cancelHelpers.assertBatchNotCancelled,
      })
      await state.queueWaitFeedback?.stop()
      admission.throwIfAborted()
      cancelHelpers.assertBatchNotCancelled(true)

      const syncAcquired = (next: AcquiredAgent): void => {
        state.acquiredRef = next
        state.trackedSessionId = next.sessionId
      }
      const activeAcquired = await this.ensureInitialAgentLive(
        options,
        state,
        bound.acquired,
        syncAcquired,
      )
      admission.throwIfAborted()
      const settlement = await this.executeBatchAndDeliver({
        admission,
        turn: options,
        acquired: activeAcquired,
        onAcquiredUpdated: syncAcquired,
        getBatchItems: () => state.batchItems,
        selfItem: bound.selfItem,
        cancelHelpers,
        clearBatchCancelDispose: () => {
          state.disposeBatchCancel = undefined
        },
        onRoutePromoted: (nextRouteKey) => {
          state.trackedRouteKey = nextRouteKey
        },
        ...(state.runtimeLease ? { runtimeLease: state.runtimeLease } : {}),
        queueWaitMs: Math.max(0, Math.round(slotOutcome.sessionWaitMs + (state.runtimeLease?.waitMs ?? 0))),
      })
      state.shouldDisposeEphemeral = settlement.dispose
      state.shouldArchiveEphemeral = settlement.archive
    } catch (err) {
      await this.handleRegisteredTurnFailure(options, state, err)
    } finally {
      await this.finalizeRegisteredTurn(options.transport, state)
    }
  }

  private async tryMidTurnSteerForSession(
    options: ExecuteRegisteredTurnOptions,
    state: RegisteredTurnState,
    acquired: AcquiredAgent,
    selfItem: QueuedWorkerTurnItem,
  ): Promise<boolean> {
    const steered = await attemptMidTurnSteer({
      host: this.host,
      registry: this.registry,
      hydrator: this.hydrator,
      bot: options.bot,
      transport: options.transport,
      msg: options.msg,
      decision: state.boundDecision,
      acquired,
      selfItem,
      activeTurn: options.activeTurn,
      ...(options.resolvedChatName ? { resolvedChatName: options.resolvedChatName } : {}),
      isRecovery: Boolean(options.recovery),
    })
    if (steered) {
      if (options.activeTurn.topicExecution) options.activeTurn.topicExecution.outcome = 'joined'
      state.batchItems = []
    }
    return steered
  }

  private async acquireAndBindTurnSession(
    options: ExecuteRegisteredTurnOptions,
    state: RegisteredTurnState,
  ): Promise<{ readonly acquired: AcquiredAgent; readonly selfItem: QueuedWorkerTurnItem } | undefined> {
    const admissionSignal = options.cancelGuard.admission
    admissionSignal.throwIfAborted()
    const acquired = await this.host.sessions.acquireAgent(
      options.bot,
      options.msg,
      options.routedDecision,
      {
        admissionSignal,
        ...(options.recovery?.questionReply ? { requireOriginalSession: true } : {}),
        ...(options.recovery?.forceResumeSessionId
          ? { forceResumeSessionId: options.recovery.forceResumeSessionId }
          : {}),
        ...(options.senderName ? { senderName: options.senderName } : {}),
        signal: this.host.shutdownSignal,
      },
    )
    state.acquiredRef = acquired
    state.trackedSessionId = acquired.sessionId
    admissionSignal.throwIfAborted()
    options.recovery?.onSessionAcquired?.({
      ...(options.recovery.previousSessionId
        ? { previousSessionId: options.recovery.previousSessionId }
        : {}),
      acquiredSessionId: acquired.sessionId,
      isNew: acquired.isNew,
    })

    const prepared = this.prepareBoundSessionItem({
      msg: options.msg,
      decision: options.decision,
      routedDecision: options.routedDecision,
      acquired,
      activeTurn: options.activeTurn,
      msgCancelController: options.msgCancelController,
      mediaCache: options.mediaCache,
      traceId: options.traceId,
      ...(options.senderName ? { senderName: options.senderName } : {}),
      ...(options.prefetchedQuote ? { prefetchedQuote: options.prefetchedQuote } : {}),
      ...(options.recentContextImages ? { recentContextImages: options.recentContextImages } : {}),
      ...(options.triageNote ? { triageNote: options.triageNote } : {}),
      ...(options.triageSessionId ? { triageSessionId: options.triageSessionId } : {}),
      ...(options.recovery ? { recovery: options.recovery } : {}),
      ...(options.debounced ? { debounced: options.debounced } : {}),
      ...(options.originHuman ? { originHuman: options.originHuman } : {}),
      cancelGuard: options.cancelGuard,
    })
    state.boundDecision = prepared.boundDecision
    state.trackedRouteKey = prepared.trackedRouteKey
    if (prepared.cancelled) {
      state.shouldDisposeEphemeral = prepared.disposeEphemeral
      state.shouldArchiveEphemeral = prepared.disposeEphemeral
      return undefined
    }
    this.recordCollabTaskSessionOnAcquire({
      bot: options.bot,
      msg: options.msg,
      decision: state.boundDecision,
      groupConfig: options.groupConfig,
      acquired,
      startedMs: options.startedMs,
      ...(options.senderName ? { senderName: options.senderName } : {}),
      ...(options.originHuman ? { originHuman: options.originHuman } : {}),
    })
    state.batchItems = [prepared.selfItem]
    if (options.activeTurn.settled || this.host.isDisposed()) {
      state.shouldDisposeEphemeral = acquired.disposeAfter
      return undefined
    }
    return { acquired, selfItem: prepared.selfItem }
  }

  private async waitForSessionBatchSlot(
    options: ExecuteRegisteredTurnOptions,
    state: RegisteredTurnState,
    acquired: AcquiredAgent,
    selfItem: QueuedWorkerTurnItem,
  ): Promise<{ readonly sessionWaitMs: number } | undefined> {
    const slotSessionId = state.trackedSessionId!
    state.slotSessionId = slotSessionId
    state.queueWaitFeedback = startQueuedTurnWaitFeedback({
      transport: options.transport,
      msg: options.msg,
      decision: state.boundDecision,
      activeTurn: options.activeTurn,
      isDisposed: () => this.host.isDisposed(),
      isAborted: () =>
        options.cancelGuard.admission.aborted ||
        options.activeTurn.settled ||
        options.activeTurn.cancelledByRecall ||
        options.activeTurn.cancelledByUser ||
        Boolean(options.activeTurn.cancelledByDisable) ||
        Boolean(options.cancelGuard.getSelfDisabledScope()) ||
        options.cancelGuard.isSelfUserCancelled() ||
        options.cancelGuard.isSelfRecalled(),
    })
    const slotOutcome = await this.acquireSessionBatchSlot({
      bot: options.bot,
      msg: options.msg,
      boundDecision: state.boundDecision,
      routerConfig: options.routerConfig,
      trackedSessionId: slotSessionId,
      trackedRouteKey: state.trackedRouteKey,
      acquired,
      selfItem,
      activeTurn: options.activeTurn,
      msgCancelController: options.msgCancelController,
      cancelGuard: options.cancelGuard,
      ...(options.originHuman ? { originHuman: options.originHuman } : {}),
      onLeaderRegistered: () => {
        state.leaderRegistered = true
      },
    })
    if (slotOutcome.kind === 'follower') {
      await state.queueWaitFeedback.stop()
      state.batchItems = []
      return undefined
    }
    if (slotOutcome.kind === 'aborted') {
      await state.queueWaitFeedback.stop()
      state.batchItems = slotOutcome.orphanedItems
      state.shouldDisposeEphemeral = slotOutcome.disposeEphemeral
      state.shouldArchiveEphemeral = slotOutcome.archiveEphemeral
      return undefined
    }
    state.releaseTurnSlot = slotOutcome.release
    state.finishBatch = slotOutcome.finishBatch
    state.batchItems = slotOutcome.items
    options.recovery?.onTurnSlotAcquired?.()
    return { sessionWaitMs: slotOutcome.sessionWaitMs }
  }

  private buildBatchCancellationHelpers(
    botId: string,
    getBatchItems: () => readonly QueuedWorkerTurnItem[],
    setBatchItems: (items: readonly QueuedWorkerTurnItem[]) => void,
  ): BatchCancellationHelpers {
    const assertBatchNotCancelled = (pruneRecalled = true): void => {
      const check = this.registry.evaluateBatchCancellation(botId, getBatchItems(), {
        createUserCancelError: createUserCancelAbortError,
        pruneRecalled,
      })
      if (check.abortedError) throw check.abortedError
      setBatchItems(check.surviving)
    }
    assertBatchNotCancelled(true)

    const batchSize = getBatchItems().length
    const linkedCancel = this.registry.createBatchCancelBinding(botId, getBatchItems)
    const isSilenced = () => getBatchItems().some((i) => i.activeTurn.silencedByControl)
    const isBatchCancelled = () =>
      linkedCancel.signal.aborted ||
      Boolean(
        this.registry.evaluateBatchCancellation(botId, getBatchItems(), {
          createUserCancelError: createUserCancelAbortError,
          pruneRecalled: false,
        }).abortedError,
      )

    return {
      batchSize,
      linkedCancel,
      assertBatchNotCancelled,
      isSilenced,
      isBatchCancelled,
    }
  }

  private async ensureInitialAgentLive(
    options: ExecuteRegisteredTurnOptions,
    state: RegisteredTurnState,
    acquired: AcquiredAgent,
    onAcquiredUpdated: (next: AcquiredAgent) => void,
  ): Promise<AcquiredAgent> {
    if (this.isAcquiredAgentLive(acquired)) {
      return acquired
    }
    return await this.reacquireEvictedAgent({
      bot: options.bot,
      msg: options.msg,
      decision: state.boundDecision,
      ...(options.groupConfig ? { groupConfig: options.groupConfig } : {}),
      previous: acquired,
      batchItems: state.batchItems,
      startedMs: options.startedMs,
      ...(options.senderName ? { senderName: options.senderName } : {}),
      ...(options.originHuman ? { originHuman: options.originHuman } : {}),
      onAcquiredUpdated,
    })
  }

  private async handleRegisteredTurnFailure(
    options: ExecuteRegisteredTurnOptions,
    state: RegisteredTurnState,
    err: unknown,
  ): Promise<void> {
    if (err instanceof ThreadRetiredError) {
      for (const item of state.batchItems) {
        if (!this.registry.claimActiveTurn(item.activeTurn)) continue
        if (item.activeTurn.topicExecution) item.activeTurn.topicExecution.outcome = 'interrupted'
        this.host.store.recordEvent({
          botId: options.bot.id, chatId: item.msg.chatId, traceId: item.traceId,
          routeKey: item.decision.routeKey, kind: 'lifecycle', summary: err.message,
        })
      }
      await this.delivery.closeBatchCot(state.batchItems, 'error', { notice: err.message })
      return
    }
    if (!(err instanceof TurnAbortedError)) {
      this.routing.markTierTargetCooldown(
        state.boundDecision.agentPreset,
        state.boundDecision.runtimeProfileId,
        state.boundDecision.model,
      )
    }
    const failure = await this.delivery.handleBatchFailure({
      bot: options.bot,
      transport: options.transport,
      msg: options.msg,
      decision: state.boundDecision,
      ...(options.resolvedChatName ? { resolvedChatName: options.resolvedChatName } : {}),
      activeTurn: options.activeTurn,
      batchItems: state.batchItems,
      acquiredRef: state.acquiredRef,
      trackedSessionId: state.trackedSessionId,
      err,
    })
    state.shouldDisposeEphemeral = failure.dispose
    state.shouldArchiveEphemeral = failure.archive
  }

  private async finalizeRegisteredTurn(
    transport: LarkBotTransport,
    state: RegisteredTurnState,
  ): Promise<void> {
    await state.queueWaitFeedback?.stop()
    await this.cleanupBatchTurnResources({
      transport,
      ...(state.disposeBatchCancel ? { disposeBatchCancel: state.disposeBatchCancel } : {}),
      ...(state.runtimeLease ? { runtimeLease: state.runtimeLease } : {}),
      batchItems: state.batchItems,
      ...(state.finishBatch ? { finishBatch: state.finishBatch } : {}),
      ...(state.slotSessionId ? { slotSessionId: state.slotSessionId } : {}),
      ...(state.trackedSessionId ? { trackedSessionId: state.trackedSessionId } : {}),
      trackedRouteKey: state.trackedRouteKey,
      leaderRegistered: state.leaderRegistered,
      shouldDisposeEphemeral: state.shouldDisposeEphemeral,
      shouldArchiveEphemeral: state.shouldArchiveEphemeral,
      ...(state.releaseTurnSlot ? { releaseTurnSlot: state.releaseTurnSlot } : {}),
    })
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
      !isQuestionReply(msg.messageId) &&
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
      itemSignal: AbortSignal.any([msgCancelController.signal, cancelGuard.admission]),
      isAborted: () =>
        cancelGuard.admission.aborted ||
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
    const admission = this.registry.threadAdmissionSignal(msgCancelController.signal)
    const getSelfDisabledScope = (): DisableCancelScope | undefined =>
      this.registry.getDisabledScope(bot.id, msg.chatType, msg.chatId)
    const isSelfUserCancelled = () =>
      this.registry.isSignalUserCancelled(msgCancelController.signal)
    const isSelfRecalled = () =>
      this.registry.isMessageRecalled(bot.id, msg.messageId, Date.now(), msg.chatId) ||
      (msgCancelController.signal.aborted &&
        !this.registry.isSignalDisabled(msgCancelController.signal) &&
        !this.registry.isSignalUserCancelled(msgCancelController.signal))

    const abortPreTurnIfCancelled = async (addedReactionId?: string): Promise<boolean> => {
      const outcome = resolveTurnCancelOutcome({
        disabledScope: getSelfDisabledScope(),
        userCancelled: isSelfUserCancelled(),
        recalled: isSelfRecalled(),
      })
      if (!outcome && !admission.aborted) return false
      // A retired recovery row and its progress indicators are claimed by retireThread.
      if (admission.aborted && recovery) return true
      if (outcome?.kind !== 'recalled') {
        const reactionToRemove =
          addedReactionId && !recovery ? addedReactionId : recovery?.existingReactionId
        if (reactionToRemove) {
          await transport.removeReaction(msg.messageId, reactionToRemove).catch(() => {})
        }
      }
      let summary = admission.reason?.message
      if (outcome?.kind === 'disabled') summary = disabledCancelSummary(outcome.scope, '已取消当前轮次并停止执行')
      if (outcome?.kind === 'user') summary = '用户手动停止，已取消当前轮次并停止执行'
      if (outcome?.kind === 'recalled') summary = '原消息已撤回，已取消当前轮次并停止执行'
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

    return { admission, getSelfDisabledScope, isSelfUserCancelled, isSelfRecalled, abortPreTurnIfCancelled }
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

  private batchAdmission(items: readonly QueuedWorkerTurnItem[]): AbortSignal {
    const signals = items.map(item => this.registry.threadAdmissionSignal(item.cancelController.signal))
    return signals.length === 1 ? signals[0]! : AbortSignal.any(signals)
  }

  private async acquireRuntimeConcurrencyLease(options: {
    readonly admission: AbortSignal
    readonly effectiveDecision: AgentDecision
    readonly batchCancelSignal: AbortSignal
    readonly isBatchCancelled: () => boolean
    readonly assertBatchNotCancelled: (pruneRecalled?: boolean) => void
  }): Promise<ConcurrencyLease | undefined> {
    if (!this.host.runtimeLimiter) return undefined
    const { effectiveDecision, batchCancelSignal, isBatchCancelled, assertBatchNotCancelled } = options
    const limiterSignal = linkAbortSignals([this.host.shutdownSignal, batchCancelSignal, options.admission])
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
      options.admission.throwIfAborted()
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
    if (activeTurn.topicExecution) activeTurn.topicExecution.sessionId = acquired.sessionId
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
    let consumedHandoff = !boundDecision.ephemeralHandoffRouteKey
      ? this.host.triage?.context.consumeEphemeralHandoff(boundDecision.routeKey)
      : undefined
    if (consumedHandoff && !this.delivery.canAttachReplyAliases(boundDecision.routeKey, consumedHandoff.aliasRouteKeys)) {
      consumedHandoff = undefined
    }
    if (
      consumedHandoff &&
      boundDecision.sessionMode === 'thread' &&
      boundDecision.routeKey === decision.routeKey
    ) {
      if (consumedHandoff.confirmedBotId === msg.botId) {
        this.host.store.markBindingReplied(boundDecision.routeKey, Date.now(), {
          botId: msg.botId, chatId: msg.chatId, sessionId: acquired.sessionId, confirmed: true,
        })
      }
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
    const admissionSignal = this.batchAdmission(batchItems)
    admissionSignal.throwIfAborted()
    const nextAcquired = await this.host.sessions.acquireAgent(bot, msg, decision, {
      admissionSignal,
      forceResumeSessionId: previous.sessionId,
      requireOriginalSession: isQuestionReply(msg.messageId),
      ...(senderName ? { senderName } : {}),
      signal: this.host.shutdownSignal,
    })
    onAcquiredUpdated(nextAcquired)
    admissionSignal.throwIfAborted()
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

  private isAcquiredAgentLive(acquired: AcquiredAgent): boolean {
    return (
      typeof this.host.sessions.isAgentLive !== 'function' ||
      this.host.sessions.isAgentLive(acquired.sessionId, acquired.agent)
    )
  }

  private refreshBatchSnapshot(
    acquired: AcquiredAgent,
    getBatchItems: () => readonly QueuedWorkerTurnItem[],
    selfItem: QueuedWorkerTurnItem,
    fallbackLatestItem: QueuedWorkerTurnItem = selfItem,
  ): BatchExecutionSnapshot {
    const batchItems = getBatchItems()
    const latestItem = batchItems[batchItems.length - 1] ?? fallbackLatestItem
    const effectiveDecision = buildEffectiveBatchDecision(batchItems, selfItem)
    return { acquired, batchItems, latestItem, effectiveDecision }
  }

  private recordBatchInboundAudit(
    options: ExecuteBatchAndDeliverOptions,
    snapshot: BatchExecutionSnapshot,
  ): void {
    const { turn } = options
    const summary = formatBatchInboundAuditSummary({
      effectiveDecision: snapshot.effectiveDecision,
      batchSize: options.cancelHelpers.batchSize,
      ...(options.runtimeLease ? { runtimeLease: options.runtimeLease } : {}),
      ...(turn.recovery ? { recovery: turn.recovery } : {}),
      ...(turn.debounced ? { debounced: turn.debounced } : {}),
      ...(turn.triageNote ? { triageNote: turn.triageNote } : {}),
    })
    this.host.store.recordEvent({
      botId: turn.bot.id,
      chatId: turn.msg.chatId,
      ...(turn.resolvedChatName ? { chatName: turn.resolvedChatName } : {}),
      routeKey: snapshot.effectiveDecision.routeKey,
      sessionId: snapshot.acquired.sessionId,
      traceId: snapshot.latestItem.traceId,
      kind: 'inbound',
      summary,
    })
  }

  private async hydrateBatchPrompt(
    options: ExecuteBatchAndDeliverOptions,
    snapshot: BatchExecutionSnapshot,
  ): Promise<
    | { readonly aborted: true; readonly dispose: boolean; readonly archive: boolean }
    | { readonly aborted: false; readonly renderContent: RenderBatchPrompt; readonly snapshot: BatchExecutionSnapshot }
  > {
    const { turn } = options
    this.host.titleGuard.ensureCleanSessionTitle(
      snapshot.acquired.agent.session,
      snapshot.latestItem.msg,
      snapshot.latestItem.decision.userText,
      snapshot.acquired.isNew,
    )
    this.recordBatchInboundAudit(options, snapshot)

    const initialSwarmPolicy = resolveBatchSwarmPolicy({
      decision: snapshot.effectiveDecision,
      swarmCap: this.host.runtimes.getSwarmCapability?.(snapshot.effectiveDecision.agentPreset),
      sessionTeamEnabled: isSessionTeamModeEnabled(this.host.ctx, snapshot.acquired.agent),
    })
    const renderContent = await this.hydrator.prepareBatchPrompt(
      turn.bot,
      turn.transport,
      snapshot.batchItems,
      snapshot.effectiveDecision,
      snapshot.acquired.isNew,
      turn.resolvedChatName,
      snapshot.acquired.sessionId,
      snapshot.acquired.agent.session,
      initialSwarmPolicy.leadingSlashCommand
        ? { leadingSlashCommand: initialSwarmPolicy.leadingSlashCommand }
        : undefined,
    )
    options.cancelHelpers.assertBatchNotCancelled(true)
    const refreshed = this.refreshBatchSnapshot(
      snapshot.acquired,
      options.getBatchItems,
      options.selfItem,
      snapshot.latestItem,
    )
    if (refreshed.batchItems.every((i) => i.activeTurn.settled) || this.host.isDisposed()) {
      return { aborted: true, dispose: refreshed.acquired.disposeAfter, archive: false }
    }
    return { aborted: false, renderContent, snapshot: refreshed }
  }

  private async ensureLiveBatchAgent(
    options: ExecuteBatchAndDeliverOptions,
    initialSnapshot: BatchExecutionSnapshot,
  ): Promise<
    | { readonly aborted: true; readonly dispose: boolean; readonly archive: boolean }
    | { readonly aborted: false; readonly snapshot: BatchExecutionSnapshot }
  > {
    const { turn } = options
    let snapshot = initialSnapshot
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0 && this.isAcquiredAgentLive(snapshot.acquired)) {
        break
      }
      const prevSessionId = snapshot.acquired.sessionId
      const reacquired = await this.reacquireEvictedAgent({
        bot: turn.bot,
        msg: snapshot.latestItem.msg,
        decision: snapshot.effectiveDecision,
        ...(turn.groupConfig ? { groupConfig: turn.groupConfig } : {}),
        previous: snapshot.acquired,
        batchItems: snapshot.batchItems,
        startedMs: turn.startedMs,
        ...(turn.senderName ? { senderName: turn.senderName } : {}),
        ...(turn.originHuman ? { originHuman: turn.originHuman } : {}),
        onAcquiredUpdated: options.onAcquiredUpdated,
      })
      options.cancelHelpers.assertBatchNotCancelled(true)
      snapshot = this.refreshBatchSnapshot(
        reacquired,
        options.getBatchItems,
        options.selfItem,
        snapshot.latestItem,
      )
      if (snapshot.batchItems.every((i) => i.activeTurn.settled) || this.host.isDisposed()) {
        return { aborted: true, dispose: snapshot.acquired.disposeAfter, archive: false }
      }
      if (snapshot.acquired.sessionId !== prevSessionId) {
        this.host.titleGuard.ensureCleanSessionTitle(
          snapshot.acquired.agent.session,
          snapshot.latestItem.msg,
          snapshot.latestItem.decision.userText,
          snapshot.acquired.isNew,
        )
      }
    }
    return { aborted: false, snapshot }
  }

  private setupBatchTurnContext(
    options: ExecuteBatchAndDeliverOptions,
    snapshot: BatchExecutionSnapshot,
  ): {
    readonly envelope: TurnExecutionEnvelope
    readonly unregisterExecCtx: () => void
    readonly cotController?: TurnCotControllerHandle
  } {
    const { turn } = options
    const envelope = assembleBatchExecutionEnvelope({
      bot: turn.bot,
      batchItems: snapshot.batchItems,
      latestItem: snapshot.latestItem,
      effectiveDecision: snapshot.effectiveDecision,
      ...(turn.resolvedChatName ? { resolvedChatName: turn.resolvedChatName } : {}),
      cancelSignal: options.cancelHelpers.linkedCancel.signal,
      fallbackOriginForItem: (bi) => (bi === options.selfItem ? turn.originHuman : undefined),
      ...(turn.recovery?.originHumanConflict ? { forceOriginHumanConflict: true } : {}),
      ...(turn.recovery?.batchSourceMsgs?.length
        ? { extraSourceMsgs: turn.recovery.batchSourceMsgs }
        : {}),
      resolveCanonicalUnionId: (query) =>
        this.host.identity?.resolveCanonicalMemberId(query).unionId,
    })
    const unregisterExecCtx = this.registry.registerExecutingTurnContext(
      snapshot.acquired.sessionId,
      envelope.executingTurnCtx,
    )
    const cotController = !snapshot.latestItem.activeTurn.appsDelivery?.early && isEligibleForNativeCot(snapshot.effectiveDecision)
      ? this.delivery.createTurnCotController({
          bot: turn.bot,
          transport: turn.transport,
          msg: snapshot.latestItem.msg,
          decision: snapshot.effectiveDecision,
          activeTurn: snapshot.latestItem.activeTurn,
          sessionId: snapshot.acquired.sessionId,
          session: snapshot.acquired.agent.session,
          canPublish: () =>
            !options.cancelHelpers.isSilenced() &&
            !options.cancelHelpers.isBatchCancelled() &&
            !this.host.isDisposed(),
        })
      : undefined
    if (cotController) {
      snapshot.latestItem.activeTurn.cotController = cotController
    }
    return {
      envelope,
      unregisterExecCtx,
      ...(cotController ? { cotController } : {}),
    }
  }

  private async runBatchTurnWithNativeSwarmGuard(
    options: ExecuteBatchAndDeliverOptions,
    snapshot: BatchExecutionSnapshot,
    renderContent: RenderBatchPrompt,
    executingTurnCtx: ExecutingTurnContext,
    cotController: TurnCotControllerHandle | undefined,
  ): Promise<{ readonly replyText: string; readonly execMs: number }> {
    const { turn } = options
    const execStartedMs = Date.now()
    const isExternalAgent = isExternalAgentLike(snapshot.acquired.agent)
    const swarmPolicy = resolveBatchSwarmPolicy({
      decision: snapshot.effectiveDecision,
      swarmCap: this.host.runtimes.getSwarmCapability?.(snapshot.effectiveDecision.agentPreset),
      sessionTeamEnabled: isExternalAgent
        ? false
        : isSessionTeamModeEnabled(this.host.ctx, snapshot.acquired.agent),
    })
    let nativeTempToggle: NativeTempTeamModeToggle | undefined

    try {
      if (!isExternalAgent && needsNativeTempSwarmToggle(swarmPolicy)) {
        nativeTempToggle = await applyNativeTempSwarmToggle(
          this.host.ctx,
          snapshot.acquired.agent,
          swarmPolicy,
        )
      }
      options.admission.throwIfAborted()
      const turnHooks = createTurnExecutionHooks({
        host: this.host,
        registry: this.registry,
        delivery: this.delivery,
        mergedInput: options.cancelHelpers.batchSize > 1 || (turn.recovery?.batchSourceMsgs?.length ?? 0) > 1,
        bot: turn.bot,
        transport: turn.transport,
        decision: snapshot.effectiveDecision,
        sessionId: snapshot.acquired.sessionId,
        session: snapshot.acquired.agent.session,
        batchItems: snapshot.batchItems,
        latestItem: snapshot.latestItem,
        executingTurnCtx,
        cancelSignal: options.cancelHelpers.linkedCancel.signal,
        ...(cotController ? { cotController } : {}),
        isSilenced: options.cancelHelpers.isSilenced,
        isBatchCancelled: options.cancelHelpers.isBatchCancelled,
        onRoutePromoted: options.onRoutePromoted,
        onUserMessageSubmitted: userMessageId => turn.recovery?.questionReply?.onDispatched(userMessageId),
      })
      const question = turn.recovery?.questionReply
      if (question && (!question.canSubmit() || snapshot.acquired.sessionId !== question.view.sessionId)) {
        throw createUserCancelAbortError()
      }
      if (question?.previous?.delivery && !prepareQuestionRetry(snapshot.acquired.agent, question.previous.delivery)) {
        question.onAccepted(true)
        throw createUserCancelAbortError()
      }
      const content = renderContent()
      const replyText = await runTurnAndCollectReply(
        this.host.ctx,
        snapshot.acquired.agent,
        question?.waitCallId ? [{
          type: 'text', text: JSON.stringify({
            kind: 'answer_to_pending_question', callId: question.waitCallId,
            questions: question.view.questions, answers: question.answers, status: question.status,
          }),
        }, ...content] : content,
        {
          ...turnHooks,
          ...(question ? { onAdmitted: question.onAccepted, questionCallId: question.waitCallId } : {}),
          ...(isExternalAgent && swarmPolicy.isOneShotSwarm
            ? { swarmMode: 'one-shot' as const }
            : {}),
          ...(isExternalAgent && swarmPolicy.isPeerCollabSuppress
            ? { suppressSessionSwarm: true }
            : {}),
        },
      )
      return { replyText, execMs: Math.max(0, Date.now() - execStartedMs) }
    } finally {
      if (nativeTempToggle) {
        await restoreNativeTempSwarmToggle(this.host.ctx, snapshot.acquired.agent, nativeTempToggle)
      }
      options.cancelHelpers.linkedCancel.dispose()
      options.clearBatchCancelDispose()
    }
  }

  private async executeBatchAndDeliver(
    options: ExecuteBatchAndDeliverOptions,
  ): Promise<{ readonly dispose: boolean; readonly archive: boolean }> {
    const { turn } = options
    const initialSnapshot = this.refreshBatchSnapshot(
      options.acquired,
      options.getBatchItems,
      options.selfItem,
    )
    const hydrated = await this.hydrateBatchPrompt(options, initialSnapshot)
    options.admission.throwIfAborted()
    if (hydrated.aborted) {
      return { dispose: hydrated.dispose, archive: hydrated.archive }
    }

    let snapshot = hydrated.snapshot
    // Final synchronous live-agent guard right after async prompt hydration: only await
    // re-acquisition when evicted so the common live path enters `agent.followup()` with zero await gap.
    if (!this.isAcquiredAgentLive(snapshot.acquired)) {
      const liveOutcome = await this.ensureLiveBatchAgent(options, snapshot)
      options.admission.throwIfAborted()
      if (liveOutcome.aborted) {
        return { dispose: liveOutcome.dispose, archive: liveOutcome.archive }
      }
      snapshot = liveOutcome.snapshot
    }

    const { envelope, unregisterExecCtx, cotController } = this.setupBatchTurnContext(
      options,
      snapshot,
    )
    try {
      const { replyText, execMs } = await this.runBatchTurnWithNativeSwarmGuard(
        options,
        snapshot,
        hydrated.renderContent,
        envelope.executingTurnCtx,
        cotController,
      )
      const batchCancelled = options.cancelHelpers.isBatchCancelled()
      await this.delivery.closeBatchCot(
        snapshot.batchItems,
        envelope.resolveCotCloseStatus(batchCancelled, replyText),
        batchCancelled ? { notice: '执行已取消' } : {},
      )
      const liveExecCtx =
        this.registry.getExecutingTurnContext(snapshot.acquired.sessionId) ??
        envelope.executingTurnCtx
      const handoffOriginHuman = extractOriginHumanFromExecutingContext(liveExecCtx)
      return await this.delivery.settleBatchReply({
        bot: turn.bot,
        transport: turn.transport,
        groupConfig: turn.groupConfig,
        ...(turn.resolvedChatName ? { resolvedChatName: turn.resolvedChatName } : {}),
        acquired: snapshot.acquired,
        batchItems: snapshot.batchItems,
        effectiveDecision: snapshot.effectiveDecision,
        replyText,
        startedMs: turn.startedMs,
        queueWaitMs: options.queueWaitMs,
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
      (options.shouldDisposeEphemeral ||
        (options.batchItems.some(item => this.registry.isThreadRetired(item.cancelController.signal)) &&
          !this.host.store.getBindingBySessionId(disposeSessionId)))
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
