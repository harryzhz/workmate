/**
 * Single source of truth for classifying the triggering actor of an active
 * `ExecutingTurnContext` across member identity enforcement, reminder creation,
 * and schedule creation.
 */

export interface TurnActorLike {
  readonly botId?: string
  readonly chatId?: string
  readonly trigger?: string
  readonly senderOpenId?: string
  readonly senderUnionId?: string
  readonly senderType?: 'user' | 'bot'
  readonly senderName?: string
  readonly batchAllHuman?: boolean
  readonly batchAllBot?: boolean
  readonly batchSenderOpenIds?: readonly string[]
  readonly batchSenderUnionIds?: readonly string[]
  readonly originHumanOpenId?: string
  readonly originHumanUnionId?: string
  readonly originHumanName?: string
  /** True when `originHuman` was delegated from an explicitly whitelisted schedule. */
  readonly originHumanDelegatedFromSchedule?: boolean
  /** True when a coalesced batch or mid-turn steer introduced conflicting human origins. */
  readonly originHumanAmbiguous?: boolean
}

export type ClassifiedTurnActor =
  | {
      readonly kind: 'human'
      readonly source: 'human_turn' | 'peer_delegated' | 'scheduled_peer_delegated'
      readonly botId?: string
      readonly unionId?: string
      readonly openId?: string
      readonly displayName?: string
    }
  | {
      readonly kind: 'pure_bot_listener'
      readonly botId?: string
      readonly chatId?: string
    }
  | {
      readonly kind: 'ambiguous_batch'
    }
  | {
      readonly kind: 'non_human'
    }

export function classifyExecutingTurnActor(turn: TurnActorLike): ClassifiedTurnActor {
  if (turn.originHumanAmbiguous) {
    return { kind: 'ambiguous_batch' }
  }

  const distinctUnionIds = new Set(
    (turn.batchSenderUnionIds ?? []).map((id) => id.trim()).filter(Boolean),
  )
  const distinctOpenIds = new Set(
    (turn.batchSenderOpenIds ?? []).map((id) => id.trim()).filter(Boolean),
  )

  const isPureBotTurn =
    turn.batchAllBot === true ||
    (turn.senderType === 'bot' &&
      turn.batchAllBot !== false &&
      turn.batchAllHuman !== true &&
      distinctOpenIds.size <= 1 &&
      distinctUnionIds.size <= 1)

  // Peer-collaboration turns (`peer ask` / local handoff) inherit the originating human actor
  // unless a cross-sender batch/steer tainted the turn.
  const isPeerDelegated =
    (turn.trigger === 'peer-ask' || turn.trigger === 'peer-collab') &&
    Boolean(turn.originHumanUnionId?.trim() || turn.originHumanOpenId?.trim())

  if (!isPureBotTurn && (distinctUnionIds.size > 1 || distinctOpenIds.size > 1)) {
    return { kind: 'ambiguous_batch' }
  }

  if (isPeerDelegated) {
    const unionId = turn.originHumanUnionId?.trim() || undefined
    const openId = turn.originHumanOpenId?.trim() || undefined
    const displayName = turn.originHumanName?.trim() || undefined
    if (unionId || openId) {
      return {
        kind: 'human',
        source:
          turn.originHumanDelegatedFromSchedule === true
            ? 'scheduled_peer_delegated'
            : 'peer_delegated',
        ...(turn.botId ? { botId: turn.botId } : {}),
        ...(unionId ? { unionId } : {}),
        ...(openId ? { openId } : {}),
        ...(displayName ? { displayName } : {}),
      }
    }
  }

  if (isPureBotTurn && turn.trigger === 'listener') {
    return {
      kind: 'pure_bot_listener',
      ...(turn.botId ? { botId: turn.botId } : {}),
      ...(turn.chatId ? { chatId: turn.chatId } : {}),
    }
  }

  if (turn.batchAllHuman === false || (turn.senderType && turn.senderType !== 'user')) {
    return { kind: 'non_human' }
  }

  const unionId = turn.senderUnionId?.trim() || undefined
  const openId = turn.senderOpenId?.trim() || undefined
  const displayName = turn.senderName?.trim() || undefined
  return {
    kind: 'human',
    source: 'human_turn',
    ...(turn.botId ? { botId: turn.botId } : {}),
    ...(unionId ? { unionId } : {}),
    ...(openId ? { openId } : {}),
    ...(displayName ? { displayName } : {}),
  }
}
