import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { TurnAbortedError } from '../turn-runner.js'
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

interface TurnMatchCandidate {
  readonly botId: string
  readonly chatId?: string
  readonly routeKey?: string
  readonly sessionId?: string
  readonly messageId?: string
  readonly threadId?: string
  readonly rootId?: string
  readonly cotMessageId?: string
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

function resolveScopedFallbackMatches(
  registry: TurnStateRegistry,
  request: UserCancelTurnRequest,
): {
  readonly turns: ActiveTurnRecord[]
  readonly inflight: InflightCancelEntry[]
} {
  if (!request.chatId) return { turns: [], inflight: [] }

  if (request.chatType === 'p2p') {
    const turns = [...registry.activeTurns.values()].filter(
      (t) => !t.settled && t.botId === request.botId && t.chatId === request.chatId,
    )
    const inflight = registry
      .listInflightCancels()
      .filter((e) => e.botId === request.botId && e.chatId === request.chatId)
    return { turns, inflight }
  }

  // Group top-level fallback: handles `per_message` sessions and Feishu mobile clients
  // where clicking the CoT stop button inside a thread sends `@bot /stop` to top-level.
  // Scoped strictly to the same sender's most recent active run so other users' threads stay safe.
  if (
    request.chatType === 'group' &&
    !request.threadId &&
    !request.rootId &&
    request.senderOpenId
  ) {
    const senderTurns = [...registry.activeTurns.values()].filter(
      (t) =>
        !t.settled &&
        t.botId === request.botId &&
        t.chatId === request.chatId &&
        t.inboundMsg?.senderOpenId === request.senderOpenId,
    )
    if (senderTurns.length > 0) {
      senderTurns.sort((a, b) => b.startedAtMs - a.startedAtMs)
      const latest = senderTurns[0]!
      const related = senderTurns.filter(
        (t) =>
          t.routeKey === latest.routeKey ||
          (latest.sessionId !== undefined && t.sessionId === latest.sessionId),
      )
      return { turns: related, inflight: [] }
    }

    const senderInflight = registry
      .listInflightCancels()
      .filter(
        (e) =>
          e.botId === request.botId &&
          e.chatId === request.chatId &&
          e.senderOpenId === request.senderOpenId,
      )
    if (senderInflight.length > 0) {
      const latest = senderInflight[senderInflight.length - 1]!
      return { turns: [], inflight: [latest] }
    }
  }

  return { turns: [], inflight: [] }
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

  let matchedTurns = [...registry.activeTurns.values()].filter(
    (turn) =>
      !turn.settled &&
      matchesExactTarget(
        {
          botId: turn.botId,
          chatId: turn.chatId,
          routeKey: turn.routeKey,
          ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
          messageId: turn.messageId,
          ...(turn.inboundMsg?.threadId ? { threadId: turn.inboundMsg.threadId } : {}),
          ...(turn.inboundMsg?.rootId ? { rootId: turn.inboundMsg.rootId } : {}),
          ...(turn.cotMessageId ? { cotMessageId: turn.cotMessageId } : {}),
        },
        request,
        routeKeys,
        knownSessionId,
      ),
  )

  let matchedInflight = registry.listInflightCancels().filter((entry) =>
    matchesExactTarget(
      {
        botId: entry.botId,
        chatId: entry.chatId,
        ...(entry.routeKey ? { routeKey: entry.routeKey } : {}),
        messageId: entry.messageId,
        ...(entry.threadId ? { threadId: entry.threadId } : {}),
        ...(entry.rootId ? { rootId: entry.rootId } : {}),
      },
      request,
      routeKeys,
      knownSessionId,
    ),
  )

  if (matchedTurns.length === 0 && matchedInflight.length === 0) {
    const fallback = resolveScopedFallbackMatches(registry, request)
    matchedTurns = fallback.turns
    matchedInflight = fallback.inflight
  }

  const abortError = createUserCancelAbortError()
  const abortedControllers = new Set<AbortController>()
  const targetSessionIds = new Set<string>()
  const matchedTurnSessionIds = new Set<string>()
  const cotCloseTasks: Array<Promise<void>> = []
  if (knownSessionId) targetSessionIds.add(knownSessionId)

  let cancelledTurns = 0
  let closedCotBubbles = 0

  for (const turn of matchedTurns) {
    const hadHandoff = Boolean(turn.pendingHandoff)
    transitionTurnLifecycle(turn, 'cancelled_user')
    if (hadHandoff) {
      registry.persistActiveTurn(turn)
    }
    cancelledTurns += 1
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
    cancelledTurns += 1
  }

  // Also clear any non-active persisted pending turns matching exact route/session (e.g. mid-recovery).
  const activeTurnIds = new Set(registry.activeTurns.keys())
  const transport = host.connections.getTransport(request.botId)
  for (const pending of host.store.listPendingTurns()) {
    if (activeTurnIds.has(pending.id)) continue
    const matchesPending = matchesExactTarget(
      {
        botId: pending.botId,
        chatId: pending.chatId,
        routeKey: pending.routeKey,
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
        messageId: pending.messageId,
        ...(pending.inboundMsg?.threadId ? { threadId: pending.inboundMsg.threadId } : {}),
        ...(pending.inboundMsg?.rootId ? { rootId: pending.inboundMsg.rootId } : {}),
        ...(pending.cotMessageId ? { cotMessageId: pending.cotMessageId } : {}),
      },
      request,
      routeKeys,
      knownSessionId,
    )
    if (!matchesPending) continue
    cancelledTurns += 1
    host.store.deletePendingTurn(pending.id)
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
