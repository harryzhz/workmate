import type { InboundLarkMessage } from '@workmate/channel-lark'
import type { ExecutingTurnContext } from '../inbound/turn-execution-envelope.js'
import type { LarkBridgeStore } from '../store.js'
import { classifyExecutingTurnActor } from './turn-actor.js'

export type QuestionMember = NonNullable<InboundLarkMessage['questionMember']>

// A continuation shares this evidence with its pending turn and subsequent questions.
// Pin the first confirmed identity so later checks cannot switch to another member.
export function pinQuestionUnionId(member: QuestionMember, unionId?: string): boolean {
  if (member.conflicted || (member.delegated && !member.unionId)) return false
  const candidate = unionId ?? member.unionId
  if (candidate === undefined) return true
  if (!candidate.trim() || candidate.startsWith('open:') ||
      (member.unionId !== undefined && member.unionId !== candidate)) {
    member.conflicted = true
    return false
  }
  member.unionId ??= candidate
  return true
}

/** Never use a different bot's open-id lookup or a history-derived peer as proof. */
export function matchesQuestionMember(store: LarkBridgeStore, botId: string, member: QuestionMember): boolean {
  if (!member.openId?.trim()) return false
  const profile = store.getSenderProfile(botId, member.openId)
  if (profile?.senderType === 'bot') return false
  if (member.delegated && !profile?.unionId) return false
  return pinQuestionUnionId(member, profile?.unionId)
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
  const member = { openId: actor.openId, unionId: actor.unionId }
  return matchesQuestionMember(store, turn.botId, member) ? member : undefined
}
