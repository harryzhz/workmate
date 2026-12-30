import { finishApps } from '../apps/preview-turn.js'
import { isExplicitApps, isPinnedApps, sameAppsRecipient } from '../apps/turn.js'
import { formatReplyModelLabel } from './reply-model-label.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  buildReplyCard,
  buildReplyPost,
  isLarkApiRejection,
  isLarkMessageRecalledError,
  isSilentReplySentinel,
  normalizeReplyText,
  resolveEffectiveCardBot,
  resolveEffectiveReactionEmoji,
  resolveEffectiveUseCard,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type SendLarkReplyResult,
} from '@workmate/channel-lark'
import { InboundMediaCache } from '../media-intake.js'
import { inferErrorCodeFromSummary } from '../observability-event-parsers.js'
import type { PeerCollabOriginHuman } from '../peer/types.js'
import { buildRuntimeConcurrencyKey, type ConcurrencyLease } from '../runtime-concurrency.js'
import type { AcquiredAgent, AgentDecision } from '../session-coordinator.js'
import { canAutoResumePendingTurn } from '../turn-recovery.js'
import { reattachTurnAndCollectReply, type ReattachTurnResult } from '../turn-runner.js'
import { handoffFailure } from '../peer/helpers.js'
import { persistedHandoff, settleTopicBatch } from './topic-settlement.js'
import { FinalReplyError } from './reply-failure.js'
import type { ExecutionOutcome, TopicExecution } from '../topics/topic-execution.js'
import { resolveCanonicalTopicAnchor } from '../topics/topic-service.js'
import type { LarkPendingTurn } from '../types.js'
import { resolveBatchOriginHuman, type BatchOriginHumanResolution } from './origin-human.js'
import { confirmedReplyId } from './confirmed-reply.js'
import { isHumanThreadMention, replayMentionIds } from './thread-participation.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import {
  UNEXPECTED_SILENT_SENTINEL_FALLBACK,
  type TurnReplyDelivery,
} from './reply-delivery.js'
import {
  assembleBatchExecutionEnvelope,
  extractOriginHumanFromExecutingContext,
} from './turn-execution-envelope.js'
import { createTurnExecutionHooks } from './turn-execution-hooks.js'
import {
  canSilenceTurnBatch,
  closePendingTurnOrphanCot,
  createTraceId,
  isEligibleForNativeCot,
  transitionTurnLifecycle,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
  type TurnStateRegistry,
} from './turn-state-registry.js'

export interface LiveReattachDeps {
  readonly host: InboundPipelineHost
  readonly registry: TurnStateRegistry
  readonly hydrator: InboundPayloadHydrator
  readonly delivery: TurnReplyDelivery
  readonly onReattachNotFoundReplay: (input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly lead: LarkPendingTurn
    readonly peerItems: readonly LarkPendingTurn[]
    readonly groupConfig: LarkGroupConfig | undefined
    readonly sessionId: string
    readonly onTurnSlotAcquired?: () => void
  }) => boolean
  readonly onHotReloadReattachMissed?: (sessionId: string) => void
}

interface RunLiveTurnReattachInput {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly liveAgent: Agent
  readonly sessionId: string
  readonly lead: LarkPendingTurn
  readonly members: readonly LarkPendingTurn[]
  readonly decision: AgentDecision
  readonly groupConfig: LarkGroupConfig | undefined
  readonly resolvedChatName?: string
  readonly skipFirstIntermediates: number
  readonly nowMs: number
  readonly recoveredOriginHuman?: PeerCollabOriginHuman
  readonly originHumanAmbiguous?: boolean
  readonly onSlotAcquired?: () => void
}

interface DeliverRecoveredCompletedTurnInput {
  readonly admissions?: readonly import('../storage/topic-admissions.js').TopicAdmission[]
  readonly appsDetected?: boolean
  readonly targets?: RecoveredReplyTargets
  readonly bot: LarkBotConfig | undefined
  readonly transport: LarkBotTransport
  readonly turn: LarkPendingTurn
  readonly peerTurns?: readonly LarkPendingTurn[]
  readonly groupConfig: LarkGroupConfig | undefined
  readonly replyText: string
  readonly missedIntermediates?: readonly string[]
  readonly silencedByTool: boolean
  readonly silenceReason?: string
  readonly fromHotReload?: boolean
}

interface RecoveredTurnPlan {
  readonly effectiveCleanMissedReplies: readonly string[]
  readonly priorMidTurnCount: number
  readonly effectiveSilencedByTool: boolean
  readonly interceptedSilentSentinel: boolean
  readonly normalized: string
  readonly isSilent: boolean
  readonly sendIntermediateEnabled: boolean
  readonly useCard: boolean
  readonly cardBot: LarkBotConfig | undefined
}

interface RecoveredTurnDeliveryResult {
  readonly text: string
  readonly sentMissedIntermediates: number
  readonly finalSent: boolean
  readonly sentReply: SendLarkReplyResult | undefined
  readonly sendError: unknown
}

type TurnCotController = ReturnType<TurnReplyDelivery['createTurnCotController']>
type BatchExecutionEnvelope = ReturnType<typeof assembleBatchExecutionEnvelope>
type BatchCancelBinding = ReturnType<TurnStateRegistry['createBatchCancelBinding']>
type RecoveredSenderMeta = ReturnType<InboundPayloadHydrator['resolveTelemetrySender']>

interface PreparedReattachContext {
  readonly leadMsg: NonNullable<LarkPendingTurn['inboundMsg']>
  readonly traceId: string
  readonly boundDecision: AgentDecision
  readonly acquired: AcquiredAgent
  readonly batchOrigin: BatchOriginHumanResolution
  readonly batchItems: QueuedWorkerTurnItem[]
  readonly latestItem: QueuedWorkerTurnItem
  readonly linkedCancel: BatchCancelBinding
  readonly envelope: BatchExecutionEnvelope
  readonly unregisterExecCtx: () => void
  readonly untrackInflight: () => void
  readonly isBatchCancelled: () => boolean
}

function resolvePersistedBatchOrigin(
  host: InboundPipelineHost,
  botId: string,
  turns: readonly LarkPendingTurn[],
): BatchOriginHumanResolution {
  return resolveBatchOriginHuman(
    turns.map((turn) => turn.originHuman),
    (origin) =>
      host.identity?.resolveCanonicalMemberId({
        botId,
        ...(origin.openId ? { openId: origin.openId } : {}),
        ...(origin.unionId ? { unionId: origin.unionId } : {}),
      }).unionId,
  )
}

function buildReattachBatchItems(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
  leadMsg: NonNullable<LarkPendingTurn['inboundMsg']>,
  boundDecision: AgentDecision,
  traceId: string,
): {
  readonly batchOrigin: BatchOriginHumanResolution
  readonly batchItems: QueuedWorkerTurnItem[]
} {
  const { host, registry } = deps
  const {
    bot,
    transport,
    sessionId,
    members,
    resolvedChatName,
    recoveredOriginHuman,
    originHumanAmbiguous: precomputedOriginAmbiguous,
  } = input
  const batchOrigin: BatchOriginHumanResolution =
    precomputedOriginAmbiguous !== undefined || recoveredOriginHuman !== undefined
      ? {
          originHuman: precomputedOriginAmbiguous ? undefined : recoveredOriginHuman,
          conflict: Boolean(precomputedOriginAmbiguous),
        }
      : resolvePersistedBatchOrigin(host, bot.id, members)

  const batchItems: QueuedWorkerTurnItem[] = members.map((member) => {
    const mMsg = member.inboundMsg ?? leadMsg
    const mCancelController = new AbortController()
    const mDecision: AgentDecision = { ...boundDecision, routeKey: member.routeKey }
    const memberOriginHuman = member.originHuman ?? batchOrigin.originHuman
    const restoredFinalRound = Boolean(
      member.peerCollabFinalRound || boundDecision.peerCollab?.finalRound,
    )
    const restoredHopIndex = member.peerCollabHopIndex ?? boundDecision.peerCollab?.hopCount
    const mActiveTurn = registry.registerActiveTurn({
      id: member.id,
      traceId: member.traceId || traceId,
      botId: member.botId,
      chatId: member.chatId,
      ...(member.chatName || resolvedChatName ? { chatName: member.chatName || resolvedChatName } : {}),
      messageId: member.messageId,
      routeKey: member.routeKey,
      replyMode: member.replyMode,
      trigger: member.trigger,
      allowSilentEmptyReply: member.allowSilentEmptyReply,
      ...(member.reactionId ? { reactionId: member.reactionId } : {}),
      startedAtMs: member.startedAtMs,
      transport,
      inboundMsg: mMsg,
      mergedInput: member.inboundMsg?.mergedInput,
      replayMentionIds: replayMentionIds(member),
      appsDelivery: member.inboundMsg?.appsDelivery,
      silenceForbidden: isExplicitApps(member.inboundMsg?.appsDelivery?.mode),
      ...(member.senderName ? { senderName: member.senderName } : {}),
      cancelController: mCancelController,
      ...(member.handoffTurns ? { handoffTurns: member.handoffTurns } : {}),
      sessionId,
      ...(member.targetTurn !== undefined ? { targetTurn: member.targetTurn } : {}),
      ...(member.userMessageId ? { userMessageId: member.userMessageId } : {}),
      ...(member.lastEventSeq !== undefined ? { lastEventSeq: member.lastEventSeq } : {}),
      ...(member.cotId ? { cotId: member.cotId } : {}),
      ...(member.cotMessageId ? { cotMessageId: member.cotMessageId } : {}),
      intermediateSentCount: member.intermediateSentCount ?? 0,
      recoveryAttempts: member.recoveryAttempts ?? 0,
      gracefulRecoveryAttempts: member.gracefulRecoveryAttempts ?? 0,
      ...(restoredFinalRound ? { peerCollabFinalRound: true } : {}),
      ...(restoredHopIndex !== undefined ? { peerCollabHopIndex: restoredHopIndex } : {}),
      ...(member.pendingHandoff ? { pendingHandoff: member.pendingHandoff } : {}),
      ...(memberOriginHuman ? { originHuman: memberOriginHuman } : {}),
    })
    mActiveTurn.topicExecution = host.topics?.beginExecution({
      msg: mMsg, startedAtMs: member.startedAtMs, sessionId, recovery: true,
      admissions: host.topics?.captureAdmissions?.([member]),
      routeKey: mDecision.routeKey, replyMode: mDecision.replyMode, sessionMode: mDecision.sessionMode,
    })
    return {
      msg: mMsg,
      decision: mDecision,
      activeTurn: mActiveTurn,
      cancelController: mCancelController,
      mediaCache: new InboundMediaCache(),
      traceId: mActiveTurn.traceId,
      ...(member.senderName ? { senderName: member.senderName } : {}),
      ...(member.handoffTurns ? { handoffTurns: member.handoffTurns } : {}),
      ...(memberOriginHuman ? { originHuman: memberOriginHuman } : {}),
    }
  })

  return { batchOrigin, batchItems }
}

/**
 * Synchronously assembles the reattach batch context and reserves the session slot,
 * active CLI execution context, and inflight recall/disable tracking BEFORE any `await`.
 */
function prepareReattachContext(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
): PreparedReattachContext {
  const { host, registry } = deps
  const { bot, liveAgent, sessionId, lead, decision, resolvedChatName } = input
  const leadMsg = lead.inboundMsg!
  const traceId = lead.traceId || createTraceId()
  const boundDecision: AgentDecision = { ...decision, routeKey: lead.routeKey }
  const acquired: AcquiredAgent = {
    agent: liveAgent,
    sessionId,
    routeKey: lead.routeKey,
    isNew: false,
    disposeAfter: boundDecision.sessionMode === 'per_message',
  }
  const { batchOrigin, batchItems } = buildReattachBatchItems(
    deps,
    input,
    leadMsg,
    boundDecision,
    traceId,
  )
  const latestItem = batchItems[batchItems.length - 1]!
  const linkedCancel = registry.createBatchCancelBinding(bot.id, () => batchItems)
  const envelope = assembleBatchExecutionEnvelope({
    bot,
    batchItems,
    latestItem,
    effectiveDecision: boundDecision,
    ...(resolvedChatName ? { resolvedChatName } : {}),
    cancelSignal: linkedCancel.signal,
    precomputedOrigin: batchOrigin,
  })

  host.sessions.markTurnRegistered(sessionId)
  const unregisterExecCtx = registry.registerExecutingTurnContext(sessionId, envelope.executingTurnCtx)
  const untrackCallbacks = batchItems.map((bi) =>
    registry.trackInflightController(
      bot.id,
      bi.msg.chatId,
      bi.msg.chatType,
      bi.msg.messageId,
      bi.cancelController,
      {
        appsTurn: bi.activeTurn,
        humanThreadMention: boundDecision.sessionMode === 'thread' && isHumanThreadMention(bi.msg, bi.activeTurn.trigger),
        replayMentionIds: bi.activeTurn.replayMentionIds,
        sessionId,
        routeKey: bi.activeTurn.routeKey,
        ...(bi.msg.threadId ? { threadId: bi.msg.threadId } : {}),
        ...(bi.msg.rootId ? { rootId: bi.msg.rootId } : {}),
        ...(bi.msg.senderOpenId ? { senderOpenId: bi.msg.senderOpenId } : {}),
      },
    ),
  )

  return {
    leadMsg,
    traceId,
    boundDecision,
    acquired,
    batchOrigin,
    batchItems,
    latestItem,
    linkedCancel,
    envelope,
    unregisterExecCtx,
    untrackInflight: () => {
      for (const fn of untrackCallbacks) fn()
    },
    isBatchCancelled: () =>
      linkedCancel.signal.aborted ||
      Boolean(registry.getBatchDisabledScope(bot.id, batchItems)) ||
      registry.isBatchUserCancelled(batchItems) ||
      batchItems.every((i) => registry.isTurnRecalled(bot.id, i)),
  }
}

function selectAdoptedBatchCot(
  registry: TurnStateRegistry,
  batchItems: readonly QueuedWorkerTurnItem[],
  latestItem: QueuedWorkerTurnItem,
): { readonly cotId: string; readonly messageId: string } | undefined {
  for (let i = batchItems.length - 1; i >= 0; i -= 1) {
    const candidate = batchItems[i]!
    if (!candidate.activeTurn.cotId || !candidate.activeTurn.cotMessageId) continue
    const adoptedCot = {
      cotId: candidate.activeTurn.cotId,
      messageId: candidate.activeTurn.cotMessageId,
    }
    latestItem.activeTurn.cotId = adoptedCot.cotId
    latestItem.activeTurn.cotMessageId = adoptedCot.messageId
    if (candidate !== latestItem) {
      candidate.activeTurn.cotId = undefined
      candidate.activeTurn.cotMessageId = undefined
      registry.persistActiveTurn(candidate.activeTurn)
      registry.persistActiveTurn(latestItem.activeTurn)
    }
    return adoptedCot
  }
  return undefined
}

async function adoptOrCloseBatchCot(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
  prepared: PreparedReattachContext,
): Promise<TurnCotController | undefined> {
  const { host, registry, delivery } = deps
  const { bot, transport, sessionId, liveAgent } = input
  const { boundDecision, batchItems, latestItem, envelope, isBatchCancelled } = prepared
  // Adopt the existing open CoT bubble across a lossless hot-reload swap so Feishu
  // keeps streaming inside the same bubble instead of marking it `Task failed`.
  const cotEligible = !latestItem.activeTurn.appsDelivery?.early && isEligibleForNativeCot(boundDecision)
  const adoptedCot = cotEligible ? selectAdoptedBatchCot(registry, batchItems, latestItem) : undefined

  const orphanCotMembers = batchItems
    .filter((bi) => {
      if (!bi.activeTurn.cotId || !bi.activeTurn.cotMessageId) return false
      if (adoptedCot && bi === latestItem) return false
      if (adoptedCot && bi.activeTurn.cotId === adoptedCot.cotId) return false
      return true
    })
    .map((bi) => bi.activeTurn)

  if (orphanCotMembers.length > 0) {
    await Promise.all(
      orphanCotMembers.map(async (turn) => {
        await closePendingTurnOrphanCot(transport, turn, 'done', '服务热更新重载，正在继续执行')
        turn.cotId = undefined
        turn.cotMessageId = undefined
        registry.persistActiveTurn(turn)
      }),
    )
  }

  if (!cotEligible) return undefined
  const cotController = delivery.createTurnCotController({
    bot,
    transport,
    msg: latestItem.msg,
    decision: boundDecision,
    activeTurn: latestItem.activeTurn,
    sessionId,
    session: liveAgent.session,
    ...(adoptedCot ? { existingCot: adoptedCot } : {}),
    canPublish: () => !envelope.isSilenced() && !isBatchCancelled() && !host.isDisposed(),
  })
  latestItem.activeTurn.cotController = cotController
  return cotController
}

async function reattachAndCollectLiveTurn(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
  prepared: PreparedReattachContext,
  callbacks: {
    readonly onRoutePromoted: (nextRouteKey: string) => void
    readonly notifySlotOnce: () => void
  },
): Promise<{ readonly result: ReattachTurnResult; readonly execStartedMs: number }> {
  const { host, registry, delivery } = deps
  const { bot, transport, liveAgent, sessionId, lead, skipFirstIntermediates } = input
  const { boundDecision, batchItems, latestItem, envelope, linkedCancel, traceId, isBatchCancelled } =
    prepared

  const cotController = await adoptOrCloseBatchCot(deps, input, prepared)
  const execStartedMs = Date.now()
  const turnHooks = createTurnExecutionHooks({
    host,
    registry,
    delivery,
    bot,
    transport,
    decision: boundDecision,
    sessionId,
    session: liveAgent.session,
    batchItems,
    latestItem,
    executingTurnCtx: envelope.executingTurnCtx,
    cancelSignal: linkedCancel.signal,
    ...(cotController ? { cotController } : {}),
    traceId,
    silenceLogLabel: 'reattached',
    isSilenced: envelope.isSilenced,
    isBatchCancelled,
    onRoutePromoted: callbacks.onRoutePromoted,
    onTurnBound: callbacks.notifySlotOnce,
  })
  const result = await reattachTurnAndCollectReply(host.ctx, liveAgent, {
    ...turnHooks,
    ...(lead.targetTurn !== undefined ? { targetTurn: lead.targetTurn } : {}),
    ...(lead.userMessageId ? { expectedUserMessageId: lead.userMessageId } : {}),
    expectedFeishuMessageId: lead.messageId,
    skipFirstIntermediates,
    onSilencedByTool: (reason) => {
      if (canSilenceTurnBatch(batchItems.map((bi) => bi.activeTurn))) {
        transitionTurnLifecycle(latestItem.activeTurn, 'silenced', {
          ...(reason?.trim() ? { silenceReason: reason.trim() } : {}),
        })
      }
    },
  })
  return { result, execStartedMs }
}

// A pinned apps always has one recipient. Never replay the pre-reattach
// snapshot after cancellation while waiting for a slot or closing progress.
function settleRecalledApps(registry: TurnStateRegistry, prepared: PreparedReattachContext) {
  const turn = prepared.latestItem.activeTurn
  if (!isPinnedApps(turn.appsDelivery) || !registry.isAppsTurnRecalled(turn)) return false
  registry.settleRecalledTurn(turn, '原消息已撤回，已取消Apps恢复')
  return true
}

async function handleReattachNotFound(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
  prepared: PreparedReattachContext,
  callbacks: {
    readonly onMarkFellBackToReplay: () => void
    readonly releaseActiveResources: () => void
    readonly notifySlotOnce: () => void
  },
): Promise<void> {
  const { host, registry, delivery } = deps
  const { bot, transport, sessionId, lead, members, groupConfig, skipFirstIntermediates, onSlotAcquired } =
    input
  const { batchItems, batchOrigin } = prepared

  if (lead.interruptKind === 'hot_reload') {
    deps.onHotReloadReattachMissed?.(sessionId)
  }
  const canReplay = canAutoResumePendingTurn(lead, Date.now(), { phase: 'startup' })
  await delivery.closeBatchCot(batchItems, canReplay ? 'done' : 'interrupted', {
    notice: canReplay ? '未匹配到运行中会话，已切回恢复流程' : '本轮执行因服务重载中断',
  })

  if (settleRecalledApps(registry, prepared)) return
  callbacks.onMarkFellBackToReplay()
  for (const bi of batchItems) {
    transitionTurnLifecycle(bi.activeTurn, 'suspended_reload', { settle: true })
    registry.activeTurns.delete(bi.activeTurn.id)
  }
  host.onActivityChange?.()
  callbacks.releaseActiveResources()

  if (canReplay) {
    const { cotId: _closedCotId, cotMessageId: _closedCotMsgId, ...replayLeadRaw } = lead
    const replayLead: LarkPendingTurn =
      !replayLeadRaw.originHuman && batchOrigin.originHuman && !batchOrigin.conflict
        ? { ...replayLeadRaw, originHuman: batchOrigin.originHuman }
        : replayLeadRaw
    const replayPeers = members.slice(0, -1).map(({ cotId: _c, cotMessageId: _m, ...rest }) => rest)
    const replaying = deps.onReattachNotFoundReplay({
      bot,
      transport,
      lead: replayLead,
      peerItems: replayPeers,
      groupConfig,
      sessionId,
      ...(onSlotAcquired ? { onTurnSlotAcquired: callbacks.notifySlotOnce } : {}),
    })
    if (replaying) {
      for (const { activeTurn } of batchItems) {
        if (activeTurn.topicExecution) activeTurn.topicExecution.outcome = 'joined'
      }
      return
    }
  }

  settleTopicBatch(batchItems, 'interrupted')
  for (const member of members) {
    host.store.deletePendingTurn(member.id, 'interrupted')
  }
  for (const peer of members.slice(0, -1)) {
    if (
      peer.reactionId &&
      !host.topics?.isManagedStatusReaction(peer.botId, peer.messageId, peer.reactionId)
    ) {
      await transport.removeReaction(peer.messageId, peer.reactionId).catch(() => {})
    }
  }
  await delivery.deliverInterruptedTurnCleanup({
    transport,
    turn: lead,
    intermediateSentCount: skipFirstIntermediates,
    auditSummary: '本轮执行因服务重载中断',
    replyText: '本轮执行因服务重载中断，可重新回复继续。',
  })
  callbacks.notifySlotOnce()
}

async function settleReattachedLiveTurn(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
  prepared: PreparedReattachContext,
  state: {
    readonly trackedRouteKey: string
    readonly result: ReattachTurnResult
    readonly execStartedMs: number
  },
): Promise<{ readonly dispose: boolean; readonly archive: boolean }> {
  const { registry, delivery } = deps
  const { bot, transport, groupConfig, resolvedChatName, sessionId, lead } = input
  const { acquired, batchItems, latestItem, boundDecision, envelope, isBatchCancelled } = prepared
  const { trackedRouteKey, result, execStartedMs } = state

  if (result.silencedByTool && canSilenceTurnBatch(batchItems.map((bi) => bi.activeTurn))) {
    transitionTurnLifecycle(latestItem.activeTurn, 'silenced', {
      ...(result.silenceReason && !latestItem.activeTurn.silenceReason
        ? { silenceReason: result.silenceReason }
        : {}),
    })
  }
  await delivery.closeBatchCot(
    batchItems,
    envelope.resolveCotCloseStatus(isBatchCancelled(), result.replyText),
    isBatchCancelled() ? { notice: '执行已取消' } : {},
  )
  const liveExecCtx = registry.getExecutingTurnContext(sessionId) ?? envelope.executingTurnCtx
  const handoffOriginHuman = extractOriginHumanFromExecutingContext(liveExecCtx)
  return delivery.settleBatchReply({
    bot,
    transport,
    groupConfig,
    ...(resolvedChatName ? { resolvedChatName } : {}),
    acquired,
    batchItems,
    effectiveDecision: { ...boundDecision, routeKey: trackedRouteKey },
    replyText: result.replyText,
    startedMs: lead.startedAtMs,
    queueWaitMs: 0,
    execMs: Math.max(0, Date.now() - execStartedMs),
    reattachedFromHotReload: true,
    ...(handoffOriginHuman ? { originHuman: handoffOriginHuman } : {}),
  })
}

async function cleanupReattachResources(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
  prepared: PreparedReattachContext,
  state: {
    readonly trackedRouteKey: string
    readonly fellBackToReplay: boolean
    readonly shouldDisposeEphemeral: boolean
    readonly shouldArchiveEphemeral: boolean
    readonly releaseTurnSlot?: () => void
    readonly runtimeLease?: ConcurrencyLease
  },
): Promise<void> {
  const { host, registry } = deps
  const { transport, sessionId } = input
  const { batchItems, unregisterExecCtx, linkedCancel, untrackInflight } = prepared
  const {
    trackedRouteKey,
    fellBackToReplay,
    shouldDisposeEphemeral,
    shouldArchiveEphemeral,
    releaseTurnSlot,
    runtimeLease,
  } = state

  runtimeLease?.release()

  if (fellBackToReplay) {
    for (const { activeTurn } of batchItems) await activeTurn.topicExecution?.finish()
    untrackInflight()
    return
  }

  unregisterExecCtx()
  linkedCancel.dispose()
  for (const bi of batchItems) {
    if (bi.activeTurn.reactionRemoved || !bi.activeTurn.reactionId) continue
    bi.activeTurn.reactionRemoved = true
    if (host.topics?.isManagedStatusReaction(bi.activeTurn.botId, bi.msg.messageId, bi.activeTurn.reactionId)) {
      continue
    }
    await transport.removeReaction(bi.msg.messageId, bi.activeTurn.reactionId).catch(() => {})
  }
  for (const { activeTurn } of batchItems) await activeTurn.topicExecution?.finish()
  const otherTurnsInFlight = host.sessions.markTurnFinished(sessionId)
  if (
    !otherTurnsInFlight &&
    !registry.hasUnsettledTurnForSession(sessionId) &&
    shouldDisposeEphemeral
  ) {
    await host.sessions
      .disposeEphemeral(sessionId, trackedRouteKey, { archive: shouldArchiveEphemeral })
      .catch(() => {})
  }
  releaseTurnSlot?.()
  untrackInflight()
}

export async function runLiveTurnReattach(
  deps: LiveReattachDeps,
  input: RunLiveTurnReattachInput,
): Promise<void> {
  const { host, registry, delivery } = deps
  const { bot, transport, sessionId, lead, resolvedChatName, onSlotAcquired } = input
  const prepared = prepareReattachContext(deps, input)

  let releaseTurnSlot: (() => void) | undefined
  let runtimeLease: ConcurrencyLease | undefined
  let shouldDisposeEphemeral = false
  let shouldArchiveEphemeral = false
  let trackedRouteKey = lead.routeKey
  let fellBackToReplay = false
  let slotNotified = false
  const notifySlotOnce = () => {
    if (slotNotified) return
    slotNotified = true
    onSlotAcquired?.()
  }

  try {
    releaseTurnSlot = await host.sessions.acquireTurnSlot(
      sessionId,
      isPinnedApps(lead.inboundMsg?.appsDelivery)
        ? AbortSignal.any([host.shutdownSignal, prepared.linkedCancel.signal])
        : host.shutdownSignal,
      () => host.isDisposed(),
    )
    if (settleRecalledApps(registry, prepared)) return
    if (!releaseTurnSlot) {
      prepared.batchItems.forEach((bi) => {
        registry.suspendSingleTurnForRestart(bi.activeTurn, Date.now(), { preserveLiveAgents: true })
      })
      return
    }
    const runtimeKey =
      typeof host.runtimes?.resolveConcurrencyKey === 'function'
        ? host.runtimes.resolveConcurrencyKey(
            prepared.boundDecision.agentPreset,
            prepared.boundDecision.runtimeProfileId,
          )
        : buildRuntimeConcurrencyKey(
            prepared.boundDecision.agentPreset,
            prepared.boundDecision.runtimeProfileId,
          )
    runtimeLease = host.runtimeLimiter?.adoptActiveLease(runtimeKey)
    host.store.recordEvent({
      botId: bot.id,
      chatId: lead.chatId,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      routeKey: trackedRouteKey,
      sessionId,
      traceId: prepared.traceId,
      kind: 'lifecycle',
      summary: '热更新重载完成，已无损续接后台运行中的会话',
    })

    const { result, execStartedMs } = await reattachAndCollectLiveTurn(deps, input, prepared, {
      onRoutePromoted: (nextRouteKey) => {
        trackedRouteKey = nextRouteKey
      },
      notifySlotOnce,
    })

    if (result.outcome === 'not_found') {
      await handleReattachNotFound(deps, input, prepared, {
        onMarkFellBackToReplay: () => {
          fellBackToReplay = true
        },
        releaseActiveResources: () => {
          prepared.unregisterExecCtx()
          prepared.linkedCancel.dispose()
          runtimeLease?.release()
          runtimeLease = undefined
          host.sessions.markTurnFinished(sessionId)
          releaseTurnSlot?.()
          releaseTurnSlot = undefined
        },
        notifySlotOnce,
      })
      return
    }

    notifySlotOnce()
    const settlement = await settleReattachedLiveTurn(deps, input, prepared, {
      trackedRouteKey,
      result,
      execStartedMs,
    })
    shouldDisposeEphemeral = settlement.dispose
    shouldArchiveEphemeral = settlement.archive
  } catch (err) {
    const failure = await delivery.handleBatchFailure({
      bot,
      transport,
      msg: prepared.leadMsg,
      decision: prepared.boundDecision,
      ...(resolvedChatName ? { resolvedChatName } : {}),
      activeTurn: prepared.latestItem.activeTurn,
      batchItems: prepared.batchItems,
      acquiredRef: prepared.acquired,
      trackedSessionId: sessionId,
      err,
    })
    shouldDisposeEphemeral = failure.dispose
    shouldArchiveEphemeral = failure.archive
  } finally {
    await cleanupReattachResources(deps, input, prepared, {
      trackedRouteKey,
      fellBackToReplay,
      shouldDisposeEphemeral,
      shouldArchiveEphemeral,
      ...(releaseTurnSlot ? { releaseTurnSlot } : {}),
      ...(runtimeLease ? { runtimeLease } : {}),
    })
  }
}

function resolveRecoveredTurnPlan(input: {
  readonly bot: LarkBotConfig | undefined
  readonly turn: LarkPendingTurn
  readonly peerTurns: readonly LarkPendingTurn[]
  readonly groupConfig: LarkGroupConfig | undefined
  readonly replyText: string
  readonly missedIntermediates: readonly string[]
  readonly silencedByTool: boolean
}): RecoveredTurnPlan {
  const { bot, turn, peerTurns, groupConfig, replyText, missedIntermediates, silencedByTool } = input
  const effectiveGroupConfig = turn.inboundMsg?.chatType === 'group' ? groupConfig : undefined
  const cleanMissedReplies = bot
    ? missedIntermediates
        .map((part) => normalizeReplyText(part, { allowSilentSentinel: true }))
        .filter((part) => part.length > 0)
    : []
  const priorMidTurnCount =
    (turn.intermediateSentCount ?? 0) +
    peerTurns.reduce((sum, peer) => sum + (peer.intermediateSentCount ?? 0), 0)
  const appsMode = turn.inboundMsg?.appsDelivery?.mode
  const allowSilentTurn = !isExplicitApps(appsMode) && canSilenceTurnBatch([turn, ...peerTurns])
  const effectiveSilencedByTool = silencedByTool && allowSilentTurn
  const effectiveCleanMissedReplies = effectiveSilencedByTool ? [] : cleanMissedReplies
  const interceptedSilentSentinel =
    !effectiveSilencedByTool &&
    !allowSilentTurn &&
    effectiveCleanMissedReplies.length === 0 &&
    priorMidTurnCount === 0 &&
    isSilentReplySentinel(replyText)
  const normalized = effectiveSilencedByTool
    ? ''
    : normalizeReplyText(replyText, { allowSilentSentinel: true })
  const isSilent =
    (effectiveSilencedByTool && priorMidTurnCount === 0) ||
    (allowSilentTurn && !normalized && effectiveCleanMissedReplies.length === 0 && priorMidTurnCount === 0)
  const sendIntermediateEnabled = Boolean(
    bot &&
      (effectiveGroupConfig?.intermediateMessages === 'on'
        ? true
        : effectiveGroupConfig?.intermediateMessages === 'off'
          ? false
          : bot.sendIntermediateMessages),
  )

  return {
    effectiveCleanMissedReplies,
    priorMidTurnCount,
    effectiveSilencedByTool,
    interceptedSilentSentinel,
    normalized,
    isSilent,
    sendIntermediateEnabled,
    useCard: bot ? resolveEffectiveUseCard(bot, effectiveGroupConfig) : false,
    cardBot: bot ? resolveEffectiveCardBot(bot, effectiveGroupConfig) : undefined,
  }
}

function buildRecoveredReplyPayload(input: {
  readonly host: InboundPipelineHost
  readonly bot: LarkBotConfig | undefined
  readonly cardBot: LarkBotConfig | undefined
  readonly useCard: boolean
  readonly sessionId?: string
  readonly topicTitle?: string
  readonly markdown: string
  readonly isFinalMessage: boolean
}): { readonly card?: Record<string, unknown>; readonly text?: string; readonly post?: Record<string, unknown> } {
  const { host, bot, cardBot, useCard, sessionId, topicTitle, markdown, isFinalMessage } = input
  const sessionUrl = isFinalMessage && sessionId ? host.sessionWebUrl(sessionId) : undefined
  if (useCard && bot && cardBot && sessionId) {
    return {
      card: buildReplyCard({
        markdown,
        bot: isFinalMessage
          ? cardBot
          : {
              ...cardBot,
              dshSessionLinkInCard: false,
              replyFooterEnabled: false,
              replyFooterTopicTitle: false,
            },
        ...(isFinalMessage && topicTitle ? { topicTitle } : {}),
        ...(sessionUrl ? { sessionUrl } : {}),
      }),
    }
  }
  const post =
    !useCard && isFinalMessage && bot && cardBot && sessionId
      ? buildReplyPost({
          markdown,
          bot: cardBot,
          ...(topicTitle ? { topicTitle } : {}),
          ...(sessionUrl ? { sessionUrl } : {}),
        })
      : undefined
  return { text: markdown, ...(post ? { post } : {}) }
}

// A shared session turn alone does not prove that two messages share a reply destination.
export function sameRecoveredReplyScope(lead: LarkPendingTurn, member: LarkPendingTurn): boolean {
  if (lead === member) return true
  if (
    lead.botId !== member.botId || lead.chatId !== member.chatId ||
    lead.sessionId !== member.sessionId || lead.replyMode !== member.replyMode
  ) return false
  const a = lead.inboundMsg
  const b = member.inboundMsg
  if (a?.threadId && b?.threadId) {
    return a.threadId === b.threadId && (!a.rootId || !b.rootId || a.rootId === b.rootId)
  }
  if (a?.threadId || b?.threadId || lead.replyMode === 'new-topic') {
    const anchor = (turn: LarkPendingTurn) => resolveCanonicalTopicAnchor({
      ...turn.inboundMsg, messageId: turn.messageId, replyMode: turn.replyMode, routeKey: turn.routeKey,
    })?.topicAnchor
    const root = anchor(lead)
    return Boolean(root && root === anchor(member))
  }
  return lead.routeKey === member.routeKey && a?.rootId === b?.rootId
}

interface RecoveredReplyTargets {
  readonly protectedReply: boolean
  readonly signal: AbortSignal
  readonly survivors: () => readonly LarkPendingTurn[]
  readonly reject: (turn: LarkPendingTurn) => void
  readonly dispose: () => void
}

export function createRecoveredReplyTargets(
  lead: LarkPendingTurn,
  entries: readonly { member: LarkPendingTurn; signal?: AbortSignal }[],
  isDisposed: () => boolean,
  appsDetected = false,
): RecoveredReplyTargets {
  // Keep the same backoff and retry budget while any eligible destination remains.
  const batch = new AbortController()
  const remaining = new Map<string, LarkPendingTurn>()
  const exclude = (turn: LarkPendingTurn) => {
    remaining.delete(turn.messageId)
    if (!remaining.size) batch.abort()
  }
  const pinned = entries.filter(({ member }) => isPinnedApps(member.inboundMsg?.appsDelivery))
  const textOnly = entries.some(({ member }) => member.inboundMsg?.appsDelivery?.mode === 'batch-text')
  const apps = lead.inboundMsg?.appsDelivery || appsDetected || textOnly ? lead : pinned[0]?.member
  const conflict = pinned.length > 1 || (textOnly && pinned.length > 0)
  for (const { member, signal } of entries) {
    if (conflict || (apps && member.id !== apps.id)) continue
    if (signal?.aborted || !sameRecoveredReplyScope(lead, member)) continue
    remaining.set(member.messageId, member)
    signal?.addEventListener('abort', () => exclude(member), { once: true, signal: batch.signal })
  }
  return {
    // A sibling may be the only row persisted before shutdown. Keep its restriction after filtering.
    protectedReply: !!apps,
    signal: batch.signal,
    survivors: () => isDisposed() ? [] : [...remaining.values()],
    reject: exclude,
    dispose: () => batch.abort(),
  }
}

interface RecoveredReplyInput {
  readonly host: InboundPipelineHost
  readonly bot: LarkBotConfig | undefined
  readonly transport: LarkBotTransport
  readonly targets: RecoveredReplyTargets
  readonly plan: RecoveredTurnPlan
  readonly topicTitle?: string
}

function recoveredDeliveryEvent(turn: LarkPendingTurn) {
  return {
    botId: turn.botId,
    chatId: turn.chatId,
    ...(turn.chatName ? { chatName: turn.chatName } : {}),
    routeKey: turn.routeKey,
    ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    ...(turn.traceId ? { traceId: turn.traceId } : {}),
    durationMs: Date.now() - turn.startedAtMs,
  }
}

async function sendRecoveredPart(input: RecoveredReplyInput, markdown: string, isFinalMessage: boolean) {
  const { host, bot, transport, targets, plan, topicTitle } = input
  while (true) {
    const initial = targets.survivors().at(-1)
    if (!initial) return undefined
    let turn = initial
    const payload = buildRecoveredReplyPayload({
      host, bot, cardBot: plan.cardBot, useCard: plan.useCard, markdown, isFinalMessage,
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      ...(topicTitle ? { topicTitle } : {}),
    })
    try {
      const receipt = await transport.sendReply({
        chatId: turn.chatId, replyToMessageId: turn.messageId, replyMode: turn.replyMode, ...payload,
        signal: targets.signal,
        resolveRetryTarget: () => {
          const current = targets.survivors().at(-1)
          if (!current) return undefined
          turn = current
          return turn.messageId
        },
      })
      if (turn.inboundMsg && !confirmedReplyId(turn.inboundMsg, receipt)) {
        return { error: new FinalReplyError('unknown') }
      }
      return { receipt }
    } catch (error) {
      if (!targets.survivors().length) return undefined
      // Only a definitive rejection permits retrying this part. A recall event may already
      // have advanced the batch while the SDK was waiting for this exact target's receipt.
      if (!isLarkMessageRecalledError(error) || turn.replyMode === 'chat') {
        const level = isFinalMessage ? 'error' : 'warn'
        host.ctx.logger[level](
          `[workmate][bot=${turn.botId}][msg=${turn.messageId}] recovered reply delivery failed: ${error instanceof Error ? error.message : String(error)}`,
        )
        return { error }
      }
      targets.reject(turn)
      host.store.recordEvent({
        ...recoveredDeliveryEvent(turn), kind: 'lifecycle',
        summary: '目标消息已撤回（230006），已取消补发投递',
      })
    }
  }
}

// A completed turn can be recovered from public text alone. Never mint a new
// capability from that text or redirect the answer to a surviving batch peer.
async function recoverAppsReply(turn: LarkPendingTurn, input: RecoveredReplyInput,
  hydrator: InboundPayloadHydrator): Promise<RecoveredTurnDeliveryResult | undefined> {
  const { host, plan, targets, topicTitle, transport, bot } = input
  const msg = turn.inboundMsg
  if (!msg || !bot || !plan.cardBot || !turn.sessionId || !sameAppsRecipient(turn, bot, msg, turn.replyMode)) return
  const original = msg.appsDelivery
  const text = [...plan.effectiveCleanMissedReplies, plan.normalized].filter(Boolean).join('\n\n') ||
    '没有收到完整回答，请用 /apps 重试。'
  const cancelled = () => targets.survivors().at(-1)?.id !== turn.id ||
    !sameAppsRecipient(turn, host.store.getBot(turn.botId), msg, turn.replyMode) ||
    !!host.store.outboundCardRepo?.isRecalled(turn.messageId, {
      chatId: turn.chatId, botId: msg.chatType === 'p2p' ? turn.botId : undefined,
    })
  if (cancelled()) return
  const modelLabel = plan.cardBot.replyFooterEnabled && plan.cardBot.replyFooterModel && original
    ? await formatReplyModelLabel(host, original) : undefined
  try {
    const result = await finishApps({
      msg, turnId: turn.id, session: turn.sessionId, transport, service: host.appsAnswers, replyMode: turn.replyMode,
      useCard: plan.useCard, footer: { bot: plan.cardBot, topicTitle, modelLabel }, text,
      empty: original?.mode === 'empty', recoveredText: true, cancelled,
      signal: AbortSignal.any([targets.signal, host.shutdownSignal]),
      record: id => hydrator.recordSentLarkMessage(turn.sessionId, undefined, id),
      warn: message => host.ctx.logger.warn(message),
    }, msg)
    return { text: result.text, sentMissedIntermediates: 0, finalSent: true, sentReply: result.sent, sendError: undefined }
  } catch (sendError) {
    return { text, sentMissedIntermediates: 0, finalSent: false, sentReply: undefined, sendError }
  }
}

async function deliverRecoveredTurnReplies(input: RecoveredReplyInput): Promise<RecoveredTurnDeliveryResult> {
  const { bot, plan } = input
  const parts = plan.effectiveCleanMissedReplies
  let sentMissedIntermediates = 0
  let sentReply: SendLarkReplyResult | undefined
  let sendError: unknown
  let finalSent = false

  if (bot && plan.cardBot) {
    for (const [index, part] of parts.entries()) {
      const result = await sendRecoveredPart(input, part, !plan.normalized && index === parts.length - 1)
      if (!result) break
      if ('error' in result) {
        sendError ??= result.error
        continue
      }
      sentReply = result.receipt
      sentMissedIntermediates += 1
    }
  }

  const text = plan.effectiveSilencedByTool
    ? ''
    : plan.normalized ||
      (sentMissedIntermediates > 0 || plan.priorMidTurnCount > 0
        ? ''
        : plan.interceptedSilentSentinel
          ? UNEXPECTED_SILENT_SENTINEL_FALLBACK
          : '（已完成，无文本输出）')

  if (text) {
    const result = await sendRecoveredPart(input, text, true)
    if (result && 'receipt' in result) {
      sentReply = result.receipt
      finalSent = true
    } else {
      sendError = result?.error ?? sendError
    }
  }
  return { text, sentMissedIntermediates, finalSent, sentReply, sendError }
}

function recordRecoveredSilentCompletion(input: {
  readonly host: InboundPipelineHost
  readonly turn: LarkPendingTurn
  readonly plan: RecoveredTurnPlan
  readonly recoveredSender: RecoveredSenderMeta
  readonly silenceReason?: string
  readonly fromHotReload: boolean
}): void {
  const { host, turn, plan, recoveredSender, silenceReason, fromHotReload } = input
  host.store.recordMetric({
    botId: turn.botId,
    chatId: turn.chatId,
    ...(turn.inboundMsg?.chatType ? { chatType: turn.inboundMsg.chatType } : {}),
    ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    trigger: turn.trigger,
    silenceSource: plan.effectiveSilencedByTool ? 'control' : 'sentinel',
    ...recoveredSender,
    kind: 'silent_skip',
  })
  host.store.recordEvent({
    botId: turn.botId,
    chatId: turn.chatId,
    ...(turn.chatName ? { chatName: turn.chatName } : {}),
    routeKey: turn.routeKey,
    ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    ...(turn.traceId ? { traceId: turn.traceId } : {}),
    kind: 'silent_skip',
    summary:
      plan.effectiveSilencedByTool && silenceReason
        ? fromHotReload
          ? `热更新期间后台会话已静默完成（${silenceReason}）`
          : `服务重启后检测到原回合已静默完成（${silenceReason}）`
        : fromHotReload
          ? '热更新期间后台会话已静默完成'
          : '服务重启后检测到原回合已静默完成',
  })
}

function recordRecoveredDeliveryOutcome(input: {
  readonly host: InboundPipelineHost
  readonly turn: LarkPendingTurn
  readonly plan: RecoveredTurnPlan
  readonly delivered: RecoveredTurnDeliveryResult
  readonly recoveredSender: RecoveredSenderMeta
  readonly fromHotReload: boolean
}): boolean {
  const { host, turn, plan, delivered, recoveredSender, fromHotReload } = input
  const baseEvent = recoveredDeliveryEvent(turn)
  const { durationMs } = baseEvent
  if (
    delivered.sendError &&
    !delivered.finalSent &&
    (delivered.text || (delivered.sentMissedIntermediates === 0 && plan.priorMidTurnCount === 0))
  ) {
    const errMsg =
      delivered.sendError instanceof Error ? delivered.sendError.message : String(delivered.sendError)
    const deliveryErrorSummary = `已补发回复投递失败：${errMsg}`
    host.store.recordMetric({
      botId: turn.botId,
      chatId: turn.chatId,
      ...(turn.inboundMsg?.chatType ? { chatType: turn.inboundMsg.chatType } : {}),
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      trigger: turn.trigger,
      ...recoveredSender,
      ...(turn.chatName ? { chatName: turn.chatName } : {}),
      errorCode: inferErrorCodeFromSummary(deliveryErrorSummary),
      errorSummary: deliveryErrorSummary,
      kind: 'error',
      latencyMs: durationMs,
    })
    host.store.recordEvent({
      ...baseEvent,
      kind: 'error',
      summary: deliveryErrorSummary,
    })
    return false
  }

  if (turn.sessionId) host.store.markBindingReplied(turn.routeKey, Date.now(), {
    sessionId: turn.sessionId, botId: turn.botId, chatId: turn.chatId,
    confirmed: !!turn.inboundMsg && !!confirmedReplyId(turn.inboundMsg, delivered.sentReply),
    threadId: delivered.sentReply?.threadId ?? turn.inboundMsg?.threadId,
  })
  host.store.recordMetric({
    botId: turn.botId,
    chatId: turn.chatId,
    ...(turn.inboundMsg?.chatType ? { chatType: turn.inboundMsg.chatType } : {}),
    ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    trigger: turn.trigger,
    ...recoveredSender,
    ...(turn.chatName ? { chatName: turn.chatName } : {}),
    kind: 'replied',
    latencyMs: durationMs,
  })
  const prefix = fromHotReload
    ? '热更新期间后台会话已完成，已无损续传补发'
    : '服务重启后检测到原回合已完成，已补发回复'
  const midTurnLabel = plan.sendIntermediateEnabled ? '过程消息' : '阶段回复'
  host.store.recordEvent({
    ...baseEvent,
    kind: 'reply',
    summary:
      delivered.sentMissedIntermediates > 0
        ? `${prefix}（${delivered.sentMissedIntermediates} 条${midTurnLabel}${delivered.text ? ` + 最终回复 ${delivered.text.length} 字` : ''}）`
        : plan.interceptedSilentSentinel
          ? `${prefix}，已拦截非静默轮次的 <no_reply/> 并回退兜底回复（${delivered.text.length} 字）`
          : delivered.text
            ? `${prefix}（${delivered.text.length} 字）`
            : `${prefix}（阶段回复已发送）`,
  })
  return true
}

async function dispatchRecoveredStagedHandoff(input: {
  readonly host: InboundPipelineHost
  readonly bot: LarkBotConfig | undefined
  readonly transport: LarkBotTransport
  readonly turn: LarkPendingTurn
  readonly peerTurns: readonly LarkPendingTurn[]
  readonly text: string
  readonly sentReply: SendLarkReplyResult | undefined
}): Promise<'handoff' | 'failed' | 'unconfirmed' | undefined> {
  const { host, bot, transport, turn, peerTurns, text, sentReply } = input
  let stagedHandoff = turn.pendingHandoff
  let stagedHopIndex = turn.peerCollabHopIndex ?? 0
  for (const candidate of [...peerTurns, turn]) {
    if (candidate.pendingHandoff) {
      stagedHandoff = candidate.pendingHandoff
      stagedHopIndex = candidate.peerCollabHopIndex ?? stagedHopIndex
    }
  }
  if (!stagedHandoff) return undefined
  if (!bot || !turn.inboundMsg || !turn.sessionId || !host.peerCollab) return 'failed'

  const recoveredBatchOrigin = resolvePersistedBatchOrigin(host, bot.id, [...peerTurns, turn])
  const handoffOriginHuman = recoveredBatchOrigin.conflict ? undefined : recoveredBatchOrigin.originHuman
  try {
    await host.peerCollab.dispatchStagedHandoff({
      bot,
      transport,
      msg: turn.inboundMsg,
      sourceIds: [...peerTurns, turn].map(member => member.messageId),
      decision: { replyMode: turn.replyMode },
      pending: stagedHandoff,
      traceId: turn.traceId || createTraceId(),
      sessionId: turn.sessionId,
      deliveredRouteKey: turn.routeKey,
      ...(sentReply ? { sentReply } : {}),
      replyText: text,
      hopIndex: stagedHopIndex,
      ...(handoffOriginHuman ? { originHuman: handoffOriginHuman } : {}),
    })
    return 'handoff'
  } catch (err) {
    host.ctx.logger.warn(
      `[workmate][bot=${bot.id}][msg=${turn.messageId}] recovered completed turn staged handoff dispatch error: ${err instanceof Error ? err.message : String(err)}`,
    )
    return handoffFailure(err)
  }
}

async function recordRecoveredTopicDelivery(input: {
  readonly execution?: TopicExecution
  readonly host: InboundPipelineHost
  readonly bot: LarkBotConfig | undefined
  readonly turn: LarkPendingTurn
  readonly effectiveGroupConfig: LarkGroupConfig | undefined
  readonly sentReply: SendLarkReplyResult | undefined
}): Promise<void> {
  const { host, bot, turn, effectiveGroupConfig, sentReply } = input
  if (!bot || !turn.inboundMsg) return
  const receivedEmoji = resolveEffectiveReactionEmoji(bot, effectiveGroupConfig)
  const adoptedReaction =
    turn.reactionId && receivedEmoji
      ? {
          botId: bot.id,
          messageId: turn.messageId,
          reactionId: turn.reactionId,
          emojiType: receivedEmoji,
        }
      : undefined
  await host.topics
    ?.recordReplyDelivery({
      execution: input.execution,
      bot,
      msg: turn.inboundMsg,
      replyMode: turn.replyMode,
      routeKey: turn.routeKey,
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      ...(sentReply ? { sent: sentReply } : {}),
      ...(turn.senderName ? { senderName: turn.senderName } : {}),
      ...(turn.originHuman?.openId ? { originHumanOpenId: turn.originHuman.openId } : {}),
      ...(turn.originHuman?.name ? { originHumanName: turn.originHuman.name } : {}),
      ...(adoptedReaction ? { adoptedReaction } : {}),
    })
    .catch((err) => {
      // Non-fatal topic ledger sync error on recovered reply delivery.
      host.ctx.logger.warn(
        `[workmate][topics] recovered recordReplyDelivery failed: ${err instanceof Error ? err.message : String(err)}`,
      )
    })
}

async function cleanupRecoveredReactions(
  host: InboundPipelineHost, input: DeliverRecoveredCompletedTurnInput,
): Promise<void> {
  for (const item of [input.turn, ...(input.peerTurns ?? [])]) {
    if (!item.reactionId || host.topics?.isManagedStatusReaction(
      item.botId, item.messageId, item.reactionId,
    )) continue
    await input.transport.removeReaction(item.messageId, item.reactionId)
  }
}

export async function deliverRecoveredCompletedTurn(
  host: InboundPipelineHost,
  hydrator: InboundPayloadHydrator,
  input: DeliverRecoveredCompletedTurnInput,
): Promise<void> {
  const targets = input.targets ?? createRecoveredReplyTargets(
    input.turn, [...(input.peerTurns ?? []), input.turn].map(member => ({ member })), () => host.isDisposed(),
    input.appsDetected,
  )
  const { survivors } = targets
  const members = survivors()
  const turn = members.at(-1)
  const execution = turn?.inboundMsg && host.topics?.beginExecution({
    msg: turn.inboundMsg, startedAtMs: turn.startedAtMs, sessionId: turn.sessionId,
    recovery: true, routeKey: turn.routeKey, replyMode: turn.replyMode, admissions: input.admissions,
    recoverySources: () => survivors().flatMap(member => member.inboundMsg ? [member.inboundMsg] : []),
  })
  try {
    if (!turn) return
    const outcome = await settleRecoveredTurn(host, hydrator, {
      ...input, turn, peerTurns: members.slice(0, -1), targets,
    }, execution)
    if (execution) execution.outcome = outcome === 'handoff' ? outcome : persistedHandoff(survivors()) ?? outcome
  } catch (error) {
    if (execution) execution.outcome = persistedHandoff(survivors()) ?? 'failed'
    throw error
  } finally {
    try {
      await cleanupRecoveredReactions(host, input)
    } finally {
      if (execution && !survivors().length) execution.outcome = 'interrupted'
      await execution?.finish()
    }
  }
}

async function settleRecoveredTurn(
  host: InboundPipelineHost,
  hydrator: InboundPayloadHydrator,
  input: DeliverRecoveredCompletedTurnInput & { targets: RecoveredReplyTargets },
  execution: TopicExecution | undefined,
): Promise<ExecutionOutcome> {
  const {
    bot, transport, turn, peerTurns = [], groupConfig, replyText, missedIntermediates = [],
    silencedByTool, silenceReason, fromHotReload = false, targets,
  } = input
  const plan = resolveRecoveredTurnPlan({
    bot,
    turn,
    peerTurns,
    groupConfig,
    replyText,
    missedIntermediates,
    silencedByTool,
  })
  const senderFor = (member: LarkPendingTurn) => hydrator.resolveTelemetrySender(
    member.botId, transport, member.inboundMsg, member.senderName,
  )
  if (plan.isSilent) {
    recordRecoveredSilentCompletion({
      host,
      turn,
      plan,
      recoveredSender: senderFor(turn),
      ...(silenceReason ? { silenceReason } : {}),
      fromHotReload,
    })
    return 'silent'
  }

  const effectiveGroupConfig = turn.inboundMsg?.chatType === 'group' ? groupConfig : undefined
  const topicTitle =
    plan.cardBot?.replyFooterTopicTitle !== false && turn.inboundMsg
      ? host.topics?.resolveFooterTopicTitle({
          chatId: turn.chatId,
          chatType: turn.inboundMsg.chatType,
          replyMode: turn.replyMode,
          routeKey: turn.routeKey,
          ...(turn.inboundMsg.rootId ? { rootId: turn.inboundMsg.rootId } : {}),
          ...(turn.inboundMsg.threadId ? { threadId: turn.inboundMsg.threadId } : {}),
          messageId: turn.inboundMsg.messageId,
          ...(turn.inboundMsg.replyAnchorMessageId
            ? { replyAnchorMessageId: turn.inboundMsg.replyAnchorMessageId }
            : {}),
          ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
          rawText: turn.inboundMsg.text,
          localBusSynthetic: turn.inboundMsg.localBusSynthetic,
          hasImages: turn.inboundMsg.imageKeys.length > 0,
        })
      : undefined

  const reply = { host, bot, transport, plan, targets, topicTitle }
  const delivered = targets.protectedReply || input.appsDetected
    ? await recoverAppsReply(turn, reply, hydrator)
    : await deliverRecoveredTurnReplies(reply)
  if (!delivered) return 'interrupted'
  // A late success from the platform must not revive a stopped or recalled turn.
  const recipient = targets.survivors().at(-1)
  if (!recipient) return 'interrupted'
  const settled = recordRecoveredDeliveryOutcome({
    host, turn: recipient, plan, delivered, recoveredSender: senderFor(recipient), fromHotReload,
  })
  if (!settled) return isLarkApiRejection(delivered.sendError) ? 'failed' : 'unconfirmed'

  await recordRecoveredTopicDelivery({
    execution, host, bot, turn: recipient, effectiveGroupConfig, sentReply: delivered.sentReply,
  })
  const remaining = targets.survivors()
  const lead = remaining.at(-1)
  if (!lead) return 'interrupted'
  const handoff = await dispatchRecoveredStagedHandoff({
    host, bot, transport, turn: lead, peerTurns: remaining.slice(0, -1),
    text: delivered.text, sentReply: delivered.sentReply,
  })
  if (handoff) return handoff
  if (delivered.sendError) return 'unconfirmed'
  if (!plan.normalized || !delivered.finalSent) return 'silent'
  return lead.inboundMsg && confirmedReplyId(lead.inboundMsg, delivered.sentReply) ? 'delivered' : 'unconfirmed'
}
