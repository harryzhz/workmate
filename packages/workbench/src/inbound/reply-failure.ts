import type { AppsDeliveryError } from '../apps/delivery.js'
import { inferErrorCodeFromSummary } from '../observability-event-parsers.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import type { DeliverBatchReplyParams } from './reply-delivery.js'
import type { InboundPipelineHost } from './turn-state-registry.js'

/** Only channel failures cross this boundary. Never retain the SDK payload or the reply text. */
export class FinalReplyError extends Error {
  constructor(readonly outcome: 'rejected' | 'unknown' | 'recalled', confirmed = 0) {
    const prefix = confirmed ? `最终回复部分送达，已确认 ${confirmed} 段，后续分段` : '最终回复'
    const detail = outcome === 'rejected' ? '发送失败，渠道已拒绝' : '回执未知，无法确认送达'
    super(outcome === 'recalled' ? '目标消息已撤回（230006），已取消回复投递' : prefix + detail)
  }
}

export function recordClaimedReplyFailure(
  host: InboundPipelineHost,
  hydrator: InboundPayloadHydrator,
  params: DeliverBatchReplyParams,
  error: FinalReplyError | AppsDeliveryError,
): 'cancelled' | 'failed' {
  const { input, deliveryItem: item, normalizedQueueWaitMs, normalizedExecMs } = params
  const { bot, transport, acquired, effectiveDecision: decision, resolvedChatName, startedMs } = input
  const durationMs = Date.now() - startedMs
  const target = { botId: bot.id, chatId: item.msg.chatId, sessionId: acquired.sessionId }
  const ordinary = error instanceof FinalReplyError
  const cancelled = ordinary ? error.outcome === 'recalled' : error.retired
  if (ordinary && cancelled) item.activeTurn.reactionRemoved = true
  const chat = ordinary && resolvedChatName ? { chatName: resolvedChatName } : {}
  host.store.recordEvent({
    ...target, ...chat, traceId: item.traceId, routeKey: decision.routeKey, durationMs,
    kind: cancelled ? 'lifecycle' : 'error', summary: error.message,
  })
  if (cancelled) return 'cancelled'

  const sender = ordinary && item !== params.latestItem
    ? hydrator.resolveTelemetrySender(bot.id, transport, item.msg, item.senderName)
    : params.replySender
  host.store.recordMetric({
    ...target, ...chat, chatType: item.msg.chatType, trigger: decision.trigger,
    agentPreset: decision.agentPreset, latencyMs: durationMs, kind: 'error',
    errorSummary: error.message,
    errorCode: ordinary ? 'delivery_error' : inferErrorCodeFromSummary(error.message),
    ...(ordinary ? {
      ...sender,
      ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
      ...(decision.model ? { model: decision.model } : {}),
      queueWaitMs: normalizedQueueWaitMs, execMs: normalizedExecMs,
    } : {}),
  })
  return 'failed'
}
