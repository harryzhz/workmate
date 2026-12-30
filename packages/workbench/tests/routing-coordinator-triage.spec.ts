import {
  DEFAULT_BOT_ROUTER_CONFIG,
  DEFAULT_TIER_ROUTING_CONFIG,
  type EffectiveRouterConfig,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
} from '@workmate/channel-lark'
import { describe, expect, it, vi } from 'vitest'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { TurnReplyDelivery } from '../src/inbound/reply-delivery.js'
import { TurnRoutingCoordinator } from '../src/inbound/routing-coordinator.js'
import {
  TurnStateRegistry,
  createDisabledAbortError,
  createRecalledAbortError,
  type InboundPipelineHost,
} from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import type { AgentDecision } from '../src/session-coordinator.js'
import { TurnAbortedError } from '../src/turn-runner.js'
import type { LarkSessionBinding } from '../src/types.js'

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    id: 'bot_1',
    name: 'Demo Bot',
    enabled: true,
    larkAppId: 'cli_test',
    larkAppSecret: 'sec_test',
    workingDir: '/Users/demo/project',
    groupAccessMode: 'all_joined',
    ...overrides,
  } as LarkBotConfig
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    senderType: 'user',
    senderOpenId: 'ou_user',
    msgType: 'text',
    text: '请帮我看一下构建日志',
    mentions: [],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  } as InboundLarkMessage
}

function makeDecision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    action: 'agent',
    trigger: 'listener',
    routeKey: 'cli_test:oc_team:om_msg_1',
    workingDir: '/Users/demo/project',
    workspaceName: 'Demo',
    agentPreset: 'codex',
    sessionMode: 'thread',
    replyMode: 'new-topic',
    useCard: true,
    cotEnabled: false,
    cotToolResultEnabled: true,
    sendIntermediateMessages: false,
    allowSilentEmptyReply: true,
    autoCloseAfterCompletion: false,
    turnReminders: [],
    userText: '请帮我看一下构建日志',
    promptText: '请帮我看一下构建日志',
    ...overrides,
  }
}

function makeRouterConfig(overrides: Partial<EffectiveRouterConfig> = {}): EffectiveRouterConfig {
  return {
    source: 'bot',
    ...DEFAULT_BOT_ROUTER_CONFIG,
    enabled: true,
    provider: 'demo-provider',
    model: 'demo-router-model',
    tierRouting: {
      ...DEFAULT_TIER_ROUTING_CONFIG,
      tiers: {
        lite: { prompt: '', targets: [] },
        standard: { prompt: '', targets: [] },
        heavy: { prompt: '', targets: [] },
      },
    },
    ...overrides,
  }
}

function createHarness(options: {
  readonly bot?: LarkBotConfig
  readonly binding?: LarkSessionBinding
  readonly isDisposed?: () => boolean
  readonly evaluate?: ReturnType<typeof vi.fn>
  readonly sendReply?: ReturnType<typeof vi.fn>
  readonly hydrateTriageContextIfNeeded?: ReturnType<typeof vi.fn>
} = {}) {
  let activeBot: LarkBotConfig | undefined = options.bot ?? makeBot()
  let activeBinding: LarkSessionBinding | undefined = options.binding
  const recordEvent = vi.fn()
  const recordMetric = vi.fn()
  const onTriageRecorded = vi.fn()
  const recordInboundMessage = vi.fn()
  const recordEphemeralQuickReply = vi.fn()
  const recordChatMessage = vi.fn()
  const getRecentMessages = vi.fn(() => [])
  const evaluate =
    options.evaluate ??
    vi.fn(async () => ({
      verdict: { action: 'handoff' as const, reason: '需要进一步排查', tier: 'standard' as const },
      durationMs: 42,
      triageSessionId: 'triage_sess_1',
    }))

  const host: InboundPipelineHost = {
    ctx: {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    } as unknown as InboundPipelineHost['ctx'],
    store: {
      getBot: vi.fn(() => activeBot),
      getGroup: vi.fn(() => undefined),
      getBinding: vi.fn(() => activeBinding),
      upsertPendingTurn: vi.fn(),
      deletePendingTurn: vi.fn(),
      listPendingTurns: vi.fn(() => []),
      recordEvent,
      recordMetric,
    } as unknown as InboundPipelineHost['store'],
    runtimes: {
      list: vi.fn(async () => [
        {
          id: 'codex',
          name: 'Codex',
          broken: false,
          profiles: [{ id: 'prof-fast', name: 'Fast' }],
        },
        {
          id: 'agy',
          name: 'AGY',
          broken: false,
          profiles: [],
        },
      ]),
    } as unknown as InboundPipelineHost['runtimes'],
    connections: {
      getTransport: vi.fn(() => undefined),
      isActiveTransport: vi.fn(() => true),
      listBotStatuses: vi.fn(() => []),
    } as unknown as InboundPipelineHost['connections'],
    sessions: {
      getActorState: vi.fn(() => 'idle'),
    } as unknown as InboundPipelineHost['sessions'],
    triage: {
      evaluate,
      context: {
        getRecentMessages,
        recordInboundMessage,
        recordEphemeralQuickReply,
        recordChatMessage,
        hasEphemeralThread: vi.fn(() => false),
        getEphemeralThreadTrigger: vi.fn(() => undefined),
      },
    } as unknown as InboundPipelineHost['triage'],
    titleGuard: { ensureCleanSessionTitle: vi.fn() } as unknown as InboundPipelineHost['titleGuard'],
    shutdownSignal: new AbortController().signal,
    isDisposed: options.isDisposed ?? (() => false),
    onTriageRecorded,
    sessionWebUrl: (sid) => `http://127.0.0.1/sessions/${sid}`,
  }

  const registry = new TurnStateRegistry(host)
  const hydrator = new InboundPayloadHydrator(host)
  const hydrateSpy =
    options.hydrateTriageContextIfNeeded ?? vi.fn(async () => undefined)
  hydrator.hydrateTriageContextIfNeeded = hydrateSpy
  const delivery = new TurnReplyDelivery(host, registry, hydrator)
  const coordinator = new TurnRoutingCoordinator(host, registry, hydrator, delivery)
  const transport = {
    sendReply:
      options.sendReply ??
      vi.fn(async () => ({
        messageId: 'om_reply_1',
        rootId: 'om_msg_1',
        threadId: 'omt_thread_1',
      })),
    getCachedUserName: vi.fn(() => '林晓'),
  } as unknown as LarkBotTransport

  return {
    host,
    registry,
    hydrator,
    coordinator,
    transport,
    mocks: {
      recordEvent,
      recordMetric,
      onTriageRecorded,
      recordInboundMessage,
      recordEphemeralQuickReply,
      recordChatMessage,
      evaluate,
      hydrateSpy,
    },
    setBot: (next: LarkBotConfig | undefined) => {
      activeBot = next
    },
    setBinding: (next: LarkSessionBinding | undefined) => {
      activeBinding = next
    },
  }
}

describe('TurnRoutingCoordinator.evaluateAndHandleTriage behavior contracts', () => {
  it('enforces cancellation guards across bypass, pre-triage, and post-triage with stage-specific audit summaries', async () => {
    // 1. Bypass stage (mention with existing binding) -> uses "已取消当前轮次并停止执行"
    const binding: LarkSessionBinding = {
      routeKey: 'cli_test:oc_team:om_msg_1',
      botId: 'bot_1',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: 'sess_1',
      workingDir: '/Users/demo/project',
      agentPreset: 'codex',
      trigger: 'mention',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    }
    const bypassHarness = createHarness({ binding })
    const userAbort = new AbortController()
    userAbort.abort(new TurnAbortedError('user', 'stopped'))

    const bypassRes = await bypassHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: bypassHarness.transport,
      msg: makeMsg(),
      decision: makeDecision({ trigger: 'mention' }),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      resolvedChatName: '测试群',
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_bypass_cancel',
      startedMs: 1_700_000_000_000,
      cancelSignal: userAbort.signal,
    })

    expect(bypassRes).toEqual({ handled: true })
    expect(bypassHarness.mocks.hydrateSpy).not.toHaveBeenCalled()
    expect(bypassHarness.mocks.evaluate).not.toHaveBeenCalled()
    expect(bypassHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        traceId: 'tr_bypass_cancel',
        chatName: '测试群',
        summary: '用户手动停止，已取消当前轮次并停止执行',
      }),
    )

    // 2. Pre-triage stage (cancelled during hydration) -> disabled takes priority over recall, uses "已取消分流并停止执行"
    const preHarness = createHarness()
    preHarness.mocks.hydrateSpy.mockImplementation(async () => {
      preHarness.setBot(makeBot({ enabled: false }))
      preHarness.registry.markMessageRecalled('bot_1', 'om_msg_1')
    })

    const preRes = await preHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: preHarness.transport,
      msg: makeMsg(),
      decision: makeDecision(),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_pre_cancel',
      startedMs: 1_700_000_000_000,
    })

    expect(preRes).toEqual({ handled: true })
    expect(preHarness.mocks.evaluate).not.toHaveBeenCalled()
    expect(preHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        traceId: 'tr_pre_cancel',
        summary: '智能体已停用，已取消分流并停止执行',
      }),
    )

    // 3. Post-triage stage (recalled during evaluate) -> attaches sessionId & durationMs and skips telemetry
    const postAbort = new AbortController()
    const postHarness = createHarness({
      evaluate: vi.fn(async () => {
        postAbort.abort(createRecalledAbortError())
        return {
          verdict: { action: 'quick_reply' as const, reason: '简短回复', replyText: '收到' },
          durationMs: 88,
          triageSessionId: 'triage_post_1',
        }
      }),
    })

    const postRes = await postHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: postHarness.transport,
      msg: makeMsg(),
      decision: makeDecision(),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_post_cancel',
      startedMs: 1_700_000_000_000,
      cancelSignal: postAbort.signal,
    })

    expect(postRes).toEqual({ handled: true })
    expect(postHarness.mocks.onTriageRecorded).not.toHaveBeenCalled()
    expect(postHarness.transport.sendReply).not.toHaveBeenCalled()
    expect(postHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        traceId: 'tr_post_cancel',
        sessionId: 'triage_post_1',
        durationMs: 88,
        summary: '原消息已撤回，已取消分流并停止执行',
      }),
    )

    // Verify disabled abort signal does not get misclassified as recalled
    const disabledOnlyAbort = new AbortController()
    disabledOnlyAbort.abort(createDisabledAbortError('group'))
    expect(postHarness.registry.isSignalDisabled(disabledOnlyAbort.signal)).toBe(true)
  })

  it('fast-bypasses keyword matches and applies configured bypassTier runtime routing when no binding exists', async () => {
    const harness = createHarness()
    const routerConfig = makeRouterConfig({
      bypass: {
        senderTypes: ['bot'],
        msgTypes: [],
        keywords: ['紧急告警'],
      },
      tierRouting: {
        enabled: true,
        presetKey: 'balanced',
        bypassTier: 'heavy',
        tiers: {
          lite: { prompt: '', targets: [] },
          standard: { prompt: '', targets: [] },
          heavy: {
            prompt: '',
            targets: [
              {
                agentPreset: 'codex',
                runtimeProfileId: 'prof-fast',
                model: 'gpt-5',
                reasoningEffort: 'high',
                weight: 1,
              },
            ],
          },
        },
      },
    })

    const res = await harness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: harness.transport,
      msg: makeMsg({ text: '紧急告警：主库连接池打满' }),
      decision: makeDecision({ userText: '紧急告警：主库连接池打满' }),
      routerConfig,
      mediaCache: new InboundMediaCache(),
      senderName: '林晓',
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_bypass_tier',
      startedMs: 1_700_000_000_000,
    })

    expect(res.handled).toBe(false)
    expect(res.routedRuntime).toMatchObject({
      tier: 'heavy',
      agentPreset: 'codex',
      runtimeProfileId: 'prof-fast',
      model: 'gpt-5',
      reasoningEffort: 'high',
    })
    expect(res.triageNote).toContain('规则直通：')
    expect(res.triageNote).toContain('深度档 [heavy] → Codex (Fast) · gpt-5 (high)')
    expect(harness.mocks.recordInboundMessage).toHaveBeenCalledTimes(1)
    expect(harness.mocks.evaluate).not.toHaveBeenCalled()
    expect(harness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'triage',
        traceId: 'tr_bypass_tier',
        summary: res.triageNote,
      }),
    )
  })

  it.each(['delivered', 'missing', 'cancelled', 'timeout', 'chat', 'p2p', 'silent'] as const)(
    'tracks only admitted group thread quick replies (%s)', async kind => {
      const signal = new AbortController()
      const h = createHarness({
        evaluate: vi.fn(async () => ({
          verdict: kind === 'silent' ? { action: 'silent', reason: '无需回答' }
            : { action: 'quick_reply', reason: '直接回答', replyText: '已确认' },
          triageSessionId: 'triage_private', durationMs: 1,
        })),
        sendReply: vi.fn(async () => {
          if (kind === 'timeout') throw Error('timeout')
          if (kind === 'cancelled') signal.abort()
          return kind === 'missing' ? {} : { messageId: 'om_ack' }
        }),
      })
      const execution = { isLive: () => true, finish: vi.fn(async () => {}), outcome: 'stopped' }
      const beginExecution = vi.fn(() => execution)
      const recordReplyDelivery = vi.fn(async () => undefined)
      Object.assign(h.host, { topics: { beginExecution, recordReplyDelivery } })
      const handling = h.coordinator.evaluateAndHandleTriage({
        bot: makeBot(), transport: h.transport, msg: makeMsg({ chatType: kind === 'p2p' ? 'p2p' : 'group' }),
        decision: makeDecision({ sessionMode: kind === 'chat' ? 'chat' : 'thread' }), routerConfig: makeRouterConfig(),
        mediaCache: new InboundMediaCache(), chatScopeKey: 'chat:bot_1:oc_team', traceId: 'trace_quick',
        startedMs: Date.now(), cancelSignal: signal.signal,
      })
      if (kind === 'timeout') await expect(handling).rejects.toThrow('timeout')
      else await handling
      if (kind === 'silent' || kind === 'chat' || kind === 'p2p') {
        expect(beginExecution).not.toHaveBeenCalled()
        return
      }
      expect(beginExecution).toHaveBeenCalledOnce()
      expect(execution.finish).toHaveBeenCalledOnce()
      expect(execution.outcome).toBe(kind === 'delivered' ? 'delivered' : kind === 'cancelled' ? 'interrupted' : 'unconfirmed')
      expect(recordReplyDelivery).toHaveBeenCalledTimes(kind === 'delivered' ? 1 : 0)
      if (kind === 'delivered') expect(recordReplyDelivery.mock.calls[0]![0]).not.toHaveProperty('sessionId')
    },
  )

  it('handles quick_reply delivery, 230006 recall tolerance, and empty-normalized fallthrough to handoff', async () => {
    // 1. Successful quick_reply in thread mode
    const okHarness = createHarness({
      evaluate: vi.fn(async () => ({
        verdict: {
          action: 'quick_reply' as const,
          reason: '简单确认即可',
          replyText: '好的，已记录。',
        },
        durationMs: 35,
        triageSessionId: 'triage_qr_1',
      })),
    })

    const okRes = await okHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: okHarness.transport,
      msg: makeMsg(),
      decision: makeDecision({ sessionMode: 'thread' }),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      senderName: '林晓',
      resolvedChatName: '研发群',
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_qr_ok',
      startedMs: Date.now() - 20,
    })

    expect(okRes).toEqual({ handled: true })
    expect(okHarness.transport.sendReply).toHaveBeenCalledWith({
      chatId: 'oc_team',
      replyToMessageId: 'om_msg_1',
      replyMode: 'new-topic',
      text: '好的，已记录。',
    })
    expect(okHarness.mocks.recordEphemeralQuickReply).toHaveBeenCalledTimes(1)
    expect(okHarness.mocks.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'replied',
        trigger: 'triage',
        sessionId: 'triage_qr_1',
        chatName: '研发群',
      }),
    )
    expect(okHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'reply',
        summary: '智能分流快回（7 字）：简单确认即可',
      }),
    )

    // 1b. Successful quick_reply in non-thread (chat) mode records router message in chat context
    const chatQrHarness = createHarness({
      evaluate: vi.fn(async () => ({
        verdict: {
          action: 'quick_reply' as const,
          reason: '群内简短回复',
          replyText: '收到啦',
        },
        durationMs: 18,
      })),
    })
    const chatQrRes = await chatQrHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: chatQrHarness.transport,
      msg: makeMsg(),
      decision: makeDecision({ sessionMode: 'chat' }),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_qr_chat',
      startedMs: Date.now() - 5,
    })
    expect(chatQrRes).toEqual({ handled: true })
    expect(chatQrHarness.mocks.recordChatMessage).toHaveBeenCalledWith(
      'chat:bot_1:oc_team',
      expect.objectContaining({
        role: 'router',
        text: '收到啦',
        messageId: 'om_reply_1',
      }),
    )

    // 1c. Non-230006 sendReply error propagates instead of being swallowed
    const networkErr = new Error('network unreachable')
    const failQrHarness = createHarness({
      evaluate: vi.fn(async () => ({
        verdict: {
          action: 'quick_reply' as const,
          reason: '快回',
          replyText: '收到',
        },
        durationMs: 12,
      })),
      sendReply: vi.fn(async () => {
        throw networkErr
      }),
    })
    await expect(
      failQrHarness.coordinator.evaluateAndHandleTriage({
        bot: makeBot(),
        transport: failQrHarness.transport,
        msg: makeMsg(),
        decision: makeDecision(),
        routerConfig: makeRouterConfig(),
        mediaCache: new InboundMediaCache(),
        chatScopeKey: 'chat:bot_1:oc_team',
        traceId: 'tr_qr_err',
        startedMs: Date.now(),
      }),
    ).rejects.toThrow('network unreachable')

    // 2. 230006 recalled error during quick_reply send -> mark recalled and settle cleanly
    const recalledErr = Object.assign(new Error('message recalled'), { code: 230006 })
    const recallHarness = createHarness({
      evaluate: vi.fn(async () => ({
        verdict: {
          action: 'quick_reply' as const,
          reason: '简短确认',
          replyText: '收到',
        },
        durationMs: 25,
        triageSessionId: 'triage_qr_230006',
      })),
      sendReply: vi.fn(async () => {
        throw recalledErr
      }),
    })

    const recallRes = await recallHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: recallHarness.transport,
      msg: makeMsg({ messageId: 'om_recalled_qr' }),
      decision: makeDecision({ routeKey: 'cli_test:oc_team:om_recalled_qr' }),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_qr_230006',
      startedMs: Date.now() - 10,
    })

    expect(recallRes).toEqual({ handled: true })
    expect(recallHarness.registry.isMessageRecalled('bot_1', 'om_recalled_qr')).toBe(true)
    expect(recallHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'lifecycle',
        sessionId: 'triage_qr_230006',
        summary: '目标消息已撤回（230006），已取消分流快回',
      }),
    )

    // 3. quick_reply whose normalized replyText is empty (<no_reply/>) falls through to handoff
    const emptyQrHarness = createHarness({
      evaluate: vi.fn(async () => ({
        verdict: {
          action: 'quick_reply' as const,
          reason: '无有效正文',
          replyText: '<no_reply/>',
        },
        durationMs: 19,
      })),
    })

    const emptyQrRes = await emptyQrHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: emptyQrHarness.transport,
      msg: makeMsg(),
      decision: makeDecision(),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_qr_empty',
      startedMs: Date.now(),
    })

    expect(emptyQrRes.handled).toBe(false)
    expect(emptyQrRes.triageNote).toBe('分流转交：无有效正文（19ms）')
    expect(emptyQrHarness.transport.sendReply).not.toHaveBeenCalled()
  })

  it('records silent skip for passive listener verdicts and formats fallback diagnostics on fail-open handoff', async () => {
    // 1. Passive listener silent skip
    const silentHarness = createHarness({
      evaluate: vi.fn(async () => ({
        verdict: { action: 'silent' as const, reason: '纯寒暄无需介入' },
        durationMs: 31,
        triageSessionId: 'triage_silent_1',
      })),
    })

    const silentRes = await silentHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: silentHarness.transport,
      msg: makeMsg(),
      decision: makeDecision({ trigger: 'listener', listenerName: '值班监听' }),
      routerConfig: makeRouterConfig(),
      mediaCache: new InboundMediaCache(),
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_silent',
      startedMs: Date.now(),
    })

    expect(silentRes).toEqual({ handled: true })
    expect(silentHarness.mocks.recordMetric).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'silent_skip',
        silenceSource: 'triage',
        listenerName: '值班监听',
        latencyMs: 31,
      }),
    )
    expect(silentHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'silent_skip',
        summary: '智能分流静默：纯寒暄无需介入',
      }),
    )

    // 2. Fail-open fallback handoff formats diagnostic suffix and skips tier routing
    const fallbackHarness = createHarness({
      evaluate: vi.fn(async () => ({
        verdict: {
          action: 'handoff' as const,
          reason: '分流模型超时，默认直通',
          fallback: true,
        },
        errorCode: 'ETIMEDOUT',
        provider: 'demo-provider',
        model: 'demo-router-model',
        errorMessage: 'request timed out after 4000ms',
        durationMs: 4002,
      })),
    })

    const fallbackRes = await fallbackHarness.coordinator.evaluateAndHandleTriage({
      bot: makeBot(),
      transport: fallbackHarness.transport,
      msg: makeMsg(),
      decision: makeDecision(),
      routerConfig: makeRouterConfig({
        tierRouting: {
          enabled: true,
          presetKey: 'balanced',
          bypassTier: 'default',
          tiers: {
            lite: { prompt: '', targets: [] },
            standard: { prompt: '', targets: [{ agentPreset: 'agy', weight: 1 }] },
            heavy: { prompt: '', targets: [] },
          },
        },
      }),
      mediaCache: new InboundMediaCache(),
      chatScopeKey: 'chat:bot_1:oc_team',
      traceId: 'tr_fallback',
      startedMs: Date.now(),
    })

    expect(fallbackRes.handled).toBe(false)
    expect(fallbackRes.routedRuntime).toBeUndefined()
    expect(fallbackRes.triageNote).toBe(
      '分流回退直通：分流模型超时，默认直通 [ETIMEDOUT · demo-provider/demo-router-model: request timed out after 4000ms]（4002ms）',
    )
    expect(fallbackHarness.mocks.recordEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'triage',
        summary:
          '分流回退直通：分流模型超时，默认直通 [ETIMEDOUT · demo-provider/demo-router-model: request timed out after 4000ms]',
      }),
    )
  })
})
