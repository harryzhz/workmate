import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { TurnAbortedError } from '../turn-runner.js'
import type { LarkPendingTurn } from '../types.js'
import type { TurnReplyDelivery } from './reply-delivery.js'
import {
  closePendingTurnOrphanCot,
  transitionTurnLifecycle,
  type ActiveTurnRecord,
  type InboundPipelineHost,
  type InflightCancelEntry,
  type TurnStateRegistry,
} from './turn-state-registry.js'

export const USER_CANCEL_COT_NOTICE = '任务已手动停止'
const USER_CANCEL_COT_CLOSE_TIMEOUT_MS = 1_500

export function createUserCancelAbortError(): TurnAbortedError {
  return new TurnAbortedError('user', '本轮执行已被手动停止')
}

export interface UserCancelTurnRequest {
  readonly botId: string
  readonly chatId?: string
  readonly chatType?: 'p2p' | 'group' | string
  readonly routeKey: string
  readonly sessionId?: string
  readonly threadId?: string
  readonly rootId?: string
  readonly parentId?: string
  readonly senderOpenId?: string
}

export interface UserCancelTurnResult {
  readonly cancelledTurns: number
  readonly cancelledAgent: boolean
  /** Number of in-flight same-host `peer ask` tasks cancelled (originated by or targeting this bot). */
  readonly cancelledAsks?: number
  /** Number of visible native Feishu CoT bubbles confirmed closed as interrupted. */
  readonly closedCotBubbles?: number
}

type TurnMatchCandidate = Pick<InflightCancelEntry,
  'botId' | 'chatId' | 'routeKey' | 'sessionId' | 'messageId' | 'threadId' | 'rootId' |
  'cotMessageId' | 'senderOpenId' | 'startedAtMs'>

function turnTarget(turn: ActiveTurnRecord | LarkPendingTurn): TurnMatchCandidate {
  const { botId, chatId, routeKey, sessionId, messageId, cotMessageId, startedAtMs, inboundMsg } = turn
  return { botId, chatId, routeKey, sessionId, messageId, cotMessageId, startedAtMs,
    threadId: inboundMsg?.threadId, rootId: inboundMsg?.rootId, senderOpenId: inboundMsg?.senderOpenId }
}

function matchesExactTarget(
  candidate: TurnMatchCandidate,
  request: UserCancelTurnRequest,
  routeKeys: ReadonlySet<string>,
  knownSessionId?: string,
): boolean {
  if (candidate.botId !== request.botId) return false
  if (candidate.routeKey && routeKeys.has(candidate.routeKey)) return true
  if (knownSessionId && candidate.sessionId && candidate.sessionId === knownSessionId) return true
  if (!request.chatId || candidate.chatId !== request.chatId) return false
  if (request.threadId && candidate.threadId === request.threadId) return true
  if (
    request.rootId &&
    (candidate.rootId === request.rootId || candidate.messageId === request.rootId)
  ) {
    return true
  }
  if (
    request.parentId &&
    (candidate.cotMessageId === request.parentId || candidate.messageId === request.parentId)
  ) {
    return true
  }
  return false
}

function scopedFallback(
  request: UserCancelTurnRequest,
  candidates: readonly TurnMatchCandidate[],
): (candidate: TurnMatchCandidate) => boolean {
  const sameChat = (target: TurnMatchCandidate) =>
    target.botId === request.botId && target.chatId === request.chatId
  if (!request.chatId) return () => false
  if (request.chatType === 'p2p') return sameChat

  // Mobile Feishu can send a thread's stop action at group top level. Rank by
  // original turn start, not when its reply happened to launch a background job.
  if (request.chatType !== 'group' || request.threadId || request.rootId || request.parentId ||
      !request.senderOpenId) return () => false
  const sameSender = (target: TurnMatchCandidate) =>
    sameChat(target) && target.senderOpenId === request.senderOpenId
  // A waiting controller is registered before its route is finalized. Prefer
  // the original start and resolved route from its active turn or Apps job.
  const runs = new Map<string, TurnMatchCandidate>()
  for (const target of candidates) {
    if (sameSender(target)) runs.set(target.messageId, target)
  }
  let latest: TurnMatchCandidate | undefined
  for (const target of runs.values()) {
    if (!latest || target.startedAtMs >= latest.startedAtMs) latest = target
  }
  if (!latest) return () => false
  const { routeKey, sessionId, messageId } = latest
  return target => sameSender(target) && (target.messageId === messageId ||
    (!!routeKey && target.routeKey === routeKey) || (!!sessionId && target.sessionId === sessionId))
}

/**
 * Immediately cancels all matching in-flight / queued turns for a user `/stop` or `/cancel`
 * command: marks turns user-cancelled, aborts their signals, sends `agent.cancel({ kind: 'user' })`,
 * and transitions any open native Feishu CoT bubble to `interrupted` before replying.
 */
export async function cancelTurnsByUserRequest(
  host: InboundPipelineHost,
  registry: TurnStateRegistry,
  delivery: TurnReplyDelivery,
  request: UserCancelTurnRequest,
): Promise<UserCancelTurnResult> {
  if (host.isDisposed()) return { cancelledTurns: 0, cancelledAgent: false }

  const binding = host.store.getBinding(request.routeKey)
  const knownSessionId = request.sessionId || binding?.sessionId
  const routeKeys = new Set<string>([request.routeKey])
  if (binding) {
    routeKeys.add(binding.routeKey)
    for (const alias of binding.aliasRouteKeys ?? []) {
      routeKeys.add(alias)
    }
  }

  // Choose one scope before aborting anything. An exact Apps or recovery hit
  // must prevent a separate fallback from stopping a different ordinary turn.
  const exact = (candidate: TurnMatchCandidate) => matchesExactTarget(candidate, request, routeKeys, knownSessionId)
  const turns = [...registry.activeTurns.values()].filter(turn =>
    !turn.settled && !turn.cancelledByUser && !turn.cancelController?.signal.aborted)
  const inflight = registry.listInflightCancels().filter(entry => !entry.controller.signal.aborted)
  const pendingTurns = host.store.listPendingTurns().filter(turn =>
    !registry.activeTurns.has(turn.id) && exact(turnTarget(turn)))
  const jobs = host.appsAnswers?.jobs
  const candidates = [...inflight, ...turns.map(turnTarget), ...(jobs?.cancellationTargets() ?? [])]
  const matches = pendingTurns.length || candidates.some(exact) ? exact : scopedFallback(request, candidates)
  const matchedTurns = turns.filter(turn => matches(turnTarget(turn)))
  const matchedInflight = inflight.filter(matches)

  const abortError = createUserCancelAbortError()
  const abortedControllers = new Set<AbortController>()
  const targetSessionIds = new Set<string>()
  const matchedTurnSessionIds = new Set<string>()
  const cotCloseTasks: Array<Promise<void>> = []
  if (knownSessionId) targetSessionIds.add(knownSessionId)

  const cancelledMessages = new Set<string>()
  let closedCotBubbles = 0

  for (const turn of matchedTurns) {
    const hadHandoff = Boolean(turn.pendingHandoff)
    transitionTurnLifecycle(turn, 'cancelled_user')
    if (hadHandoff) {
      registry.persistActiveTurn(turn)
    }
    cancelledMessages.add(turn.messageId)
    if (turn.sessionId) {
      targetSessionIds.add(turn.sessionId)
      matchedTurnSessionIds.add(turn.sessionId)
    }
    if (turn.cancelController && !turn.cancelController.signal.aborted) {
      abortedControllers.add(turn.cancelController)
      turn.cancelController.abort(abortError)
    }
    if (turn.cotController || (turn.cotId && turn.cotMessageId)) {
      cotCloseTasks.push(
        delivery
          .closeTurnCot(turn, 'interrupted', {
            notice: USER_CANCEL_COT_NOTICE,
            timeoutMs: USER_CANCEL_COT_CLOSE_TIMEOUT_MS,
          })
          .then((closed) => {
            if (closed) closedCotBubbles += 1
          })
          .catch(() => {
            // CoT closure is cosmetic; never block /stop acknowledgement.
          }),
      )
    }
  }

  for (const entry of matchedInflight) {
    if (abortedControllers.has(entry.controller) || entry.controller.signal.aborted) continue
    abortedControllers.add(entry.controller)
    entry.controller.abort(abortError)
    cancelledMessages.add(entry.messageId)
  }

  // An Apps job can briefly overlap both the main turn and its inbound
  // controller. Signal each live owner, count the original request only once.
  jobs?.cancel(candidate => {
    if (!matches(candidate)) return false
    cancelledMessages.add(candidate.messageId)
    return true
  })

  const transport = host.connections.getTransport(request.botId)
  for (const pending of pendingTurns) {
    cancelledMessages.add(pending.messageId)
    host.store.deletePendingTurn(pending.id, 'interrupted')
    if (pending.reactionId && transport) {
      void transport.removeReaction(pending.messageId, pending.reactionId).catch(() => {
        // Best-effort cleanup of stale reaction.
      })
    }
    if (pending.cotId && pending.cotMessageId && transport) {
      cotCloseTasks.push(
        closePendingTurnOrphanCot(transport, pending, 'error', USER_CANCEL_COT_NOTICE)
          .then((closed) => {
            if (closed) closedCotBubbles += 1
          })
          .catch(() => {
            // Best-effort cleanup of persisted CoT bubble.
          }),
      )
    }
    host.store.recordEvent({
      botId: pending.botId,
      chatId: pending.chatId,
      ...(pending.chatName ? { chatName: pending.chatName } : {}),
      routeKey: pending.routeKey,
      ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
      ...(pending.traceId ? { traceId: pending.traceId } : {}),
      kind: 'lifecycle',
      summary: '用户手动停止，已取消待恢复轮次',
    })
  }

  const cancelledTurns = cancelledMessages.size
  let cancelledAgent = false
  let cancelledAsks = host.cancelQuestions?.({
    botId: request.botId,
    ...(knownSessionId ? { sessionId: knownSessionId } : { routeKey: request.routeKey }),
  }) ?? 0
  for (const sessionId of targetSessionIds) {
    cancelledAsks += host.peerCollab?.cancelSessionLocalAsks?.(sessionId) ?? 0
    const liveAgent =
      host.sessions.getActor(sessionId)?.handle?.agent ??
      host.ctx.agents.get(brandString<SessionId>(sessionId))
    if (!liveAgent) continue
    const isRunning = liveAgent.status === 'running'
    if (isRunning || matchedTurnSessionIds.has(sessionId)) {
      try {
        liveAgent.cancel({ kind: 'user' })
      } catch {
        // Agent may already be disposing; proceed cleanly.
      }
      if (isRunning) {
        cancelledAgent = true
      }
    }
  }

  if (
    request.chatType === 'group' &&
    request.chatId &&
    host.peerCollab?.cancelTargetBotLocalAsks
  ) {
    const threadAnchors = [request.rootId, request.threadId, request.parentId]
      .map((v) => v?.trim() ?? '')
      .filter(Boolean)
    const targetOpenId = transport?.state?.botOpenId?.trim() || undefined
    cancelledAsks += host.peerCollab.cancelTargetBotLocalAsks({
      chatId: request.chatId,
      targetBotId: request.botId,
      ...(targetOpenId ? { targetOpenId } : {}),
      ...(threadAnchors.length > 0 ? { threadAnchors } : {}),
      reason: '单点 /stop 停止该伙伴正在执行的后台问询',
    })
  }

  if (cotCloseTasks.length > 0) {
    await Promise.all(cotCloseTasks)
  }

  if (cancelledTurns > 0 || cancelledAgent || cancelledAsks > 0) {
    host.ctx.logger.info(
      `[workmate][bot=${request.botId}][route=${request.routeKey}] user requested stop; cancelled ${cancelledTurns} turn(s)${cancelledAsks > 0 ? `, ${cancelledAsks} peer ask(s)` : ''}${cancelledAgent ? ' (live agent signalled)' : ''}`,
    )
  }

  return {
    cancelledTurns,
    cancelledAgent,
    ...(cancelledAsks > 0 ? { cancelledAsks } : {}),
    closedCotBubbles,
  }
}
