import type { InboundLarkMessage, LarkBotConfig } from '@workmate/channel-lark'
import type { AgentDecision } from '../session-coordinator.js'
import { waitForPeerResult } from '../peer/helpers.js'
import type { ExecutionOutcome } from '../topics/topic-execution.js'
import type { LarkPendingTurn } from '../types.js'
import type { ActiveTurnRecord, QueuedWorkerTurnItem, TurnStateRegistry } from './turn-state-registry.js'

type HandoffOutcome = NonNullable<NonNullable<LarkPendingTurn['inboundMsg']>['immediateHandoff']>

// A routed direct mention can arrive before the sender gets its channel receipt.
// Bind that decision to this recipient and message only, never to a replay batch.
export function routedPeerTrigger(
  bot: Pick<LarkBotConfig, 'id' | 'larkAppId'>, msg: InboundLarkMessage,
  decision: Pick<AgentDecision, 'trigger' | 'peerCollab'>,
): string | undefined {
  if (decision.trigger !== 'peer-collab' || msg.senderType !== 'bot' || msg.chatType !== 'group') return
  if (msg.unverifiedEventContext || bot.id !== msg.botId || bot.larkAppId !== msg.larkAppId) return
  if (!decision.peerCollab?.peerOpenId || decision.peerCollab.peerOpenId !== msg.senderOpenId?.trim()) return
  return msg.messageId || undefined
}

function barrier() {
  let resolve!: () => void
  const promise = new Promise<void>(release => { resolve = release })
  return { promise, resolve }
}

export interface ImmediateHandoffs {
  pending: number
  result?: HandoffOutcome
  readonly drained: ReturnType<typeof barrier>
}

export function immediateOutcome(turn: ActiveTurnRecord): HandoffOutcome | undefined {
  const state = turn.immediateHandoffs
  if (!state) return turn.inboundMsg?.immediateHandoff
  if (state.result === 'handoff') return 'handoff'
  return state.pending ? 'unconfirmed' : state.result
}

// Capture only this execution's members before the first await. A late receipt must
// never be attributed to another turn which has since taken the same session slot.
export function beginImmediateHandoff(registry: TurnStateRegistry, sessionId: string) {
  const turns = registry.resolveExecutingActiveTurns(sessionId).filter(t => t.topicExecution?.isLive())
  for (const turn of turns) {
    if (!turn.immediateHandoffs?.pending) {
      turn.immediateHandoffs = {
        pending: 0, result: immediateOutcome(turn), drained: barrier(),
      }
    }
    turn.immediateHandoffs.pending++
    registry.persistActiveTurn(turn)
  }
  const finish = (result: HandoffOutcome) => {
    for (const turn of turns) {
      const state = turn.immediateHandoffs!
      if (state.result !== 'handoff') state.result = result
      if (!--state.pending) state.drained.resolve()
      registry.persistActiveTurn(turn)
    }
  }
  return Object.assign(finish, { sourceIds: turns.flatMap(topicSourceIds) })
}

export function topicSourceIds(turn: ActiveTurnRecord): string[] {
  const batch = turn.topicExecution?.currentSources?.()
  return batch ? batch.map(source => source.messageId) : [turn.messageId]
}

function combineHandoffs(dispatches: readonly (HandoffOutcome | undefined)[]): HandoffOutcome | undefined {
  if (dispatches.includes('handoff')) return 'handoff'
  if (dispatches.includes('unconfirmed')) return 'unconfirmed'
  if (dispatches.includes('failed')) return 'failed'
}

export function persistedHandoff(members: readonly Pick<LarkPendingTurn, 'inboundMsg'>[]) {
  return combineHandoffs(members.map(member => member.inboundMsg?.immediateHandoff))
}

export function settleTopicTurn(
  turn: ActiveTurnRecord, outcome: ExecutionOutcome, dispatch = immediateOutcome(turn),
): void {
  const execution = turn.topicExecution
  if (!execution || execution.outcome === 'handoff' || execution.outcome === 'joined') return
  execution.outcome = outcome === 'handoff' ? outcome : dispatch ?? outcome
}

export function settleTopicBatch(items: readonly QueuedWorkerTurnItem[], outcome: ExecutionOutcome): void {
  for (const item of items) settleTopicTurn(item.activeTurn, outcome)
}

/** The main answer has already been sent. Bound the wait for concurrent CLI calls. */
export async function waitForImmediateHandoffs(items: readonly QueuedWorkerTurnItem[], signal: AbortSignal) {
  const pending = items.flatMap(({ activeTurn: turn }) =>
    turn.immediateHandoffs?.pending ? [turn.immediateHandoffs.drained.promise] : [],
  )
  if (pending.length) await waitForPeerResult(Promise.all(pending), { signal, timeoutMs: 10_000 })
}

export function settleLiveReply(
  registry: TurnStateRegistry,
  items: readonly QueuedWorkerTurnItem[],
  recipient: QueuedWorkerTurnItem,
  outcome: ExecutionOutcome,
): void {
  const target = recipient.activeTurn.topicExecution
  if (!target) return
  const members = registry.liveTopicMembers(target, items)
  const live = new Set(members)
  const dispatch = combineHandoffs(members.map(item => immediateOutcome(item.activeTurn)))
  for (const item of items) {
    const { topicExecution: execution } = item.activeTurn
    if (!execution || target.topic.chatId !== execution.topic.chatId ||
        target.topic.topicAnchor !== execution.topic.topicAnchor) continue
    // A withdrawn tail must not overrule a surviving member when the topic drains.
    if (!live.has(item)) {
      execution.outcome = live.size ? 'joined' : 'interrupted'
      continue
    }
    settleTopicTurn(item.activeTurn, outcome, dispatch)
  }
}
