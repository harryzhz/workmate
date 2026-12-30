import { isExplicitApps, isPinnedApps, sameAppsRecipient } from '../apps/turn.js'
import { formatReplyModelLabel } from './reply-model-label.js'
import { directApps } from '../apps.js'
import { discardPreview, finishApps } from '../apps/preview-turn.js'
import { AppsDeliveryError } from '../apps/delivery.js'
import type { Session } from '@deepseek-ai/dsh-session'
import {
  buildLarkPostPayload,
  buildReplyCard,
  buildReplyPost,
  buildRouteKey,
  extractRouteScope,
  isSilentReplySentinel,
  appsReplyText,
  appsFooter,
  normalizeReplyText,
  reconcileAskUserNotice,
  resolveEffectiveCardBot,
  type CreateCotMessageResult,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type SendLarkReplyResult,
} from '@workmate/channel-lark'
import type { PendingQuestionDelivery } from '../ask-user-model.js'
import {
  TurnCotController,
  closeOrphanCotBubble,
  type TurnCotFinishStatus,
} from '../cot-stream-controller.js'
import { inferErrorCodeFromSummary } from '../observability-event-parsers.js'
import type { PeerCollabOriginHuman } from '../peer/types.js'
import type { AcquiredAgent, AgentDecision } from '../session-coordinator.js'
import {
  deriveInitialCollabTaskTitle,
  resolveCanonicalTaskAnchor,
} from '../storage/collab-task-repo.js'
import { latestMember } from '../storage/topic-admissions.js'
import { canAutoResumePendingTurn } from '../turn-recovery.js'
import { TurnAbortedError } from '../turn-runner.js'
import type { LarkPendingTurn } from '../types.js'
import { normalizeOriginHuman, resolveBatchOriginHuman } from './origin-human.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import { handoffFailure } from '../peer/helpers.js'
import {
  settleLiveReply, settleTopicBatch, settleTopicTurn, topicSourceIds, waitForImmediateHandoffs,
} from './topic-settlement.js'
import { confirmedReplyId } from './confirmed-reply.js'
import { FinalReplyError, recordClaimedReplyFailure } from './reply-failure.js'
import { sendReplyWithCardFallback, type ReplyNotice } from './reply-fallback.js'
import { extractOriginHumanFromExecutingContext } from './turn-execution-envelope.js'
import {
  canSilenceTurnBatch,
  disabledCancelSummary,
  type ActiveTurnRecord,
  type ExecutingTurnContext,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
  type TurnStateRegistry,
} from './turn-state-registry.js'

export const UNEXPECTED_SILENT_SENTINEL_FALLBACK = '抱歉，当前消息不在我的职责范围内或暂无法直接回复。'

export interface BatchSettlementDecision {
  readonly dispose: boolean
  readonly archive: boolean
}

export interface SettleBatchReplyInput {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly groupConfig: LarkGroupConfig | undefined
  readonly resolvedChatName?: string
  readonly acquired: AcquiredAgent
  readonly batchItems: readonly QueuedWorkerTurnItem[]
  readonly effectiveDecision: AgentDecision
  readonly replyText: string
  readonly startedMs: number
  readonly queueWaitMs?: number
  readonly execMs?: number
  readonly reattachedFromHotReload?: boolean
  readonly originHuman?: PeerCollabOriginHuman
}

export interface HandleBatchFailureInput {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly decision: AgentDecision
  readonly resolvedChatName?: string
  readonly activeTurn: ActiveTurnRecord
  readonly batchItems: readonly QueuedWorkerTurnItem[]
  readonly acquiredRef: AcquiredAgent | undefined
  readonly trackedSessionId: string | undefined
  readonly err: unknown
}

type TelemetrySender = ReturnType<InboundPayloadHydrator['resolveTelemetrySender']>

type ControlledAbortSpec =
  | { readonly kind: 'disabled'; readonly cotNotice: string; readonly auditSummary: string }
  | { readonly kind: 'recalled'; readonly cotNotice: string; readonly auditSummary: string }
  | {
      readonly kind: 'user'
      readonly cotNotice: string
      readonly auditSummary: string
      readonly notifyExternalCancel: boolean
    }

interface FailureTargetContext {
  readonly latestItem: QueuedWorkerTurnItem | undefined
  readonly targetTurn: ActiveTurnRecord
  readonly targetMsg: InboundLarkMessage
  readonly targetDecision: AgentDecision
  readonly totalIntermediate: number
  readonly defaultSettlement: BatchSettlementDecision
}

interface PreparedNotice {
  readonly phase: ReplyNotice['phase']
  readonly text: string
  readonly executionId: string
}

interface BatchReplyOutcome {
  readonly notice?: PreparedNotice
  readonly pendingQuestion: boolean
  readonly cardAlreadyDelivered: boolean
  readonly silencedItem: QueuedWorkerTurnItem | undefined
  readonly interceptedSilentSentinel: boolean
  readonly normalizedReply: string
  readonly hasFinalText: boolean
  readonly isSilentSkip: boolean
}

export interface DeliverBatchReplyParams {
  readonly input: SettleBatchReplyInput & { readonly preparedModelLabel?: string }
  readonly latestItem: QueuedWorkerTurnItem
  readonly deliveryItem: QueuedWorkerTurnItem
  readonly outcome: BatchReplyOutcome
  readonly intermediateSentCount: number
  readonly replySender: TelemetrySender
  readonly latencyMs: number
  readonly normalizedQueueWaitMs: number
  readonly normalizedExecMs: number
}

function prepareQuestionReply(
  raw: string,
  phase: 'intermediate' | 'final',
  pending: PendingQuestionDelivery | undefined,
  turn: ActiveTurnRecord,
): { text: string; notice?: PreparedNotice } {
  const body = normalizeReplyText(raw, { allowSilentSentinel: true })
  if (!pending || (pending.delivered && !pending.unconfirmedAtTimeout)) return { text: body }
  const notice = !pending.delivered && turn.questionNoticeExecutionId !== pending.executionId
    ? pending.notice : undefined
  const { text, includesNotice } = reconcileAskUserNotice(body, notice, phase)
  return includesNotice && notice ? { text, notice: { text: notice, executionId: pending.executionId, phase } } : { text }
}

function resolveBatchReplyOutcome(
  { batchItems, replyText }: SettleBatchReplyInput,
  intermediateSentCount: number,
  pending: PendingQuestionDelivery | undefined,
): BatchReplyOutcome {
  const allowSilentTurn = canSilenceTurnBatch(batchItems.map((i) => i.activeTurn))
  const silencedItem = allowSilentTurn
    ? batchItems.find((i) => i.activeTurn.silencedByControl)
    : undefined
  // Keep silenced prose private while still providing a way to answer a missing card.
  const { text: normalizedReply, notice } = prepareQuestionReply(
    silencedItem ? '' : replyText, 'final', pending, batchItems.at(-1)!.activeTurn,
  )
  const cardAlreadyDelivered = pending?.delivered === true && pending.canSkipEmptyReply &&
    batchItems.length === 1 && !normalizedReply && !silencedItem
  const hasFinalText = normalizedReply.length > 0
  const interceptedSilentSentinel =
    !cardAlreadyDelivered &&
    !hasFinalText &&
    !allowSilentTurn &&
    intermediateSentCount === 0 &&
    isSilentReplySentinel(replyText)
  const isSilentSkip = allowSilentTurn && !cardAlreadyDelivered && !hasFinalText && intermediateSentCount === 0
  return {
    notice,
    pendingQuestion: !!pending,
    cardAlreadyDelivered,
    silencedItem,
    interceptedSilentSentinel,
    normalizedReply,
    hasFinalText,
    isSilentSkip,
  }
}

function buildBatchReplyAuditSummary(input: {
  readonly cardAlreadyDelivered: boolean
  readonly intermediateSentCount: number
  readonly sendIntermediateMessages: boolean
  readonly hasFinalText: boolean
  readonly normalizedReplyLength: number
  readonly interceptedSilentSentinel: boolean
  readonly reattachedFromHotReload: boolean
  readonly batchSize: number
  readonly normalizedQueueWaitMs: number
}): string {
  const replyTags = [
    ...(input.reattachedFromHotReload ? ['热更无损续传'] : []),
    ...(input.batchSize > 1 ? [`合并 ${input.batchSize} 条消息`] : []),
    ...(input.normalizedQueueWaitMs >= 2_000
      ? [`含排队 ${Math.round(input.normalizedQueueWaitMs / 1000)}s`]
      : []),
  ]
  const batchSuffix = replyTags.length > 0 ? `（${replyTags.join('；')}）` : ''
  const midTurnLabel = input.sendIntermediateMessages ? '过程消息' : '阶段回复'
  if (input.cardAlreadyDelivered) {
    const progress = input.intermediateSentCount ? `已发送 ${input.intermediateSentCount} 条${midTurnLabel}，` : ''
    return progress + '提问卡片已送达，等待回答' + batchSuffix
  }
  const replySummary =
    input.intermediateSentCount > 0
      ? `已发送 ${input.intermediateSentCount} 条${midTurnLabel}${input.hasFinalText ? ` + 最终回复 ${input.normalizedReplyLength} 字` : ''}`
      : input.interceptedSilentSentinel
        ? `已拦截非静默轮次的 <no_reply/> 并回退兜底回复（${UNEXPECTED_SILENT_SENTINEL_FALLBACK.length} 字）`
        : `已回复 ${input.normalizedReplyLength} 字`
  return replySummary + batchSuffix
}

/**
 * Coordinates turn settlement, failure fallback, native CoT bubble lifecycle,
 * intermediate/final Feishu reply delivery, and thread-promotion route aliases.
 */
export class TurnReplyDelivery {
  constructor(
    private readonly host: InboundPipelineHost,
    private readonly registry: TurnStateRegistry,
    private readonly hydrator: InboundPayloadHydrator,
  ) {}

  createTurnCotController(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly activeTurn: ActiveTurnRecord
    readonly sessionId: string
    readonly session?: Session
    readonly existingCot?: CreateCotMessageResult
    readonly canPublish: () => boolean
  }): TurnCotController {
    const {
      bot,
      transport,
      msg,
      decision,
      activeTurn,
      sessionId,
      session,
      existingCot,
      canPublish,
    } = input
    return new TurnCotController({
      transport,
      chatId: msg.chatId,
      chatType: msg.chatType,
      replyMode: decision.replyMode,
      messageId: msg.replyAnchorMessageId || msg.messageId,
      ...(msg.rootId ? { rootId: msg.rootId } : {}),
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      threadKey: sessionId || decision.routeKey,
      runId: activeTurn.traceId,
      toolResultEnabled: decision.cotToolResultEnabled !== false,
      ...(existingCot ? { existingCot } : {}),
      canPublish,
      onCreated: (created) => {
        activeTurn.cotId = created.cotId
        activeTurn.cotMessageId = created.messageId
        this.hydrator.recordSentLarkMessage(sessionId, session, created.messageId)
        this.registry.persistActiveTurn(activeTurn)
      },
      onSettled: () => {
        activeTurn.cotId = undefined
        activeTurn.cotMessageId = undefined
        activeTurn.cotController = undefined
        if (!activeTurn.settled && !this.host.isDisposed()) {
          this.registry.persistActiveTurn(activeTurn)
        }
      },
      log: (level, message) => {
        this.host.ctx.logger[level](
          `[workmate][trace=${activeTurn.traceId}][bot=${bot.id}] ${message}`,
        )
      },
    })
  }

  async closeTurnCot(
    record: ActiveTurnRecord,
    status: TurnCotFinishStatus,
    options: { readonly notice?: string; readonly timeoutMs?: number } = {},
  ): Promise<boolean> {
    if (record.cotController) {
      const controller = record.cotController
      await controller.finish(status, options)
      if (controller.isSettled) {
        record.cotId = undefined
        record.cotMessageId = undefined
        if (record.cotController === controller) {
          record.cotController = undefined
        }
      }
      return Boolean(controller.isRemotelyClosed)
    }
    if (record.cotId && record.cotMessageId) {
      const cotId = record.cotId
      const messageId = record.cotMessageId
      const closed = await closeOrphanCotBubble(record.transport, {
        cotId,
        messageId,
        reason: status === 'done' || status === 'silent' ? 'done' : 'error',
        ...(options.notice ? { notice: options.notice } : {}),
      })
      record.cotId = undefined
      record.cotMessageId = undefined
      return closed
    }
    return false
  }

  async pauseTurnCotForHandoff(
    record: ActiveTurnRecord,
    options: { readonly notice?: string; readonly timeoutMs?: number } = {},
  ): Promise<void> {
    if (!record.cotController) return
    const controller = record.cotController
    await controller.pauseForHandoff(options)
    if (record.cotController === controller) {
      record.cotController = undefined
    }
  }

  async closeBatchCot(
    items: readonly QueuedWorkerTurnItem[],
    status: TurnCotFinishStatus,
    options: { readonly notice?: string; readonly timeoutMs?: number } = {},
  ): Promise<void> {
    const withCot = items.filter(
      (item) =>
        Boolean(item.activeTurn.cotController) ||
        Boolean(item.activeTurn.cotId && item.activeTurn.cotMessageId),
    )
    if (withCot.length === 0) return
    const turn = items.at(-1)?.activeTurn
    if (status === 'silent' && turn?.sessionId && this.host.pendingQuestionForTurn?.(turn.sessionId, turn.id)) {
      status = 'done'
    }
    const batchSilenceReason =
      status === 'silent'
        ? items.find((item) => item.activeTurn.silenceReason?.trim())?.activeTurn.silenceReason?.trim()
        : undefined
    const silentNotice =
      status === 'silent' && !options.notice
        ? batchSilenceReason
          ? `已核查，无需回复（${batchSilenceReason}）`
          : '已核查，无需回复'
        : undefined
    const effectiveOptions = silentNotice ? { ...options, notice: silentNotice } : options
    await Promise.all(
      withCot.map((item) => this.closeTurnCot(item.activeTurn, status, effectiveOptions)),
    )
  }

  shouldNotifyInterruptedTurn(
    turn: Pick<LarkPendingTurn, 'trigger' | 'allowSilentEmptyReply'>,
    intermediateSentCount = 0,
  ): boolean {
    if (turn.trigger === 'listener' && turn.allowSilentEmptyReply && intermediateSentCount === 0) {
      return false
    }
    return true
  }

  async deliverInterruptedTurnCleanup(input: {
    readonly transport: LarkBotTransport
    readonly turn: Pick<
      LarkPendingTurn,
      | 'botId'
      | 'chatId'
      | 'chatName'
      | 'messageId'
      | 'routeKey'
      | 'replyMode'
      | 'trigger'
      | 'allowSilentEmptyReply'
      | 'reactionId'
      | 'sessionId'
      | 'traceId'
      | 'inboundMsg'
      | 'senderName'
    > & { readonly listenerName?: string }
    readonly intermediateSentCount: number
    readonly auditSummary: string
    readonly replyText: string
    readonly errorCode?: string
    readonly removeReaction?: boolean
  }): Promise<void> {
    const { transport, turn, intermediateSentCount, auditSummary, replyText } = input
    const tasks: Array<Promise<unknown>> = []
    if (
      input.removeReaction !== false &&
      turn.reactionId &&
      !this.host.topics?.isManagedStatusReaction(turn.botId, turn.messageId, turn.reactionId)
    ) {
      tasks.push(transport.removeReaction(turn.messageId, turn.reactionId).catch(() => {}))
    }
    const interruptedSender = this.hydrator.resolveTelemetrySender(
      turn.botId,
      transport,
      turn.inboundMsg,
      turn.senderName,
    )
    const errorCode = input.errorCode?.trim() || inferErrorCodeFromSummary(auditSummary)
    this.host.store.recordMetric({
      botId: turn.botId,
      chatId: turn.chatId,
      ...(turn.inboundMsg?.chatType ? { chatType: turn.inboundMsg.chatType } : {}),
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      trigger: turn.trigger,
      ...(turn.listenerName ? { listenerName: turn.listenerName } : {}),
      ...interruptedSender,
      errorCode,
      errorSummary: auditSummary,
      kind: 'error',
    })
    this.host.store.recordEvent({
      botId: turn.botId,
      chatId: turn.chatId,
      ...(turn.chatName ? { chatName: turn.chatName } : {}),
      routeKey: turn.routeKey,
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      ...(turn.traceId ? { traceId: turn.traceId } : {}),
      kind: 'error',
      summary: auditSummary,
    })
    if (this.shouldNotifyInterruptedTurn(turn, intermediateSentCount)) {
      tasks.push(
        transport
          .sendReply({
            chatId: turn.chatId,
            replyToMessageId: turn.messageId,
            replyMode: turn.replyMode,
            text: replyText,
          })
          .catch(() => {}),
      )
    }
    await Promise.all(tasks)
  }

  private watchNotice(
    notice: PreparedNotice | undefined,
    sessionId: string | undefined,
    item: QueuedWorkerTurnItem,
    options: { isSuppressed?: () => boolean; batchItems?: readonly QueuedWorkerTurnItem[] },
  ): ReplyNotice | undefined {
    if (!notice || !sessionId) return
    const turn = item.activeTurn
    return {
      text: notice.text,
      phase: notice.phase,
      current: () => {
        const latest = this.host.pendingQuestionForTurn?.(sessionId, turn.id)
        if (latest?.executionId !== notice.executionId || turn.questionNoticeExecutionId === notice.executionId) return
        return latest
      },
      interruption: () => {
        if (this.host.isDisposed() || this.registry.isTurnRecalled(turn.botId, item) ||
            this.registry.getTurnDisabledScope(turn.botId, item)) return 'cancelled'
        if (this.registry.isTurnUserCancelled(item) ||
            (options.batchItems && this.registry.isBatchUserCancelled(options.batchItems))) return 'stopped'
        const execution = this.registry.getExecutingTurnContext(sessionId)
        if (execution?.executionId !== notice.executionId || execution.cancelSignal?.aborted ||
            options.isSuppressed?.() || item.cancelController.signal.aborted) return 'cancelled'
        return undefined
      },
    }
  }

  /**
   * Shared intermediate-step delivery callback used by both `runAgentTurn` and
   * `reattachLiveTurn` so route promotion, `executingTurnCtx`, and active-turn
   * persistence stay identical across normal and hot-reloaded turns.
   */
  createIntermediateDeliveryHandler(input: {
    readonly bot: LarkBotConfig
    readonly transport: LarkBotTransport
    readonly latestItem: QueuedWorkerTurnItem
    readonly decision: AgentDecision
    readonly sessionId?: string
    readonly session?: Session
    readonly executingTurnCtx: ExecutingTurnContext
    readonly isSuppressed: () => boolean
    readonly onRoutePromoted: (nextRouteKey: string) => void
  }): (stepText: string) => Promise<void> {
    const {
      bot,
      transport,
      latestItem,
      decision,
      sessionId,
      session,
      executingTurnCtx,
      isSuppressed,
      onRoutePromoted,
    } = input
    const targetSessionId = sessionId ?? latestItem.activeTurn.sessionId ?? (session?.id as string | undefined)
    return async (stepText: string) => {
      if (isSuppressed()) return
      const turn = latestItem.activeTurn
      const pending = targetSessionId ? this.host.pendingQuestionForTurn?.(targetSessionId, turn.id) : undefined
      const { text, notice } = prepareQuestionReply(
        stepText, 'intermediate', pending?.executionId === executingTurnCtx.executionId ? pending : undefined, turn,
      )
      let intermediate: Awaited<ReturnType<TurnReplyDelivery['deliverIntermediateReply']>>
      try {
        intermediate = await this.deliverIntermediateReply(
          bot,
          transport,
          latestItem.msg,
          decision,
          text,
          session,
          {
            ...(targetSessionId ? { sessionId: targetSessionId } : {}),
            notice: this.watchNotice(notice, targetSessionId, latestItem, { isSuppressed }),
            startedMs: latestItem.activeTurn.startedAtMs,
            ...(latestItem.senderName ? { senderName: latestItem.senderName } : {}),
            ...(latestItem.originHuman ? { originHuman: latestItem.originHuman } : {}),
          },
        )
      } catch (err) {
        this.host.ctx.logger.warn(
          `[workmate][trace=${latestItem.traceId}][bot=${bot.id}][msg=${latestItem.msg.messageId}] mid-turn reply delivery failed: ${err instanceof Error ? err.message : String(err)}`,
        )
        throw err
      }
      if (!intermediate.sent) return
      if (notice && intermediate.noticeAcknowledged) turn.questionNoticeExecutionId = notice.executionId
      const sentAtMs = Date.now()
      latestItem.activeTurn.intermediateSentCount += 1
      latestItem.activeTurn.lastActivityAtMs = sentAtMs
      latestItem.activeTurn.lastPersistedActivityAtMs = sentAtMs
      const routePatch: {
        routeKey?: string
        threadId?: string
        rootId?: string
        replyToMessageId?: string
        replyInThread?: boolean
      } = {}
      if (intermediate.routeKey !== decision.routeKey) {
        latestItem.activeTurn.routeKey = intermediate.routeKey
        executingTurnCtx.routeKey = intermediate.routeKey
        routePatch.routeKey = intermediate.routeKey
        onRoutePromoted(intermediate.routeKey)
      }
      if (intermediate.threadId) {
        executingTurnCtx.threadId = intermediate.threadId
        executingTurnCtx.replyInThread = true
        routePatch.threadId = intermediate.threadId
        routePatch.replyInThread = true
      }
      if (intermediate.rootId) {
        executingTurnCtx.rootId = intermediate.rootId
        routePatch.rootId = intermediate.rootId
        if (executingTurnCtx.replyInThread) {
          executingTurnCtx.replyToMessageId = intermediate.rootId
          routePatch.replyToMessageId = intermediate.rootId
        }
      }
      if (targetSessionId && Object.keys(routePatch).length > 0) {
        this.registry.updateExecutingTurnRouting(
          targetSessionId,
          executingTurnCtx.executionId,
          routePatch,
        )
      }
      this.registry.persistActiveTurn(latestItem.activeTurn)
      if (intermediate.stoppedText && targetSessionId) {
        this.recordStoppedReply(latestItem, targetSessionId, intermediate.routeKey, intermediate.stoppedText, intermediate.receipt)
      } else if (targetSessionId) {
        this.host.store.markBindingReplied(intermediate.routeKey, sentAtMs, {
          botId: bot.id, chatId: latestItem.msg.chatId, sessionId: targetSessionId,
          confirmed: !!confirmedReplyId(latestItem.msg, intermediate.receipt),
          threadId: intermediate.receipt?.threadId ?? latestItem.msg.threadId,
        })
      }
    }
  }

  async settleBatchReply(input: SettleBatchReplyInput): Promise<BatchSettlementDecision> {
    const {
      bot,
      transport,
      acquired,
      batchItems,
      effectiveDecision,
      startedMs,
      queueWaitMs = 0,
      execMs = 0,
    } = input
    const latestItem = batchItems[batchItems.length - 1]!
    const readQuestion = () => this.host.pendingQuestionForTurn?.(acquired.sessionId, latestItem.activeTurn.id)
    let pending = readQuestion()
    let preparedModelLabel: string | undefined
    if (pending?.delivered === false) {
      const cardBot = resolveEffectiveCardBot(bot, latestItem.msg.chatType === 'group' ? input.groupConfig : undefined)
      if (cardBot.replyFooterEnabled && cardBot.replyFooterModel) {
        // A card receipt or cancellation can arrive while the footer is loading.
        preparedModelLabel = await formatReplyModelLabel(this.host, effectiveDecision)
        pending = readQuestion()
      }
    }
    if (!this.claimBatchActiveTurns(batchItems)) {
      return { dispose: acquired.disposeAfter, archive: false }
    }

    const surviving = this.resolveSurvivingBatchForReply(input, latestItem)
    if (surviving.cancelled) {
      settleTopicBatch(batchItems, 'interrupted')
      return surviving.settlement
    }

    const intermediateSentCount = batchItems.reduce(
      (sum, item) => sum + item.activeTurn.intermediateSentCount,
      0,
    )
    const latencyMs = Date.now() - startedMs
    if (!this.registry.isThreadRetired(latestItem.cancelController.signal)) {
      this.host.store.touchBinding(effectiveDecision.routeKey)
    }
    this.host.store.touchManagedSession(acquired.sessionId)
    this.host.titleGuard.ensureCleanSessionTitle(
      acquired.agent.session,
      latestItem.msg,
      latestItem.decision.userText,
      false,
    )

    // Never move a withdrawn question's notice to a surviving input.
    if (surviving.deliveryItem !== latestItem) pending = undefined
    const outcome = resolveBatchReplyOutcome(input, intermediateSentCount, pending)
    if (outcome.isSilentSkip || outcome.silencedItem || pending || !outcome.hasFinalText) {
      for (const item of batchItems) await discardPreview(item.activeTurn, text => this.host.ctx.logger.warn(text), this.host.appsAnswers)
    }
    const replySender = this.hydrator.resolveTelemetrySender(
      bot.id,
      transport,
      latestItem.msg,
      latestItem.senderName,
    )
    const normalizedQueueWaitMs = Math.min(latencyMs, Math.max(0, Math.round(queueWaitMs)))
    const normalizedExecMs = Math.min(latencyMs, Math.max(0, Math.round(execMs)))
    if (outcome.isSilentSkip) {
      await waitForImmediateHandoffs(batchItems, this.host.shutdownSignal)
      settleLiveReply(this.registry, batchItems, surviving.deliveryItem, 'silent')
      this.recordBatchSilentSkip({
        input,
        latestItem,
        silencedItem: outcome.silencedItem,
        replySender,
        latencyMs,
        normalizedQueueWaitMs,
        normalizedExecMs,
      })
    } else {
      const delivered = await this.deliverAndRecordBatchReply({
        input: preparedModelLabel === undefined ? input : { ...input, preparedModelLabel },
        latestItem,
        deliveryItem: surviving.deliveryItem,
        outcome,
        intermediateSentCount,
        replySender,
        latencyMs,
        normalizedQueueWaitMs,
        normalizedExecMs,
      })
      if (delivered.cancelled) return delivered.settlement
      // /stop and recall can arrive while the final Feishu request is in flight,
      // after the batch has already left the active-turn registry.
      let handoff: 'handoff' | 'failed' | 'unconfirmed' | undefined
      if (surviving.deliveryItem.cancelController.signal.aborted || this.host.isDisposed() ||
          (outcome.silencedItem && pending)) {
        this.clearBatchPendingHandoffs(batchItems)
      } else {
        handoff = await this.dispatchBatchStagedHandoff({
          input,
          latestItem,
          deliveryItem: surviving.deliveryItem,
          deliveredRouteKey: delivered.deliveredRouteKey,
          ...(delivered.sentReply ? { sentReply: delivered.sentReply } : {}),
          normalizedReply: delivered.normalizedReply,
        })
      }
      await waitForImmediateHandoffs(batchItems, this.host.shutdownSignal)
      const final = pending ? 'stopped'
        : !outcome.hasFinalText || !delivered.normalizedReply ? 'silent'
          : confirmedReplyId(surviving.deliveryItem.msg, delivered.sentReply) ? 'delivered' : 'unconfirmed'
      settleLiveReply(this.registry, batchItems, surviving.deliveryItem, handoff ?? final)
    }

    return this.computePostSettleDisposition(acquired, effectiveDecision, outcome.isSilentSkip)
  }

  private computePostSettleDisposition(
    acquired: AcquiredAgent,
    effectiveDecision: AgentDecision,
    isSilentSkip: boolean,
  ): BatchSettlementDecision {
    const currentBinding =
      this.host.store.getBinding(effectiveDecision.routeKey) ??
      this.host.store.getBindingBySessionId(acquired.sessionId)
    const isNeverRepliedListener =
      isSilentSkip &&
      effectiveDecision.trigger === 'listener' &&
      !currentBinding?.threadReplyConfirmed &&
      (acquired.isNew || currentBinding?.hasReplied === false)
    const dispose = Boolean(
      acquired.disposeAfter || effectiveDecision.autoCloseAfterCompletion || isNeverRepliedListener,
    )
    const archive = dispose && isSilentSkip && (acquired.isNew || isNeverRepliedListener)
    return { dispose, archive }
  }

  private claimBatchActiveTurns(batchItems: readonly QueuedWorkerTurnItem[]): boolean {
    let anyClaimed = false
    for (const item of batchItems) {
      if (this.registry.claimActiveTurn(item.activeTurn)) anyClaimed = true
    }
    return anyClaimed
  }

  private clearBatchPendingHandoffs(
    batchItems: readonly QueuedWorkerTurnItem[],
    extraTurn?: ActiveTurnRecord,
  ): void {
    if (extraTurn) extraTurn.pendingHandoff = undefined
    for (const item of batchItems) {
      item.activeTurn.pendingHandoff = undefined
    }
  }

  private computeCancelDisposeDecision(
    acquired: AcquiredAgent,
    routeKey: string,
    confirmedReply = false,
  ): BatchSettlementDecision {
    const currentBinding = this.host.store.getBinding(routeKey)
    const dispose = Boolean(
      acquired.disposeAfter || (!confirmedReply && acquired.isNew && currentBinding?.hasReplied === false),
    )
    return { dispose, archive: dispose }
  }

  private resolveSurvivingBatchForReply(
    input: SettleBatchReplyInput,
    latestItem: QueuedWorkerTurnItem,
  ):
    | { readonly cancelled: true; readonly settlement: BatchSettlementDecision }
    | { readonly cancelled: false; readonly deliveryItem: QueuedWorkerTurnItem } {
    const { bot, resolvedChatName, acquired, batchItems, effectiveDecision, startedMs } = input
    const recordLifecycle = (summary: string) => {
      this.host.store.recordEvent({
        botId: bot.id,
        chatId: latestItem.msg.chatId,
        ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
        routeKey: effectiveDecision.routeKey,
        sessionId: acquired.sessionId,
        traceId: latestItem.traceId,
        durationMs: Date.now() - startedMs,
        kind: 'lifecycle',
        summary,
      })
    }

    const disabledScope = this.registry.getBatchDisabledScope(bot.id, batchItems)
    if (disabledScope) {
      this.clearBatchPendingHandoffs(batchItems)
      recordLifecycle(disabledCancelSummary(disabledScope, '已取消当前轮次并跳过回复'))
      return {
        cancelled: true,
        settlement: this.computeCancelDisposeDecision(acquired, effectiveDecision.routeKey),
      }
    }
    if (this.registry.isBatchUserCancelled(batchItems)) {
      this.clearBatchPendingHandoffs(batchItems)
      recordLifecycle('用户手动停止，已取消当前轮次并跳过回复')
      return {
        cancelled: true,
        settlement: this.computeCancelDisposeDecision(acquired, effectiveDecision.routeKey),
      }
    }

    const recalledItems: QueuedWorkerTurnItem[] = []
    const survivingItems: QueuedWorkerTurnItem[] = []
    for (const item of batchItems) {
      if (this.registry.isTurnRecalled(bot.id, item)) {
        item.activeTurn.reactionRemoved = true
        recalledItems.push(item)
      } else {
        survivingItems.push(item)
      }
    }
    if (survivingItems.length === 0) {
      this.clearBatchPendingHandoffs(batchItems)
      recordLifecycle(
        batchItems.length > 1
          ? '批次中全部消息已撤回，已取消当前轮次并跳过回复'
          : '原消息已撤回，已取消当前轮次并跳过回复',
      )
      return {
        cancelled: true,
        settlement: this.computeCancelDisposeDecision(acquired, effectiveDecision.routeKey),
      }
    }
    if (recalledItems.length > 0) {
      recordLifecycle(
        `批次中 ${recalledItems.length} 条消息已撤回，继续向其余 ${survivingItems.length} 条正常消息投递回复`,
      )
    }
    return { cancelled: false, deliveryItem: survivingItems[survivingItems.length - 1]! }
  }

  private recordBatchSilentSkip(params: {
    readonly input: SettleBatchReplyInput
    readonly latestItem: QueuedWorkerTurnItem
    readonly silencedItem: QueuedWorkerTurnItem | undefined
    readonly replySender: TelemetrySender
    readonly latencyMs: number
    readonly normalizedQueueWaitMs: number
    readonly normalizedExecMs: number
  }): void {
    const {
      input: { bot, acquired, batchItems, effectiveDecision },
      latestItem,
      silencedItem,
      replySender,
      latencyMs,
      normalizedQueueWaitMs,
      normalizedExecMs,
    } = params
    this.clearBatchPendingHandoffs(batchItems)
    const silenceSource = silencedItem ? 'control' : 'sentinel'
    this.host.store.recordMetric({
      botId: bot.id,
      chatId: latestItem.msg.chatId,
      chatType: latestItem.msg.chatType,
      sessionId: acquired.sessionId,
      trigger: effectiveDecision.trigger,
      ...(effectiveDecision.listenerName ? { listenerName: effectiveDecision.listenerName } : {}),
      agentPreset: effectiveDecision.agentPreset,
      ...(effectiveDecision.model ? { model: effectiveDecision.model } : {}),
      silenceSource,
      ...replySender,
      kind: 'silent_skip',
      latencyMs,
      queueWaitMs: normalizedQueueWaitMs,
      execMs: normalizedExecMs,
    })
    const silentSummary = silencedItem
      ? silencedItem.activeTurn.silenceReason
        ? `工具显式静默：${silencedItem.activeTurn.silenceReason}`
        : '工具显式静默，已跳过回复'
      : '判断无需回复，已静默'
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: latestItem.msg.chatId,
      routeKey: effectiveDecision.routeKey,
      sessionId: acquired.sessionId,
      traceId: latestItem.traceId,
      durationMs: latencyMs,
      kind: 'silent_skip',
      summary: silentSummary,
    })
  }

  private async sendFinalBatchReply(
    params: DeliverBatchReplyParams,
    fallbackText: string | undefined,
  ): Promise<
    | { readonly cancelled: true; readonly settlement: BatchSettlementDecision }
    | {
        readonly cancelled: false
        readonly deliveredRouteKey: string
        readonly revisedText?: string
        readonly sentReply?: SendLarkReplyResult
      }
  > {
    const { input, deliveryItem, outcome } = params
    const {
      bot,
      transport,
      groupConfig,
      acquired,
      batchItems,
      effectiveDecision,
      startedMs,
      originHuman: explicitOriginHuman,
    } = input
    try {
      const adoptedReaction =
        deliveryItem.activeTurn.reactionId &&
        !deliveryItem.activeTurn.reactionRemoved &&
        effectiveDecision.receivedReactionEmoji
          ? {
              botId: bot.id,
              messageId: deliveryItem.msg.messageId,
              reactionId: deliveryItem.activeTurn.reactionId,
              emojiType: effectiveDecision.receivedReactionEmoji,
            }
          : undefined
      const delivered = await this.deliverReply(
        bot,
        transport,
        deliveryItem.msg,
        effectiveDecision,
        acquired.sessionId,
        outcome.normalizedReply,
        groupConfig,
        fallbackText,
        acquired.agent.session,
        {
          startedMs,
          preparedModelLabel: input.preparedModelLabel,
          appsModel: deliveryItem.activeTurn.appsDelivery ? acquired.agent.model?.current?.() : undefined,
          pendingQuestion: outcome.pendingQuestion,
          notice: this.watchNotice(outcome.notice, acquired.sessionId, deliveryItem, { batchItems }),
          finalInterruption: () => {
            if (this.host.isDisposed() || this.registry.isTurnRecalled(bot.id, deliveryItem) ||
                this.registry.getTurnDisabledScope(bot.id, deliveryItem)) return 'cancelled'
            return this.registry.isBatchUserCancelled(batchItems) ? 'stopped' : undefined
          },
          ...(deliveryItem.senderName ? { senderName: deliveryItem.senderName } : {}),
          ...(explicitOriginHuman || deliveryItem.originHuman
            ? { originHuman: explicitOriginHuman ?? deliveryItem.originHuman }
            : {}),
          execution: deliveryItem.activeTurn.topicExecution,
          batchItems,
          ...(adoptedReaction ? { adoptedReaction } : {}),
        },
      )
      if (delivered.cancelled) {
        settleTopicBatch(batchItems, 'interrupted')
        this.clearBatchPendingHandoffs(batchItems)
        if (delivered.revisedText && delivered.sent?.messageId?.trim()) {
          this.recordStoppedReply(deliveryItem, acquired.sessionId, delivered.routeKey, delivered.revisedText, delivered.sent)
          return { cancelled: true, settlement: this.computeCancelDisposeDecision(acquired, delivered.routeKey, true) }
        }
        this.host.store.recordEvent({
          botId: bot.id, chatId: deliveryItem.msg.chatId, routeKey: effectiveDecision.routeKey,
          sessionId: acquired.sessionId, traceId: deliveryItem.traceId, kind: 'lifecycle',
          summary: '回复投递已取消，跳过剩余内容',
        })
        return { cancelled: true, settlement: this.computeCancelDisposeDecision(acquired, effectiveDecision.routeKey) }
      }
      return {
        cancelled: false,
        revisedText: delivered.revisedText,
        deliveredRouteKey: delivered.routeKey,
        ...(delivered.sent ? { sentReply: delivered.sent } : {}),
      }
    } catch (err) {
      this.clearBatchPendingHandoffs(batchItems)
      if (!(err instanceof FinalReplyError || err instanceof AppsDeliveryError)) throw err
      // The batch was claimed before sending. Do not re-enter runtime failure handling.
      const result = recordClaimedReplyFailure(this.host, this.hydrator, params, err)
      if (result === 'cancelled') {
        settleTopicBatch(batchItems, 'interrupted')
        return { cancelled: true, settlement: this.computeCancelDisposeDecision(acquired, effectiveDecision.routeKey) }
      }
      settleTopicBatch(batchItems, err instanceof FinalReplyError && err.outcome === 'unknown' ? 'unconfirmed' : 'failed')
      const settlement = err instanceof FinalReplyError
        ? this.computeDefaultFailureSettlement(acquired, effectiveDecision.routeKey, deliveryItem.activeTurn, params.intermediateSentCount)
        : this.computePostSettleDisposition(acquired, effectiveDecision, false)
      return { cancelled: true, settlement }
    }
  }

  private markReply(item: QueuedWorkerTurnItem, sessionId: string, routeKey: string, text: string,
    sent?: SendLarkReplyResult, cardAlreadyDelivered = false): void {
    if (text && item.msg.chatType === 'group') {
      this.host.triage?.context.recordWorkerReply(routeKey, text, Date.now(), {
        ...(sent?.messageId ? { messageId: sent.messageId } : {}),
        ...(sent?.partMessageIds ? { partMessageIds: sent.partMessageIds } : {}),
        chatScopeKey: `chat:${item.activeTurn.botId}:${item.msg.chatId}`,
      })
    }
    this.host.store.markBindingReplied(routeKey, Date.now(), {
      sessionId, botId: item.activeTurn.botId, chatId: item.msg.chatId,
      confirmed: cardAlreadyDelivered || !!confirmedReplyId(item.msg, sent),
      threadId: sent?.threadId ?? item.msg.threadId,
    })
  }

  private recordStoppedReply(item: QueuedWorkerTurnItem, sessionId: string, routeKey: string, text: string, sent?: SendLarkReplyResult): void {
    const { activeTurn: turn, msg, traceId } = item
    this.markReply(item, sessionId, routeKey, text, sent)
    this.host.store.recordEvent({
      botId: turn.botId, chatId: msg.chatId, routeKey, sessionId, traceId,
      durationMs: Date.now() - turn.startedAtMs, kind: 'reply',
      summary: `用户已停止，已确认发送 ${text.length} 字，未继续投递`,
    })
  }

  private async deliverAndRecordBatchReply(params: DeliverBatchReplyParams): Promise<
    | { readonly cancelled: true; readonly settlement: BatchSettlementDecision }
    | {
        readonly cancelled: false
        readonly deliveredRouteKey: string
        readonly normalizedReply: string
        readonly sentReply?: SendLarkReplyResult
      }
  > {
    const {
      input,
      latestItem,
      outcome,
      intermediateSentCount,
      replySender,
      latencyMs,
      normalizedQueueWaitMs,
      normalizedExecMs,
    } = params
    const {
      bot,
      resolvedChatName,
      acquired,
      batchItems,
      effectiveDecision,
      reattachedFromHotReload = false,
    } = input

    const { interceptedSilentSentinel } = outcome
    let { normalizedReply, hasFinalText, cardAlreadyDelivered } = outcome
    if (interceptedSilentSentinel) {
      this.host.ctx.logger.warn(
        `[workmate][trace=${latestItem.traceId}][bot=${bot.id}][session=${acquired.sessionId}] intercepted silent sentinel on non-silent turn (trigger=${effectiveDecision.trigger})`,
      )
    }
    let deliveredRouteKey = effectiveDecision.routeKey
    let sentReply: SendLarkReplyResult | undefined
    if (hasFinalText || (!cardAlreadyDelivered && intermediateSentCount === 0)) {
      const sendResult = await this.sendFinalBatchReply(
        params,
        interceptedSilentSentinel ? UNEXPECTED_SILENT_SENTINEL_FALLBACK : undefined,
      )
      if (sendResult.cancelled) return sendResult
      deliveredRouteKey = sendResult.deliveredRouteKey
      sentReply = sendResult.sentReply
      if (sendResult.revisedText !== undefined) {
        normalizedReply = sendResult.revisedText
        hasFinalText = !!normalizedReply
        cardAlreadyDelivered = !hasFinalText
      }
    }

    this.markReply(latestItem, acquired.sessionId, deliveredRouteKey, normalizedReply, sentReply, cardAlreadyDelivered)
    this.host.store.recordMetric({
      botId: bot.id,
      chatId: latestItem.msg.chatId,
      chatType: latestItem.msg.chatType,
      sessionId: acquired.sessionId,
      trigger: effectiveDecision.trigger,
      ...(effectiveDecision.listenerName ? { listenerName: effectiveDecision.listenerName } : {}),
      agentPreset: effectiveDecision.agentPreset,
      ...(effectiveDecision.model ? { model: effectiveDecision.model } : {}),
      ...replySender,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      kind: 'replied',
      latencyMs,
      queueWaitMs: normalizedQueueWaitMs,
      execMs: normalizedExecMs,
    })
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: latestItem.msg.chatId,
      routeKey: deliveredRouteKey,
      sessionId: acquired.sessionId,
      traceId: latestItem.traceId,
      durationMs: latencyMs,
      kind: 'reply',
      summary: buildBatchReplyAuditSummary({
        cardAlreadyDelivered,
        intermediateSentCount,
        sendIntermediateMessages: effectiveDecision.sendIntermediateMessages,
        hasFinalText,
        normalizedReplyLength: normalizedReply.length,
        interceptedSilentSentinel,
        reattachedFromHotReload,
        batchSize: batchItems.length,
        normalizedQueueWaitMs,
      }),
    })
    return {
      cancelled: false,
      deliveredRouteKey,
      normalizedReply,
      ...(sentReply ? { sentReply } : {}),
    }
  }

  private resolveHandoffOriginHuman(
    botId: string,
    batchItems: readonly QueuedWorkerTurnItem[],
    explicitOriginHuman: PeerCollabOriginHuman | undefined,
    liveExecCtx: ExecutingTurnContext | undefined,
  ): PeerCollabOriginHuman | undefined {
    const explicit = normalizeOriginHuman(explicitOriginHuman)
    if (explicit) return explicit
    if (liveExecCtx?.originHumanAmbiguous) return undefined
    const fromExecCtx = extractOriginHumanFromExecutingContext(liveExecCtx)
    if (fromExecCtx) return fromExecCtx
    const batchOrigins = resolveBatchOriginHuman(
      batchItems.map((bi) => bi.activeTurn.originHuman),
      (origin) =>
        this.host.identity?.resolveCanonicalMemberId({
          botId,
          ...(origin.openId ? { openId: origin.openId } : {}),
          ...(origin.unionId ? { unionId: origin.unionId } : {}),
        }).unionId,
    )
    return batchOrigins.conflict ? undefined : batchOrigins.originHuman
  }

  private async dispatchBatchStagedHandoff(params: {
    readonly input: SettleBatchReplyInput
    readonly latestItem: QueuedWorkerTurnItem
    readonly deliveryItem: QueuedWorkerTurnItem
    readonly deliveredRouteKey: string
    readonly sentReply?: SendLarkReplyResult
    readonly normalizedReply: string
  }): Promise<'handoff' | 'failed' | 'unconfirmed' | undefined> {
    const {
      input: {
        bot,
        transport,
        acquired,
        batchItems,
        effectiveDecision,
        originHuman: explicitOriginHuman,
      },
      latestItem,
      deliveryItem,
      deliveredRouteKey,
      sentReply,
      normalizedReply,
    } = params
    let stagedHandoff = latestItem.activeTurn.pendingHandoff
    let stagedHopIndex = latestItem.activeTurn.peerCollabHopIndex ?? 0
    for (const item of batchItems) {
      if (item.activeTurn.pendingHandoff) {
        stagedHandoff = item.activeTurn.pendingHandoff
        stagedHopIndex = item.activeTurn.peerCollabHopIndex ?? stagedHopIndex
      }
      item.activeTurn.pendingHandoff = undefined
    }
    if (!stagedHandoff) return undefined
    if (!this.host.peerCollab) return 'failed'

    const liveExecCtx = this.registry.getExecutingTurnContext(acquired.sessionId)
    const resolvedHandoffOrigin = this.resolveHandoffOriginHuman(
      bot.id,
      batchItems,
      explicitOriginHuman,
      liveExecCtx,
    )
    try {
      await this.host.peerCollab.dispatchStagedHandoff({
        bot,
        transport,
        msg: deliveryItem.msg,
        sourceIds: this.registry.liveTopicMembers(deliveryItem.activeTurn.topicExecution, batchItems)
          .flatMap(item => topicSourceIds(item.activeTurn)),
        decision: effectiveDecision,
        pending: stagedHandoff,
        traceId: latestItem.traceId,
        sessionId: acquired.sessionId,
        deliveredRouteKey,
        ...(sentReply ? { sentReply } : {}),
        replyText: normalizedReply,
        hopIndex: stagedHopIndex,
        ...(resolvedHandoffOrigin ? { originHuman: resolvedHandoffOrigin } : {}),
      })
      return 'handoff'
    } catch (err) {
      // Handoff error is already recorded by PeerCollabService; never fail the settled main reply.
      this.host.ctx.logger.warn(
        `[workmate][trace=${latestItem.traceId}][bot=${bot.id}] turn-end staged handoff dispatch error: ${err instanceof Error ? err.message : String(err)}`,
      )
      return handoffFailure(err)
    }
  }

  async handleBatchFailure(input: HandleBatchFailureInput): Promise<BatchSettlementDecision> {
    const { msg, decision, activeTurn, batchItems, acquiredRef, err } = input
    this.clearBatchPendingHandoffs(batchItems, activeTurn)

    const latestItem = batchItems[batchItems.length - 1]
    const targetTurn = latestItem?.activeTurn ?? activeTurn
    const targetMsg = latestItem?.msg ?? msg
    const targetDecision = latestItem?.decision ?? decision
    const totalIntermediate = batchItems.reduce(
      (sum, item) => sum + item.activeTurn.intermediateSentCount,
      0,
    )
    const targetCtx: FailureTargetContext = {
      latestItem,
      targetTurn,
      targetMsg,
      targetDecision,
      totalIntermediate,
      defaultSettlement: this.computeDefaultFailureSettlement(
        acquiredRef,
        targetDecision.routeKey,
        targetTurn,
        totalIntermediate,
      ),
    }

    if (err instanceof TurnAbortedError && (err.kind === 'disposed' || err.kind === 'interrupted')) {
      return this.handleRestartAbortFailure(input, targetCtx, err)
    }
    for (const item of batchItems) await discardPreview(item.activeTurn, text => this.host.ctx.logger.warn(text), this.host.appsAnswers)
    const controlledAbort = this.resolveControlledAbortSpec(input, targetCtx)
    if (controlledAbort) {
      settleTopicBatch(batchItems, 'interrupted')
      return this.handleControlledAbortFailure(input, targetCtx, controlledAbort)
    }
    settleTopicBatch(batchItems, err instanceof TurnAbortedError ? 'interrupted' : 'failed')
    return this.handleGeneralBatchError(input, targetCtx)
  }

  private computeDefaultFailureSettlement(
    acquiredRef: AcquiredAgent | undefined,
    routeKey: string,
    targetTurn: ActiveTurnRecord,
    totalIntermediate: number,
  ): BatchSettlementDecision {
    if (!acquiredRef) return { dispose: false, archive: false }
    const currentBinding = this.host.store.getBinding(routeKey)
    const isSilentFailedListener =
      !this.shouldNotifyInterruptedTurn(targetTurn, totalIntermediate) &&
      (acquiredRef.isNew || currentBinding?.hasReplied === false)
    if (acquiredRef.disposeAfter || isSilentFailedListener) {
      return { dispose: true, archive: isSilentFailedListener }
    }
    return { dispose: false, archive: false }
  }

  private resolveControlledAbortSpec(
    input: HandleBatchFailureInput,
    targetCtx: FailureTargetContext,
  ): ControlledAbortSpec | undefined {
    const { bot, activeTurn, batchItems, err } = input
    const { targetMsg } = targetCtx
    const disabledScope =
      this.registry.getBatchDisabledScope(bot.id, batchItems) ??
      (err instanceof TurnAbortedError && err.kind === 'disabled'
        ? this.registry.getDisabledScope(bot.id, targetMsg.chatType, targetMsg.chatId) ?? 'group'
        : undefined)
    if ((err instanceof TurnAbortedError && err.kind === 'disabled') || Boolean(disabledScope)) {
      const scope = disabledScope ?? 'group'
      return {
        kind: 'disabled',
        cotNotice: disabledCancelSummary(scope, '已停止执行'),
        auditSummary: disabledCancelSummary(scope, '已取消当前轮次并停止执行'),
      }
    }

    const isRecalledAbort =
      (err instanceof TurnAbortedError && err.kind === 'recalled') ||
      (batchItems.length > 0 && batchItems.every((item) => this.registry.isTurnRecalled(bot.id, item)))
    if (isRecalledAbort) {
      return {
        kind: 'recalled',
        cotNotice: '原消息已撤回，已取消执行',
        auditSummary:
          batchItems.length > 1
            ? '批次中存在已撤回消息，已取消当前轮次并停止执行'
            : '原消息已撤回，已取消当前轮次并停止执行',
      }
    }

    const isUserCancelledByCommand =
      batchItems.some((item) => this.registry.isTurnUserCancelled(item)) ||
      Boolean(activeTurn.cancelledByUser)
    if (isUserCancelledByCommand || (err instanceof TurnAbortedError && err.kind === 'user')) {
      return {
        kind: 'user',
        cotNotice: '任务已手动停止',
        auditSummary: '用户手动停止，已取消当前轮次并停止执行',
        notifyExternalCancel: !isUserCancelledByCommand,
      }
    }
    return undefined
  }

  private async handleRestartAbortFailure(
    input: HandleBatchFailureInput,
    targetCtx: FailureTargetContext,
    err: TurnAbortedError,
  ): Promise<BatchSettlementDecision> {
    const { transport, batchItems } = input
    const { targetTurn, totalIntermediate, defaultSettlement } = targetCtx
    const nonRecoverableItems: QueuedWorkerTurnItem[] = []
    const newlySuspendedItems: QueuedWorkerTurnItem[] = []
    const nowMs = Date.now()
    let suspendedCount = 0

    for (const item of batchItems) {
      if (item.activeTurn.settled) {
        if (item.activeTurn.status === 'interrupted') suspendedCount += 1
        continue
      }
      if (canAutoResumePendingTurn(item.activeTurn, nowMs, { phase: 'shutdown' })) {
        this.registry.suspendSingleTurnForRestart(item.activeTurn, nowMs)
        newlySuspendedItems.push(item)
        suspendedCount += 1
      } else {
        nonRecoverableItems.push(item)
      }
    }

    if (newlySuspendedItems.length > 0) {
      await Promise.all(
        newlySuspendedItems.map(async (item) => {
          if (!item.activeTurn.cotController && !item.activeTurn.cotId) return
          await this.closeTurnCot(item.activeTurn, 'done', {
            notice: '服务重启中，将自动恢复执行',
            timeoutMs: 1_500,
          })
          if (!item.activeTurn.cotController && !item.activeTurn.cotId) {
            this.registry.persistActiveTurn(item.activeTurn, { force: true })
          }
        }),
      )
    }
    if (nonRecoverableItems.length === 0) {
      return { dispose: false, archive: false }
    }

    await this.closeBatchCot(nonRecoverableItems, 'interrupted', { notice: err.message })
    for (const item of nonRecoverableItems) {
      settleTopicTurn(item.activeTurn, 'interrupted')
      this.registry.claimActiveTurn(item.activeTurn)
      item.activeTurn.reactionRemoved = true
      if (item.activeTurn !== targetTurn && item.activeTurn.reactionId) {
        await transport
          .removeReaction(item.msg.messageId, item.activeTurn.reactionId)
          .catch(() => {
            // Best-effort reaction cleanup on interrupted non-target items.
          })
      }
    }
    const fallbackTurn = nonRecoverableItems[nonRecoverableItems.length - 1]!.activeTurn
    await this.deliverInterruptedTurnCleanup({
      transport,
      turn: fallbackTurn,
      intermediateSentCount: totalIntermediate,
      auditSummary: err.message,
      replyText: `${err.message}，可重新回复继续。`,
    })
    return suspendedCount > 0 ? { dispose: false, archive: false } : defaultSettlement
  }

  private async handleControlledAbortFailure(
    input: HandleBatchFailureInput,
    targetCtx: FailureTargetContext,
    spec: ControlledAbortSpec,
  ): Promise<BatchSettlementDecision> {
    const { bot, transport, resolvedChatName, batchItems, acquiredRef, trackedSessionId } = input
    const { targetTurn, targetMsg, targetDecision, totalIntermediate, defaultSettlement } =
      targetCtx

    await this.closeBatchCot(batchItems, 'interrupted', { notice: spec.cotNotice })
    if (spec.kind === 'recalled') {
      for (const item of batchItems) {
        if (this.registry.isTurnRecalled(bot.id, item)) {
          item.activeTurn.reactionRemoved = true
        }
      }
    }
    const anyClaimed = this.claimBatchActiveTurns(batchItems)
    if (anyClaimed) {
      this.host.store.recordEvent({
        botId: bot.id,
        chatId: targetMsg.chatId,
        ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
        routeKey: targetDecision.routeKey,
        ...(trackedSessionId ? { sessionId: trackedSessionId } : {}),
        traceId: targetTurn.traceId,
        durationMs: Date.now() - targetTurn.startedAtMs,
        kind: 'lifecycle',
        summary: spec.auditSummary,
      })
      if (
        spec.kind === 'user' &&
        spec.notifyExternalCancel &&
        this.shouldNotifyInterruptedTurn(targetTurn, totalIntermediate)
      ) {
        await transport
          .sendReply({
            chatId: targetMsg.chatId,
            replyToMessageId: targetMsg.replyAnchorMessageId || targetMsg.messageId,
            replyMode: targetDecision.replyMode,
            text: '本轮执行已被手动停止，可重新回复继续。',
          })
          .catch(() => {
            // Best-effort notice for externally cancelled turns.
          })
      }
    }
    if (acquiredRef && (acquiredRef.disposeAfter || (acquiredRef.isNew && totalIntermediate === 0))) {
      return { dispose: true, archive: true }
    }
    return defaultSettlement
  }

  private async handleGeneralBatchError(
    input: HandleBatchFailureInput,
    targetCtx: FailureTargetContext,
  ): Promise<BatchSettlementDecision> {
    const { bot, transport, msg, resolvedChatName, batchItems, trackedSessionId, err } = input
    const { latestItem, targetTurn, targetMsg, targetDecision, totalIntermediate, defaultSettlement } =
      targetCtx
    if (!this.claimBatchActiveTurns(batchItems)) return defaultSettlement

    const errorMsg = err instanceof Error ? err.message : String(err)
    await this.closeBatchCot(
      batchItems,
      err instanceof TurnAbortedError ? 'interrupted' : 'error',
      { notice: errorMsg },
    )
    this.host.ctx.logger.error(
      `[workmate][trace=${targetTurn.traceId}][bot=${bot.id}][msg=${targetMsg.messageId}] turn handling failed: ${errorMsg}`,
    )

    if (err instanceof TurnAbortedError) {
      for (const item of batchItems) {
        item.activeTurn.reactionRemoved = true
        if (item.activeTurn !== targetTurn && item.activeTurn.reactionId) {
          await transport
            .removeReaction(item.msg.messageId, item.activeTurn.reactionId)
            .catch(() => {
              // Best-effort reaction cleanup on aborted non-target items.
            })
        }
      }
      await this.deliverInterruptedTurnCleanup({
        transport,
        turn: targetTurn,
        intermediateSentCount: totalIntermediate,
        auditSummary: errorMsg,
        replyText: `${errorMsg}，可重新回复继续。`,
      })
      return defaultSettlement
    }

    const failSender = this.hydrator.resolveTelemetrySender(
      bot.id,
      transport,
      targetMsg,
      latestItem?.senderName ?? targetTurn.senderName,
    )
    this.host.store.recordMetric({
      botId: bot.id,
      chatId: msg.chatId,
      chatType: targetMsg.chatType,
      ...(trackedSessionId ? { sessionId: trackedSessionId } : {}),
      trigger: targetDecision.trigger,
      ...(targetDecision.listenerName ? { listenerName: targetDecision.listenerName } : {}),
      agentPreset: targetDecision.agentPreset,
      ...(targetDecision.model ? { model: targetDecision.model } : {}),
      ...failSender,
      errorCode: inferErrorCodeFromSummary(errorMsg),
      errorSummary: errorMsg,
      kind: 'error',
      latencyMs: Math.max(0, Date.now() - targetTurn.startedAtMs),
    })
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: msg.chatId,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      routeKey: targetDecision.routeKey,
      ...(trackedSessionId ? { sessionId: trackedSessionId } : {}),
      traceId: targetTurn.traceId,
      kind: 'error',
      summary: errorMsg,
    })
    if (this.shouldNotifyInterruptedTurn(targetTurn, totalIntermediate)) {
      await transport
        .sendReply({
          chatId: msg.chatId,
          replyToMessageId: targetMsg.replyAnchorMessageId || targetMsg.messageId,
          replyMode: targetDecision.replyMode,
          text: `执行异常：${errorMsg}`,
        })
        .catch(() => {
          // Best-effort error notice to Feishu when reply delivery itself may fail.
        })
    }
    return defaultSettlement
  }

  private async deliverIntermediateReply(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    text: string,
    session?: Session,
    collabMeta?: {
      readonly notice?: ReplyNotice
      readonly sessionId?: string
      readonly groupConfig?: LarkGroupConfig
      readonly startedMs?: number
      readonly senderName?: string
      readonly originHuman?: PeerCollabOriginHuman
    },
  ): Promise<{
    readonly sent: boolean
    readonly receipt?: SendLarkReplyResult
    readonly stoppedText?: string
    readonly noticeAcknowledged?: boolean
    readonly routeKey: string
    readonly rootId?: string
    readonly threadId?: string
  }> {
    if (!text) return { sent: false, routeKey: decision.routeKey }
    const sid = collabMeta?.sessionId ?? (session?.id as string | undefined)
    const transmission = await sendReplyWithCardFallback({
      notice: collabMeta?.notice,
      botId: bot.id,
      transport,
      chatId: msg.chatId,
      replyToMessageId: msg.replyAnchorMessageId || msg.messageId,
      replyMode: decision.replyMode,
      text,
      render: markdown => decision.useCard ? {
        card: buildReplyCard({
          markdown, bot: { ...bot, dshSessionLinkInCard: false, replyFooterEnabled: false, replyFooterTopicTitle: false },
        }),
      } : { text: markdown },
      buildFallbackPost: chunk => buildLarkPostPayload(chunk),
      record: id => this.hydrator.recordSentLarkMessage(sid, session, id),
      warn: message => this.host.ctx.logger.warn(message),
    })
    if (!transmission.text) return { sent: false, routeKey: decision.routeKey }
    const { sent, noticeAcknowledged } = transmission
    const { routeKey, promotedFromScope } = this.syncReplyRouteAliases(bot, msg, decision, sent, sid)
    if (sid && !transmission.cancelled) {
      const effectiveGroup =
        collabMeta?.groupConfig ??
        (msg.chatType === 'group'
          ? (typeof this.host.store.getEffectiveGroup === 'function'
              ? this.host.store.getEffectiveGroup(bot.id, msg.chatId)
              : this.host.store.getGroup?.(bot.id, msg.chatId))
          : undefined)
      this.syncCollabTaskOnReplyDelivery({
        bot,
        msg,
        decision,
        sessionId: sid,
        sent,
        ...(effectiveGroup ? { groupConfig: effectiveGroup } : {}),
        ...(promotedFromScope ? { promotedFromScope } : {}),
        ...(collabMeta?.startedMs ? { startedMs: collabMeta.startedMs } : {}),
        ...(collabMeta?.senderName ? { senderName: collabMeta.senderName } : {}),
        ...(collabMeta?.originHuman ? { originHuman: collabMeta.originHuman } : {}),
      })
    }
    return {
      sent: true,
      receipt: sent,
      ...(transmission.cancelled ? { stoppedText: transmission.text } : {}),
      noticeAcknowledged,
      routeKey,
      ...(sent?.rootId ? { rootId: sent.rootId } : {}),
      ...(sent?.threadId ? { threadId: sent.threadId } : {}),
    }
  }

  async deliverReply(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    sessionId: string,
    replyText: string,
    groupConfig?: LarkGroupConfig,
    fallbackText?: string,
    session?: Session,
    collabMeta?: {
      readonly notice?: ReplyNotice
      readonly finalInterruption?: ReplyNotice['interruption']
      readonly appsModel?: { provider?: string; model?: string }
      readonly preparedModelLabel?: string
      readonly pendingQuestion?: boolean
      readonly startedMs?: number
      readonly senderName?: string
      readonly originHuman?: PeerCollabOriginHuman
      readonly execution?: ActiveTurnRecord['topicExecution']
      readonly batchItems?: readonly QueuedWorkerTurnItem[]
      readonly adoptedReaction?: {
        readonly botId: string
        readonly messageId: string
        readonly reactionId: string
        readonly emojiType: string
      }
    },
  ): Promise<{
    readonly routeKey: string
    readonly sent?: SendLarkReplyResult
    readonly revisedText?: string
    readonly cancelled?: boolean
  }> {
    const text =
      normalizeReplyText(replyText, { allowSilentSentinel: true }) ||
      fallbackText ||
      '（已完成，无文本输出）'
    const cardBot = resolveEffectiveCardBot(
      bot,
      msg.chatType === 'group' ? groupConfig : undefined,
    )
    const topicTitle =
      cardBot.replyFooterTopicTitle !== false
        ? this.host.topics?.resolveFooterTopicTitle({
            chatId: msg.chatId,
            chatType: msg.chatType,
            sessionMode: decision.sessionMode,
            replyMode: decision.replyMode,
            routeKey: decision.routeKey,
            ...(msg.rootId ? { rootId: msg.rootId } : {}),
            ...(msg.threadId ? { threadId: msg.threadId } : {}),
            messageId: msg.messageId,
            ...(msg.replyAnchorMessageId ? { replyAnchorMessageId: msg.replyAnchorMessageId } : {}),
            sessionId,
            userText: decision.userText,
            rawText: msg.text,
            localBusSynthetic: msg.localBusSynthetic,
            hasImages: msg.imageKeys.length > 0,
          })
        : undefined
    const modelLabel =
      cardBot.replyFooterEnabled && cardBot.replyFooterModel
        ? collabMeta?.preparedModelLabel ?? await formatReplyModelLabel(this.host, decision)
        : ''
    const batch = collabMeta?.batchItems
    const item = batch?.length === 1 ? batch[0] : undefined
    const request = directApps(bot, msg, decision, this.host.store)
    const apps = item?.activeTurn.appsDelivery
    const mixed = !item && batch?.some(member => isPinnedApps(member.activeTurn.appsDelivery))
    const textOnly = batch?.some(member => member.activeTurn.appsDelivery?.mode === 'batch-text')
    const protectedReply = textOnly || !!apps || !!item?.activeTurn.answer?.redacted || isExplicitApps(request)
    const recipient = item ?? (textOnly ? batch?.find(member => member.msg === msg) : undefined)
    if (mixed || ((apps || textOnly) && (!recipient ||
        !sameAppsRecipient(recipient.activeTurn, this.host.store.getBot(bot.id), msg, decision.replyMode)))) {
      throw new AppsDeliveryError('Apps原受众已变化，停止投递', true)
    }
    const labels = { bot: cardBot, topicTitle, modelLabel }
    const sendApps = item && !textOnly && item.msg === msg && !!apps && !item.activeTurn.mergedInput && request && !collabMeta?.pendingQuestion
    const footer = protectedReply ? appsFooter(labels) : { ...labels, sessionUrl: this.host.sessionWebUrl(sessionId) }
    if (!sendApps && item && !collabMeta?.pendingQuestion) {
      await discardPreview(item.activeTurn, text => this.host.ctx.logger.warn(text), this.host.appsAnswers)
    }
    if (!sendApps && item && protectedReply && this.registry.isAppsTurnRecalled(item.activeTurn)) {
      throw new AppsDeliveryError('Apps已撤回，停止投递', true)
    }
    const transmission = sendApps ? await finishApps({
      service: this.host.appsAnswers, msg, session: sessionId,
      transport, replyMode: decision.replyMode, text, empty: (apps?.mode ?? request) === 'empty',
      useCard: decision.useCard, footer: labels,
      signal: AbortSignal.any([item.cancelController.signal, this.host.shutdownSignal]),
      cancelled: () => this.registry.isTurnRecalled(bot.id, item),
      record: id => this.hydrator.recordSentLarkMessage(sessionId, session, id),
      warn: message => this.host.ctx.logger.warn(message),
    }, item.activeTurn, { ...decision, provider: collabMeta?.appsModel?.provider ?? bot.provider,
      model: collabMeta?.appsModel?.model ?? decision.model }) : await sendReplyWithCardFallback({
      notice: collabMeta?.notice,
      finalInterruption: collabMeta?.finalInterruption,
      target: msg,
      botId: bot.id,
      transport,
      chatId: msg.chatId,
      replyToMessageId: msg.replyAnchorMessageId || msg.messageId,
      replyMode: decision.replyMode,
      text: protectedReply ? appsReplyText(text) : text,
      render: markdown => decision.useCard
        ? { card: buildReplyCard({ markdown, ...footer }) }
        : { text: markdown, post: buildReplyPost({ markdown, ...footer }) },
      buildFallbackPost: (markdown, withFooter) =>
        withFooter ? buildReplyPost({ markdown, ...footer }) : buildLarkPostPayload(markdown),
      record: id => this.hydrator.recordSentLarkMessage(sessionId, session, id),
      warn: message => this.host.ctx.logger.warn(message),
    })
    if (!transmission.text) {
      return { routeKey: decision.routeKey, revisedText: '', cancelled: transmission.cancelled }
    }
    const { sent } = transmission
    if (!transmission.cancelled && collabMeta?.finalInterruption && !confirmedReplyId(msg, sent)) {
      throw new FinalReplyError('unknown')
    }
    const { routeKey, promotedFromScope } = this.syncReplyRouteAliases(bot, msg, decision, sent, sessionId)
    if (transmission.cancelled) return { routeKey, sent, revisedText: transmission.text, cancelled: true }
    const result = {
      routeKey,
      ...(sent ? { sent } : {}),
      ...(transmission.text !== text ? { revisedText: transmission.text } : {}),
    }
    this.syncCollabTaskOnReplyDelivery({
      bot,
      msg,
      decision,
      sessionId,
      sent,
      ...(groupConfig ? { groupConfig } : {}),
      ...(promotedFromScope ? { promotedFromScope } : {}),
      ...(collabMeta?.startedMs ? { startedMs: collabMeta.startedMs } : {}),
      ...(collabMeta?.senderName ? { senderName: collabMeta.senderName } : {}),
      ...(collabMeta?.originHuman ? { originHuman: collabMeta.originHuman } : {}),
    })
    // Keep the transport, route aliases and handoff on the original recipient. Only the
    // topic ledger follows a live sibling, rechecked after the send in case of recall.
    const target = collabMeta?.execution
    const members = target && collabMeta.batchItems
      ? this.registry.liveTopicMembers(target, collabMeta.batchItems) : undefined
    const source = members && latestMember(members, item => item.activeTurn.topicExecution?.position)
    if (target && collabMeta.batchItems && !source) return result
    const alternate = source && source.msg !== msg ? source : undefined
    await this.host.topics
      ?.recordReplyDelivery({
        bot,
        msg: alternate?.msg ?? msg,
        creditedSources: members?.flatMap(item => item.activeTurn.topicExecution?.currentSources?.() ?? [item.msg]),
        sessionMode: decision.sessionMode,
        replyMode: decision.replyMode,
        routeKey,
        sessionId,
        ...(sent ? { sent } : {}),
        userText: alternate?.decision.userText ?? decision.userText,
        senderName: alternate ? alternate.senderName : collabMeta?.senderName,
        ...(collabMeta?.originHuman?.openId
          ? { originHumanOpenId: collabMeta.originHuman.openId }
          : {}),
        ...(collabMeta?.originHuman?.name
          ? { originHumanName: collabMeta.originHuman.name }
          : {}),
        execution: alternate?.activeTurn.topicExecution ?? target,
        ...(!alternate && collabMeta?.adoptedReaction ? { adoptedReaction: collabMeta.adoptedReaction } : {}),
      })
      .catch((err) => {
        // Non-fatal topic ledger / reaction sync error must never fail an already delivered reply.
        this.host.ctx.logger.warn(
          `[workmate][topics] recordReplyDelivery failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
    return result
  }

  private syncCollabTaskOnReplyDelivery(input: {
    readonly bot: LarkBotConfig
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly sessionId: string
    readonly sent: SendLarkReplyResult | undefined
    readonly groupConfig?: LarkGroupConfig
    readonly promotedFromScope?: string
    readonly startedMs?: number
    readonly senderName?: string
    readonly originHuman?: PeerCollabOriginHuman
  }): void {
    const { bot, msg, decision, sessionId, sent, groupConfig, promotedFromScope } = input
    if (msg.chatType !== 'group') return

    const sentThreadId = sent?.threadId?.trim() || undefined
    if (sentThreadId?.startsWith('omt_')) {
      const existingAnchor = this.host.store.findCollabTaskAnchorBySession?.(sessionId, msg.chatId)
      const oldAnchors = new Set<string>()
      const addCandidate = (raw: string | undefined) => {
        const clean = raw?.trim()
        if (!clean || clean === sentThreadId || clean.startsWith('omt_')) return
        if (clean === 'chat' || clean === 'p2p') return
        oldAnchors.add(clean)
      }
      addCandidate(sent?.rootId)
      addCandidate(existingAnchor)
      addCandidate(promotedFromScope)
      if (!msg.threadId) {
        addCandidate(msg.rootId)
        addCandidate(msg.replyAnchorMessageId)
        addCandidate(msg.messageId)
      }
      for (const oldAnchor of oldAnchors) {
        this.host.store.promoteCollabTaskAnchor?.(msg.chatId, oldAnchor, sentThreadId)
      }
    }

    const latestAnchor = this.host.store.findCollabTaskAnchorBySession?.(sessionId, msg.chatId)
    const resolved = resolveCanonicalTaskAnchor({
      ...(sentThreadId ? { sentThreadId } : {}),
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      ...(latestAnchor ? { existingAnchor: latestAnchor } : {}),
      ...(sent?.rootId ? { sentRootId: sent.rootId } : {}),
      ...(msg.rootId ? { rootId: msg.rootId } : {}),
      ...(msg.replyAnchorMessageId ? { replyAnchorMessageId: msg.replyAnchorMessageId } : {}),
      ...(sent?.messageId ? { sentMessageId: sent.messageId } : {}),
      ...(msg.messageId ? { messageId: msg.messageId } : {}),
    })
    if (!resolved) return

    const admitted = this.host.store.isCollabTaskSessionAdmitted?.({
      chatId: msg.chatId,
      chatType: 'group',
      taskAnchor: resolved.taskAnchor,
      ...(groupConfig ? { groupConfig } : {}),
      trigger: decision.trigger,
    })
    if (!admitted) return

    const now = Date.now()
    const initialTitle = deriveInitialCollabTaskTitle(decision.userText || msg.text, {
      hasImages: msg.imageKeys.length > 0,
    })
    const originSenderName =
      msg.senderType === 'user'
        ? input.senderName?.trim() || undefined
        : input.originHuman?.name?.trim() || undefined

    this.host.store.upsertCollabTaskSession?.({
      chatId: msg.chatId,
      taskAnchor: resolved.taskAnchor,
      sessionId,
      botId: bot.id,
      roleKind: 'member',
      sessionScope: decision.sessionMode,
      ...(msg.messageId ? { triggerMessageId: msg.messageId } : {}),
      ...(resolved.threadId ? { threadId: resolved.threadId } : {}),
      ...(initialTitle ? { title: initialTitle } : {}),
      agentPreset: decision.agentPreset,
      ...(decision.model ? { model: decision.model } : {}),
      ...(originSenderName ? { originSenderName } : {}),
      firstTurnAtMs: input.startedMs ?? now,
      lastActivityMs: now,
    })
  }

  collectReplyAliasKeys(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    sent: SendLarkReplyResult | undefined,
  ): string[] {
    if (msg.chatType !== 'group' || decision.sessionMode !== 'thread') return []
    const scopes = new Set<string>()
    if (sent?.rootId) scopes.add(sent.rootId)
    const threadId = sent?.threadId ?? msg.threadId
    if (threadId) scopes.add(threadId)
    if (decision.replyMode === 'new-topic' && !msg.threadId && msg.messageId) {
      scopes.add(msg.messageId)
    }
    if (decision.replyMode === 'chat' && sent?.messageId) {
      scopes.add(sent.messageId)
    }
    return [...scopes].map((scope) => buildRouteKey(bot.larkAppId, msg.chatId, scope))
  }

  // Only an explicit rebind (e.g. a delivered reminder) may move an existing alias.
  canAttachReplyAliases(routeKey: string, aliasKeys: readonly string[]): boolean {
    return aliasKeys.every(key => {
      const owner = this.host.store.getBinding(key)
      return !owner || owner.routeKey === routeKey
    })
  }

  private syncReplyRouteAliases(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    decision: AgentDecision,
    sent: SendLarkReplyResult | undefined,
    sessionId: string | undefined,
  ): { readonly routeKey: string; readonly promotedFromScope?: string } {
    if (msg.chatType !== 'group' || decision.sessionMode !== 'thread') {
      return { routeKey: decision.routeKey }
    }
    const existing = this.host.store.getBinding(decision.routeKey)
    if (!confirmedReplyId(msg, sent)) return { routeKey: decision.routeKey }
    if (existing && (existing.sessionId !== sessionId || existing.botId !== bot.id ||
        existing.chatId !== msg.chatId || existing.larkAppId !== bot.larkAppId)) {
      return { routeKey: decision.routeKey }
    }
    const aliasKeys = this.collectReplyAliasKeys(bot, msg, decision, sent)
    let targetRouteKey = existing?.routeKey ?? decision.routeKey
    if (!this.canAttachReplyAliases(targetRouteKey, aliasKeys)) return { routeKey: targetRouteKey }
    let promotedFromScope: string | undefined
    if (existing && sent?.threadId) {
      const existingNativeThreads = [existing.routeKey, ...(existing.aliasRouteKeys ?? [])]
        .map(extractRouteScope)
        .filter((scope) => scope.startsWith('omt_'))
      if (existingNativeThreads.length > 0 && !existingNativeThreads.includes(sent.threadId)) {
        // Invariant: never attach a second distinct native Feishu thread onto an existing thread binding.
        return { routeKey: existing.routeKey }
      }
      const promotedRootScope =
        sent.rootId || (decision.replyMode === 'new-topic' && !msg.threadId ? msg.messageId : undefined)
      const promotedRootKey = promotedRootScope
        ? buildRouteKey(bot.larkAppId, msg.chatId, promotedRootScope)
        : undefined
      if (
        existingNativeThreads.length === 0 &&
        promotedRootKey &&
        promotedRootKey !== existing.routeKey
      ) {
        const prevScope = extractRouteScope(existing.routeKey)
        const promoted = this.host.store.promoteBindingRoute(existing.routeKey, promotedRootKey)
        if (promoted) {
          targetRouteKey = promoted.routeKey
          promotedFromScope = prevScope
        }
      }
    }
    for (const aliasKey of aliasKeys) {
      this.host.store.bindRouteAlias(targetRouteKey, aliasKey)
    }
    return {
      routeKey: targetRouteKey,
      ...(promotedFromScope ? { promotedFromScope } : {}),
    }
  }
}
