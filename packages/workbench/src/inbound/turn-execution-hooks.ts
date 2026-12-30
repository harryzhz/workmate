import { createPreviewTurn } from '../apps/preview-turn.js'
import { appsTurn } from '../apps/turn.js'
import type { Session } from '@deepseek-ai/dsh-session'
import type { LarkBotConfig, LarkBotTransport } from '@workmate/channel-lark'
import type { TurnCotInputEvent } from '../cot-stream-controller.js'
import type { AgentDecision } from '../session-coordinator.js'
import type { RunTurnOptions } from '../turn-runner.js'
import type { TurnReplyDelivery } from './reply-delivery.js'
import type {
  ExecutingTurnContext,
  InboundPipelineHost,
  QueuedWorkerTurnItem,
  TurnStateRegistry,
} from './turn-state-registry.js'

export interface TurnCotPushTarget {
  push(event: TurnCotInputEvent): void
}

export interface TurnExecutionHooksHost extends Partial<Pick<InboundPipelineHost, 'store' | 'pendingQuestionForTurn' | 'appsAnswers'>> {
  readonly ctx: {
    readonly logger: {
      info(message: string): void
    }
  }
  readonly shutdownSignal: AbortSignal
  readonly isDisposed: () => boolean
}

export interface TurnExecutionHooksInput {
  readonly host: TurnExecutionHooksHost
  readonly registry: Pick<
    TurnStateRegistry,
    'touchActiveTurnActivity' | 'persistActiveTurn' | 'clearSessionTurnSilent'
  >
  readonly delivery: Pick<TurnReplyDelivery, 'createIntermediateDeliveryHandler'>
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly decision: AgentDecision
  readonly sessionId: string
  readonly session?: Session
  readonly batchItems: readonly QueuedWorkerTurnItem[]
  /** True when a merged prompt is replayed or the batch shrank during media preparation. */
  readonly mergedInput?: boolean
  readonly latestItem: QueuedWorkerTurnItem
  readonly executingTurnCtx: ExecutingTurnContext
  readonly cancelSignal: AbortSignal
  readonly cotController?: TurnCotPushTarget
  readonly traceId?: string
  readonly silenceLogLabel?: string
  readonly isSilenced: () => boolean
  readonly isBatchCancelled: () => boolean
  readonly onRoutePromoted: (nextRouteKey: string) => void
  /**
   * Optional caller-specific callback invoked as soon as the turn binds to
   * `(turn, userMessageId)`, before shared batch binding persistence runs
   * (e.g. hot-reload slot notification).
   */
  readonly onTurnBound?: (info: {
    readonly turn: number
    readonly userMessageId?: string
  }) => void
  /**
   * Optional caller-specific callback fired when a new user message is
   * submitted (used on live inbound execution; omitted on hot-reload reattach).
   */
  readonly onUserMessageSubmitted?: RunTurnOptions['onUserMessageSubmitted']
}

/**
 * Single authoritative factory assembling the shared turn-execution callback
 * contract for both live inbound turns (`InboundPipeline`) and lossless
 * hot-reload reattach (`runLiveTurnReattach`).
 *
 * Keeps mid-turn delivery gating (`sendIntermediateMessages`), CoT suppression,
 * activity heartbeat persistence, event-seq tracking, turn-binding persistence,
 * and stale silence invalidation strictly aligned across both execution paths.
 */
export function createTurnExecutionHooks(input: TurnExecutionHooksInput): RunTurnOptions {
  const {
    host,
    registry,
    delivery,
    bot,
    transport,
    decision,
    sessionId,
    session,
    batchItems,
    latestItem,
    executingTurnCtx,
    cancelSignal,
    cotController,
    traceId = latestItem.traceId,
    silenceLogLabel = 'turn',
    isSilenced,
    isBatchCancelled,
    onRoutePromoted,
    onTurnBound,
    onUserMessageSubmitted,
  } = input

  const isSuppressed = () => isSilenced() || isBatchCancelled()
  const mergedInput = input.mergedInput || batchItems.length > 1 || batchItems.some(item => item.activeTurn.mergedInput)

  const preview = mergedInput ? undefined : createPreviewTurn(input)
  if (preview) latestItem.activeTurn.preview = preview

  // Save the original input shape together with the submission ID, before followup can run.
  function persistBinding(userMessageId?: string, turn?: number) {
    for (const { activeTurn } of batchItems) {
      const changed = activeTurn.sessionId !== sessionId ||
        (turn !== undefined && activeTurn.targetTurn !== turn) ||
        (userMessageId && activeTurn.userMessageId !== userMessageId) ||
        (mergedInput && !activeTurn.mergedInput)
      if (!changed) continue
      activeTurn.sessionId = sessionId
      if (turn !== undefined) activeTurn.targetTurn = turn
      if (userMessageId) activeTurn.userMessageId = userMessageId
      if (mergedInput) activeTurn.mergedInput = true
      registry.persistActiveTurn(activeTurn)
    }
  }

  const intermediateHooks = decision.sendIntermediateMessages
    ? (() => {
        const midTurnHandler = delivery.createIntermediateDeliveryHandler({
          bot,
          transport,
          latestItem,
          decision,
          sessionId,
          ...(session ? { session } : {}),
          executingTurnCtx,
          isSuppressed,
          onRoutePromoted,
        })
        return {
          onIntermediate: midTurnHandler,
          onStandaloneReply: midTurnHandler,
        }
      })()
    : {}

  return {
    signal: host.shutdownSignal,
    ...(preview && {
      onPreviewInput: preview.input,
      onPreviewInvalidated: preview.stop,
    }),
    onAnswer: (answer) => {
      if (host.isDisposed() || isBatchCancelled()) return
      const turn = latestItem.activeTurn
      if (!mergedInput && !isSilenced() && turn.appsDelivery?.mode === 'explicit') turn.answer = answer
      if (!answer.redacted) return
      if (mergedInput || turn.appsDelivery?.mode === 'batch-text') {
        // Any member can survive a recall. Preserve the restriction on every pending row,
        // without replacing an existing single-recipient binding or retaining executable code.
        for (const { activeTurn } of batchItems) {
          if (activeTurn.appsDelivery) continue
          activeTurn.appsDelivery = appsTurn('batch-text', decision)
          registry.persistActiveTurn(activeTurn)
        }
        return
      }
      if (isSilenced()) return
      turn.answer = answer
      if (!turn.appsDelivery && latestItem.msg.senderType === 'user' && !latestItem.msg.localBusSynthetic &&
          ['mention', 'p2p', 'active-thread'].includes(decision.trigger)) {
        turn.appsDelivery = appsTurn('auto', decision)
        registry.persistActiveTurn(turn)
      }
    },
    cancelSignal,
    ...(cotController
      ? {
          onCotEvent: (ev: TurnCotInputEvent) => {
            if (isSuppressed() || host.isDisposed()) return
            cotController.push(ev)
          },
        }
      : {}),
    onUserMessageSubmitted: userMessageId => {
      onUserMessageSubmitted?.(userMessageId)
      persistBinding(userMessageId)
    },
    onTurnBound: (info) => {
      onTurnBound?.(info)
      persistBinding(info.userMessageId, info.turn)
    },
    onEventSeq: (seq) => {
      for (const item of batchItems) {
        if (item.activeTurn.lastEventSeq === undefined || seq > item.activeTurn.lastEventSeq) {
          item.activeTurn.lastEventSeq = seq
        }
      }
    },
    onActivity: (timestampMs) => {
      for (const item of batchItems) {
        registry.touchActiveTurnActivity(item.activeTurn, timestampMs)
      }
    },
    onSilenceInvalidated: (cause) => {
      if (registry.clearSessionTurnSilent(sessionId)) {
        host.ctx.logger.info(
          `[workmate][trace=${traceId}][bot=${bot.id}][session=${sessionId}] cleared stale ${silenceLogLabel} silence flag (${cause})`,
        )
      }
    },
    onUnsentSubstantiveChange: (text) => {
      for (const item of batchItems) {
        item.activeTurn.unsentSubstantiveReply = text
      }
    },
    ...intermediateHooks,
  }
}
