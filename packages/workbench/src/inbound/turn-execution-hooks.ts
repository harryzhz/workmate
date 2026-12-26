import { directLive } from '../live.js'
import { LiveStream } from '../live/stream.js'
import type { Session } from '@deepseek-ai/dsh-session'
import type { LarkBotConfig, LarkBotTransport } from '@workmate/channel-lark'
import type { TurnCotInputEvent } from '../cot-stream-controller.js'
import type { AgentDecision } from '../session-coordinator.js'
import type { RunTurnOptions } from '../turn-runner.js'
import type { TurnReplyDelivery } from './reply-delivery.js'
import type {
  ExecutingTurnContext,
  QueuedWorkerTurnItem,
  TurnStateRegistry,
} from './turn-state-registry.js'

export interface TurnCotPushTarget {
  push(event: TurnCotInputEvent): void
}

export interface TurnExecutionHooksHost {
  readonly liveAnswers?: import('../live/service.js').LiveService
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

  const { msg } = latestItem
  const liveStream = host.liveAnswers && batchItems.length === 1 &&
    directLive(bot, msg, decision) === 'explicit' && transport.state?.cardCallback?.status !== 'missing'
    ? new LiveStream({
      service: host.liveAnswers, bot, msg, session: sessionId, transport, replyMode: decision.replyMode,
      // Batch listeners end with generation. The original message remains
      // registered for /stop until this single answer finishes delivery.
      signal: AbortSignal.any([cancelSignal, latestItem.cancelController.signal]),
      suppressed: () => isSuppressed() || host.isDisposed(),
      warn: message => host.ctx.logger.info('[workmate] ' + message),
    }) : undefined
  if (liveStream) latestItem.activeTurn.liveStream = liveStream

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
    liveStream,
    onLive: (proposal) => {
      if (batchItems.length === 1 && !isSuppressed() && !host.isDisposed()) latestItem.activeTurn.live = proposal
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
    ...(onUserMessageSubmitted ? { onUserMessageSubmitted } : {}),
    onTurnBound: (info) => {
      onTurnBound?.(info)
      for (const item of batchItems) {
        let changed = false
        if (item.activeTurn.sessionId !== sessionId) {
          item.activeTurn.sessionId = sessionId
          changed = true
        }
        if (item.activeTurn.targetTurn !== info.turn) {
          item.activeTurn.targetTurn = info.turn
          changed = true
        }
        if (info.userMessageId && item.activeTurn.userMessageId !== info.userMessageId) {
          item.activeTurn.userMessageId = info.userMessageId
          changed = true
        }
        if (changed) registry.persistActiveTurn(item.activeTurn)
      }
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
