import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type {
  InboundLarkMessage,
  LarkBotConfig,
  LarkBotTransport,
} from '@workmate/channel-lark'
import type { AcquiredAgent, AgentDecision } from '../session-coordinator.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import type {
  ActiveTurnRecord,
  InboundPipelineHost,
  QueuedWorkerTurnItem,
  TurnStateRegistry,
} from './turn-state-registry.js'

export const STEER_ACK_REACTION_EMOJI = 'OK'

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

  if (isRecovery || !decision.steerMode) return false
  if (acquired.isNew || activeTurn.settled || host.isDisposed()) return false

  const sessionId = acquired.sessionId
  const actor = host.sessions.getActor(sessionId)
  if (!actor || actor.state !== 'running') return false
  if (!registry.executingTurnBySession.has(sessionId)) return false
  if (acquired.agent.status !== 'running') return false

  const content = await hydrator.buildMidTurnSteerContent(
    transport,
    selfItem,
    sessionId,
    acquired.agent.session,
  )
  if (activeTurn.settled || host.isDisposed()) return false
  if (!registry.executingTurnBySession.has(sessionId) || acquired.agent.status !== 'running') {
    return false
  }

  const userMessage = createUserMessage({ content, source: { kind: 'user' } })

  // Taint the live ExecutingTurnContext BEFORE injecting the steered message so there is
  // zero race window for a non-admin or bot `/steer` to piggyback on an admin's CLI privileges.
  const prevExecTurn = registry.executingTurnBySession.get(sessionId)
  let taintedExecTurn: typeof prevExecTurn
  if (prevExecTurn) {
    const steerSenderId = msg.senderOpenId?.trim() || ''
    const existingSenders =
      prevExecTurn.batchSenderOpenIds && prevExecTurn.batchSenderOpenIds.length > 0
        ? prevExecTurn.batchSenderOpenIds
        : prevExecTurn.senderOpenId?.trim()
          ? [prevExecTurn.senderOpenId.trim()]
          : []
    const nextSenders = steerSenderId
      ? [...new Set([...existingSenders, steerSenderId])]
      : existingSenders
    taintedExecTurn = {
      ...prevExecTurn,
      batchAllHuman:
        prevExecTurn.batchAllHuman !== false &&
        msg.senderType === 'user' &&
        Boolean(steerSenderId),
      batchSenderOpenIds: nextSenders,
    }
    registry.executingTurnBySession.set(sessionId, taintedExecTurn)
  }

  const outcome = await trySteerLiveAgent(acquired.agent, userMessage)
  if (outcome !== 'steered') {
    if (
      prevExecTurn &&
      taintedExecTurn &&
      registry.executingTurnBySession.get(sessionId) === taintedExecTurn
    ) {
      registry.executingTurnBySession.set(sessionId, prevExecTurn)
    }
    return false
  }

  if (decision.steerMode === 'explicit' || !decision.allowSilentEmptyReply) {
    registry.markSessionTurnsNonSilent(sessionId)
  }

  if (!msg.localBusSynthetic && msg.messageId) {
    hydrator.recordSentLarkMessage(sessionId, acquired.agent.session, msg.messageId)
  }

  registry.claimActiveTurn(activeTurn, 'completed')

  if (!msg.localBusSynthetic && msg.messageId) {
    const keepExistingAck =
      Boolean(activeTurn.reactionId) &&
      decision.receivedReactionEmoji === STEER_ACK_REACTION_EMOJI
    if (keepExistingAck) {
      activeTurn.reactionRemoved = true
    } else {
      if (!activeTurn.reactionRemoved && activeTurn.reactionId) {
        activeTurn.reactionRemoved = true
        await transport.removeReaction(msg.messageId, activeTurn.reactionId).catch(() => {})
      }
      await transport.addReaction(msg.messageId, STEER_ACK_REACTION_EMOJI).catch(() => {})
    }
  }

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
