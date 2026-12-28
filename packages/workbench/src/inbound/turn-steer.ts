import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {
  InboundLarkMessage,
  LarkBotConfig,
  LarkBotTransport,
} from '@workmate/channel-lark'
import type { AcquiredAgent, AgentDecision } from '../session-coordinator.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import {
  canSilenceTurnByControl,
  type ActiveTurnRecord,
  type ExecutingTurnContext,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
  type TurnStateRegistry,
} from './turn-state-registry.js'

export const STEER_ACK_REACTION_EMOJI = 'OK'
export const STEER_QUEUED_REACTION_EMOJI = 'OneSecond'
export const QUEUED_WAIT_FEEDBACK_DELAY_MS = 15_000

const QUEUED_WAIT_FEEDBACK_TRIGGERS = new Set(['p2p', 'mention', 'active-thread'])

export interface QueuedTurnWaitFeedbackHandle {
  readonly stop: () => Promise<void>
}

/**
 * Attaches a transient queued-wait reaction (`STEER_QUEUED_REACTION_EMOJI`) when an
 * interactive turn (`@mention` / `p2p` / `active-thread`) stays blocked waiting for
 * a session or runtime slot beyond `delayMs` (default 15s), and removes it as soon as
 * `stop()` is invoked upon slot acquisition, coalescing, cancellation, or shutdown.
 */
export function startQueuedTurnWaitFeedback(input: {
  readonly transport: Pick<LarkBotTransport, 'addReaction' | 'removeReaction'>
  readonly msg: Pick<InboundLarkMessage, 'messageId' | 'localBusSynthetic'>
  readonly decision: Pick<AgentDecision, 'trigger' | 'receivedReactionEmoji'>
  readonly activeTurn: Pick<
    ActiveTurnRecord,
    'settled' | 'reactionRemoved' | 'queuedReactionApplied' | 'topicExecution'
  >
  readonly isDisposed: () => boolean
  readonly isAborted?: () => boolean
  readonly delayMs?: number
}): QueuedTurnWaitFeedbackHandle {
  const noop: QueuedTurnWaitFeedbackHandle = { stop: async () => {} }
  if (input.msg.localBusSynthetic || !input.msg.messageId) return noop
  if (!QUEUED_WAIT_FEEDBACK_TRIGGERS.has(input.decision.trigger)) return noop
  if (input.decision.receivedReactionEmoji === STEER_QUEUED_REACTION_EMOJI) return noop
  if (input.activeTurn.queuedReactionApplied) return noop

  const delayMs = input.delayMs ?? QUEUED_WAIT_FEEDBACK_DELAY_MS
  if (!Number.isFinite(delayMs) || delayMs < 0) return noop

  let stopped = false
  let addedReactionId: string | undefined
  let inFlightAdd: Promise<void> | undefined
  let stopPromise: Promise<void> | undefined

  const shouldSkipFeedback = (): boolean =>
    stopped ||
    input.activeTurn.settled ||
    input.activeTurn.reactionRemoved ||
    input.activeTurn.topicExecution?.isLive() === false ||
    Boolean(input.activeTurn.queuedReactionApplied) ||
    input.isDisposed() ||
    Boolean(input.isAborted?.())

  const timer = setTimeout(() => {
    if (shouldSkipFeedback()) return
    inFlightAdd = input.transport
      .addReaction(input.msg.messageId, STEER_QUEUED_REACTION_EMOJI)
      .then(async (reactionId) => {
        if (!reactionId) return
        if (shouldSkipFeedback()) {
          // Turn left queue or settled while addReaction was in flight; remove immediately to avoid orphan emoji.
          await input.transport.removeReaction(input.msg.messageId, reactionId).catch(() => {})
          return
        }
        addedReactionId = reactionId
      })
      .catch(() => {
        // Non-critical visual feedback; never interfere with queued turn execution.
      })
  }, delayMs)
  timer.unref?.()

  return {
    stop: (): Promise<void> => {
      if (stopPromise) return stopPromise
      stopped = true
      clearTimeout(timer)
      stopPromise = (async () => {
        if (inFlightAdd) {
          await inFlightAdd
        }
        const rid = addedReactionId
        addedReactionId = undefined
        if (rid) {
          // Non-critical visual feedback cleanup when leaving the queue.
          await input.transport.removeReaction(input.msg.messageId, rid).catch(() => {})
        }
      })()
      return stopPromise
    },
  }
}

export type ExplicitSteerDeferReason =
  | 'cross_sender'
  | 'ambiguous_actor'
  | 'non_human_sender'
  | 'turn_not_steerable'
  | 'runtime_fallback'

interface ExplicitSteerDeferMeta {
  readonly auditDetail: string
  readonly feishuNotice?: string
}

const EXPLICIT_STEER_DEFER_META: Readonly<Record<ExplicitSteerDeferReason, ExplicitSteerDeferMeta>> = {
  cross_sender: {
    auditDetail: '跨成员身份隔离（当前轮次由其他成员发起）',
    feishuNotice:
      '当前轮次由其他成员发起，因成员身份隔离暂不支持跨人中途补充，已转为排队等待本轮完成后执行（如需立即中止当前轮次，可发送 /stop）。',
  },
  ambiguous_actor: {
    auditDetail: '成员身份隔离（当前或来信身份无法唯一归属）',
    feishuNotice:
      '当前轮次或消息发送人身份受成员身份隔离限制，暂不支持中途补充，已转为排队等待本轮完成后执行。',
  },
  non_human_sender: {
    auditDetail: '成员身份隔离（非人类发送人）',
    feishuNotice: '非人类发送人受成员身份隔离限制，暂不支持中途补充，已转为排队等待本轮完成后执行。',
  },
  turn_not_steerable: {
    auditDetail: '当前轮次暂不可中途注入',
  },
  runtime_fallback: {
    auditDetail: '当前运行时不支持中途注入或本轮即将结束',
  },
}

interface LiveSteerableAgent {
  trySteerActiveTurn(message: UserMessage): Promise<'steered' | 'fallback'>
}

function hasLiveSteerMethod(agent: Agent): agent is Agent & LiveSteerableAgent {
  return typeof (agent as Partial<LiveSteerableAgent>).trySteerActiveTurn === 'function'
}

function isExternalAgentInstance(agent: Agent): boolean {
  const candidate = agent as {
    readonly isExternalAgent?: unknown
    readonly disposeExternal?: unknown
  }
  return candidate.isExternalAgent === true || typeof candidate.disposeExternal === 'function'
}

/**
 * Attempts to inject a supplemental user message directly into an actively running Agent turn
 * without leaving an orphaned inbox entry if the turn has already settled.
 */
export async function trySteerLiveAgent(
  agent: Agent,
  userMessage: UserMessage,
): Promise<'steered' | 'fallback'> {
  if (hasLiveSteerMethod(agent)) {
    return await agent.trySteerActiveTurn(userMessage)
  }

  // Legacy external agents surviving a hot-reload from pre-steer bundles lack `trySteerActiveTurn`;
  // never fall through to native `agent.steer()`, which would only enqueue in `inbox['next-step']`
  // without live mid-turn injection and could orphan the next turn's reply.
  if (isExternalAgentInstance(agent)) {
    return 'fallback'
  }

  if (agent.status !== 'running' || typeof agent.steer !== 'function') {
    return 'fallback'
  }

  agent.steer(userMessage)
  // Native ReactLoopAgent synchronously consumes `next-step` before closing the current turn
  // unless the turn was already aborting/settling in the same tick. Verify on the next microtask
  // and roll back cleanly if the agent became idle without claiming this message.
  await Promise.resolve()
  if (agent.status !== 'running') {
    const stillQueued = agent.inbox?.nextStep?.some((m) => m.id === userMessage.id)
    if (stillQueued) {
      agent.inbox.remove(userMessage.id)
      return 'fallback'
    }
  }
  return 'steered'
}

export interface AttemptMidTurnSteerInput {
  readonly host: InboundPipelineHost
  readonly registry: TurnStateRegistry
  readonly hydrator: InboundPayloadHydrator
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly decision: AgentDecision
  readonly acquired: AcquiredAgent
  readonly selfItem: QueuedWorkerTurnItem
  readonly activeTurn: ActiveTurnRecord
  readonly resolvedChatName?: string
  readonly isRecovery: boolean
}

/**
 * Attempts to bypass the blocking session turn queue and inject an eligible supplemental
 * message directly into the session's currently executing Feishu turn.
 *
 * Returns `true` when the supplement was confirmed injected (cleaning up standalone pending
 * turn state and acknowledging the message in Feishu); returns `false` when the caller must
 * continue down the regular turn/queue path so no message is ever dropped.
 */
function resolveCanonicalSteerActorKey(
  host: InboundPipelineHost,
  botId: string,
  turn: ExecutingTurnContext,
): string | undefined {
  if (turn.originHumanAmbiguous) return undefined
  const isPeerDelegated =
    (turn.trigger === 'peer-ask' || turn.trigger === 'peer-collab') &&
    Boolean(turn.originHumanUnionId?.trim() || turn.originHumanOpenId?.trim())

  if (!isPeerDelegated && (turn.batchAllHuman === false || (turn.senderType && turn.senderType !== 'user'))) {
    return undefined
  }
  const distinctUnionIds = new Set(
    (turn.batchSenderUnionIds ?? []).map((id) => id.trim()).filter(Boolean),
  )
  const distinctOpenIds = new Set(
    (turn.batchSenderOpenIds ?? []).map((id) => id.trim()).filter(Boolean),
  )
  if (distinctUnionIds.size > 1 || distinctOpenIds.size > 1) return undefined

  const rawUnion = isPeerDelegated ? turn.originHumanUnionId : turn.senderUnionId
  const rawOpen = isPeerDelegated ? turn.originHumanOpenId : turn.senderOpenId
  const canonical = host.identity?.resolveCanonicalMemberId({
    botId,
    ...(rawUnion ? { unionId: rawUnion } : {}),
    ...(rawOpen ? { openId: rawOpen } : {}),
  })
  return canonical?.unionId?.trim() || rawUnion?.trim() || rawOpen?.trim() || undefined
}

function resolveCrossSenderSteerDeferReason(
  host: InboundPipelineHost,
  botId: string,
  executingTurn: ExecutingTurnContext,
  msg: InboundLarkMessage,
): 'cross_sender' | 'ambiguous_actor' | 'non_human_sender' | undefined {
  // Keep a self-answer isolated even if normal sender-based queue splitting is disabled.
  if (executingTurn.questionMember) return 'ambiguous_actor'
  const identityConfig = host.identity?.getConfig()
  if (!identityConfig?.enabled || !identityConfig.splitBatchBySender) return undefined
  if (msg.senderType !== 'user') return 'non_human_sender'

  const activeActorKey = resolveCanonicalSteerActorKey(host, botId, executingTurn)
  if (!activeActorKey) return 'ambiguous_actor'

  const incomingCanonical = host.identity?.resolveCanonicalMemberId({
    botId,
    ...(msg.senderUnionId ? { unionId: msg.senderUnionId } : {}),
    ...(msg.senderOpenId ? { openId: msg.senderOpenId } : {}),
  })
  const incomingActorKey =
    incomingCanonical?.unionId?.trim() ||
    msg.senderUnionId?.trim() ||
    msg.senderOpenId?.trim() ||
    ''
  if (!incomingActorKey) return 'ambiguous_actor'
  return incomingActorKey !== activeActorKey ? 'cross_sender' : undefined
}

async function swapActiveTurnQueuedReaction(input: AttemptMidTurnSteerInput): Promise<void> {
  const { host, registry, transport, msg, decision, activeTurn } = input
  const shouldSkip = () => activeTurn.settled || activeTurn.reactionRemoved ||
    host.isDisposed() || activeTurn.topicExecution?.isLive() === false
  if (shouldSkip()) return
  const keepExistingQueued =
    Boolean(activeTurn.reactionId) &&
    !activeTurn.reactionRemoved &&
    decision.receivedReactionEmoji === STEER_QUEUED_REACTION_EMOJI
  if (keepExistingQueued) {
    activeTurn.queuedReactionApplied = true
    return
  }

  const prevReactionId = !activeTurn.reactionRemoved ? activeTurn.reactionId : undefined
  if (prevReactionId) {
    delete activeTurn.reactionId
    // Non-critical reaction swap; ignore transient Feishu API errors so queuing proceeds.
    await transport.removeReaction(msg.messageId, prevReactionId).catch(() => {})
  }
  if (shouldSkip()) {
    if (prevReactionId && activeTurn.id && registry.activeTurns.has(activeTurn.id)) {
      registry.persistActiveTurn(activeTurn)
    }
    return
  }

  // Non-critical reaction swap; ignore transient Feishu API errors so queuing proceeds.
  const nextReactionId = await transport
    .addReaction(msg.messageId, STEER_QUEUED_REACTION_EMOJI)
    .catch(() => undefined)
  if (nextReactionId) {
    if (shouldSkip()) {
      // Turn settled while addReaction was in flight; clean up to avoid leaving an orphan emoji.
      await transport.removeReaction(msg.messageId, nextReactionId).catch(() => {})
      return
    }
    activeTurn.reactionId = nextReactionId
    activeTurn.queuedReactionApplied = true
  }
  if ((prevReactionId || nextReactionId) && activeTurn.id && registry.activeTurns.has(activeTurn.id)) {
    registry.persistActiveTurn(activeTurn)
  }
}

async function notifyDeferredExplicitSteer(
  input: AttemptMidTurnSteerInput,
  sessionId: string,
  reason: ExplicitSteerDeferReason,
): Promise<void> {
  const { host, hydrator, bot, transport, msg, decision, acquired, selfItem, activeTurn, resolvedChatName } =
    input
  if (decision.steerMode !== 'explicit' || activeTurn.settled || host.isDisposed()) return

  const meta = EXPLICIT_STEER_DEFER_META[reason]
  host.store.recordEvent({
    botId: bot.id,
    chatId: msg.chatId,
    ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
    routeKey: decision.routeKey,
    sessionId,
    traceId: selfItem.traceId,
    kind: 'lifecycle',
    summary: `中途补充（/steer）已转排队：${meta.auditDetail}`,
  })

  if (msg.localBusSynthetic || !msg.messageId) return
  await swapActiveTurnQueuedReaction(input)

  if (
    !meta.feishuNotice ||
    activeTurn.settled ||
    host.isDisposed() ||
    typeof transport.sendReply !== 'function'
  ) {
    return
  }
  const noticeReplyMode =
    !msg.threadId && decision.replyMode === 'new-topic' ? 'reply' : decision.replyMode
  // Non-critical user feedback; failure must not block queuing the deferred /steer turn.
  const sent = await transport
    .sendReply({
      chatId: msg.chatId,
      replyToMessageId: msg.replyAnchorMessageId || msg.messageId,
      replyMode: noticeReplyMode,
      text: meta.feishuNotice,
    })
    .catch(() => undefined)
  if (sent?.messageId) {
    hydrator.recordSentLarkMessage(sessionId, acquired.agent.session, sent.messageId)
  }
}

async function ackSteeredTurnReaction(input: AttemptMidTurnSteerInput): Promise<void> {
  const { transport, msg, decision, activeTurn } = input
  if (msg.localBusSynthetic || !msg.messageId || activeTurn.topicExecution?.isLive() === false) return
  const keepExistingAck =
    Boolean(activeTurn.reactionId) &&
    decision.receivedReactionEmoji === STEER_ACK_REACTION_EMOJI
  if (keepExistingAck) {
    activeTurn.reactionRemoved = true
    return
  }
  if (!activeTurn.reactionRemoved && activeTurn.reactionId) {
    activeTurn.reactionRemoved = true
    // Non-critical reaction cleanup; ignore transient Feishu API errors after steer succeeds.
    await transport.removeReaction(msg.messageId, activeTurn.reactionId).catch(() => {})
  }
  // Non-critical ack reaction; ignore transient Feishu API errors after steer succeeds.
  await transport.addReaction(msg.messageId, STEER_ACK_REACTION_EMOJI).catch(() => {})
}

export async function attemptMidTurnSteer(input: AttemptMidTurnSteerInput): Promise<boolean> {
  const {
    host,
    registry,
    hydrator,
    bot,
    transport,
    msg,
    decision,
    acquired,
    selfItem,
    activeTurn,
    resolvedChatName,
    isRecovery,
  } = input

  if (isRecovery || !decision.steerMode || decision.swarmMode === 'one-shot') return false
  if (acquired.isNew || activeTurn.settled || host.isDisposed()) return false

  const sessionId = acquired.sessionId
  const actor = host.sessions.getActor(sessionId)
  if (!actor || actor.state !== 'running') return false
  const initialExecTurn = registry.executingTurnBySession.get(sessionId)
  if (!initialExecTurn || acquired.agent.status !== 'running') {
    await notifyDeferredExplicitSteer(input, sessionId, 'turn_not_steerable')
    return false
  }
  const initialIdentityDefer = resolveCrossSenderSteerDeferReason(host, bot.id, initialExecTurn, msg)
  if (initialIdentityDefer) {
    await notifyDeferredExplicitSteer(input, sessionId, initialIdentityDefer)
    return false
  }

  const content = await hydrator.buildMidTurnSteerContent(
    transport,
    selfItem,
    sessionId,
    acquired.agent.session,
  )
  if (activeTurn.settled || host.isDisposed() || registry.isThreadRetired(activeTurn.cancelController?.signal)) return false
  const liveExecTurn = registry.executingTurnBySession.get(sessionId)
  if (!liveExecTurn || acquired.agent.status !== 'running') {
    if (host.sessions.getActor(sessionId)?.state === 'running') {
      await notifyDeferredExplicitSteer(input, sessionId, 'turn_not_steerable')
    }
    return false
  }
  const liveIdentityDefer = resolveCrossSenderSteerDeferReason(host, bot.id, liveExecTurn, msg)
  if (liveIdentityDefer) {
    await notifyDeferredExplicitSteer(input, sessionId, liveIdentityDefer)
    return false
  }

  const userMessage = createUserMessage({ content, source: { kind: 'user' } })

  // Taint the live ExecutingTurnContext BEFORE injecting the steered message so there is
  // zero race window for a non-admin or bot `/steer` to piggyback on an admin's CLI privileges.
  const rollbackExecTurn = registry.taintExecutingTurnForSteer(sessionId, msg)

  const outcome = await trySteerLiveAgent(acquired.agent, userMessage)
  if (outcome !== 'steered') {
    rollbackExecTurn()
    await notifyDeferredExplicitSteer(input, sessionId, 'runtime_fallback')
    return false
  }

  // Any newly steered user input supersedes an earlier `workmate silence` call in this turn.
  // Explicit `/steer` or non-silent triggers (e.g. `@mention`, P2P) also lock silence out for
  // the remainder of the turn so the steered reply can never be dropped.
  registry.clearSessionTurnSilent(sessionId)
  if (decision.steerMode === 'explicit' || !canSilenceTurnByControl(decision)) {
    registry.markSessionTurnsNonSilent(sessionId)
  }

  if (!msg.localBusSynthetic && msg.messageId) {
    hydrator.recordSentLarkMessage(sessionId, acquired.agent.session, msg.messageId)
  }

  registry.claimActiveTurn(activeTurn, 'completed')

  await ackSteeredTurnReaction(input)

  const label = decision.steerMode === 'explicit' ? '中途补充（/steer）' : '自动中途补充'
  host.store.recordEvent({
    botId: bot.id,
    chatId: msg.chatId,
    ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
    routeKey: decision.routeKey,
    sessionId,
    traceId: selfItem.traceId,
    kind: 'inbound',
    summary: `${label} → ${decision.agentPreset} · ${decision.workspaceName}`,
  })
  return true
}
