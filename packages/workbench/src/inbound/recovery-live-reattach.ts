import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  buildReplyCard,
  buildReplyPost,
  isLarkMessageRecalledError,
  isSilentReplySentinel,
  normalizeReplyText,
  resolveEffectiveCardBot,
  resolveEffectiveUseCard,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type SendLarkReplyResult,
} from '@workmate/channel-lark'
import { InboundMediaCache } from '../media-intake.js'
import type { PeerCollabOriginHuman } from '../peer/types.js'
import type { AcquiredAgent, AgentDecision } from '../session-coordinator.js'
import { canAutoResumePendingTurn } from '../turn-recovery.js'
import { reattachTurnAndCollectReply } from '../turn-runner.js'
import type { LarkPendingTurn } from '../types.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import { resolveBatchOriginHuman } from './origin-human.js'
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

export async function runLiveTurnReattach(
  deps: LiveReattachDeps,
  input: {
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
  },
): Promise<void> {
  const { host, registry, delivery } = deps
  const {
    bot,
    transport,
    liveAgent,
    sessionId,
    lead,
    members,
    decision,
    groupConfig,
    resolvedChatName,
    skipFirstIntermediates,
    recoveredOriginHuman,
    originHumanAmbiguous: precomputedOriginAmbiguous,
    onSlotAcquired,
  } = input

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

  const batchOrigin =
    precomputedOriginAmbiguous !== undefined || recoveredOriginHuman !== undefined
      ? {
          originHuman: precomputedOriginAmbiguous ? undefined : recoveredOriginHuman,
          conflict: Boolean(precomputedOriginAmbiguous),
        }
      : resolveBatchOriginHuman(
          members.map((member) => member.originHuman),
          (origin) =>
            host.identity?.resolveCanonicalMemberId({
              botId: bot.id,
              ...(origin.openId ? { openId: origin.openId } : {}),
              ...(origin.unionId ? { unionId: origin.unionId } : {}),
            }).unionId,
        )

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
  const { executingTurnCtx } = envelope

  // Synchronously reserve the session slot, active CLI context, and recall/disable tracking BEFORE any `await`.
  host.sessions.markTurnRegistered(sessionId)
  const unregisterExecCtx = registry.registerExecutingTurnContext(sessionId, executingTurnCtx)
  const untrackCallbacks = batchItems.map((bi) =>
    registry.trackInflightController(
      bot.id,
      bi.msg.chatId,
      bi.msg.chatType,
      bi.msg.messageId,
      bi.cancelController,
      {
        routeKey: bi.activeTurn.routeKey,
        ...(bi.msg.threadId ? { threadId: bi.msg.threadId } : {}),
        ...(bi.msg.rootId ? { rootId: bi.msg.rootId } : {}),
        ...(bi.msg.senderOpenId ? { senderOpenId: bi.msg.senderOpenId } : {}),
      },
    ),
  )
  const untrackInflight = () => {
    for (const fn of untrackCallbacks) fn()
  }

  let releaseTurnSlot: (() => void) | undefined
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
      host.shutdownSignal,
      () => host.isDisposed(),
    )
    if (!releaseTurnSlot) {
      for (const bi of batchItems) {
        registry.suspendSingleTurnForRestart(bi.activeTurn, Date.now(), {
          preserveLiveAgents: true,
        })
      }
      return
    }

    host.store.recordEvent({
      botId: bot.id,
      chatId: lead.chatId,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      routeKey: trackedRouteKey,
      sessionId,
      traceId,
      kind: 'lifecycle',
      summary: '热更新重载完成，已无损续接后台运行中的会话',
    })

    const isSilenced = envelope.isSilenced
    const isBatchCancelled = () =>
      linkedCancel.signal.aborted ||
      Boolean(registry.getBatchDisabledScope(bot.id, batchItems)) ||
      registry.isBatchUserCancelled(batchItems) ||
      batchItems.every((i) => registry.isTurnRecalled(bot.id, i))

    // Adopt the existing open CoT bubble across a lossless hot-reload swap so Feishu
    // keeps streaming inside the same bubble instead of marking it `Task failed`.
    const cotEligible = isEligibleForNativeCot(boundDecision)
    let adoptedCot: { readonly cotId: string; readonly messageId: string } | undefined
    let adoptedOwner: QueuedWorkerTurnItem | undefined
    if (cotEligible) {
      for (let i = batchItems.length - 1; i >= 0; i -= 1) {
        const candidate = batchItems[i]!
        if (candidate.activeTurn.cotId && candidate.activeTurn.cotMessageId) {
          adoptedCot = {
            cotId: candidate.activeTurn.cotId,
            messageId: candidate.activeTurn.cotMessageId,
          }
          adoptedOwner = candidate
          break
        }
      }
      if (adoptedCot) {
        latestItem.activeTurn.cotId = adoptedCot.cotId
        latestItem.activeTurn.cotMessageId = adoptedCot.messageId
        if (adoptedOwner && adoptedOwner !== latestItem) {
          adoptedOwner.activeTurn.cotId = undefined
          adoptedOwner.activeTurn.cotMessageId = undefined
          registry.persistActiveTurn(adoptedOwner.activeTurn)
          registry.persistActiveTurn(latestItem.activeTurn)
        }
      }
    }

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

    const cotController = cotEligible
      ? delivery.createTurnCotController({
          bot,
          transport,
          msg: latestItem.msg,
          decision: boundDecision,
          activeTurn: latestItem.activeTurn,
          sessionId,
          session: liveAgent.session,
          ...(adoptedCot ? { existingCot: adoptedCot } : {}),
          canPublish: () =>
            !isSilenced() &&
            !isBatchCancelled() &&
            !host.isDisposed(),
        })
      : undefined
    if (cotController) {
      latestItem.activeTurn.cotController = cotController
    }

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
      executingTurnCtx,
      cancelSignal: linkedCancel.signal,
      ...(cotController ? { cotController } : {}),
      traceId,
      silenceLogLabel: 'reattached',
      isSilenced,
      isBatchCancelled,
      onRoutePromoted: (nextRouteKey) => {
        trackedRouteKey = nextRouteKey
      },
      onTurnBound: () => notifySlotOnce(),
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

    if (result.outcome === 'not_found') {
      if (lead.interruptKind === 'hot_reload') {
        deps.onHotReloadReattachMissed?.(sessionId)
      }
      const canReplay = canAutoResumePendingTurn(lead, Date.now(), { phase: 'startup' })
      await delivery.closeBatchCot(batchItems, canReplay ? 'done' : 'interrupted', {
        notice: canReplay ? '未匹配到运行中会话，已切回恢复流程' : '本轮执行因服务重载中断',
      })
      fellBackToReplay = true
      for (const bi of batchItems) {
        transitionTurnLifecycle(bi.activeTurn, 'suspended_reload', { settle: true })
        registry.activeTurns.delete(bi.activeTurn.id)
      }
      host.onActivityChange?.()
      unregisterExecCtx()
      linkedCancel.dispose()
      host.sessions.markTurnFinished(sessionId)
      releaseTurnSlot()
      releaseTurnSlot = undefined

      if (canReplay) {
        const { cotId: _closedCotId, cotMessageId: _closedCotMsgId, ...replayLeadRaw } = lead
        const replayLead: LarkPendingTurn =
          !replayLeadRaw.originHuman && batchOrigin.originHuman && !batchOrigin.conflict
            ? { ...replayLeadRaw, originHuman: batchOrigin.originHuman }
            : replayLeadRaw
        const replayPeers = members.slice(0, -1).map(({ cotId: _c, cotMessageId: _m, ...rest }) => rest)
        deps.onReattachNotFoundReplay({
          bot,
          transport,
          lead: replayLead,
          peerItems: replayPeers,
          groupConfig,
          sessionId,
          ...(onSlotAcquired ? { onTurnSlotAcquired: notifySlotOnce } : {}),
        })
      } else {
        for (const member of members) {
          host.store.deletePendingTurn(member.id)
        }
        for (const peer of members.slice(0, -1)) {
          if (peer.reactionId) {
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
        notifySlotOnce()
      }
      return
    }

    notifySlotOnce()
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
    const execMs = Math.max(0, Date.now() - execStartedMs)
    const liveExecCtx = registry.getExecutingTurnContext(sessionId) ?? executingTurnCtx
    const handoffOriginHuman = extractOriginHumanFromExecutingContext(liveExecCtx)
    const settlement = await delivery.settleBatchReply({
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
      execMs,
      reattachedFromHotReload: true,
      ...(handoffOriginHuman ? { originHuman: handoffOriginHuman } : {}),
    })
    shouldDisposeEphemeral = settlement.dispose
    shouldArchiveEphemeral = settlement.archive
  } catch (err) {
    const failure = await delivery.handleBatchFailure({
      bot,
      transport,
      msg: leadMsg,
      decision: boundDecision,
      ...(resolvedChatName ? { resolvedChatName } : {}),
      activeTurn: latestItem.activeTurn,
      batchItems,
      acquiredRef: acquired,
      trackedSessionId: sessionId,
      err,
    })
    shouldDisposeEphemeral = failure.dispose
    shouldArchiveEphemeral = failure.archive
  } finally {
    if (!fellBackToReplay) {
      unregisterExecCtx()
      linkedCancel.dispose()
      for (const bi of batchItems) {
        if (!bi.activeTurn.reactionRemoved && bi.activeTurn.reactionId) {
          bi.activeTurn.reactionRemoved = true
          await transport
            .removeReaction(bi.msg.messageId, bi.activeTurn.reactionId)
            .catch(() => {})
        }
      }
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
    }
    untrackInflight()
  }
}

export async function deliverRecoveredCompletedTurn(
  host: InboundPipelineHost,
  hydrator: InboundPayloadHydrator,
  input: {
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
  },
): Promise<void> {
  const {
    bot,
    transport,
    turn,
    peerTurns = [],
    groupConfig,
    replyText,
    missedIntermediates = [],
    silencedByTool,
    silenceReason,
    fromHotReload = false,
  } = input
  const effectiveGroupConfig = turn.inboundMsg?.chatType === 'group' ? groupConfig : undefined
  const cleanMissedReplies = bot
    ? missedIntermediates
        .map((part) => normalizeReplyText(part, { allowSilentSentinel: true }))
        .filter((part) => part.length > 0)
    : []
  const priorMidTurnCount =
    (turn.intermediateSentCount ?? 0) +
    peerTurns.reduce((sum, peer) => sum + (peer.intermediateSentCount ?? 0), 0)
  const allowSilentTurn = canSilenceTurnBatch([turn, ...peerTurns])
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
  if (turn.reactionId) {
    await transport.removeReaction(turn.messageId, turn.reactionId).catch(() => {})
  }
  for (const peer of peerTurns) {
    if (peer.reactionId) {
      await transport.removeReaction(peer.messageId, peer.reactionId).catch(() => {})
    }
  }
  const recoveredSender = hydrator.resolveTelemetrySender(
    turn.botId,
    transport,
    turn.inboundMsg,
    turn.senderName,
  )
  if (isSilent) {
    host.store.recordMetric({
      botId: turn.botId,
      chatId: turn.chatId,
      ...(turn.inboundMsg?.chatType ? { chatType: turn.inboundMsg.chatType } : {}),
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      trigger: turn.trigger,
      silenceSource: effectiveSilencedByTool ? 'control' : 'sentinel',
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
        effectiveSilencedByTool && silenceReason
          ? fromHotReload
            ? `热更新期间后台会话已静默完成（${silenceReason}）`
            : `服务重启后检测到原回合已静默完成（${silenceReason}）`
          : fromHotReload
            ? '热更新期间后台会话已静默完成'
            : '服务重启后检测到原回合已静默完成',
    })
    return
  }

  const sendIntermediateEnabled = Boolean(
    bot &&
      (effectiveGroupConfig?.intermediateMessages === 'on'
        ? true
        : effectiveGroupConfig?.intermediateMessages === 'off'
          ? false
          : bot.sendIntermediateMessages),
  )
  const useCard = bot ? resolveEffectiveUseCard(bot, effectiveGroupConfig) : false
  const cardBot = bot ? resolveEffectiveCardBot(bot, effectiveGroupConfig) : undefined
  let sentMissedIntermediates = 0
  let finalSent = false
  let sentReply: SendLarkReplyResult | undefined
  let sendError: unknown
  let targetRecalled = false
  if (effectiveCleanMissedReplies.length > 0 && bot && cardBot) {
    for (let i = 0; i < effectiveCleanMissedReplies.length; i += 1) {
      const cleanPart = effectiveCleanMissedReplies[i]!
      const isFinalDeliveredMessage = !normalized && i === effectiveCleanMissedReplies.length - 1
      const sessionUrl = isFinalDeliveredMessage && turn.sessionId
        ? host.sessionWebUrl(turn.sessionId)
        : undefined
      const card =
        useCard && turn.sessionId
          ? buildReplyCard({
              markdown: cleanPart,
              bot: isFinalDeliveredMessage
                ? cardBot
                : { ...cardBot, dshSessionLinkInCard: false, replyFooterEnabled: false },
              ...(sessionUrl ? { sessionUrl } : {}),
            })
          : undefined
      const post =
        !useCard && isFinalDeliveredMessage && turn.sessionId
          ? buildReplyPost({
              markdown: cleanPart,
              bot: cardBot,
              ...(sessionUrl ? { sessionUrl } : {}),
            })
          : undefined
      try {
        const res = await transport.sendReply({
          chatId: turn.chatId,
          replyToMessageId: turn.messageId,
          replyMode: turn.replyMode,
          ...(card ? { card } : { text: cleanPart, ...(post ? { post } : {}) }),
        })
        if (res) sentReply = res
        sentMissedIntermediates += 1
      } catch (err) {
        if (isLarkMessageRecalledError(err)) {
          targetRecalled = true
          break
        }
        sendError = sendError ?? err
        host.ctx.logger.warn(
          `[workmate][bot=${turn.botId}][msg=${turn.messageId}] recovered mid-turn reply delivery failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  const text =
    effectiveSilencedByTool
      ? ''
      : normalized ||
        (sentMissedIntermediates > 0 || priorMidTurnCount > 0
          ? ''
          : interceptedSilentSentinel
            ? UNEXPECTED_SILENT_SENTINEL_FALLBACK
            : '（已完成，无文本输出）')
  if (!targetRecalled && text) {
    const sessionUrl = turn.sessionId ? host.sessionWebUrl(turn.sessionId) : undefined
    const card =
      useCard && bot && cardBot && turn.sessionId
        ? buildReplyCard({
            markdown: text,
            bot: cardBot,
            ...(sessionUrl ? { sessionUrl } : {}),
          })
        : undefined
    const post =
      !useCard && bot && cardBot && turn.sessionId
        ? buildReplyPost({
            markdown: text,
            bot: cardBot,
            ...(sessionUrl ? { sessionUrl } : {}),
          })
        : undefined
    try {
      const res = await transport.sendReply({
        chatId: turn.chatId,
        replyToMessageId: turn.messageId,
        replyMode: turn.replyMode,
        ...(card ? { card } : { text, ...(post ? { post } : {}) }),
      })
      if (res) sentReply = res
      finalSent = true
    } catch (err) {
      if (isLarkMessageRecalledError(err)) {
        targetRecalled = true
      } else {
        sendError = sendError ?? err
        host.ctx.logger.error(
          `[workmate][bot=${turn.botId}][msg=${turn.messageId}] recovered final reply delivery failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }
  if (targetRecalled && sentMissedIntermediates === 0 && !finalSent) {
    host.store.recordEvent({
      botId: turn.botId,
      chatId: turn.chatId,
      ...(turn.chatName ? { chatName: turn.chatName } : {}),
      routeKey: turn.routeKey,
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      ...(turn.traceId ? { traceId: turn.traceId } : {}),
      durationMs: Date.now() - turn.startedAtMs,
      kind: 'lifecycle',
      summary: '目标消息已撤回（230006），已取消补发投递',
    })
    return
  }
  if (sendError && sentMissedIntermediates === 0 && !finalSent && priorMidTurnCount === 0) {
    const errMsg = sendError instanceof Error ? sendError.message : String(sendError)
    host.store.recordMetric({
      botId: turn.botId,
      chatId: turn.chatId,
      ...(turn.inboundMsg?.chatType ? { chatType: turn.inboundMsg.chatType } : {}),
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      trigger: turn.trigger,
      ...recoveredSender,
      ...(turn.chatName ? { chatName: turn.chatName } : {}),
      kind: 'error',
      latencyMs: Date.now() - turn.startedAtMs,
    })
    host.store.recordEvent({
      botId: turn.botId,
      chatId: turn.chatId,
      ...(turn.chatName ? { chatName: turn.chatName } : {}),
      routeKey: turn.routeKey,
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      ...(turn.traceId ? { traceId: turn.traceId } : {}),
      durationMs: Date.now() - turn.startedAtMs,
      kind: 'error',
      summary: `已补发回复投递失败：${errMsg}`,
    })
    return
  }
  host.store.markBindingReplied(turn.routeKey)
  host.store.recordMetric({
    botId: turn.botId,
    chatId: turn.chatId,
    ...(turn.inboundMsg?.chatType ? { chatType: turn.inboundMsg.chatType } : {}),
    ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    trigger: turn.trigger,
    ...recoveredSender,
    ...(turn.chatName ? { chatName: turn.chatName } : {}),
    kind: 'replied',
    latencyMs: Date.now() - turn.startedAtMs,
  })
  const prefix = fromHotReload
    ? '热更新期间后台会话已完成，已无损续传补发'
    : '服务重启后检测到原回合已完成，已补发回复'
  const midTurnLabel = sendIntermediateEnabled ? '过程消息' : '阶段回复'
  host.store.recordEvent({
    botId: turn.botId,
    chatId: turn.chatId,
    ...(turn.chatName ? { chatName: turn.chatName } : {}),
    routeKey: turn.routeKey,
    ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
    ...(turn.traceId ? { traceId: turn.traceId } : {}),
    durationMs: Date.now() - turn.startedAtMs,
    kind: 'reply',
    summary:
      sentMissedIntermediates > 0
        ? `${prefix}（${sentMissedIntermediates} 条${midTurnLabel}${text ? ` + 最终回复 ${text.length} 字` : ''}）`
        : interceptedSilentSentinel
          ? `${prefix}，已拦截非静默轮次的 <no_reply/> 并回退兜底回复（${text.length} 字）`
          : text
            ? `${prefix}（${text.length} 字）`
            : `${prefix}（阶段回复已发送）`,
  })

  let stagedHandoff = turn.pendingHandoff
  let stagedHopIndex = turn.peerCollabHopIndex ?? 0
  for (const candidate of [...peerTurns, turn]) {
    if (candidate.pendingHandoff) {
      stagedHandoff = candidate.pendingHandoff
      stagedHopIndex = candidate.peerCollabHopIndex ?? stagedHopIndex
    }
  }
  if (stagedHandoff && bot && turn.inboundMsg && turn.sessionId && host.peerCollab) {
    const recoveredBatchOrigin = resolveBatchOriginHuman(
      [...peerTurns, turn].map((candidate) => candidate.originHuman),
      (origin) =>
        host.identity?.resolveCanonicalMemberId({
          botId: bot.id,
          ...(origin.openId ? { openId: origin.openId } : {}),
          ...(origin.unionId ? { unionId: origin.unionId } : {}),
        }).unionId,
    )
    const handoffOriginHuman = recoveredBatchOrigin.conflict
      ? undefined
      : recoveredBatchOrigin.originHuman
    try {
      await host.peerCollab.dispatchStagedHandoff({
        bot,
        transport,
        msg: turn.inboundMsg,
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
    } catch (err) {
      host.ctx.logger.warn(
        `[workmate][bot=${bot.id}][msg=${turn.messageId}] recovered completed turn staged handoff dispatch error: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}
