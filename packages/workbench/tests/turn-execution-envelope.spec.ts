import type { InboundLarkMessage, LarkBotConfig } from '@workmate/channel-lark'
import { describe, expect, it } from 'vitest'
import type { AgentDecision } from '../src/session-coordinator.js'
import {
  assembleBatchExecutionEnvelope,
  buildEffectiveBatchDecision,
  buildExecutingTurnContext,
  shouldSilentSkipBatchReply,
  taintExecutingTurnContextForSteer,
  type BatchTurnItemLike,
} from '../src/inbound/turn-execution-envelope.js'
import {
  transitionTurnLifecycle,
  type TurnLifecycleMutableRecord,
} from '../src/inbound/turn-lifecycle-state.js'

const TEST_BOT = {
  id: 'bot-alpha',
  name: 'Alpha',
  larkAppId: 'cli_test_alpha_0001',
} as LarkBotConfig

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    messageId: 'om_msg_1',
    chatId: 'oc_group_1',
    chatType: 'group',
    msgType: 'text',
    text: 'hello',
    senderType: 'user',
    senderOpenId: 'ou_user_a',
    senderUnionId: 'on_user_a',
    mentions: [],
    receivedAtMs: 1_700_000_000_000,
    ...overrides,
  } as InboundLarkMessage
}

function makeDecision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    kind: 'agent',
    routeKey: 'route:group:1',
    workspaceName: 'Workspace',
    workingDir: '/tmp/work',
    agentPreset: 'codex',
    replyMode: 'reply',
    sessionMode: 'thread',
    trigger: 'active-thread',
    allowSilentEmptyReply: true,
    autoCloseAfterCompletion: false,
    cotEnabled: false,
    sendIntermediateMessages: false,
    ...overrides,
  } as AgentDecision
}

function makeBatchItem(overrides: {
  id: string
  msg?: Partial<InboundLarkMessage>
  decision?: Partial<AgentDecision>
  originHuman?: { openId?: string; unionId?: string; name?: string }
  silencedByControl?: boolean
  silenceForbidden?: boolean
  intermediateSentCount?: number
}): BatchTurnItemLike {
  const decision = makeDecision(overrides.decision)
  return {
    msg: makeMsg(overrides.msg),
    decision,
    senderName: 'Alice',
    ...(overrides.originHuman ? { originHuman: overrides.originHuman } : {}),
    activeTurn: {
      id: overrides.id,
      trigger: decision.trigger,
      allowSilentEmptyReply: decision.allowSilentEmptyReply,
      ...(overrides.silenceForbidden ? { silenceForbidden: true } : {}),
      silencedByControl: Boolean(overrides.silencedByControl),
      intermediateSentCount: overrides.intermediateSentCount ?? 0,
    },
  }
}

describe('turn-execution-envelope & lifecycle invariants', () => {
  it.each(['explicit', 'empty'] as const)('keeps the %s Apps prose turn tool-free through steer and reattach', mode => {
    const item = makeBatchItem({ id: 'apps' })
    const restricted = { ...item, activeTurn: { ...item.activeTurn, appsDelivery: { mode } } }
    const other = makeBatchItem({ id: 'other' })
    const context = (batchItems: BatchTurnItemLike[]) => assembleBatchExecutionEnvelope({
      bot: TEST_BOT, batchItems, latestItem: batchItems.at(-1)!, effectiveDecision: item.decision,
    }).executingTurnCtx
    const turn = context([restricted])
    expect(turn.appsTextOnly).toBe(true)
    const { tainted, restoreOn } = taintExecutingTurnContextForSteer(turn, makeMsg())
    expect(tainted.appsTextOnly).toBe(true)
    expect(restoreOn(tainted).appsTextOnly).toBe(true)
    expect(context([restricted, other]).appsTextOnly).toBe(true)
    expect(context([other]).appsTextOnly).toBeUndefined()
    expect(context([{ ...item, activeTurn: { ...item.activeTurn, appsDelivery: { mode: 'batch-text' } } }]).appsTextOnly).toBeUndefined()
  })

  it('merges coalesced batch decisions preserving non-silent mention trigger and unioned CoT', () => {
    const first = makeBatchItem({
      id: 't1',
      decision: { trigger: 'mention', allowSilentEmptyReply: false, cotEnabled: true },
    })
    const second = makeBatchItem({
      id: 't2',
      decision: { trigger: 'active-thread', allowSilentEmptyReply: true, cotEnabled: false },
    })
    const merged = buildEffectiveBatchDecision([first, second], second)
    expect(merged.trigger).toBe('mention')
    expect(merged.allowSilentEmptyReply).toBe(false)
    expect(merged.cotEnabled).toBe(true)
  })

  it('assembles a unified batch execution envelope with fail-closed origin conflict and CoT status', () => {
    const first = makeBatchItem({
      id: 't1',
      msg: { senderType: 'bot', senderOpenId: 'ou_peer_1', senderUnionId: undefined },
      decision: { trigger: 'peer-collab', allowSilentEmptyReply: true },
      originHuman: { openId: 'ou_h1', unionId: 'on_h1', name: 'Alice' },
    })
    const second = makeBatchItem({
      id: 't2',
      msg: { senderType: 'bot', senderOpenId: 'ou_peer_2', senderUnionId: undefined },
      decision: { trigger: 'peer-collab', allowSilentEmptyReply: true },
      originHuman: { openId: 'ou_h2', unionId: 'on_h2', name: 'Bob' },
    })
    const envelope = assembleBatchExecutionEnvelope({
      bot: TEST_BOT,
      batchItems: [first, second],
      latestItem: second,
      effectiveDecision: buildEffectiveBatchDecision([first, second], second),
      resolvedChatName: 'Demo Group',
    })

    expect(envelope.batchOrigin.conflict).toBe(true)
    expect(envelope.executingTurnCtx.originHumanAmbiguous).toBe(true)
    expect(envelope.executingTurnCtx.originHumanOpenId).toBeUndefined()
    expect(envelope.executingTurnCtx.activeTurnIds).toEqual(['t1', 't2'])
    expect(envelope.shouldSilentSkip('<no_reply/>')).toBe(true)
    expect(envelope.resolveCotCloseStatus(false, '<no_reply/>')).toBe('silent')
    expect(envelope.resolveCotCloseStatus(true, '<no_reply/>')).toBe('interrupted')
    expect(envelope.resolveCotCloseStatus(false, 'Done!')).toBe('done')
  })

  it('forbids silent skip whenever any intermediate reply was already sent or silenceForbidden is set', () => {
    expect(
      shouldSilentSkipBatchReply(
        [{ trigger: 'active-thread', allowSilentEmptyReply: true, intermediateSentCount: 1 }],
        '<no_reply/>',
      ),
    ).toBe(false)
    expect(
      shouldSilentSkipBatchReply(
        [
          {
            trigger: 'active-thread',
            allowSilentEmptyReply: true,
            silenceForbidden: true,
            intermediateSentCount: 0,
          },
        ],
        '<no_reply/>',
      ),
    ).toBe(false)
  })

  it('rejects transitioning into silenced at the lifecycle state-machine kernel when silenceForbidden is true', () => {
    const record: TurnLifecycleMutableRecord = {
      lifecycleState: 'running',
      silencedByControl: false,
      silenceForbidden: true,
      cancelledByRecall: false,
      cancelledByUser: false,
      reactionRemoved: false,
      settled: false,
    }
    expect(transitionTurnLifecycle(record, 'silenced', { silenceReason: 'late silence' })).toBe(
      false,
    )
    expect(record.lifecycleState).toBe('running')
    expect(record.silencedByControl).toBe(false)
  })

  it('taints executing turn context on cross-user steer and restores cleanly without losing routing updates', () => {
    const initial = buildExecutingTurnContext(
      TEST_BOT,
      makeMsg({ senderOpenId: 'ou_user_a', senderUnionId: 'on_user_a' }),
      makeDecision({ trigger: 'mention', allowSilentEmptyReply: false }),
    )
    const { tainted, restoreOn } = taintExecutingTurnContextForSteer(initial, {
      senderType: 'user',
      senderOpenId: 'ou_user_b',
      senderUnionId: 'on_user_b',
    })

    expect(tainted.batchSenderOpenIds).toEqual(['ou_user_a', 'ou_user_b'])
    expect(tainted.batchSenderUnionIds).toEqual(['on_user_a', 'on_user_b'])

    // Simulate concurrent route promotion before rollback
    const mutatedDuringSteer = { ...tainted, routeKey: 'route:promoted:2', threadId: 'omt_2' }
    const restored = restoreOn(mutatedDuringSteer)
    expect(restored.routeKey).toBe('route:promoted:2')
    expect(restored.threadId).toBe('omt_2')
    expect(restored.batchSenderOpenIds).toEqual(['ou_user_a'])
    expect(restored.batchSenderUnionIds).toEqual(['on_user_a'])
  })

  it('preserves single-human attribution when the originating human steers their own peer-collab turn', () => {
    const initial = buildExecutingTurnContext(
      TEST_BOT,
      makeMsg({
        senderType: 'bot',
        senderOpenId: 'ou_relay_bot',
        senderUnionId: undefined,
      }),
      makeDecision({ trigger: 'peer-collab', allowSilentEmptyReply: true }),
      'Demo Group',
      'Relay Bot',
      { openId: 'ou_alice', unionId: 'on_alice', name: 'Alice' },
    )
    const { tainted } = taintExecutingTurnContextForSteer(initial, {
      senderType: 'user',
      senderOpenId: 'ou_alice',
      senderUnionId: 'on_alice',
    })
    expect(tainted.originHumanAmbiguous).toBeUndefined()
    expect(tainted.batchSenderOpenIds).toEqual(['ou_alice'])
    expect(tainted.batchSenderUnionIds).toEqual(['on_alice'])
  })
})
