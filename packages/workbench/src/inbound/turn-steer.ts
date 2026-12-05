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

function shouldDeferCrossSenderSteer(
  host: InboundPipelineHost,
  botId: string,
  executingTurn: ExecutingTurnContext,
  msg: InboundLarkMessage,
): boolean {
  const identityConfig = host.identity?.getConfig()
  if (!identityConfig?.enabled || !identityConfig.splitBatchBySender) return false
  if (msg.senderType !== 'user') return true

  const activeActorKey = resolveCanonicalSteerActorKey(host, botId, executingTurn)
  if (!activeActorKey) return true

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
  if (!incomingActorKey) return true
  return incomingActorKey !== activeActorKey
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

  if (isRecovery || !decision.steerMode) return false
  if (acquired.isNew || activeTurn.settled || host.isDisposed()) return false

  const sessionId = acquired.sessionId
  const actor = host.sessions.getActor(sessionId)
  if (!actor || actor.state !== 'running') return false
  const initialExecTurn = registry.executingTurnBySession.get(sessionId)
  if (!initialExecTurn) return false
  if (acquired.agent.status !== 'running') return false
  if (shouldDeferCrossSenderSteer(host, bot.id, initialExecTurn, msg)) return false

  const content = await hydrator.buildMidTurnSteerContent(
    transport,
    selfItem,
    sessionId,
    acquired.agent.session,
  )
  if (activeTurn.settled || host.isDisposed()) return false
  const liveExecTurn = registry.executingTurnBySession.get(sessionId)
  if (!liveExecTurn || acquired.agent.status !== 'running') {
    return false
  }
  if (shouldDeferCrossSenderSteer(host, bot.id, liveExecTurn, msg)) {
    return false
  }

  const userMessage = createUserMessage({ content, source: { kind: 'user' } })

  // Taint the live ExecutingTurnContext BEFORE injecting the steered message so there is
  // zero race window for a non-admin or bot `/steer` to piggyback on an admin's CLI privileges.
  const rollbackExecTurn = registry.taintExecutingTurnForSteer(sessionId, msg)

  const outcome = await trySteerLiveAgent(acquired.agent, userMessage)
  if (outcome !== 'steered') {
    rollbackExecTurn()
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
