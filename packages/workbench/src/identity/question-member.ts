import type { InboundLarkMessage } from '@workmate/channel-lark'
import type { ExecutingTurnContext } from '../inbound/turn-execution-envelope.js'
import type { LarkBridgeStore } from '../store.js'
import { classifyExecutingTurnActor } from './turn-actor.js'

export type QuestionMember = NonNullable<InboundLarkMessage['questionMember']>

/** Never use a different bot's open-id lookup or a history-derived peer as proof. */
export function matchesQuestionMember(store: LarkBridgeStore, botId: string, member: QuestionMember): boolean {
  if (!member.openId?.trim() || !member.unionId?.trim()) return false
  const profile = store.getSenderProfile(botId, member.openId)
  if (profile?.senderType === 'bot') return false
  if (member.delegated && !profile?.unionId) return false
  return !profile?.unionId || profile.unionId === member.unionId
}

/** Ordinary questions can start with a direct sender or an already verified LocalBus chain. */
export function interactiveQuestionMember(
  store: LarkBridgeStore,
  turn: ExecutingTurnContext,
): QuestionMember | undefined {
  if (turn.steered || turn.cancelSignal?.aborted || turn.originFromAutomation || turn.originHumanDelegatedFromSchedule) return
  const actor = classifyExecutingTurnActor(turn)
  if (actor.kind !== 'human' || !actor.openId) return
  if (actor.source === 'peer_delegated') {
    if (turn.trigger !== 'peer-collab' || turn.senderType !== 'bot' || !turn.batchAllBot ||
        !actor.unionId || actor.unionId !== turn.localBusHumanUnionId) return
    const member = { openId: actor.openId, unionId: actor.unionId, delegated: true }
    return matchesQuestionMember(store, turn.botId, member) ? member : undefined
  }
  if (turn.senderType !== 'user' || !turn.batchAllHuman ||
      !['p2p', 'mention', 'active-thread'].includes(turn.trigger ?? '') ||
      turn.batchSenderOpenIds?.some(id => id !== actor.openId) ||
      turn.batchSenderUnionIds?.some(id => id !== actor.unionId)) return
  const profile = store.getSenderProfile(turn.botId, actor.openId)
  if (profile?.senderType === 'bot' || (actor.unionId && profile?.unionId && actor.unionId !== profile.unionId)) return
  return { openId: actor.openId, unionId: actor.unionId ?? profile?.unionId ?? `open:${actor.openId}` }
}
