import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type {
  InboundLarkMessage,
  LarkBotConfig,
  LarkBotTransport,
  LarkGroupConfig,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { inferIgnoredTrigger } from '../src/inbound/ignore-policy.js'
import { InboundPayloadHydrator } from '../src/inbound/payload-hydrator.js'
import { TurnRecoveryCoordinator } from '../src/inbound/recovery-coordinator.js'
import { mergeReplayPendingBatch } from '../src/inbound/recovery-grouping.js'
import { runLiveTurnReattach } from '../src/inbound/recovery-live-reattach.js'
import { TurnReplyDelivery } from '../src/inbound/reply-delivery.js'
import { TurnRoutingCoordinator } from '../src/inbound/routing-coordinator.js'
import { assembleBatchExecutionEnvelope } from '../src/inbound/turn-execution-envelope.js'
import {
  QUEUED_WAIT_FEEDBACK_DELAY_MS,
  STEER_QUEUED_REACTION_EMOJI,
  startQueuedTurnWaitFeedback,
} from '../src/inbound/turn-steer.js'
import {
  TurnStateRegistry,
  type InboundPipelineHost,
  type QueuedWorkerTurnItem,
  type RecoveryRunContext,
} from '../src/inbound/turn-state-registry.js'
import { InboundMediaCache } from '../src/media-intake.js'
import {
  SessionStepReplayCollector,
  inferErrorCodeFromSummary,
  isToolResultErrorEventData,
} from '../src/observability-event-parsers.js'
import { ObservabilityService } from '../src/observability-service.js'
import { PeerHopTracker } from '../src/peer/hop-tracker.js'
import { RuntimeConcurrencyLimiter } from '../src/runtime-concurrency.js'
import { finalizeScheduledTurn } from '../src/schedules/turn-finalizer.js'
import type { AcquiredAgent, AgentDecision } from '../src/session-coordinator.js'
import { TRIAGE_AGENT_KEY } from '../src/storage/observability-repo.js'
import { LarkBridgeStore } from '../src/store.js'
import type { LarkPendingTurn } from '../src/types.js'
import { errorAttributionCases } from './observability-error-cases.js'

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []

function makeStore(): LarkBridgeStore {
  const dir = mkdtempSync(join(tmpdir(), 'wm-pr1-test-'))
  tempDirs.push(dir)
  mkdirSync(dir, { recursive: true })
  const store = new LarkBridgeStore(dir)
  openStores.push(store)
  return store
}

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return {
    id: 'bot_1',
    name: 'Demo Bot',
    enabled: true,
    larkAppId: 'cli_demo',
    larkAppSecret: 'sec_demo',
    defaultWorkingDir: '/Users/demo/project',
    agentPreset: 'codex',
    model: 'gpt-5.4',
    groupAccessMode: 'all_joined',
    ...overrides,
  } as LarkBotConfig
}

function makeMsg(overrides: Partial<InboundLarkMessage> = {}): InboundLarkMessage {
  return {
    botId: 'bot_1',
    larkAppId: 'cli_demo',
    botOpenId: 'ou_bot_1',
    messageId: 'om_msg_1',
    chatId: 'oc_team',
    chatType: 'group',
    senderType: 'user',
    senderOpenId: 'ou_user_1',
    msgType: 'text',
    text: '@_bot 检查一下状态',
    rawContent: '{"text":"@_bot 检查一下状态"}',
    mentions: [{ key: '@_bot', openId: 'ou_bot_1', name: 'Demo Bot' }],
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
    agentPreset: 'codex',
    sessionMode: 'thread',
    replyMode: 'new-topic',
    useCard: true,
    cotEnabled: false,
    cotToolResultEnabled: true,
    sendIntermediateMessages: false,
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion: false,
    turnReminders: [],
    userText: '检查一下状态',
    promptText: '检查一下状态',
    ...overrides,
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  while (openStores.length > 0) {
    try {
      openStores.pop()!.close()
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('PR-1 Item 1: Observability tool_errors, errorCode attribution & telemetry edge fixes', () => {
  it.each([
    ...errorAttributionCases,
    ['The author field is missing', 'turn_error'],
    ['Review restricted to authorized projects', 'turn_error'],
    ['Authorization successful, unexpected token in input', 'turn_error'],
    ['Token budget exceeded', 'turn_error'],
    ['SyntaxError: Unexpected token', 'turn_error'],
    ['Authentication succeeded', 'turn_error'],
    ['No permissions required for this author', 'turn_error'],
    ['鉴权通过，已检查权限', 'turn_error'],
    ['Request 14013 rejected', 'turn_error'],
    ['Authorized request failed: socket hang up', 'network_error'],
    ['HTTP 401', 'auth_error'],
    ['status=403', 'auth_error'],
    ['HTTP401', 'auth_error'],
    ['Unauthorized', 'auth_error'],
    ['Not authorized to edit this file', 'auth_error'],
    ['Unauthenticated', 'auth_error'],
    ['Forbidden', 'auth_error'],
    ['permission_denied', 'auth_error'],
    ['Access denied', 'auth_error'],
    ['AUTH_FAILED', 'auth_error'],
    ['Authentication required', 'auth_error'],
    ['Failed to authenticate', 'auth_error'],
    ['Authentication ("demo") failed', 'auth_error'],
    ['Authorization error', 'auth_error'],
    ['invalid_api_key', 'auth_error'],
    ['Invalid access token', 'auth_error'],
    ['The access token has expired', 'auth_error'],
    ['Credentials revoked', 'auth_error'],
    ['The refresh token has been revoked', 'auth_error'],
    ['尚未授权', 'auth_error'],
    ['鉴权失败', 'auth_error'],
    ['没有权限', 'auth_error'],
    ['无访问权限', 'auth_error'],
    ['权限范围不足', 'auth_error'],
    ['访问令牌已失效', 'auth_error'],
    ['Token 已过期', 'auth_error'],
    ['无效的凭据', 'auth_error'],
    ['Authentication failed: HTTP 503', 'auth_error'],
    ['401 Unauthorized: rate limit exceeded', 'rate_limited'],
    ['Authentication failed: 429', 'rate_limited'],
    ['Authentication timed out: 403, quota exhausted', 'timeout'],
  ])('classifies the failure in "%s" as %s', (summary, code) => {
    expect(inferErrorCodeFromSummary(summary)).toBe(code)
  })

  it('counts DSH v4 tool/result errors via data.message.isError and data.error in both replay collector and live ObservabilityService', () => {
    expect(isToolResultErrorEventData({ message: { isError: true } })).toBe(true)
    expect(isToolResultErrorEventData({ error: { code: 'EXECUTION_FAILED' } })).toBe(true)
    expect(isToolResultErrorEventData({ isError: true })).toBe(true)
    expect(isToolResultErrorEventData({ message: { isError: false } })).toBe(false)
    expect(isToolResultErrorEventData(null)).toBe(false)

    const collector = new SessionStepReplayCollector({
      sessionId: 'sess_toolerr_1',
      minExclusiveSeq: 0,
      attr: {
        botId: 'bot_1',
        chatId: 'oc_team',
        chatType: 'group',
        trigger: 'mention',
        agentPreset: 'agy',
        model: 'gemini-4',
      },
    })

    const baseTime = Date.UTC(2026, 11, 18, 10, 0, 0)
    const events: SessionEvent[] = [
      {
        seq: 1,
        time: baseTime,
        type: 'tool/result',
        data: { turn: 1, message: { isError: false, content: [] } },
      } as unknown as SessionEvent,
      {
        seq: 2,
        time: baseTime + 100,
        type: 'tool/result',
        data: { turn: 1, message: { isError: true, content: [{ type: 'text', text: 'boom' }] } },
      } as unknown as SessionEvent,
      {
        seq: 3,
        time: baseTime + 200,
        type: 'tool/result',
        data: { turn: 1, error: { name: 'ExternalToolError', code: 'EXECUTION_FAILED' } },
      } as unknown as SessionEvent,
      {
        seq: 4,
        time: baseTime + 300,
        type: 'tool/result',
        data: { turn: 1, isError: true },
      } as unknown as SessionEvent,
    ]
    events.forEach((ev, idx) => collector.feed(ev, idx + 1))

    expect(collector.batch).toHaveLength(3)
    expect(collector.batch.map((b) => b.id)).toEqual([
      'toolerr:sess_toolerr_1:2',
      'toolerr:sess_toolerr_1:3',
      'toolerr:sess_toolerr_1:4',
    ])
    expect(collector.batch.every((b) => b.toolErrors === 1 && b.errorCode === 'tool_error')).toBe(
      true,
    )

    // Live ObservabilityService stream must also record message.isError = true and avoid caching empty agentPreset
    const store = makeStore()
    store.upsertBot({
      id: 'bot_1',
      name: 'Demo Bot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: '/Users/demo/project',
      agentPreset: 'codex',
    })
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_live',
      botId: 'bot_1',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: 'sess_live_err',
      workingDir: '/Users/demo/project',
      agentPreset: '',
      trigger: 'mention',
      createdAtMs: baseTime,
      lastActivityMs: baseTime,
    })

    let liveListener: ((session: Session, event: SessionEvent) => void) | undefined
    const fakeCtx = {
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      on: vi.fn((eventName: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (eventName === 'session/event') liveListener = fn
        return () => {}
      }),
    } as unknown as Context

    const service = new ObservabilityService({
      ctx: fakeCtx,
      store,
      runtimes: { list: async () => [] } as never,
      dataDir: tempDirs[tempDirs.length - 1]!,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => new Map(),
      getLifecycleStatus: () => ({ state: 'running', activeTurns: 0, uptimeMs: 1000 }),
    })
    const uninstall = service.install()

    const fakeSession = {
      id: 'sess_live_err',
      header: { agentPreset: '' },
      snapshotEvents: () => [],
    } as unknown as Session

    // First event resolves binding with empty agentPreset -> must NOT permanently negative-cache empty preset
    liveListener?.(fakeSession, {
      seq: 5,
      time: baseTime + 500,
      type: 'tool/result',
      data: { turn: 1, message: { isError: true } },
    } as unknown as SessionEvent)

    // Now binding & header get populated with real agentPreset -> subsequent event must pick it up
    store.upsertBinding({
      routeKey: 'cli_demo:oc_team:om_live',
      botId: 'bot_1',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: 'sess_live_err',
      workingDir: '/Users/demo/project',
      agentPreset: 'agy',
      trigger: 'mention',
      createdAtMs: baseTime,
      lastActivityMs: baseTime + 600,
    })
    liveListener?.(fakeSession, {
      seq: 6,
      time: baseTime + 600,
      type: 'tool/result',
      data: { turn: 1, message: { isError: true } },
    } as unknown as SessionEvent)

    const readUsageRows = (s: LarkBridgeStore) =>
      s.db
        .prepare(
          'SELECT id, record_kind, trigger, agent_preset, provider, model, outcome, error_code, tool_errors, silence_source, session_id FROM telemetry_usage_events',
        )
        .all() as Array<{
        readonly id: string
        readonly record_kind: string
        readonly trigger: string
        readonly agent_preset: string
        readonly provider: string
        readonly model: string
        readonly outcome: string
        readonly error_code: string
        readonly tool_errors: number
        readonly silence_source: string
        readonly session_id: string
      }>

    const rows = readUsageRows(store)
    const seq5 = rows.find((r) => r.id === 'toolerr:sess_live_err:5')
    const seq6 = rows.find((r) => r.id === 'toolerr:sess_live_err:6')
    expect(seq5?.tool_errors).toBe(1)
    expect(seq5?.agent_preset).toBe('')
    expect(seq6?.tool_errors).toBe(1)
    expect(seq6?.agent_preset).toBe('agy')
    uninstall()
  })

  it('infers structured errorCode on store.recordMetric({ kind: error }), preserves triage attribution, and populates ignored trigger', async () => {
    const store = makeStore()
    const bot = store.upsertBot({
      id: 'bot_1',
      name: 'Demo Bot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: '/Users/demo/project',
      agentPreset: 'codex',
      model: 'gpt-5.4',
    })

    // 1. store.recordMetric error fallback never leaves error_code empty
    store.recordMetric({
      botId: bot.id,
      chatId: 'oc_team',
      trigger: 'mention',
      kind: 'error',
      errorSummary: 'codex turn stalled/timed out after 1800s',
    })
    store.recordMetric({
      botId: bot.id,
      chatId: 'oc_team',
      trigger: 'reminder',
      kind: 'error',
      errorSummary: 'API 99991400 rate limit exceeded',
    })
    store.recordMetric({
      botId: bot.id,
      chatId: 'oc_team',
      trigger: 'schedule',
      kind: 'error',
    })
    // 2. Triage silent_skip with TRIAGE_AGENT_KEY must NOT backfill worker agentPreset/model
    store.recordMetric({
      botId: bot.id,
      chatId: 'oc_team',
      trigger: 'listener',
      silenceSource: 'triage',
      agentPreset: TRIAGE_AGENT_KEY,
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      kind: 'silent_skip',
    })

    const queryUsage = () =>
      store.db
        .prepare(
          'SELECT id, trigger, agent_preset, provider, model, outcome, error_code, silence_source, session_id FROM telemetry_usage_events',
        )
        .all() as Array<{
        readonly id: string
        readonly trigger: string
        readonly agent_preset: string
        readonly provider: string
        readonly model: string
        readonly outcome: string
        readonly error_code: string
        readonly silence_source: string
        readonly session_id: string
      }>

    const rows = queryUsage()
    const errorRows = rows.filter((r) => r.outcome === 'error')
    expect(errorRows).toHaveLength(3)
    expect(errorRows.every((r) => Boolean(r.error_code && r.error_code.trim().length > 0))).toBe(
      true,
    )
    expect(errorRows.map((r) => r.error_code).sort()).toEqual([
      'rate_limited',
      'timeout',
      'turn_error',
    ])

    const triageRow = rows.find((r) => r.silence_source === 'triage')
    expect(triageRow?.agent_preset).toBe(TRIAGE_AGENT_KEY)
    expect(triageRow?.provider).toBe('deepseek')
    expect(triageRow?.model).toBe('deepseek-v4.1-flash')

    // 3. Schedule turn-finalizer error paths populate structured errorCode
    store.upsertScheduleBinding({
      scheduleId: 'sch_1',
      targets: [{ botId: bot.id, chatId: 'oc_team' }],
      enabled: true,
      notifyOn: 'always',
    })
    await finalizeScheduledTurn(
      {
        host: {
          ctx: { logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } } as unknown as Context,
          store,
          sendScheduleMessage: vi.fn(async () => {
            throw new Error('sendReply network socket hang up')
          }),
        } as never,
        isStopped: () => false,
        findMatchingSchedule: async () =>
          ({
            id: 'sch_1',
            title: 'Daily Check',
            target: { kind: 'create', create: { agentPreset: 'codex' } },
          }) as never,
        resolveInferredOrigin: async () => undefined,
        attachScheduledSessionWorkspace: async () => {},
        maybeTitleScheduleSession: () => {},
      } as never,
      { id: 'sess_sch_1', header: { agentPreset: 'codex' } } as unknown as Session,
      {
        sessionId: 'sess_sch_1',
        turn: 1,
        messageId: 'um_sch_1',
        replyTracker: {
          flush: async () => {},
          result: () => 'scheduled report',
        } as never,
        startedMs: Date.now() - 1200,
        sentMidTurnCount: 0,
      },
    )
    const schedErrRow = queryUsage().find(
      (r) => r.session_id === 'sess_sch_1' && r.outcome === 'error',
    )
    expect(schedErrRow?.error_code).toBe('network_error')

    // 3b. reply-delivery interrupted cleanup & batch failure both record structured errorCode
    store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_team',
      chatName: 'Demo Team',
      enabled: true,
    })
    const deliveryTestHost = {
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
      store,
      runtimes: { list: async () => [] },
      sessionWebUrl: (sid: string) => `http://127.0.0.1:3880/s/${sid}`,
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
    } as unknown as InboundPipelineHost
    const dReg = new TurnStateRegistry(deliveryTestHost)
    const dHyd = new InboundPayloadHydrator(deliveryTestHost)
    const dDel = new TurnReplyDelivery(deliveryTestHost, dReg, dHyd)
    const dTransport = {
      sendReply: vi.fn(async () => ({ messageId: 'om_err_notice' })),
      removeReaction: vi.fn(async () => {}),
    } as unknown as LarkBotTransport
    await dDel.deliverInterruptedTurnCleanup({
      transport: dTransport,
      turn: {
        botId: bot.id,
        chatId: 'oc_team',
        messageId: 'om_int_1',
        routeKey: 'cli_demo:oc_team:om_int_1',
        replyMode: 'reply',
        trigger: 'mention',
        allowSilentEmptyReply: false,
        sessionId: 'sess_int_err',
        inboundMsg: makeMsg({ messageId: 'om_int_1' }),
      },
      intermediateSentCount: 0,
      auditSummary: '本轮执行因用户取消中断',
      replyText: '已中断',
    })
    const failDecision = makeDecision()
    const failActiveTurn = {
      botId: bot.id,
      chatId: 'oc_team',
      routeKey: failDecision.routeKey,
      replyMode: 'reply' as const,
      trigger: 'mention',
      allowSilentEmptyReply: false,
      startedAtMs: Date.now() - 500,
      transport: dTransport,
      intermediateSentCount: 0,
      recoveryAttempts: 0,
      gracefulRecoveryAttempts: 0,
      lastActivityAtMs: Date.now(),
      lastPersistedActivityAtMs: Date.now(),
      status: 'running' as const,
      lifecycleState: 'running' as const,
      silencedByControl: false,
      cancelledByRecall: false,
      cancelledByUser: false,
      settled: false,
      reactionRemoved: true,
    }
    for (const [i, [summary]] of errorAttributionCases.entries()) {
      const msg = makeMsg({ messageId: `om_fail_${i}` })
      const activeTurn = {
        ...failActiveTurn,
        id: `at_fail_${i}`,
        traceId: `tr_fail_${i}`,
        messageId: msg.messageId,
        inboundMsg: msg,
      }
      const item = { msg, decision: failDecision, activeTurn }
      await dDel.handleBatchFailure({
        ...item,
        bot,
        transport: dTransport,
        batchItems: [{
          ...item,
          cancelController: new AbortController(),
          mediaCache: new InboundMediaCache(),
          traceId: activeTurn.traceId,
        }],
        acquiredRef: undefined,
        trackedSessionId: `sess_fail_${i}`,
        err: new Error(summary),
      })
    }
    const codes = new Map(queryUsage().map((row) => [row.session_id, row.error_code]))
    expect(codes.get('sess_int_err')).toBe('turn_aborted')
    for (const [i, [summary, code]] of errorAttributionCases.entries()) {
      expect(codes.get(`sess_fail_${i}`), summary).toBe(code)
    }

    expect(inferErrorCodeFromSummary('已补发回复投递失败：card rejected')).toBe('delivery_error')

    // 4. inferIgnoredTrigger maps all audited ignore reasons cleanly
    expect(inferIgnoredTrigger(makeMsg({ chatType: 'p2p', mentions: [] }), 'p2p_not_allowed')).toBe(
      'p2p',
    )
    expect(
      inferIgnoredTrigger(makeMsg({ mentions: [] }), 'listener_sender_type_excluded'),
    ).toBe('listener')
    expect(inferIgnoredTrigger(makeMsg(), 'peer_collab_hop_limit')).toBe('peer-collab')
    expect(inferIgnoredTrigger(makeMsg(), 'group_disabled')).toBe('mention')
    expect(
      inferIgnoredTrigger(makeMsg({ mentions: [], threadId: 'omt_1' }), 'bare_stop_other_target'),
    ).toBe('active-thread')

    // 5. TurnRoutingCoordinator triage silent skip & quick reply record TRIAGE_AGENT_KEY
    const recordMetricSpy = vi.spyOn(store, 'recordMetric')
    const mockHost = {
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
      store,
      triage: {
        context: {
          recordEphemeralQuickReply: vi.fn(),
          recordChatMessage: vi.fn(),
        },
      },
    } as unknown as InboundPipelineHost
    const registry = new TurnStateRegistry(mockHost)
    const hydrator = new InboundPayloadHydrator(mockHost)
    const delivery = new TurnReplyDelivery(mockHost, registry, hydrator)
    const routing = new TurnRoutingCoordinator(
      mockHost,
      registry,
      hydrator,
      delivery,
      new PeerHopTracker(),
    )
    const fakeTransport = {
      sendReply: vi.fn(async () => ({ messageId: 'om_quick_1' })),
    } as unknown as LarkBotTransport
    const decision = makeDecision({ trigger: 'listener', listenerName: 'AlertWatch' })
    const triageResult = {
      verdict: { action: 'quick_reply' as const, replyText: '已收到', reason: 'simple ack' },
      provider: 'deepseek',
      model: 'deepseek-v4.1-flash',
      durationMs: 420,
      triageSessionId: 'triage_sess_1',
    }
    ;(
      routing as unknown as {
        recordTriageSilentSkip: (i: unknown, r: unknown, s: unknown) => void
        deliverTriageQuickReply: (i: unknown, r: unknown, s: unknown) => Promise<boolean>
      }
    ).recordTriageSilentSkip(
      { bot, msg: makeMsg(), decision, traceId: 'tr_1' },
      triageResult,
      { senderId: 'ou_user_1', senderType: 'user' },
    )
    await (
      routing as unknown as {
        deliverTriageQuickReply: (i: unknown, r: unknown, s: unknown) => Promise<boolean>
      }
    ).deliverTriageQuickReply(
      {
        bot,
        transport: fakeTransport,
        msg: makeMsg(),
        decision,
        chatScopeKey: 'chat:bot_1:oc_team',
        traceId: 'tr_2',
        startedMs: Date.now() - 200,
      },
      triageResult,
      { senderId: 'ou_user_1', senderType: 'user' },
    )
    expect(recordMetricSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'silent_skip',
        agentPreset: TRIAGE_AGENT_KEY,
        provider: 'deepseek',
        model: 'deepseek-v4.1-flash',
      }),
    )
    expect(recordMetricSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'replied',
        trigger: 'triage',
        agentPreset: TRIAGE_AGENT_KEY,
        provider: 'deepseek',
        model: 'deepseek-v4.1-flash',
      }),
    )
  })
})

describe('PR-1 Item 2: Crash Replay peerItems merge, deferred cleanup & offline orphan CoT closure', () => {
  it('merges [peerItems..., item] chronologically into Replay turn, preserves peer images/originHumanConflict, and defers peer cleanup until slot acquired', async () => {
    const store = makeStore()
    const bot = store.upsertBot({
      id: 'bot_1',
      name: 'Demo Bot',
      larkAppId: 'cli_demo',
      larkAppSecret: 'sec_demo',
      defaultWorkingDir: '/Users/demo/project',
      agentPreset: 'codex',
      enabled: true,
    })
    store.upsertGroup({
      botId: bot.id,
      chatId: 'oc_team',
      chatName: 'Demo Team',
      enabled: true,
    })

    const now = Date.now()
    const msg1 = makeMsg({
      messageId: 'om_peer_1',
      senderOpenId: 'ou_alice',
      text: '@_bot 第一条需求：排查订单超时',
      imageKeys: ['img_peer_1'],
      createTimeMs: now - 30_000,
    })
    const msg2 = makeMsg({
      messageId: 'om_peer_2',
      senderOpenId: 'ou_bob',
      text: '@_bot 第二条补充：附报错截图',
      imageKeys: ['img_peer_2'],
      createTimeMs: now - 20_000,
    })
    const msg3 = makeMsg({
      messageId: 'om_lead_3',
      senderOpenId: 'ou_bob',
      text: '@_bot 第三条：优先看支付链路',
      imageKeys: ['img_lead_3'],
      createTimeMs: now - 10_000,
    })

    const peer1: LarkPendingTurn = {
      id: 'pt_peer_1',
      botId: bot.id,
      chatId: 'oc_team',
      messageId: msg1.messageId,
      routeKey: 'cli_demo:oc_team:om_peer_1',
      replyMode: 'new-topic',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_peer_1',
      cotId: 'cot_peer_1',
      cotMessageId: 'om_cot_peer_1',
      sessionId: 'sess_replay_1',
      targetTurn: 1,
      startedAtMs: now - 30_000,
      status: 'interrupted',
      senderName: 'Alice',
      originHuman: { openId: 'ou_alice', name: 'Alice' },
      peerCollabFinalRound: true,
      inboundMsg: msg1,
    }
    const peer2: LarkPendingTurn = {
      id: 'pt_peer_2',
      botId: bot.id,
      chatId: 'oc_team',
      messageId: msg2.messageId,
      routeKey: 'cli_demo:oc_team:om_peer_1',
      replyMode: 'new-topic',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_peer_2',
      sessionId: 'sess_replay_1',
      targetTurn: 1,
      startedAtMs: now - 20_000,
      status: 'interrupted',
      senderName: 'Bob',
      originHuman: { openId: 'ou_bob', name: 'Bob' },
      inboundMsg: msg2,
    }
    const lead: LarkPendingTurn = {
      id: 'pt_lead_3',
      botId: bot.id,
      chatId: 'oc_team',
      messageId: msg3.messageId,
      routeKey: 'cli_demo:oc_team:om_peer_1',
      replyMode: 'new-topic',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_lead_3',
      sessionId: 'sess_replay_1',
      targetTurn: 1,
      startedAtMs: now - 10_000,
      status: 'interrupted',
      senderName: 'Bob',
      originHuman: { openId: 'ou_bob', name: 'Bob' },
      inboundMsg: msg3,
    }
    store.upsertPendingTurn(peer1)
    store.upsertPendingTurn(peer2)
    store.upsertPendingTurn(lead)

    // Pure helper sanity check
    const mergedPure = mergeReplayPendingBatch({
      item: { ...lead, inboundMsg: msg3 },
      peerItems: [peer2, peer1], // deliberately out of order -> must sort chronologically
      primaryDecision: makeDecision({ userText: '第三条：优先看支付链路' }),
    })
    const idx1 = mergedPure.mergedDecision.userText.indexOf('排查订单超时')
    const idx2 = mergedPure.mergedDecision.userText.indexOf('附报错截图')
    const idx3 = mergedPure.mergedDecision.userText.indexOf('优先看支付链路')
    expect(idx1).toBeGreaterThan(-1)
    expect(idx2).toBeGreaterThan(idx1)
    expect(idx3).toBeGreaterThan(idx2)
    expect(mergedPure.extraImageTargets).toEqual([
      { messageId: 'om_peer_1', imageKey: 'img_peer_1' },
      { messageId: 'om_peer_2', imageKey: 'img_peer_2' },
    ])
    expect(mergedPure.peerCollabFinalRound).toBe(true)

    // End-to-end TurnRecoveryCoordinator replay test
    const removedReactions: Array<{ messageId: string; reactionId: string }> = []
    const completedCots: Array<{ cotId: string; messageId: string; reason: string }> = []
    const fakeTransport = {
      removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
        removedReactions.push({ messageId, reactionId })
      }),
      appendCotEvents: vi.fn(async () => ({ alreadyTerminal: false })),
      completeCotMessage: vi.fn(async (cotId: string, messageId: string, reason: string) => {
        completedCots.push({ cotId, messageId, reason })
      }),
    } as unknown as LarkBotTransport

    const shutdownAc = new AbortController()
    const host = {
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
      store,
      connections: {
        getTransport: vi.fn(() => fakeTransport),
      },
      sessions: {
        reclaimLiveAgent: vi.fn(() => undefined),
        readPersistedEvents: vi.fn(async () => []),
      },
      shutdownSignal: shutdownAc.signal,
      isDisposed: () => false,
    } as unknown as InboundPipelineHost

    const registry = new TurnStateRegistry(host)
    const hydrator = new InboundPayloadHydrator(host)
    const delivery = new TurnReplyDelivery(host, registry, hydrator)
    const routing = new TurnRoutingCoordinator(
      host,
      registry,
      hydrator,
      delivery,
      new PeerHopTracker(),
    )

    let capturedMsg: InboundLarkMessage | undefined
    let capturedDecision: AgentDecision | undefined
    let capturedRecovery: RecoveryRunContext | undefined
    let releaseReplay!: () => void
    const replayGate = new Promise<void>((resolve) => {
      releaseReplay = resolve
    })

    const coordinator = new TurnRecoveryCoordinator(
      host,
      registry,
      hydrator,
      delivery,
      routing,
      async (_bot, _transport, msg, decision, _group, _traceId, recovery) => {
        capturedMsg = msg
        capturedDecision = decision
        capturedRecovery = recovery
        await replayGate
      },
    )

    const count = await coordinator.recoverStalePendingTurns(bot.id, now)
    expect(count).toBe(3)
    expect(capturedMsg?.text).toContain('排查订单超时')
    expect(capturedMsg?.text).toContain('附报错截图')
    expect(capturedMsg?.text).toContain('优先看支付链路')
    expect(capturedDecision?.userText).toContain('排查订单超时')
    expect(capturedRecovery?.extraImageTargets).toEqual([
      { messageId: 'om_peer_1', imageKey: 'img_peer_1' },
      { messageId: 'om_peer_2', imageKey: 'img_peer_2' },
    ])
    expect(capturedRecovery?.peerCollabFinalRound).toBe(true)
    expect(capturedRecovery?.originHumanConflict).toBe(true)
    expect(capturedRecovery?.mergedInput).toBe(true)
    // A second interruption can happen after the recovering write but before replay takes the slot.
    const recovering = store.listPendingTurns().find(turn => turn.id === lead.id)
    expect(recovering?.status).toBe('recovering')
    expect(recovering?.inboundMsg?.mergedInput).toBe(true)
    expect(recovering?.inboundMsg?.appsDelivery).toBeUndefined()

    // Verify assembleBatchExecutionEnvelope enforces originHumanAmbiguous when originHumanConflict is true
    const envelope = assembleBatchExecutionEnvelope({
      bot,
      batchItems: [
        {
          msg: capturedMsg!,
          decision: capturedDecision!,
          activeTurn: {
            id: lead.id,
            allowSilentEmptyReply: false,
            trigger: 'mention',
            silencedByControl: false,
            intermediateSentCount: 0,
          },
        },
      ],
      latestItem: {
        msg: capturedMsg!,
        decision: capturedDecision!,
        activeTurn: {
          id: lead.id,
          allowSilentEmptyReply: false,
          trigger: 'mention',
          silencedByControl: false,
          intermediateSentCount: 0,
        },
      },
      effectiveDecision: capturedDecision!,
      forceOriginHumanConflict: capturedRecovery?.originHumanConflict,
      extraSourceMsgs: capturedRecovery?.batchSourceMsgs,
    })
    expect(envelope.executingTurnCtx.originHumanAmbiguous).toBe(true)
    expect(envelope.executingTurnCtx.batchSenderOpenIds).toEqual(
      expect.arrayContaining(['ou_alice', 'ou_bob']),
    )

    // BEFORE onTurnSlotAcquired fires, peerItems MUST still remain in pending_turns!
    expect(store.listPendingTurns().map((t) => t.id)).toEqual(
      expect.arrayContaining(['pt_peer_1', 'pt_peer_2', 'pt_lead_3']),
    )
    expect(removedReactions).toHaveLength(0)

    // Once replay acquires turn slot, peerItems are cleaned up from DB, reactions removed, and orphan CoTs closed
    capturedRecovery?.onTurnSlotAcquired?.()
    await vi.waitFor(() => expect(removedReactions).toHaveLength(2))
    expect(store.listPendingTurns().map((t) => t.id)).toEqual(['pt_lead_3'])
    expect(removedReactions).toEqual([
      { messageId: 'om_peer_1', reactionId: 'react_peer_1' },
      { messageId: 'om_peer_2', reactionId: 'react_peer_2' },
    ])
    expect(completedCots).toEqual([
      { cotId: 'cot_peer_1', messageId: 'om_cot_peer_1', reason: 'done' },
    ])

    releaseReplay()
    await coordinator.waitForRecoveries()
  })

  it('closes orphan CoT bubbles and removes reactions in handleOfflinePendingGroup when bot is disabled or turn expired >24h', async () => {
    const store = makeStore()
    const bot = store.upsertBot({
      id: 'bot_disabled',
      name: 'Disabled Bot',
      larkAppId: 'cli_disabled',
      larkAppSecret: 'sec_disabled',
      defaultWorkingDir: '/Users/demo/project',
      enabled: false,
    })

    const now = Date.now()
    store.upsertPendingTurn({
      id: 'pt_offline_cot',
      botId: bot.id,
      chatId: 'oc_team',
      messageId: 'om_offline_1',
      routeKey: 'cli_disabled:oc_team:om_offline_1',
      replyMode: 'reply',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      reactionId: 'react_offline_1',
      cotId: 'cot_offline_1',
      cotMessageId: 'om_cot_offline_1',
      startedAtMs: now - 25 * 60 * 60_000,
      status: 'interrupted',
    })

    const removedReactions: Array<{ messageId: string; reactionId: string }> = []
    const completedCots: Array<{ cotId: string; messageId: string; reason: string }> = []
    const restTransport = {
      removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
        removedReactions.push({ messageId, reactionId })
      }),
      appendCotEvents: vi.fn(async () => ({ alreadyTerminal: false })),
      completeCotMessage: vi.fn(async (cotId: string, messageId: string, reason: string) => {
        completedCots.push({ cotId, messageId, reason })
      }),
    } as unknown as LarkBotTransport

    const host = {
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } },
      store,
      connections: {
        // Offline/disabled bot has no active WS transport, only REST fallback via transportFor
        getTransport: vi.fn(() => undefined),
        transportFor: vi.fn(() => restTransport),
      },
      sessions: {
        reclaimLiveAgent: vi.fn(() => undefined),
      },
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
    } as unknown as InboundPipelineHost

    const registry = new TurnStateRegistry(host)
    const hydrator = new InboundPayloadHydrator(host)
    const delivery = new TurnReplyDelivery(host, registry, hydrator)
    const routing = new TurnRoutingCoordinator(
      host,
      registry,
      hydrator,
      delivery,
      new PeerHopTracker(),
    )
    const coordinator = new TurnRecoveryCoordinator(
      host,
      registry,
      hydrator,
      delivery,
      routing,
      vi.fn(async () => {}),
    )

    const count = await coordinator.recoverStalePendingTurns(bot.id, now)
    expect(count).toBe(1)
    expect(store.listPendingTurns()).toHaveLength(0)
    expect(removedReactions).toEqual([
      { messageId: 'om_offline_1', reactionId: 'react_offline_1' },
    ])
    expect(completedCots).toEqual([
      { cotId: 'cot_offline_1', messageId: 'om_cot_offline_1', reason: 'error' },
    ])
  })
})

describe('PR-1 Item 3: TurnReplyDelivery automatic plain post fallback for oversized/invalid cards', () => {
  it('falls back to chunked plain post with structured warning on card 230025/schema failure and rethrows non-card errors', async () => {
    const store = makeStore()
    const bot = makeBot({ replyFooterEnabled: true, replyFooterModel: false })
    const warnSpy = vi.fn()
    const host = {
      ctx: { logger: { info: vi.fn(), warn: warnSpy, error: vi.fn() } },
      store,
      runtimes: { list: async () => [] },
      sessionWebUrl: (sid: string) => `http://127.0.0.1:3880/s/${sid}`,
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
    } as unknown as InboundPipelineHost

    const registry = new TurnStateRegistry(host)
    const hydrator = new InboundPayloadHydrator(host)
    const delivery = new TurnReplyDelivery(host, registry, hydrator)

    const calls: Array<Record<string, unknown>> = []
    let chunkSeq = 0
    const sendReply = vi.fn(async (opts: Record<string, unknown>) => {
      calls.push(opts)
      if (opts.card) {
        throw Object.assign(new Error('The length of the message content exceeds the limit'), {
          code: 230025,
        })
      }
      chunkSeq += 1
      return {
        messageId: `om_post_${chunkSeq}`,
        rootId: 'om_root_fallback',
        threadId: 'omt_fallback',
      }
    })
    const transport = { sendReply } as unknown as LarkBotTransport

    // Build an oversized markdown reply (~18KB UTF-8) to force multi-chunk plain post fallback
    const longReply = Array.from({ length: 40 }, (_, i) =>
      `第 ${i + 1} 节详细分析报告：${'这是一段足够长的中文内容用于触发卡片体积超限后的纯文本分片降级逻辑。'.repeat(6)}`,
    ).join('\n\n')

    const res = await delivery.deliverReply(
      bot,
      transport,
      makeMsg(),
      makeDecision({ useCard: true, replyMode: 'new-topic' }),
      'sess_fallback_1',
      longReply,
    )

    // 1 initial card attempt + >= 2 plain post chunks
    expect(calls.length).toBeGreaterThanOrEqual(3)
    expect(calls[0]?.card).toBeDefined()
    for (let i = 1; i < calls.length; i += 1) {
      expect(calls[i]?.card).toBeUndefined()
      expect(calls[i]?.post).toBeDefined()
    }
    // Subsequent chunks stay anchored to the new topic root
    expect(calls[2]?.replyToMessageId).toBe('om_root_fallback')
    expect(res.sent?.messageId).toBe('om_post_1')
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('falling back to plain post'))

    // Non-card error (recalled 230006) MUST NOT fall back to post
    const recalledSend = vi.fn(async () => {
      throw Object.assign(new Error('message recalled'), { code: 230006 })
    })
    await expect(
      delivery.deliverReply(
        bot,
        { sendReply: recalledSend } as unknown as LarkBotTransport,
        makeMsg(),
        makeDecision({ useCard: true }),
        'sess_fallback_2',
        'short reply',
      ),
    ).rejects.toMatchObject({ code: 230006 })
    expect(recalledSend).toHaveBeenCalledTimes(1)
  })
})

describe('PR-1 Item 5: Hot-reload reattach concurrency lease & >15s queued wait emoji feedback', () => {
  it('accounts reattached live turns via adoptActiveLease without blocking and releases upon completion', async () => {
    const limiter = new RuntimeConcurrencyLimiter(1)
    const adopted = limiter.adoptActiveLease('codex')
    expect(adopted).toBeDefined()
    expect(limiter.getStats()).toMatchObject({ active: 1, queued: 0 })

    // Adopting a second already-running turn never deadlocks even when limit is 1
    const adopted2 = limiter.adoptActiveLease('codex')
    expect(limiter.getStats()).toMatchObject({ active: 2, queued: 0 })

    // A newly arriving turn waits until active drops below limit (1)
    let acquired = false
    const pendingAcquire = limiter
      .acquire({ runtimeKey: 'codex', priority: 'interactive' })
      .then((lease) => {
        acquired = true
        return lease
      })
    await Promise.resolve()
    expect(acquired).toBe(false)
    expect(limiter.getStats()).toMatchObject({ active: 2, queued: 1 })

    adopted?.release()
    await Promise.resolve()
    expect(acquired).toBe(false)
    expect(limiter.getStats()).toMatchObject({ active: 1, queued: 1 })

    adopted2?.release()
    const nextLease = await pendingAcquire
    expect(acquired).toBe(true)
    expect(nextLease).toBeDefined()
    nextLease?.release()
    expect(limiter.getStats()).toMatchObject({ active: 0, queued: 0 })
  })

  it('runLiveTurnReattach resolves exposed preset concurrency key via host.runtimes.resolveConcurrencyKey, blocks new turns on that bucket, and releases on settlement', async () => {
    const store = makeStore()
    const bot = store.upsertBot({
      id: 'bot_reattach',
      name: 'Reattach Bot',
      larkAppId: 'cli_reattach',
      larkAppSecret: 'sec_reattach',
      defaultWorkingDir: '/Users/demo/project',
      agentPreset: 'codex-work',
      enabled: true,
    })
    const limiter = new RuntimeConcurrencyLimiter(1)

    let releaseTurnEnd!: () => void
    const sessionEventListeners = new Set<(session: Session, ev: SessionEvent) => void>()
    const fakeSession = {
      id: 'sess_live_reattach',
      snapshotEvents: () => [
        {
          seq: 1,
          time: Date.now() - 5000,
          type: 'turn/start',
          data: { turn: 1 },
        } as unknown as SessionEvent,
        {
          seq: 2,
          time: Date.now() - 4900,
          type: 'user/message',
          data: { turn: 1, message: { id: 'um_1', role: 'user', content: [] } },
        } as unknown as SessionEvent,
      ],
    } as unknown as Session
    const fakeAgent = {
      status: 'running',
      session: fakeSession,
      cancel: vi.fn(),
    }

    const resolveConcurrencyKey = vi.fn((preset?: string, profileId?: string) => {
      if (preset === 'codex-work') return 'codex::work'
      return profileId ? `${preset ?? 'default'}::${profileId}` : (preset ?? 'default')
    })

    const host = {
      ctx: {
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        on: vi.fn((eventName: string, fn: (session: Session, ev: SessionEvent) => void) => {
          if (eventName === 'session/event') sessionEventListeners.add(fn)
          return () => sessionEventListeners.delete(fn)
        }),
      },
      store,
      runtimes: { list: async () => [], resolveConcurrencyKey },
      runtimeLimiter: limiter,
      sessions: {
        acquireTurnSlot: vi.fn(async () => () => {}),
        markTurnRegistered: vi.fn(),
        markTurnFinished: vi.fn(() => false),
      },
      sessionWebUrl: (sid: string) => `http://127.0.0.1:3880/s/${sid}`,
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
      onActivityChange: vi.fn(),
    } as unknown as InboundPipelineHost

    const registry = new TurnStateRegistry(host)
    const hydrator = new InboundPayloadHydrator(host)
    const delivery = new TurnReplyDelivery(host, registry, hydrator)
    const fakeTransport = {
      sendReply: vi.fn(async () => ({ messageId: 'om_reattached_reply' })),
      removeReaction: vi.fn(async () => {}),
    } as unknown as LarkBotTransport

    const leadMsg = makeMsg({ botId: bot.id, larkAppId: bot.larkAppId })
    const lead: LarkPendingTurn = {
      id: 'pt_reattach_1',
      botId: bot.id,
      chatId: 'oc_team',
      messageId: leadMsg.messageId,
      routeKey: 'cli_reattach:oc_team:om_msg_1',
      replyMode: 'reply',
      trigger: 'mention',
      allowSilentEmptyReply: false,
      sessionId: 'sess_live_reattach',
      targetTurn: 1,
      userMessageId: 'um_1',
      startedAtMs: Date.now() - 5000,
      status: 'interrupted',
      interruptKind: 'hot_reload',
      inboundMsg: leadMsg,
    }
    store.upsertPendingTurn(lead)

    let activeDuringReattach = 0
    const reattachPromise = runLiveTurnReattach(
      {
        host,
        registry,
        hydrator,
        delivery,
        onReattachNotFoundReplay: () => false,
      },
      {
        bot,
        transport: fakeTransport,
        liveAgent: fakeAgent as never,
        sessionId: 'sess_live_reattach',
        lead,
        members: [lead],
        decision: makeDecision({
          routeKey: 'cli_reattach:oc_team:om_msg_1',
          agentPreset: 'codex-work',
          useCard: false,
        }),
        groupConfig: undefined as unknown as LarkGroupConfig | undefined,
        skipFirstIntermediates: 0,
        nowMs: Date.now(),
        onSlotAcquired: () => {
          activeDuringReattach = limiter.getStats().active
          releaseTurnEnd = () => {
            for (const fn of [...sessionEventListeners]) {
              fn(fakeSession, {
                seq: 3,
                time: Date.now(),
                type: 'assistant/message',
                data: {
                  turn: 1,
                  message: { content: [{ type: 'text', text: '热更续接完成' }] },
                },
              } as unknown as SessionEvent)
              fn(fakeSession, {
                seq: 4,
                time: Date.now(),
                type: 'turn/end',
                data: { turn: 1, reason: { kind: 'completed' } },
              } as unknown as SessionEvent)
            }
          }
        },
      },
    )

    await vi.waitFor(() => expect(activeDuringReattach).toBe(1))
    expect(resolveConcurrencyKey).toHaveBeenCalledWith('codex-work', undefined)
    expect(limiter.getStats().byRuntime['codex::work']?.active).toBe(1)
    expect(limiter.getStats().byRuntime['codex-work']).toBeUndefined()

    // New turn targeting the canonical `codex::work` bucket MUST block until reattach finishes
    let queuedAcquired = false
    const queuedPromise = limiter
      .acquire({ runtimeKey: 'codex::work', priority: 'interactive' })
      .then((lease) => {
        queuedAcquired = true
        return lease
      })
    await Promise.resolve()
    expect(queuedAcquired).toBe(false)
    expect(limiter.getStats().byRuntime['codex::work']).toEqual({ active: 1, queued: 1 })

    releaseTurnEnd()
    await reattachPromise

    const nextLease = await queuedPromise
    expect(queuedAcquired).toBe(true)
    expect(nextLease?.runtimeKey).toBe('codex::work')
    nextLease?.release()
    expect(limiter.getStats().active).toBe(0)
  })

  it('attaches STEER_QUEUED_REACTION_EMOJI after 15s wait and removes it on slot acquisition or cancellation without leaking orphans', async () => {
    vi.useFakeTimers()

    const added: Array<{ messageId: string; emoji: string }> = []
    const removed: Array<{ messageId: string; reactionId: string }> = []
    let seq = 0
    const transport = {
      addReaction: vi.fn(async (messageId: string, emoji: string) => {
        added.push({ messageId, emoji })
        seq += 1
        return `react_q_${seq}`
      }),
      removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
        removed.push({ messageId, reactionId })
      }),
    }

    // 1. Fast slot acquisition (<15s) -> zero reaction API calls
    const fastHandle = startQueuedTurnWaitFeedback({
      transport,
      msg: { messageId: 'om_fast_1' },
      decision: { trigger: 'mention' },
      activeTurn: { settled: false, reactionRemoved: false },
      isDisposed: () => false,
    })
    await vi.advanceTimersByTimeAsync(QUEUED_WAIT_FEEDBACK_DELAY_MS - 1_000)
    await fastHandle.stop()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(added).toHaveLength(0)
    expect(removed).toHaveLength(0)

    const staleHandle = startQueuedTurnWaitFeedback({
      transport,
      msg: { messageId: 'om_stale' },
      decision: { trigger: 'mention' },
      activeTurn: {
        settled: false, reactionRemoved: false,
        topicExecution: {
          topic: { chatId: 'oc_demo', topicAnchor: 'om_root' },
          outcome: 'stopped', isLive: () => false, finish: () => Promise.resolve(),
        },
      },
      isDisposed: () => false,
    })
    await vi.advanceTimersByTimeAsync(QUEUED_WAIT_FEEDBACK_DELAY_MS)
    await staleHandle.stop()
    expect(added).toHaveLength(0)

    // 2. Waiting >15s on interactive mention -> adds OneSecond emoji, then removes upon stop()
    const slowHandle = startQueuedTurnWaitFeedback({
      transport,
      msg: { messageId: 'om_slow_1' },
      decision: { trigger: 'p2p' },
      activeTurn: { settled: false, reactionRemoved: false },
      isDisposed: () => false,
    })
    await vi.advanceTimersByTimeAsync(QUEUED_WAIT_FEEDBACK_DELAY_MS)
    expect(added).toEqual([{ messageId: 'om_slow_1', emoji: STEER_QUEUED_REACTION_EMOJI }])
    expect(removed).toHaveLength(0)

    await slowHandle.stop()
    expect(removed).toEqual([{ messageId: 'om_slow_1', reactionId: 'react_q_1' }])

    // 3. In-flight addReaction racing with stop() -> cleans up immediately once addReaction resolves
    let resolveInFlightAdd!: (id: string) => void
    const slowAddTransport = {
      addReaction: vi.fn(
        () =>
          new Promise<string>((resolve) => {
            resolveInFlightAdd = resolve
          }),
      ),
      removeReaction: vi.fn(async (messageId: string, reactionId: string) => {
        removed.push({ messageId, reactionId })
      }),
    }
    const raceHandle = startQueuedTurnWaitFeedback({
      transport: slowAddTransport,
      msg: { messageId: 'om_race_1' },
      decision: { trigger: 'active-thread' },
      activeTurn: { settled: false, reactionRemoved: false },
      isDisposed: () => false,
    })
    await vi.advanceTimersByTimeAsync(QUEUED_WAIT_FEEDBACK_DELAY_MS)
    expect(slowAddTransport.addReaction).toHaveBeenCalledTimes(1)
    const stopPromise = raceHandle.stop()
    resolveInFlightAdd('react_race_orphan')
    await stopPromise
    expect(removed).toContainEqual({ messageId: 'om_race_1', reactionId: 'react_race_orphan' })

    // 4. Skips non-interactive listener trigger, localBusSynthetic, and already-applied /steer queued reaction
    const skipped1 = startQueuedTurnWaitFeedback({
      transport,
      msg: { messageId: 'om_listener_1' },
      decision: { trigger: 'listener' },
      activeTurn: { settled: false, reactionRemoved: false },
      isDisposed: () => false,
    })
    const skipped2 = startQueuedTurnWaitFeedback({
      transport,
      msg: { messageId: 'om_synth_1', localBusSynthetic: true },
      decision: { trigger: 'mention' },
      activeTurn: { settled: false, reactionRemoved: false },
      isDisposed: () => false,
    })
    const skipped3 = startQueuedTurnWaitFeedback({
      transport,
      msg: { messageId: 'om_steer_1' },
      decision: { trigger: 'mention' },
      activeTurn: { settled: false, reactionRemoved: false, queuedReactionApplied: true },
      isDisposed: () => false,
    })
    await vi.advanceTimersByTimeAsync(QUEUED_WAIT_FEEDBACK_DELAY_MS + 5_000)
    expect(added).toHaveLength(1)
    await Promise.all([skipped1.stop(), skipped2.stop(), skipped3.stop()])
  })
})
