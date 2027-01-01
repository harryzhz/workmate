import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { InboundLarkMessage, LarkBotConfig, LarkBotTransport } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { QuestionResume } from '../src/ask-user-resume.js'
import type { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { TurnReplyDelivery } from '../src/inbound/reply-delivery.js'
import type { TurnRoutingCoordinator } from '../src/inbound/routing-coordinator.js'
import { formatBatchInboundAuditSummary } from '../src/inbound/turn-batch-helpers.js'
import { InboundTurnExecutor, resolveBatchSwarmPolicy } from '../src/inbound/turn-executor.js'
import {
  QUEUED_WAIT_FEEDBACK_DELAY_MS,
  STEER_QUEUED_REACTION_EMOJI,
} from '../src/inbound/turn-steer.js'
import {
  TurnStateRegistry,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
} from '../src/inbound/turn-state-registry.js'
import type { AcquiredAgent, AgentDecision } from '../src/session-coordinator.js'
import { readSessionTeamMode, setSessionTeamModeEnabled } from '../src/swarm-mode.js'
import { TurnAbortedError } from '../src/turn-runner.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    id: 'bot_demo',
    name: 'Demo Partner',
    enabled: true,
    larkAppId: 'cli_demo',
    larkAppSecret: 'sec_demo',
    defaultWorkingDir: '/Users/demo/project',
    agentPreset: 'standard',
    model: 'model-pro',
    groupAccessMode: 'all_joined',
    ...overrides,
  } as LarkBotConfig
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot_demo',
    larkAppId: 'cli_demo',
    botOpenId: 'ou_bot_demo',
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    senderType: 'user',
    senderOpenId: 'ou_user_1',
    msgType: 'text',
    text: '@_bot 检查批次执行行为',
    rawContent: '{"text":"@_bot 检查批次执行行为"}',
    mentions: [{ key: '@_bot', openId: 'ou_bot_demo', name: 'Demo Partner' }],
    imageKeys: [],
    createTimeMs: 1_700_000_000_000,
    ...overrides,
  }
}

function makeDecision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    action: 'agent',
    trigger: 'mention',
    routeKey: 'cli_demo:oc_team:om_msg_1',
    workingDir: '/Users/demo/project',
    workspaceName: 'Demo',
    agentPreset: 'standard',
    model: 'model-pro',
    sessionMode: 'thread',
    replyMode: 'new-topic',
    useCard: true,
    cotEnabled: false,
    cotToolResultEnabled: true,
    sendIntermediateMessages: false,
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion: false,
    turnReminders: [],
    userText: '检查批次执行行为',
    promptText: '检查批次执行行为',
    ...overrides,
  }
}

interface FakeNativeAgentHarness {
  readonly sessionId: string
  readonly session: Session
  readonly agent: Agent
  readonly emit: (event: SessionEvent) => void
  readonly teamEnabledHistory: boolean[]
}

function createTurnExecutorHarness(options?: {
  readonly realDelivery?: boolean
  readonly initialTeamMode?: boolean
  readonly onFollowup?: (info: {
    readonly harness: FakeNativeAgentHarness
    readonly userMsg: UserMessage
    readonly ctx: Context
  }) => void
  readonly acquireAgent?: (attempt: number) => AcquiredAgent
  readonly isAgentLive?: (sessionId: string, agent: Agent) => boolean
  readonly runtimeLimiterAcquire?: InboundPipelineHost['runtimeLimiter']
  readonly swarmCapability?: {
    readonly supported: boolean
    readonly strategy?: 'dsh-agent-team' | 'native-slash' | 'acp-session-meta' | 'app-server-config'
    readonly requiresLeadingSlashPrompt?: boolean
  }
}) {
  const listeners = new Set<(session: Session, event: SessionEvent) => void>()
  const agentTeams = {
    isEnabled: (agent: { readonly session: Session }) => readSessionTeamMode(agent.session),
    setEnabled: async (agent: { readonly session: Session }, enabled: boolean) => {
      if (readSessionTeamMode(agent.session) !== enabled) {
        ;(agent.session.append as (type: string, data: unknown) => unknown)('team/mode', { enabled })
      }
    },
  }
  const ctx = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    get: (key: string) => (key === 'agentTeams' ? agentTeams : undefined),
    on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
      if (name === 'session/event') listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  } as unknown as Context

  const emitEvent = (session: Session, event: SessionEvent) => {
    for (const fn of [...listeners]) fn(session, event)
  }

  let turnSeq = 0
  const makeNativeAgent = (sessionId: string, isNew = true): { acquired: AcquiredAgent; harness: FakeNativeAgentHarness } => {
    const events: SessionEvent[] = []
    let seq = 0
    const session = {
      id: sessionId,
      header: { cwd: '/Users/demo/project', agentPreset: 'standard' },
      append: (type: string, data: unknown) => {
        const ev = { type, seq: seq++, time: Date.now(), data } as unknown as SessionEvent
        events.push(ev)
        return ev
      },
      snapshotEvents: () => [...events],
    } as unknown as Session

    if (options?.initialTeamMode) {
      ;(session.append as (type: string, data: unknown) => unknown)('team/mode', { enabled: true })
    }

    const teamEnabledHistory: boolean[] = []
    const agent = {
      id: sessionId,
      session,
      status: 'idle',
      inbox: { nextStep: [], hasPending: false },
      cancel: vi.fn(),
      followup: (userMsg: UserMessage) => {
        const turn = ++turnSeq
        teamEnabledHistory.push(readSessionTeamMode(session))
        if (options?.onFollowup) {
          options.onFollowup({ harness, userMsg, ctx })
          return
        }
        emitEvent(session, { type: 'turn/start', data: { turn } } as unknown as SessionEvent)
        emitEvent(session, {
          type: 'user/message',
          data: { id: userMsg.id, turn },
        } as unknown as SessionEvent)
        queueMicrotask(() => {
          emitEvent(session, {
            type: 'assistant/message',
            data: {
              turn,
              message: { role: 'assistant', content: [{ type: 'text', text: `Reply from ${sessionId}` }] },
            },
          } as unknown as SessionEvent)
          emitEvent(session, {
            type: 'turn/end',
            data: { turn, reason: { kind: 'completed' } },
          } as unknown as SessionEvent)
        })
      },
    } as unknown as Agent

    const harness: FakeNativeAgentHarness = {
      sessionId,
      session,
      agent,
      emit: (ev) => emitEvent(session, ev),
      teamEnabledHistory,
    }
    const acquired: AcquiredAgent = {
      sessionId,
      routeKey: 'cli_demo:oc_team:om_msg_1',
      agent,
      isNew,
      disposeAfter: false,
    }
    return { acquired, harness }
  }

  let acquireAttempt = 0
  const releaseTurnSlot = vi.fn()
  const finishBatch = vi.fn()
  const markTurnRegistered = vi.fn()
  const markTurnFinished = vi.fn(() => false)
  const ensureCleanSessionTitle = vi.fn()
  const recordEvent = vi.fn()
  const recordMetric = vi.fn()

  const defaultCreated = makeNativeAgent('sess_native_1', true)
  const acquireAgentSpy = vi.fn(async () => {
    acquireAttempt += 1
    return options?.acquireAgent ? options.acquireAgent(acquireAttempt) : defaultCreated.acquired
  })
  const isAgentLiveSpy = vi.fn((sid: string, agent: Agent) =>
    options?.isAgentLive ? options.isAgentLive(sid, agent) : true,
  )

  const botFixture = makeBot()
  const host: InboundPipelineHost = {
    ctx,
    store: {
      resolveChatName: vi.fn(() => 'Demo Group'),
      getBot: vi.fn(() => botFixture),
      getGroup: vi.fn(() => ({ enabled: true })),
      getEffectiveGroup: vi.fn(() => ({ enabled: true })),
      getBinding: vi.fn(() => undefined),
      getBindingBySessionId: vi.fn(),
      touchBinding: vi.fn(),
      touchManagedSession: vi.fn(),
      markBindingReplied: vi.fn(),
      bindRouteAlias: vi.fn(),
      upsertPendingTurn: vi.fn(),
      deletePendingTurn: vi.fn(),
      listPendingTurns: vi.fn(() => []),
      recordEvent,
      recordMetric,
    } as unknown as InboundPipelineHost['store'],
    runtimes: {
      list: vi.fn(async () => []),
      getSwarmCapability: vi.fn(
        () =>
          options?.swarmCapability ?? {
            supported: true,
            strategy: 'dsh-agent-team' as const,
          },
      ),
    } as unknown as InboundPipelineHost['runtimes'],
    connections: {
      getTransport: vi.fn(() => undefined),
      isActiveTransport: vi.fn(() => true),
      listBotStatuses: vi.fn(() => []),
    } as unknown as InboundPipelineHost['connections'],
    sessions: {
      inFlightTurns: new Map<string, number>(),
      acquireAgent: acquireAgentSpy,
      isAgentLive: isAgentLiveSpy,
      acquireCoalescedTurnSlot: vi.fn(
        async (
          _sid: string,
          item: QueuedWorkerTurnItem,
          opts?: { readonly onLeaderRegistered?: () => void },
        ) => {
          opts?.onLeaderRegistered?.()
          return {
            role: 'leader' as const,
            items: [item],
            release: releaseTurnSlot,
            finishBatch,
          }
        },
      ),
      markTurnRegistered,
      markTurnFinished,
      disposeEphemeral: vi.fn(async () => {}),
    } as unknown as InboundPipelineHost['sessions'],
    titleGuard: {
      ensureCleanSessionTitle,
    } as unknown as InboundPipelineHost['titleGuard'],
    ...(options?.runtimeLimiterAcquire ? { runtimeLimiter: options.runtimeLimiterAcquire } : {}),
    shutdownSignal: new AbortController().signal,
    isDisposed: () => false,
    sessionWebUrl: (sid) => `http://127.0.0.1/sessions/${sid}`,
  }

  const registry = new TurnStateRegistry(host)
  const prepareBatchPrompt = vi.fn<InboundPayloadHydrator['prepareBatchPrompt']>(
    async () => () => [{ type: 'text', text: 'hydrated prompt' }],
  )
  const hydrator = {
    recordSentLarkMessage: vi.fn(),
    resolveTelemetrySender: vi.fn(() => ({})),
    resolveSenderName: vi.fn(async () => 'Demo User'),
    isMessageAlreadyInRouteSession: vi.fn(() => false),
    collectRouteSessionMessageIds: vi.fn(() => new Set<string>()),
    prepareBatchPrompt,
  } as unknown as InboundPayloadHydrator

  const closeBatchCot = vi.fn(async () => {})
  const settleBatchReply = vi.fn(async () => ({ dispose: false, archive: false }))
  const handleBatchFailure = vi.fn(async () => ({ dispose: false, archive: false }))
  const delivery = options?.realDelivery ? new TurnReplyDelivery(host, registry, hydrator) : {
    createTurnCotController: vi.fn(),
    createIntermediateDeliveryHandler: vi.fn(() => vi.fn(async () => {})),
    closeBatchCot,
    settleBatchReply,
    handleBatchFailure,
  } as unknown as TurnReplyDelivery

  const markTierTargetCooldown = vi.fn()
  const routing = {
    markTierTargetCooldown,
    evaluateAndHandleTriage: vi.fn(),
    selectRecentContextImagesForTurn: vi.fn(() => []),
    selectTierRoutedTarget: vi.fn(async () => undefined),
  } as unknown as TurnRoutingCoordinator

  const transport = {
    state: { botOpenId: 'ou_bot_demo' },
    addReaction: vi.fn(async (_msgId: string, emoji: string) => `rx_${emoji}`),
    removeReaction: vi.fn(async () => {}),
    sendReply: vi.fn(async () => ({ messageId: 'om_reply_1' })),
  } as unknown as LarkBotTransport

  const executor = new InboundTurnExecutor(host, registry, hydrator, delivery, routing)

  return {
    ctx,
    host,
    registry,
    executor,
    transport,
    defaultCreated,
    makeNativeAgent,
    spies: {
      acquireAgentSpy,
      isAgentLiveSpy,
      prepareBatchPrompt,
      ensureCleanSessionTitle,
      recordEvent,
      recordMetric,
      closeBatchCot,
      settleBatchReply,
      handleBatchFailure,
      markTierTargetCooldown,
      releaseTurnSlot,
      finishBatch,
      markTurnRegistered,
      markTurnFinished,
    },
  }
}

describe('InboundTurnExecutor batch decomposition & behavioral contracts', () => {
  it('delivers a stale topic turn without adding a receipt reaction', async () => {
    const h = createTurnExecutorHarness()
    const execution = { isLive: () => false, outcome: 'stopped', finish: vi.fn(async () => {}) }
    Object.assign(h.host, { topics: { beginExecution: () => execution } })
    await h.executor.runAgentTurn(
      makeBot(), h.transport, makeMsg(), makeDecision({ receivedReactionEmoji: 'OnIt' }), undefined, 'trace_late',
    )
    expect(h.transport.addReaction).not.toHaveBeenCalled()
    expect(h.spies.settleBatchReply).toHaveBeenCalledOnce()
    expect(execution.finish).toHaveBeenCalledOnce()
  })

  it('1) resolveBatchSwarmPolicy deterministically resolves one-shot, peer-collab suppression, persistent team mode, and leading /swarm slash', () => {
    const nativeSlashCap = {
      supported: true,
      strategy: 'native-slash' as const,
      requiresLeadingSlashPrompt: true,
    }
    const unsupportedCap = {
      supported: false,
      requiresLeadingSlashPrompt: true,
    }

    // 1a. one-shot on native-slash runtime activates swarm and requires leading `/swarm`
    expect(
      resolveBatchSwarmPolicy({
        decision: { swarmMode: 'one-shot', trigger: 'mention', agentPreset: 'agy' },
        swarmCap: nativeSlashCap,
        sessionTeamEnabled: false,
      }),
    ).toEqual({
      isOneShotSwarm: true,
      isPeerCollabSuppress: false,
      swarmCap: nativeSlashCap,
      sessionTeamEnabled: false,
      effectiveSwarmActive: true,
      leadingSlashCommand: '/swarm',
    })

    // 1b. persistent team mode on normal mention activates swarm and requires leading `/swarm`
    expect(
      resolveBatchSwarmPolicy({
        decision: { trigger: 'mention', agentPreset: 'agy' },
        swarmCap: nativeSlashCap,
        sessionTeamEnabled: true,
      }),
    ).toMatchObject({
      isOneShotSwarm: false,
      isPeerCollabSuppress: false,
      effectiveSwarmActive: true,
      leadingSlashCommand: '/swarm',
    })

    // 1c. peer-collab without explicit one-shot suppresses persistent team mode and omits leading `/swarm`
    const suppressedPolicy = resolveBatchSwarmPolicy({
      decision: { trigger: 'peer-collab', agentPreset: 'agy' },
      swarmCap: nativeSlashCap,
      sessionTeamEnabled: true,
    })
    expect(suppressedPolicy).toMatchObject({
      isOneShotSwarm: false,
      isPeerCollabSuppress: true,
      effectiveSwarmActive: false,
    })
    expect(suppressedPolicy.leadingSlashCommand).toBeUndefined()

    // 1d. explicit one-shot on peer-collab overrides peer-collab suppression
    expect(
      resolveBatchSwarmPolicy({
        decision: { swarmMode: 'one-shot', trigger: 'peer-collab', agentPreset: 'agy' },
        swarmCap: nativeSlashCap,
        sessionTeamEnabled: true,
      }),
    ).toMatchObject({
      isOneShotSwarm: true,
      isPeerCollabSuppress: false,
      effectiveSwarmActive: true,
      leadingSlashCommand: '/swarm',
    })

    // 1e. unsupported runtime never activates swarm or emits leading `/swarm`
    const unsupportedPolicy = resolveBatchSwarmPolicy({
      decision: { swarmMode: 'one-shot', trigger: 'mention', agentPreset: 'minimal' },
      swarmCap: unsupportedCap,
      sessionTeamEnabled: true,
    })
    expect(unsupportedPolicy).toMatchObject({
      isOneShotSwarm: true,
      effectiveSwarmActive: false,
    })
    expect(unsupportedPolicy.leadingSlashCommand).toBeUndefined()
  })

  it('keeps ordinary inbound untagged and preserves recovery counts, tag order and separators', () => {
    const plain = { effectiveDecision: makeDecision(), batchSize: 1 }
    expect(formatBatchInboundAuditSummary(plain)).toBe('mention → standard · Demo')
    expect(formatBatchInboundAuditSummary({
      ...plain, recovery: { totalRecoveryAttempts: 0 },
    })).toBe('mention → standard · Demo（重启自动恢复 #0）')
    expect(
      formatBatchInboundAuditSummary({
        effectiveDecision: {
          listenerName: '巡检哨兵',
          trigger: 'listener',
          agentPreset: 'codex',
          workspaceName: 'WorkMate',
        },
        batchSize: 3,
        runtimeLease: { waitMs: 2_600 },
        recovery: { totalRecoveryAttempts: 2 },
        debounced: { debouncedCount: 4 },
        triageNote: '直通深度档',
      }),
    ).toBe(
      '监听「巡检哨兵」 → codex · WorkMate（重启自动恢复 #2；防抖合并 4 条消息；直通深度档；合并 3 条排队消息；并发排队 3s）',
    )
  })

  it('distinguishes a question reply from a recovery with the same attempt count', () => {
    const questionReply: QuestionResume = {
      view: {
        id: 'question', sessionId: 'session', botId: 'bot', botName: 'Demo',
        chatId: 'oc_team', chatType: 'group', mode: 'continued', questions: [],
        createdAtMs: 1, expiresAtMs: 2,
      },
      origin: { botId: 'bot', botName: 'Demo', larkAppId: 'cli_demo', chatType: 'group', deliveryMode: 'thread' },
      target: { bound: true }, operatorLabel: '答题人', status: 'answered',
      answers: [{ id: 'q', selected: ['私密选项'] }],
      canSubmit: () => true, onDispatched: vi.fn(), onAccepted: vi.fn(), onRejected: vi.fn(),
    }
    const input = { effectiveDecision: makeDecision({ trigger: 'active-thread' }), batchSize: 1, triageNote: '直通' }
    const recovery = { totalRecoveryAttempts: 2 }
    expect(formatBatchInboundAuditSummary({ ...input, recovery })).toBe(
      'active-thread → standard · Demo（重启自动恢复 #2；直通）',
    )
    expect(formatBatchInboundAuditSummary({ ...input, recovery: { ...recovery, questionReply } })).toBe(
      'active-thread → standard · Demo（提问续办；直通）',
    )
  })

  it('2) re-acquires evicted agent after prepareBatchPrompt, refreshes title on new sessionId, and bounds retries to at most 2', async () => {
    // Case 2a: evicted once after prepareBatchPrompt -> re-acquires new sessionId and refreshes title
    let postPromptLiveChecks = 0
    let promptHydrated = false
    let session2!: ReturnType<ReturnType<typeof createTurnExecutorHarness>['makeNativeAgent']>
    const h1 = createTurnExecutorHarness({
      acquireAgent: (attempt) => {
        if (attempt === 1) return h1.defaultCreated.acquired
        session2 = h1.makeNativeAgent('sess_reacquired_2', true)
        return session2.acquired
      },
      isAgentLive: (sid) => {
        if (!promptHydrated) return true
        postPromptLiveChecks += 1
        return sid === 'sess_reacquired_2'
      },
    })
    const renderedAfterChecks: number[] = []
    h1.spies.prepareBatchPrompt.mockImplementationOnce(async () => {
      promptHydrated = true
      return () => {
        renderedAfterChecks.push(postPromptLiveChecks)
        return [{ type: 'text', text: 'hydrated' }]
      }
    })

    await h1.executor.runAgentTurn(
      makeBot(),
      h1.transport,
      makeMsg(),
      makeDecision(),
      undefined,
      'trace_evict_1',
    )

    expect(postPromptLiveChecks).toBe(2)
    expect(renderedAfterChecks).toEqual([2])
    expect(h1.spies.acquireAgentSpy).toHaveBeenCalledTimes(2)
    expect(h1.spies.ensureCleanSessionTitle).toHaveBeenCalledTimes(2)
    expect(h1.spies.ensureCleanSessionTitle).toHaveBeenLastCalledWith(
      session2.harness.session,
      expect.objectContaining({ messageId: 'om_msg_1' }),
      '检查批次执行行为',
      true,
    )
    expect(h1.spies.settleBatchReply).toHaveBeenCalledWith(
      expect.objectContaining({
        replyText: 'Reply from sess_reacquired_2',
      }),
    )

    // Case 2b: continuously evicted after prepareBatchPrompt -> strictly capped at 2 re-acquire retries
    let hydrated2 = false
    let reacquireCalls = 0
    const h2 = createTurnExecutorHarness({
      acquireAgent: (attempt) => {
        if (attempt === 1) return h2.defaultCreated.acquired
        reacquireCalls += 1
        return h2.makeNativeAgent(`sess_retry_${attempt}`, true).acquired
      },
      isAgentLive: () => !hydrated2,
    })
    h2.spies.prepareBatchPrompt.mockImplementationOnce(async () => {
      hydrated2 = true
      return () => [{ type: 'text', text: 'hydrated' }]
    })

    await h2.executor.runAgentTurn(
      makeBot(),
      h2.transport,
      makeMsg(),
      makeDecision(),
      undefined,
      'trace_evict_cap',
    )

    expect(reacquireCalls).toBe(2)
    expect(h2.spies.acquireAgentSpy).toHaveBeenCalledTimes(3)
    expect(h2.spies.settleBatchReply).toHaveBeenCalledWith(
      expect.objectContaining({
        replyText: 'Reply from sess_retry_3',
      }),
    )
  })

  it('3) temporarily enables native one-shot Swarm and restores via seq + userEpoch guard, preserving concurrent user toggles', async () => {
    // Case 3a: normal one-shot native Swarm enables during turn and restores to false afterwards
    const hRestore = createTurnExecutorHarness({ initialTeamMode: false })
    await hRestore.executor.runAgentTurn(
      makeBot(),
      hRestore.transport,
      makeMsg(),
      makeDecision({ swarmMode: 'one-shot' }),
      undefined,
      'trace_swarm_restore',
    )

    expect(hRestore.defaultCreated.harness.teamEnabledHistory).toEqual([true])
    expect(readSessionTeamMode(hRestore.defaultCreated.harness.session)).toBe(false)

    // Case 3b: user explicitly enables `/swarm on` mid-turn (bumping userEpoch without changing seq) -> MUST NOT roll back
    const hUserToggle = createTurnExecutorHarness({
      initialTeamMode: false,
      onFollowup: ({ harness, userMsg, ctx }) => {
        harness.emit({ type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent)
        harness.emit({
          type: 'user/message',
          data: { id: userMsg.id, turn: 1 },
        } as unknown as SessionEvent)
        void setSessionTeamModeEnabled(ctx, harness.agent, true, { source: 'user' }).then(() => {
          harness.emit({
            type: 'assistant/message',
            data: {
              turn: 1,
              message: { role: 'assistant', content: [{ type: 'text', text: 'Swarm done' }] },
            },
          } as unknown as SessionEvent)
          harness.emit({
            type: 'turn/end',
            data: { turn: 1, reason: { kind: 'completed' } },
          } as unknown as SessionEvent)
        })
      },
    })

    await hUserToggle.executor.runAgentTurn(
      makeBot(),
      hUserToggle.transport,
      makeMsg(),
      makeDecision({ swarmMode: 'one-shot' }),
      undefined,
      'trace_swarm_user_epoch',
    )

    expect(hUserToggle.defaultCreated.harness.teamEnabledHistory).toEqual([true])
    expect(readSessionTeamMode(hUserToggle.defaultCreated.harness.session)).toBe(true)

    // Case 3c: peer-collab temporarily suppresses persistent native team mode and restores to true afterwards
    const hSuppress = createTurnExecutorHarness({ initialTeamMode: true })
    await hSuppress.executor.runAgentTurn(
      makeBot(),
      hSuppress.transport,
      makeMsg(),
      makeDecision({ trigger: 'peer-collab' }),
      undefined,
      'trace_swarm_suppress',
    )

    expect(hSuppress.defaultCreated.harness.teamEnabledHistory).toEqual([false])
    expect(readSessionTeamMode(hSuppress.defaultCreated.harness.session)).toBe(true)
  })

  it.each([
    ['post refusal', false, 1, 'error', '发送失败'],
    ['card timeout', true, 1, 'error', '回执未知'],
    ['post timeout', false, 1, 'error', '回执未知'],
    ['missing receipt', true, 1, 'error', '回执未知'],
    ['fallback refusal', true, 2, 'error', '发送失败'],
    ['fallback timeout', true, 2, 'error', '回执未知'],
    ['success', false, 1, 'reply', '已回复'],
    ['fallback success', true, 2, 'reply', '已回复'],
    ['recall', false, 1, 'lifecycle', '撤回'],
    ['runtime', true, 1, 'error', 'upstream 503'],
  ] as const)('settles %s exactly once through the executor', async (mode, useCard, sends, kind, summary) => {
    const release = vi.fn()
    const h = createTurnExecutorHarness({
      realDelivery: true,
      runtimeLimiterAcquire: { acquire: async () => ({ waitMs: 0, release }) } as unknown as InboundPipelineHost['runtimeLimiter'],
      onFollowup: mode === 'runtime' ? ({ harness, userMsg }) => {
        harness.emit({ type: 'turn/start', data: { turn: 1 } } as SessionEvent)
        harness.emit({ type: 'user/message', data: { id: userMsg.id, turn: 1 } } as unknown as SessionEvent)
        harness.emit({ type: 'turn/end', data: { turn: 1, reason: {
          kind: 'error', error: { message: 'upstream 503' },
        } } } as unknown as SessionEvent)
      } : undefined,
    })
    const { transport, host, spies, registry } = h
    const send = vi.mocked(transport.sendReply)
    const rejection = (code: number) => Object.assign(new Error('private-diagnostic'), { code })
    if (mode.startsWith('fallback')) send.mockRejectedValueOnce(rejection(230099))
    if (mode.endsWith('refusal')) send.mockRejectedValueOnce(rejection(230001))
    if (mode.endsWith('timeout')) send.mockImplementationOnce(async options => {
      options.onAttemptState?.('attempted')
      options.onAttemptState?.('rejected')
      options.onAttemptState?.('attempted')
      throw new Error('card error: private-diagnostic')
    })
    if (mode === 'missing receipt') send.mockResolvedValueOnce({ messageId: '  ' })
    if (mode === 'recall') send.mockRejectedValueOnce(rejection(230006))

    await h.executor.runAgentTurn(makeBot(), transport, makeMsg(), makeDecision({ useCard }), undefined, 'trace_final')

    expect(send).toHaveBeenCalledTimes(sends)
    expect(spies.recordEvent.mock.calls.map(([event]) => event.kind)).toEqual(['inbound', kind])
    expect(spies.recordEvent.mock.calls.at(-1)![0]).toMatchObject({
      traceId: 'trace_final', summary: expect.stringContaining(summary),
    })
    const metrics = spies.recordMetric.mock.calls.map(([metric]) => metric)
    expect(metrics.map(m => m.kind)).toEqual(kind === 'lifecycle' ? ['inbound'] : ['inbound', kind === 'reply' ? 'replied' : 'error'])
    if (kind === 'error' && mode !== 'runtime') {
      expect(metrics[1]).toMatchObject({ errorCode: 'delivery_error', errorSummary: expect.stringContaining(summary) })
      expect(JSON.stringify([metrics, spies.recordEvent.mock.calls, vi.mocked(h.ctx.logger.warn).mock.calls]))
        .not.toContain('private-diagnostic')
    }
    if (mode === 'runtime') expect(send.mock.calls[0]![0].text).toContain('执行异常')
    expect(host.store.markBindingReplied).toHaveBeenCalledTimes(kind === 'reply' ? 1 : 0)
    expect(spies.markTierTargetCooldown).toHaveBeenCalledTimes(mode === 'runtime' ? 1 : 0)
    expect(release).toHaveBeenCalledOnce()
    expect(spies.finishBatch).toHaveBeenCalledOnce()
    expect(spies.releaseTurnSlot).toHaveBeenCalledOnce()
    expect(spies.markTurnFinished).toHaveBeenCalledOnce()
    expect(registry.countActiveUnsettled()).toBe(0)
    expect(registry.listInflightCancels()).toHaveLength(0)
    expect(registry.getExecutingTurnContext(h.defaultCreated.acquired.sessionId)).toBeUndefined()
  })

  it('4) skips tier cooldown on TurnAbortedError, triggers cooldown on runtime errors, and always releases lease, slot, and queue feedback in finally', async () => {
    vi.useFakeTimers()

    const runFailureCase = async (failureError: Error, traceId: string) => {
      const leaseRelease = vi.fn()
      const runtimeLimiter = {
        acquire: vi.fn(async () => {
          // Advance past queue feedback delay so queued reaction is added and must be cleaned up in finally
          await vi.advanceTimersByTimeAsync(QUEUED_WAIT_FEEDBACK_DELAY_MS + 100)
          return { waitMs: 1_500, release: leaseRelease }
        }),
      } as unknown as InboundPipelineHost['runtimeLimiter']

      const h = createTurnExecutorHarness({
        runtimeLimiterAcquire: runtimeLimiter,
      })
      h.spies.prepareBatchPrompt.mockRejectedValueOnce(failureError)

      await h.executor.runAgentTurn(
        makeBot(),
        h.transport,
        makeMsg(),
        makeDecision({
          agentPreset: 'codex',
          runtimeProfileId: 'prof-fast',
          model: 'gpt-demo',
        }),
        undefined,
        traceId,
      )

      return { h, leaseRelease }
    }

    // 4a. TurnAbortedError -> zero cooldown, full resource cleanup
    const aborted = await runFailureCase(new TurnAbortedError('user', '手动停止'), 'trace_aborted')
    expect(aborted.h.spies.markTierTargetCooldown).not.toHaveBeenCalled()
    expect(aborted.h.spies.handleBatchFailure).toHaveBeenCalledTimes(1)
    expect(aborted.leaseRelease).toHaveBeenCalledTimes(1)
    expect(aborted.h.spies.finishBatch).toHaveBeenCalledTimes(1)
    expect(aborted.h.spies.releaseTurnSlot).toHaveBeenCalledTimes(1)
    expect(aborted.h.spies.markTurnFinished).toHaveBeenCalledWith('sess_native_1')
    expect(aborted.h.transport.removeReaction).toHaveBeenCalledWith(
      'om_msg_1',
      `rx_${STEER_QUEUED_REACTION_EMOJI}`,
    )

    // 4b. Ordinary runtime error -> marks tier target cooldown + full resource cleanup
    const failed = await runFailureCase(new Error('upstream 503 overloaded'), 'trace_runtime_err')
    expect(failed.h.spies.markTierTargetCooldown).toHaveBeenCalledTimes(1)
    expect(failed.h.spies.markTierTargetCooldown).toHaveBeenCalledWith(
      'codex',
      'prof-fast',
      'gpt-demo',
    )
    expect(failed.h.spies.handleBatchFailure).toHaveBeenCalledTimes(1)
    expect(failed.leaseRelease).toHaveBeenCalledTimes(1)
    expect(failed.h.spies.finishBatch).toHaveBeenCalledTimes(1)
    expect(failed.h.spies.releaseTurnSlot).toHaveBeenCalledTimes(1)
    expect(failed.h.spies.markTurnFinished).toHaveBeenCalledWith('sess_native_1')
    expect(failed.h.transport.removeReaction).toHaveBeenCalledWith(
      'om_msg_1',
      `rx_${STEER_QUEUED_REACTION_EMOJI}`,
    )

    // 4c. Failure while waiting for runtime limiter still stops queueWaitFeedback & releases slot in finally
    const throwingLimiter = {
      acquire: vi.fn(async () => {
        await vi.advanceTimersByTimeAsync(QUEUED_WAIT_FEEDBACK_DELAY_MS + 100)
        throw new Error('limiter unavailable')
      }),
    } as unknown as InboundPipelineHost['runtimeLimiter']
    const limiterFail = createTurnExecutorHarness({ runtimeLimiterAcquire: throwingLimiter })
    await limiterFail.executor.runAgentTurn(
      makeBot(),
      limiterFail.transport,
      makeMsg(),
      makeDecision({ agentPreset: 'codex', model: 'gpt-demo' }),
      undefined,
      'trace_limiter_err',
    )
    expect(limiterFail.spies.markTierTargetCooldown).toHaveBeenCalledTimes(1)
    expect(limiterFail.spies.finishBatch).toHaveBeenCalledTimes(1)
    expect(limiterFail.spies.releaseTurnSlot).toHaveBeenCalledTimes(1)
    expect(limiterFail.transport.removeReaction).toHaveBeenCalledWith(
      'om_msg_1',
      `rx_${STEER_QUEUED_REACTION_EMOJI}`,
    )
  })
})
