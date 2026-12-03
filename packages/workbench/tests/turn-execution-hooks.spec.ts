import type { InboundLarkMessage, LarkBotConfig, LarkBotTransport } from '@workmate/channel-lark'
import { describe, expect, it, vi } from 'vitest'
import type { TurnCotInputEvent } from '../src/cot-stream-controller.js'
import { createTurnExecutionHooks } from '../src/inbound/turn-execution-hooks.js'
import type { TurnReplyDelivery } from '../src/inbound/reply-delivery.js'
import {
  buildExecutingTurnContext,
  type ActiveTurnRecord,
  type QueuedWorkerTurnItem,
  type TurnStateRegistry,
} from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import type { AgentDecision } from '../src/session-coordinator.js'

function makeFixture(overrides: {
  readonly sendIntermediateMessages?: boolean
  readonly silenced?: boolean
  readonly cancelled?: boolean
  readonly disposed?: boolean
  readonly clearSilentResult?: boolean
  readonly withCot?: boolean
  readonly batchCount?: number
  readonly traceId?: string
  readonly silenceLogLabel?: string
} = {}) {
  let silenced = overrides.silenced ?? false
  let cancelled = overrides.cancelled ?? false
  let disposed = overrides.disposed ?? false

  const shutdownController = new AbortController()
  const cancelController = new AbortController()
  const loggerInfo = vi.fn()
  const host = {
    ctx: { logger: { info: loggerInfo } },
    shutdownSignal: shutdownController.signal,
    isDisposed: () => disposed,
  }

  const touchActiveTurnActivity = vi.fn()
  const persistActiveTurn = vi.fn()
  const clearSessionTurnSilent = vi.fn(() => overrides.clearSilentResult ?? true)
  const registry: Pick<
    TurnStateRegistry,
    'touchActiveTurnActivity' | 'persistActiveTurn' | 'clearSessionTurnSilent'
  > = {
    touchActiveTurnActivity,
    persistActiveTurn,
    clearSessionTurnSilent,
  }

  const transport = {} as LarkBotTransport
  const bot = {
    id: 'bot-demo',
    name: 'DemoBot',
    enabled: true,
    larkAppId: 'cli_demo_1',
    larkAppSecret: 'sec_demo',
    defaultWorkingDir: '/Users/demo/repo',
    agentPreset: 'agy',
    sendIntermediateMessages: overrides.sendIntermediateMessages ?? false,
  } as unknown as LarkBotConfig

  const decision = {
    action: 'agent',
    trigger: 'mention',
    routeKey: 'cli_demo_1:oc_chat_1:msg:om_msg_1',
    sessionMode: 'thread',
    replyMode: 'new-topic',
    workingDir: '/Users/demo/repo',
    workspaceName: 'demo',
    agentPreset: 'agy',
    userText: '帮我检查一下',
    promptText: '帮我检查一下',
    turnReminders: [],
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion: false,
    sendIntermediateMessages: overrides.sendIntermediateMessages ?? false,
    cotEnabled: true,
  } as unknown as AgentDecision

  const batchCount = overrides.batchCount ?? 2
  const batchItems: QueuedWorkerTurnItem[] = Array.from({ length: batchCount }, (_, idx) => {
    const messageId = `om_msg_${idx + 1}`
    const msg: InboundLarkMessage = {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      botOpenId: 'ou_bot_1',
      messageId,
      chatId: 'oc_chat_1',
      chatType: 'group',
      msgType: 'text',
      senderOpenId: 'ou_user_1',
      senderType: 'user',
      text: `msg ${idx + 1}`,
      rawContent: '{}',
      mentions: [],
      imageKeys: [],
      createTimeMs: 1_700_000_000_000 + idx,
    }
    const activeTurn: ActiveTurnRecord = {
      id: `turn_${idx + 1}`,
      traceId: `tr_item_${idx + 1}`,
      botId: bot.id,
      chatId: msg.chatId,
      messageId,
      routeKey: decision.routeKey,
      replyMode: decision.replyMode,
      trigger: decision.trigger,
      allowSilentEmptyReply: false,
      startedAtMs: 1_700_000_000_000,
      transport,
      inboundMsg: msg,
      intermediateSentCount: 0,
      recoveryAttempts: 0,
      gracefulRecoveryAttempts: 0,
      lastActivityAtMs: 1_700_000_000_000,
      lastPersistedActivityAtMs: 1_700_000_000_000,
      status: 'running',
      lifecycleState: 'running',
      silencedByControl: false,
      cancelledByRecall: false,
      cancelledByUser: false,
      settled: false,
      reactionRemoved: false,
    }
    return {
      msg,
      decision,
      activeTurn,
      cancelController: new AbortController(),
      mediaCache: new InboundMediaCache(),
      traceId: activeTurn.traceId,
    }
  })

  const latestItem = batchItems[batchItems.length - 1]!
  const executingTurnCtx = buildExecutingTurnContext(bot, latestItem.msg, decision)

  const deliveredMidTurnTexts: string[] = []
  let capturedDeliveryInput:
    | Parameters<TurnReplyDelivery['createIntermediateDeliveryHandler']>[0]
    | undefined
  const createIntermediateDeliveryHandler = vi.fn(
    (input: Parameters<TurnReplyDelivery['createIntermediateDeliveryHandler']>[0]) => {
      capturedDeliveryInput = input
      return async (stepText: string) => {
        if (input.isSuppressed()) return
        deliveredMidTurnTexts.push(stepText)
      }
    },
  )
  const delivery: Pick<TurnReplyDelivery, 'createIntermediateDeliveryHandler'> = {
    createIntermediateDeliveryHandler,
  }

  const cotPush = vi.fn()
  const cotController = overrides.withCot === false ? undefined : { push: cotPush }
  const onRoutePromoted = vi.fn()

  return {
    host,
    registry,
    delivery,
    bot,
    transport,
    decision,
    sessionId: 'sess_demo_1',
    batchItems,
    latestItem,
    executingTurnCtx,
    shutdownController,
    cancelController,
    cotController,
    cotPush,
    loggerInfo,
    touchActiveTurnActivity,
    persistActiveTurn,
    clearSessionTurnSilent,
    createIntermediateDeliveryHandler,
    deliveredMidTurnTexts,
    getCapturedDeliveryInput: () => capturedDeliveryInput,
    onRoutePromoted,
    setSilenced: (value: boolean) => {
      silenced = value
    },
    setCancelled: (value: boolean) => {
      cancelled = value
    },
    setDisposed: (value: boolean) => {
      disposed = value
    },
    isSilenced: () => silenced,
    isBatchCancelled: () => cancelled,
    traceId: overrides.traceId,
    silenceLogLabel: overrides.silenceLogLabel,
  }
}

describe('createTurnExecutionHooks', () => {
  it('omits onIntermediate and onStandaloneReply when sendIntermediateMessages is false', () => {
    const fx = makeFixture({ sendIntermediateMessages: false })
    const hooks = createTurnExecutionHooks({
      host: fx.host,
      registry: fx.registry,
      delivery: fx.delivery,
      bot: fx.bot,
      transport: fx.transport,
      decision: fx.decision,
      sessionId: fx.sessionId,
      batchItems: fx.batchItems,
      latestItem: fx.latestItem,
      executingTurnCtx: fx.executingTurnCtx,
      cancelSignal: fx.cancelController.signal,
      ...(fx.cotController ? { cotController: fx.cotController } : {}),
      isSilenced: fx.isSilenced,
      isBatchCancelled: fx.isBatchCancelled,
      onRoutePromoted: fx.onRoutePromoted,
    })

    expect(fx.createIntermediateDeliveryHandler).not.toHaveBeenCalled()
    expect('onIntermediate' in hooks).toBe(false)
    expect('onStandaloneReply' in hooks).toBe(false)
    expect(hooks.onIntermediate).toBeUndefined()
    expect(hooks.onStandaloneReply).toBeUndefined()
    expect(hooks.signal).toBe(fx.shutdownController.signal)
    expect(hooks.cancelSignal).toBe(fx.cancelController.signal)
  })

  it('shares a single suppression-guarded delivery handler between onIntermediate and onStandaloneReply when sendIntermediateMessages is true', async () => {
    const fx = makeFixture({ sendIntermediateMessages: true })
    const hooks = createTurnExecutionHooks({
      host: fx.host,
      registry: fx.registry,
      delivery: fx.delivery,
      bot: fx.bot,
      transport: fx.transport,
      decision: fx.decision,
      sessionId: fx.sessionId,
      batchItems: fx.batchItems,
      latestItem: fx.latestItem,
      executingTurnCtx: fx.executingTurnCtx,
      cancelSignal: fx.cancelController.signal,
      isSilenced: fx.isSilenced,
      isBatchCancelled: fx.isBatchCancelled,
      onRoutePromoted: fx.onRoutePromoted,
    })

    expect(fx.createIntermediateDeliveryHandler).toHaveBeenCalledTimes(1)
    expect(hooks.onIntermediate).toBeDefined()
    expect(hooks.onStandaloneReply).toBe(hooks.onIntermediate)

    await hooks.onIntermediate!('step 1')
    await hooks.onStandaloneReply!('standalone 1')
    expect(fx.deliveredMidTurnTexts).toEqual(['step 1', 'standalone 1'])

    fx.setSilenced(true)
    await hooks.onIntermediate!('suppressed by silence')
    await hooks.onStandaloneReply!('suppressed standalone by silence')
    expect(fx.deliveredMidTurnTexts).toEqual(['step 1', 'standalone 1'])

    fx.setSilenced(false)
    fx.setCancelled(true)
    await hooks.onIntermediate!('suppressed by cancel')
    await hooks.onStandaloneReply!('suppressed standalone by cancel')
    expect(fx.deliveredMidTurnTexts).toEqual(['step 1', 'standalone 1'])
  })

  it('forwards onCotEvent to cotController only when unsilenced, uncancelled, and not disposed', () => {
    const fx = makeFixture({ withCot: true })
    const hooks = createTurnExecutionHooks({
      host: fx.host,
      registry: fx.registry,
      delivery: fx.delivery,
      bot: fx.bot,
      transport: fx.transport,
      decision: fx.decision,
      sessionId: fx.sessionId,
      batchItems: fx.batchItems,
      latestItem: fx.latestItem,
      executingTurnCtx: fx.executingTurnCtx,
      cancelSignal: fx.cancelController.signal,
      cotController: fx.cotController!,
      isSilenced: fx.isSilenced,
      isBatchCancelled: fx.isBatchCancelled,
      onRoutePromoted: fx.onRoutePromoted,
    })

    const ev: TurnCotInputEvent = { type: 'commentary-text', text: '正在排查日志' }
    hooks.onCotEvent!(ev)
    expect(fx.cotPush).toHaveBeenCalledTimes(1)
    expect(fx.cotPush).toHaveBeenCalledWith(ev)

    fx.setSilenced(true)
    hooks.onCotEvent!(ev)
    expect(fx.cotPush).toHaveBeenCalledTimes(1)

    fx.setSilenced(false)
    fx.setCancelled(true)
    hooks.onCotEvent!(ev)
    expect(fx.cotPush).toHaveBeenCalledTimes(1)

    fx.setCancelled(false)
    fx.setDisposed(true)
    hooks.onCotEvent!(ev)
    expect(fx.cotPush).toHaveBeenCalledTimes(1)

    const hooksWithoutCot = createTurnExecutionHooks({
      host: fx.host,
      registry: fx.registry,
      delivery: fx.delivery,
      bot: fx.bot,
      transport: fx.transport,
      decision: fx.decision,
      sessionId: fx.sessionId,
      batchItems: fx.batchItems,
      latestItem: fx.latestItem,
      executingTurnCtx: fx.executingTurnCtx,
      cancelSignal: fx.cancelController.signal,
      isSilenced: fx.isSilenced,
      isBatchCancelled: fx.isBatchCancelled,
      onRoutePromoted: fx.onRoutePromoted,
    })
    expect('onCotEvent' in hooksWithoutCot).toBe(false)
  })

  it('triggers onActivity across all batch items and clears silence with expected log context on onSilenceInvalidated', () => {
    const fx = makeFixture({
      batchCount: 2,
      clearSilentResult: true,
      traceId: 'tr_reattach_1',
      silenceLogLabel: 'reattached',
    })
    const hooks = createTurnExecutionHooks({
      host: fx.host,
      registry: fx.registry,
      delivery: fx.delivery,
      bot: fx.bot,
      transport: fx.transport,
      decision: fx.decision,
      sessionId: fx.sessionId,
      batchItems: fx.batchItems,
      latestItem: fx.latestItem,
      executingTurnCtx: fx.executingTurnCtx,
      cancelSignal: fx.cancelController.signal,
      traceId: fx.traceId!,
      silenceLogLabel: fx.silenceLogLabel!,
      isSilenced: fx.isSilenced,
      isBatchCancelled: fx.isBatchCancelled,
      onRoutePromoted: fx.onRoutePromoted,
    })

    hooks.onActivity!(1_700_000_050_000)
    expect(fx.touchActiveTurnActivity).toHaveBeenCalledTimes(2)
    expect(fx.touchActiveTurnActivity).toHaveBeenNthCalledWith(
      1,
      fx.batchItems[0]!.activeTurn,
      1_700_000_050_000,
    )
    expect(fx.touchActiveTurnActivity).toHaveBeenNthCalledWith(
      2,
      fx.batchItems[1]!.activeTurn,
      1_700_000_050_000,
    )

    hooks.onSilenceInvalidated!('schedule_wakeup')
    expect(fx.clearSessionTurnSilent).toHaveBeenCalledWith(fx.sessionId)
    expect(fx.loggerInfo).toHaveBeenCalledWith(
      `[workmate][trace=tr_reattach_1][bot=bot-demo][session=sess_demo_1] cleared stale reattached silence flag (schedule_wakeup)`,
    )

    // No log emitted when there was no stale silence flag to clear
    fx.clearSessionTurnSilent.mockReturnValueOnce(false)
    hooks.onSilenceInvalidated!('mid_turn_steer')
    expect(fx.loggerInfo).toHaveBeenCalledTimes(1)
  })

  it('propagates onRoutePromoted to the intermediate delivery handler', () => {
    const fx = makeFixture({ sendIntermediateMessages: true })
    let trackedRouteKey = fx.decision.routeKey
    createTurnExecutionHooks({
      host: fx.host,
      registry: fx.registry,
      delivery: fx.delivery,
      bot: fx.bot,
      transport: fx.transport,
      decision: fx.decision,
      sessionId: fx.sessionId,
      batchItems: fx.batchItems,
      latestItem: fx.latestItem,
      executingTurnCtx: fx.executingTurnCtx,
      cancelSignal: fx.cancelController.signal,
      isSilenced: fx.isSilenced,
      isBatchCancelled: fx.isBatchCancelled,
      onRoutePromoted: (nextRouteKey) => {
        trackedRouteKey = nextRouteKey
        fx.onRoutePromoted(nextRouteKey)
      },
    })

    const captured = fx.getCapturedDeliveryInput()
    expect(captured).toBeDefined()
    captured!.onRoutePromoted('cli_demo_1:oc_chat_1:thread:omt_promoted_1')
    expect(trackedRouteKey).toBe('cli_demo_1:oc_chat_1:thread:omt_promoted_1')
    expect(fx.onRoutePromoted).toHaveBeenCalledWith('cli_demo_1:oc_chat_1:thread:omt_promoted_1')
  })

  it('runs caller-specific onTurnBound and onUserMessageSubmitted hooks and tracks monotonic event seq', () => {
    const fx = makeFixture({ batchCount: 2 })
    const callOrder: string[] = []
    fx.persistActiveTurn.mockImplementation(() => {
      callOrder.push('persist')
    })
    const onTurnBound = vi.fn(() => {
      callOrder.push('before-bind')
    })
    const onUserMessageSubmitted = vi.fn()

    const hooks = createTurnExecutionHooks({
      host: fx.host,
      registry: fx.registry,
      delivery: fx.delivery,
      bot: fx.bot,
      transport: fx.transport,
      decision: fx.decision,
      sessionId: fx.sessionId,
      batchItems: fx.batchItems,
      latestItem: fx.latestItem,
      executingTurnCtx: fx.executingTurnCtx,
      cancelSignal: fx.cancelController.signal,
      isSilenced: fx.isSilenced,
      isBatchCancelled: fx.isBatchCancelled,
      onRoutePromoted: fx.onRoutePromoted,
      onTurnBound,
      onUserMessageSubmitted,
    })

    hooks.onTurnBound!({ turn: 3, userMessageId: 'um_1' })
    expect(onTurnBound).toHaveBeenCalledWith({ turn: 3, userMessageId: 'um_1' })
    expect(callOrder).toEqual(['before-bind', 'persist', 'persist'])
    for (const item of fx.batchItems) {
      expect(item.activeTurn.sessionId).toBe(fx.sessionId)
      expect(item.activeTurn.targetTurn).toBe(3)
      expect(item.activeTurn.userMessageId).toBe('um_1')
    }

    // Re-binding identical values does not trigger redundant persistence
    hooks.onTurnBound!({ turn: 3, userMessageId: 'um_1' })
    expect(fx.persistActiveTurn).toHaveBeenCalledTimes(2)

    hooks.onUserMessageSubmitted!('um_submitted')
    expect(onUserMessageSubmitted).toHaveBeenCalledWith('um_submitted')

    hooks.onEventSeq!(10)
    hooks.onEventSeq!(7)
    hooks.onEventSeq!(15)
    for (const item of fx.batchItems) {
      expect(item.activeTurn.lastEventSeq).toBe(15)
    }

    hooks.onUnsentSubstantiveChange!('已产出待投递正文')
    for (const item of fx.batchItems) {
      expect(item.activeTurn.unsentSubstantiveReply).toBe('已产出待投递正文')
    }
    hooks.onUnsentSubstantiveChange!(undefined)
    for (const item of fx.batchItems) {
      expect(item.activeTurn.unsentSubstantiveReply).toBeUndefined()
    }
  })
})
