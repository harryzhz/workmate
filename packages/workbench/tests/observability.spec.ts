import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { appendPluginRecord, Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { InboundLarkMessage, LarkBotTransport, LarkChatMember } from '@workmate/channel-lark'
import { BotConnectionPool } from '../src/bot-connection-pool.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { InboundPipeline } from '../src/inbound-pipeline.js'
import { ObservabilityService } from '../src/observability-service.js'
import { ScheduleNotifier } from '../src/schedule-notifier.js'
import { P2P_CHAT_FILTER_VALUE } from '../src/storage/observability-repo.js'
import { LarkBridgeStore } from '../src/store.js'
import { LARK_ORIGIN_RECORD_TYPE } from '../src/types.js'

const tempDirs: string[] = []

function makeTempDir(prefix = 'lark-obs-test-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('ObservabilityRepo, ObservabilityService & HTTP endpoints', () => {
  it('records idempotent token usage, aggregates across windows/bot/chat/p2p, and calculates percentiles & deltas', async () => {
    const baseDir = makeTempDir()
    const dataDir = join(baseDir, 'lark-bridge')
    mkdirSync(dataDir, { recursive: true })
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.UTC(2026, 10, 25, 14, 30, 0)

    store.upsertBot({
      id: 'bot-alpha',
      name: 'Alpha Bot',
      larkAppId: 'cli_alpha',
      larkAppSecret: 'sec_alpha',
      defaultWorkingDir: '/Users/demo/alpha',
      agentPreset: 'codex',
      model: 'gpt-5.4',
    })
    store.upsertBot({
      id: 'bot-beta',
      name: 'Beta Bot',
      larkAppId: 'cli_beta',
      larkAppSecret: 'sec_beta',
      defaultWorkingDir: '/Users/demo/beta',
      agentPreset: 'claude',
      model: 'claude-sonnet',
    })
    store.upsertGroup({
      botId: 'bot-alpha',
      chatId: 'oc_group_a',
      chatName: 'Engineering Room',
      enabled: true,
    })

    // Idempotent insert test (same id must only count once)
    const stepEvent = {
      id: 'step:sess-1:10',
      timestampMs: nowMs - 2 * 3_600_000,
      recordKind: 'llm_step' as const,
      botId: 'bot-alpha',
      chatId: 'oc_group_a',
      chatType: 'group' as const,
      sessionId: 'sess-1',
      trigger: 'mention',
      agentPreset: 'codex',
      provider: 'openai',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 1000,
      cacheReadTokens: 3000,
      cacheWriteTokens: 0,
      outputTokens: 500,
      reasoningTokens: 120,
      toolCalls: 2,
    }
    expect(store.recordUsageEvent(stepEvent)).toBe(true)
    expect(store.recordUsageEvent(stepEvent)).toBe(false)

    // Previous window step for delta calculation (8 days ago for 7d window)
    store.recordUsageEvent({
      ...stepEvent,
      id: 'step:sess-prev:1',
      timestampMs: nowMs - 8 * 24 * 3_600_000,
      sessionId: 'sess-prev',
      inputTokens: 1000,
      cacheReadTokens: 1000,
      outputTokens: 250,
    })

    // Group turn replies with latencies
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'oc_group_a',
      chatType: 'group',
      sessionId: 'sess-1',
      trigger: 'mention',
      kind: 'inbound',
      now: nowMs - 2 * 3_600_000,
    })
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'oc_group_a',
      chatType: 'group',
      sessionId: 'sess-1',
      trigger: 'mention',
      kind: 'replied',
      latencyMs: 1200,
      now: nowMs - 2 * 3_600_000,
    })
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'oc_group_a',
      chatType: 'group',
      sessionId: 'sess-1',
      trigger: 'mention',
      kind: 'replied',
      latencyMs: 15000,
      now: nowMs - 3_600_000,
    })
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'oc_group_a',
      chatType: 'group',
      sessionId: 'sess-1',
      trigger: 'mention',
      kind: 'error',
      errorCode: 'timeout',
      now: nowMs - 1_800_000,
    })

    // P2P traffic on bot-beta
    store.recordUsageEvent({
      id: 'step:sess-p2p:3',
      timestampMs: nowMs - 3_600_000,
      recordKind: 'llm_step',
      botId: 'bot-beta',
      chatId: 'oc_p2p_1',
      chatType: 'p2p',
      sessionId: 'sess-p2p',
      trigger: 'p2p',
      agentPreset: 'claude',
      provider: 'anthropic',
      model: 'claude-sonnet',
      outcome: 'completed',
      inputTokens: 400,
      cacheReadTokens: 600,
      outputTokens: 200,
    })

    // Seed canonical sibling DSH directories to verify storage breakdown
    mkdirSync(join(baseDir, 'sessions', 'ws-demo'), { recursive: true })
    writeFileSync(join(baseDir, 'sessions', 'ws-demo', 'log.bin'), Buffer.alloc(4096))
    mkdirSync(join(baseDir, 'attachments'), { recursive: true })
    writeFileSync(join(baseDir, 'attachments', 'img.bin'), Buffer.alloc(2048))

    const fakeCtx = { get: () => undefined } as unknown as Context
    const svc = new ObservabilityService({
      ctx: fakeCtx,
      dataDir,
      store,
      startedAtMs: nowMs - 3_600_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [
        {
          botId: 'bot-alpha',
          name: 'Alpha Bot',
          larkAppId: 'cli_alpha',
          enabled: true,
          connected: true,
          activeBindings: 1,
        },
        {
          botId: 'bot-beta',
          name: 'Beta Bot',
          larkAppId: 'cli_beta',
          enabled: true,
          connected: false,
          activeBindings: 0,
        },
      ],
      getTransportDiagnostics: (id) =>
        id === 'bot-alpha'
          ? { ackP50Ms: 42, ackP95Ms: 118, ackSamples: 12, sdkErrors: [] }
          : undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        drained: true,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 0,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: nowMs - 3_600_000,
      }),
      getConcurrencyStats: () => ({ activeActors: 1, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 2,
    })

    const allPayload = await svc.getPayload({ window: '7d', nowMs })
    expect(allPayload.series).toHaveLength(28)
    // Total tokens = 4500 (alpha) + 1200 (beta) = 5700; prev = 2250 -> +153.3%
    expect(allPayload.product.tokens.total).toBe(5700)
    expect(allPayload.product.tokens.cacheRead).toBe(3600)
    expect(allPayload.product.tokens.cacheHitRate).toBe(72)
    expect(allPayload.product.tokens.deltaPct).toBe(153.3)
    expect(allPayload.product.models).toHaveLength(2)
    expect(allPayload.product.models[0]?.agents).toEqual(['codex'])
    expect(allPayload.product.agents).toHaveLength(2)
    expect(allPayload.product.agents[0]?.agentKey).toBe('codex')
    expect(allPayload.product.agents[0]?.totalTokens).toBe(4500)
    expect(allPayload.product.agents[0]?.models[0]?.model).toBe('gpt-5.4')
    expect(allPayload.product.agents[1]?.agentKey).toBe('claude')
    expect(allPayload.product.chatRanking[0]?.cacheReadTokens).toBe(3000)
    expect(allPayload.product.chatRanking[0]?.topModels?.[0]?.model).toBe('gpt-5.4')
    expect(allPayload.product.botRanking[0]?.inputTokens).toBe(1000)
    expect(allPayload.product.botRanking[0]?.topModels?.[0]?.model).toBe('gpt-5.4')
    expect(allPayload.technical.latency.samples).toBe(2)
    expect(allPayload.technical.latency.p50Ms).toBe(1200)
    expect(allPayload.technical.latency.p95Ms).toBe(15000)
    expect(allPayload.technical.sla.totalErrors).toBe(1)
    expect(allPayload.technical.sla.successRate).toBe(66.7)
    expect(allPayload.technical.connections.onlineBots).toBe(1)
    expect(allPayload.technical.connections.avgAckP50Ms).toBe(42)
    expect(allPayload.technical.storage.dshBytes).toBeGreaterThanOrEqual(6144)
    expect(
      allPayload.technical.storage.categories.every((c) => !c.pathLabel.includes(baseDir)),
    ).toBe(true)

    // Filter by bot-alpha only
    const alphaOnly = await svc.getPayload({ window: '24h', botId: 'bot-alpha', nowMs })
    expect(alphaOnly.series).toHaveLength(24)
    expect(alphaOnly.product.tokens.total).toBe(4500)
    expect(alphaOnly.product.models).toHaveLength(1)

    // Filter by P2P only
    const p2pOnly = await svc.getPayload({
      window: '7d',
      chatId: P2P_CHAT_FILTER_VALUE,
      nowMs,
    })
    expect(p2pOnly.product.tokens.total).toBe(1200)
    expect(p2pOnly.product.models[0]?.model).toBe('claude-sonnet')

    store.close()
  })

  it('captures live session/event tokens and backfills historical persisted sessions without double-counting', async () => {
    const dataDir = makeTempDir('lark-obs-live-')
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.now()

    store.upsertBot({
      id: 'bot-live',
      name: 'Live Bot',
      larkAppId: 'cli_live',
      larkAppSecret: 'sec_live',
      defaultWorkingDir: '/Users/demo/live',
      agentPreset: 'codex',
      model: 'gpt-5.4',
    })
    store.upsertBinding({
      routeKey: 'bot-live:oc_room:main',
      sessionId: 'sess-live-1',
      botId: 'bot-live',
      larkAppId: 'cli_live',
      chatType: 'group',
      chatId: 'oc_room',
      chatName: 'Live Room',
      workspaceName: 'live',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      workingDir: '/Users/demo/live',
      trigger: 'mention',
      createdAtMs: nowMs - 60_000,
      lastActivityMs: nowMs - 10_000,
    })
    store.upsertManagedSession({
      sessionId: 'sess-hist-1',
      botId: 'bot-live',
      chatId: 'oc_room',
      trigger: 'mention',
      createdAtMs: nowMs - 3_600_000,
      lastActivityMs: nowMs - 3_500_000,
    })

    let sessionEventListener: ((session: Session, event: SessionEvent) => void) | undefined
    const persistedEvents: Record<string, SessionEvent[]> = {
      'sess-hist-1': [
        {
          type: 'request/header',
          seq: 1 as never,
          time: nowMs - 3_550_000,
          data: { header: { config: { provider: 'deepseek', model: 'deepseek-reasoner' } } },
        } as unknown as SessionEvent,
        {
          type: 'assistant/message',
          seq: 2 as never,
          time: nowMs - 3_540_000,
          data: {
            turn: 1,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', input: {} }] },
            stream: [],
            usage: {
              inputTokens: 800,
              outputTokens: 300,
              cacheReadTokens: 2200,
              reasoningTokens: 150,
            },
          },
        } as unknown as SessionEvent,
        {
          type: 'tool/result',
          seq: 3 as never,
          time: nowMs - 3_530_000,
          data: { isError: true, name: 'bash' },
        } as unknown as SessionEvent,
      ],
      'sess-live-1': [
        {
          type: 'assistant/message',
          seq: 5 as never,
          time: nowMs - 5_000,
          data: {
            turn: 1,
            step: 1,
            message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
            stream: [],
            usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 1000 },
          },
        } as unknown as SessionEvent,
      ],
    }

    const fakePersistence = {
      open: async (id: string) => ({
        read: async (offset = 0, len = 300) => ({
          events: (persistedEvents[id] ?? []).slice(offset, offset + len),
        }),
        close: async () => {},
      }),
    }

    const fakeCtx = {
      on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (name === 'session/event') sessionEventListener = fn
        return () => {
          sessionEventListener = undefined
        }
      },
      get: (name: string) => (name === 'sessionPersistence' ? fakePersistence : undefined),
    } as unknown as Context

    const svc = new ObservabilityService({
      ctx: fakeCtx,
      dataDir,
      store,
      startedAtMs: nowMs - 60_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        drained: true,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 0,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: nowMs - 60_000,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 0,
    })

    const dispose = svc.install()

    // Live events on sess-live-1
    const liveSession = { id: 'sess-live-1' } as unknown as Session
    sessionEventListener?.(liveSession, {
      type: 'request/header',
      seq: 4 as never,
      time: nowMs - 6_000,
      data: { header: { config: { provider: 'openai', model: 'gpt-5.4' } } },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, persistedEvents['sess-live-1']![0]!)

    // Triage recorded directly with usage
    svc.recordTriageEvaluation({
      botId: 'bot-live',
      chatId: 'oc_room',
      triageSessionId: 'triage-1',
      action: 'quick_reply',
      provider: 'deepseek',
      model: 'deepseek-chat',
      durationMs: 420,
      usage: { inputTokens: 200, outputTokens: 50, cacheReadTokens: 100 },
      timestampMs: nowMs - 4_000,
    })

    // Run backfill twice: must pick up sess-hist-1 once and NOT double-count sess-live-1
    await svc.triggerBackfill()
    await svc.triggerBackfill()

    const payload = await svc.getPayload({ window: '24h', nowMs })
    // hist (3300) + live (1600) + triage (350) = 5250
    expect(payload.product.tokens.total).toBe(5250)
    expect(payload.product.traffic.toolCalls).toBe(1)
    expect(payload.product.traffic.toolErrors).toBe(1)
    expect(payload.product.triage.total).toBe(1)
    expect(payload.product.triage.quickReply).toBe(1)
    expect(payload.product.triage.deflectRate).toBe(100)
    expect(payload.backfill.completed).toBe(true)

    // Verify HTTP API routing, API timing capture, DB perf telemetry, and fail-closed checkpoint auth
    const fakeManager = {
      store,
      getObservability: (opts: Record<string, unknown>) => svc.getPayload(opts),
      recordApiTiming: (route: string, ms: number) => svc.recordApiTiming(route, ms),
    }

    // Default window is 24h when omitted
    const defaultWindowRes = await dispatchLarkApiRequest(fakeCtx, fakeManager as never, {
      method: 'GET',
      path: '/api/workmate/observability',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(defaultWindowRes.status).toBe(200)
    expect((defaultWindowRes.payload as { window: string }).window).toBe('24h')

    const obsRes = await dispatchLarkApiRequest(fakeCtx, fakeManager as never, {
      method: 'GET',
      path: '/api/workmate/observability?window=24h',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(obsRes.status).toBe(200)
    const obsPayload = obsRes.payload as {
      product: { tokens: { total: number } }
      technical: {
        database: {
          totalQueries: number
          sampleCount: number
          p50Ms: number
          p95Ms: number
          slowQueries: Array<{ fingerprint: string; count: number }>
          apiRoutes: Array<{ route: string; count: number }>
        }
      }
    }
    expect(obsPayload.product.tokens.total).toBe(5250)
    expect(obsPayload.technical.database.totalQueries).toBeGreaterThan(0)
    expect(obsPayload.technical.database.sampleCount).toBeGreaterThan(0)
    expect(obsPayload.technical.database.slowQueries.length).toBeGreaterThan(0)
    expect(
      obsPayload.technical.database.apiRoutes.some((r) => r.route === 'GET /observability'),
    ).toBe(true)

    // Verify O(1) session ownership lookups & cached integrity check
    expect(store.hasDreamSession('sess-live-1')).toBe(false)
    expect(store.getBindingBySessionId('sess-live-1')?.botId).toBe('bot-live')
    expect(store.findReminderOriginBySessionId('sess-live-1')).toBeUndefined()
    const check1 = store.runIntegrityCheck()
    const check2 = store.runIntegrityCheck()
    expect(check1.ok).toBe(true)
    expect(check2.ok).toBe(true)

    const cliCheckpointRes = await dispatchLarkApiRequest(fakeCtx, fakeManager as never, {
      method: 'POST',
      path: '/api/workmate/observability/checkpoint',
      isCliAuthenticated: true,
      principalKind: 'owner',
    })
    expect(cliCheckpointRes.status).toBe(403)

    const ownerCheckpointRes = await dispatchLarkApiRequest(fakeCtx, fakeManager as never, {
      method: 'POST',
      path: '/api/workmate/observability/checkpoint',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(ownerCheckpointRes.status).toBe(200)
    expect((ownerCheckpointRes.payload as { ok: boolean }).ok).toBe(true)

    dispose()
    store.close()
  })

  it('captures concrete external-agent model from message.source/model.selection, repairs historical empty models, and never fabricates "<agent> (default)"', async () => {
    const dataDir = makeTempDir('lark-obs-model-repair-')
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.now()

    store.upsertBot({
      id: 'bot-ext',
      name: 'Ext Bot',
      larkAppId: 'cli_ext',
      larkAppSecret: 'sec_ext',
      defaultWorkingDir: '/Users/demo/ext',
      agentPreset: 'agy',
    })
    store.upsertGroup({
      botId: 'bot-ext',
      chatId: 'oc_alert',
      chatName: 'Alert Room',
      enabled: true,
    })

    // Simulate a reminder session with no explicit binding.model (only managed_sessions)
    store.upsertManagedSession({
      sessionId: 'sess-rem-live',
      botId: 'bot-ext',
      chatId: 'oc_alert',
      trigger: 'reminder',
      createdAtMs: nowMs - 30_000,
      lastActivityMs: nowMs - 10_000,
    })

    // Pre-seed legacy rows: one reminder session with empty model & provider + high watermark,
    // and one legacy row of same model with empty provider to verify model deduplication.
    store.recordUsageEvent({
      id: 'step:sess-rem-old:8',
      timestampMs: nowMs - 120_000,
      recordKind: 'llm_step',
      botId: 'bot-ext',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-rem-old',
      trigger: 'reminder',
      agentPreset: 'codex',
      provider: '',
      model: '',
      outcome: 'completed',
      inputTokens: 1200,
      cacheReadTokens: 800,
      outputTokens: 100,
    })
    store.observabilityRepo.setSessionWatermark('sess-rem-old', 99, nowMs - 120_000)

    store.recordUsageEvent({
      id: 'step:sess-legacy-merge:3',
      timestampMs: nowMs - 110_000,
      recordKind: 'llm_step',
      botId: 'bot-ext',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-legacy-merge',
      trigger: 'mention',
      agentPreset: 'codex',
      provider: '',
      model: 'gpt-6.1-sol',
      outcome: 'completed',
      inputTokens: 500,
      cacheReadTokens: 500,
      outputTokens: 50,
    })
    store.observabilityRepo.setSessionWatermark('sess-legacy-merge', 99, nowMs - 110_000)

    // Tool-error marker row with 0 tokens should not pollute model or agent breakdown
    store.recordUsageEvent({
      id: 'toolerr:sess-rem-old:9',
      timestampMs: nowMs - 119_000,
      recordKind: 'llm_step',
      botId: 'bot-ext',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-rem-old',
      trigger: 'reminder',
      agentPreset: 'codex',
      provider: '',
      model: '',
      outcome: 'completed',
      errorCode: 'tool_error',
      toolErrors: 1,
    })

    // Orphaned session whose log no longer exists and has empty model must NEVER become "agy (default)"
    store.recordUsageEvent({
      id: 'step:sess-deleted:1',
      timestampMs: nowMs - 100_000,
      recordKind: 'llm_step',
      botId: 'bot-ext',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-deleted',
      trigger: 'mention',
      agentPreset: 'agy',
      provider: '',
      model: '',
      outcome: 'completed',
      inputTokens: 100,
      outputTokens: 20,
    })

    const persistedSessions: Record<
      string,
      { header?: { agentPreset?: string }; events: SessionEvent[] }
    > = {
      'sess-rem-old': {
        header: { agentPreset: 'codex' },
        events: [
          {
            type: 'model/selection',
            seq: 5 as never,
            time: nowMs - 125_000,
            data: { provider: 'codex-cli', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
          } as unknown as SessionEvent,
          {
            type: 'assistant/message',
            seq: 8 as never,
            time: nowMs - 120_000,
            data: {
              message: {
                role: 'assistant',
                content: [{ type: 'text', text: 'done' }],
                source: { kind: 'model', provider: 'codex-cli', model: 'gpt-6.1-sol' },
              },
              usage: { inputTokens: 1200, cacheReadTokens: 800, outputTokens: 100 },
            },
          } as unknown as SessionEvent,
        ],
      },
    }

    let sessionEventListener: ((session: Session, event: SessionEvent) => void) | undefined
    const fakePersistence = {
      open: async (id: string) => {
        const entry = persistedSessions[id]
        if (!entry) throw new Error('ENOENT')
        return {
          header: entry.header ?? {},
          read: async (offset = 0, len = 300) => ({
            events: entry.events.slice(offset, offset + len),
          }),
          close: async () => {},
        }
      },
    }

    const fakeCtx = {
      on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (name === 'session/event') sessionEventListener = fn
        return () => {
          sessionEventListener = undefined
        }
      },
      get: (name: string) => (name === 'sessionPersistence' ? fakePersistence : undefined),
    } as unknown as Context

    const svc = new ObservabilityService({
      ctx: fakeCtx,
      dataDir,
      store,
      startedAtMs: nowMs - 60_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        drained: true,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 0,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: nowMs - 60_000,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 0,
    })

    const dispose = svc.install()

    // Live external-agent session emitting model/selection + assistant/message.source (no request/header!)
    const liveSession = {
      id: 'sess-rem-live',
      header: { agentPreset: 'agy' },
    } as unknown as Session
    sessionEventListener?.(liveSession, {
      type: 'model/selection',
      seq: 3 as never,
      time: nowMs - 20_000,
      data: { provider: 'agy-cli', model: 'gemini-4-carbon' },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'assistant/message',
      seq: 4 as never,
      time: nowMs - 15_000,
      data: {
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'checked' }],
          source: { kind: 'model', provider: 'agy-cli', model: 'gemini-4-carbon' },
        },
        usage: { inputTokens: 2000, cacheReadTokens: 3000, outputTokens: 200 },
      },
    } as unknown as SessionEvent)

    // Triage evaluation for Agent dimension check
    svc.recordTriageEvaluation({
      botId: 'bot-ext',
      chatId: 'oc_alert',
      triageSessionId: 'triage-ext-1',
      action: 'silent',
      provider: 'native-prov',
      model: 'deepseek-v4.1-flash',
      durationMs: 220,
      usage: { inputTokens: 300, outputTokens: 20 },
      timestampMs: nowMs - 5_000,
    })

    await svc.triggerBackfill()

    const payload = await svc.getPayload({ window: '24h', nowMs })
    // Never fabricate "<agent> (default)"
    expect(payload.product.models.some((m) => m.model.includes('(default)'))).toBe(false)

    // Repaired sess-rem-old (2100) merged with sess-legacy-merge (1050) under single gpt-6.1-sol row = 3150
    const sol = payload.product.models.find((m) => m.model === 'gpt-6.1-sol')
    expect(sol).toBeDefined()
    expect(sol?.totalTokens).toBe(3150)
    expect(sol?.steps).toBe(2)
    expect(sol?.agents).toEqual(['codex'])

    // Live reminder captured exact gemini-4-carbon from message.source
    const carbon = payload.product.models.find((m) => m.model === 'gemini-4-carbon')
    expect(carbon).toBeDefined()
    expect(carbon?.totalTokens).toBe(5200)
    expect(carbon?.provider).toBe('agy-cli')
    expect(carbon?.agents).toEqual(['agy'])

    // Orphaned empty model stays empty string (never "agy (default)")
    const unattributed = payload.product.models.find((m) => m.model === '')
    expect(unattributed?.totalTokens).toBe(120)

    // Agent dimension aggregates cleanly across agy, codex, and triage
    const agyAgent = payload.product.agents.find((a) => a.agentKey === 'agy')
    const codexAgent = payload.product.agents.find((a) => a.agentKey === 'codex')
    const triageAgent = payload.product.agents.find((a) => a.agentKey === '__triage__')
    expect(agyAgent?.totalTokens).toBe(5320)
    expect(agyAgent?.models.map((m) => m.model)).toEqual(['gemini-4-carbon'])
    expect(codexAgent?.totalTokens).toBe(3150)
    expect(codexAgent?.steps).toBe(2)
    expect(codexAgent?.models.map((m) => m.model)).toEqual(['gpt-6.1-sol'])
    expect(triageAgent?.kind).toBe('triage')
    expect(triageAgent?.totalTokens).toBe(320)
    expect(triageAgent?.models.map((m) => m.model)).toEqual(['deepseek-v4.1-flash'])

    dispose()
    store.close()
  })

  it('tracks per-turn sender attribution across multi-sender sessions, merges cross-bot identities safely, repairs historical data, and filters consistently by senderId', async () => {
    const dataDir = makeTempDir('lark-obs-sender-')
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.now()

    store.upsertBot({
      id: 'bot-a',
      name: 'Bot Alpha',
      larkAppId: 'cli_a',
      larkAppSecret: 'sec_a',
      defaultWorkingDir: '/Users/demo/a',
      agentPreset: 'codex',
      allowedUserProfiles: [
        {
          openId: 'ou_alex_a',
          name: 'Alex Chen',
          avatarUrl: 'https://cdn.example.com/alex.png',
        },
      ],
    })
    store.upsertBot({
      id: 'bot-b',
      name: 'Bot Beta',
      larkAppId: 'cli_b',
      larkAppSecret: 'sec_b',
      defaultWorkingDir: '/Users/demo/b',
      agentPreset: 'agy',
    })
    store.upsertGroup({
      botId: 'bot-a',
      chatId: 'oc_dev',
      chatName: 'Dev Group',
      enabled: true,
    })

    // Seed managed sessions so scoped session counts can be verified under senderId filter
    store.upsertManagedSession({
      sessionId: 'sess-shared-live',
      botId: 'bot-a',
      chatId: 'oc_dev',
      trigger: 'mention',
      createdAtMs: nowMs - 20_000,
      lastActivityMs: nowMs - 5_000,
    })
    store.upsertManagedSession({
      sessionId: 'sess-hist-b',
      botId: 'bot-b',
      chatId: 'oc_dev',
      trigger: 'mention',
      createdAtMs: nowMs - 120_000,
      lastActivityMs: nowMs - 100_000,
    })
    store.upsertManagedSession({
      sessionId: 'sess-sam-only',
      botId: 'bot-a',
      chatId: 'oc_dev',
      trigger: 'mention',
      createdAtMs: nowMs - 60_000,
      lastActivityMs: nowMs - 50_000,
    })

    // Seed pre-migration historical rows without sender info (high watermark already set)
    store.recordUsageEvent({
      id: 'step:sess-hist-b:4',
      timestampMs: nowMs - 110_000,
      recordKind: 'llm_step',
      botId: 'bot-b',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'sess-hist-b',
      trigger: 'mention',
      agentPreset: 'agy',
      model: 'gemini-4-neon',
      outcome: 'completed',
      inputTokens: 1000,
      cacheReadTokens: 1000,
      outputTokens: 500,
    })
    store.recordMetric({
      botId: 'bot-b',
      chatId: 'oc_dev',
      chatType: 'group',
      trigger: 'mention',
      kind: 'inbound',
      now: nowMs - 115_500,
    })
    store.recordMetric({
      botId: 'bot-b',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'sess-hist-b',
      trigger: 'mention',
      kind: 'replied',
      latencyMs: 1800,
      now: nowMs - 108_000,
    })
    store.observabilityRepo.setSessionWatermark('sess-hist-b', 10, nowMs - 105_000)

    // Pre-migration historical triage row with senderName only (no sender_id)
    store.upsertTriageSession({
      sessionId: 'triage-hist-alex',
      botId: 'bot-a',
      botName: 'Bot Alpha',
      chatId: 'oc_dev',
      chatName: 'Dev Group',
      workspaceName: 'a',
      workingDir: '/Users/demo/a',
      routeKey: 'bot-a:oc_dev:m1',
      trigger: 'listener',
      senderName: 'Alex Chen',
      action: 'quick_reply',
      reason: 'simple',
      model: 'deepseek-chat',
      durationMs: 320,
      createdAtMs: nowMs - 95_000,
      lastActivityMs: nowMs - 94_000,
    })
    store.recordUsageEvent({
      id: 'triage:triage-hist-alex',
      timestampMs: nowMs - 95_000,
      recordKind: 'triage',
      botId: 'bot-a',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'triage-hist-alex',
      trigger: 'triage',
      model: 'deepseek-chat',
      outcome: 'quick_reply',
      latencyMs: 320,
      inputTokens: 200,
      outputTokens: 50,
    })

    // Same-bot homonym collision: two distinct open_ids named "林晓" on bot-a must NEVER merge
    store.recordUsageEvent({
      id: 'step:sess-hom-1:1',
      timestampMs: nowMs - 80_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'sess-hom-1',
      senderId: 'ou_lin_1',
      senderName: '林晓',
      senderType: 'user',
      trigger: 'mention',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 600,
      outputTokens: 100,
    })
    store.recordUsageEvent({
      id: 'step:sess-hom-2:1',
      timestampMs: nowMs - 75_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'sess-hom-2',
      senderId: 'ou_lin_2',
      senderName: '林晓',
      senderType: 'user',
      trigger: 'mention',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 300,
      outputTokens: 50,
    })

    // System scheduled event with no sender must stay excluded from senderRanking
    store.recordUsageEvent({
      id: 'step:sess-sched:1',
      timestampMs: nowMs - 70_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'sess-sched',
      trigger: 'schedule',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 4000,
      outputTokens: 500,
    })

    const persistedSessions: Record<string, SessionEvent[]> = {
      'sess-hist-b': [
        {
          type: 'turn/start',
          seq: 1 as never,
          time: nowMs - 115_000,
          data: { turn: 1 },
        } as unknown as SessionEvent,
        {
          type: 'user/message',
          seq: 2 as never,
          time: nowMs - 114_000,
          data: {
            content: [
              {
                type: 'text',
                text: '<system_reminder>\n<lark_context bot_id="bot-b" chat_id="oc_dev" sender_open_id="ou_alex_b" sender_name="Alex Chen" sender_type="user" />\n</system_reminder>\n\n<user_message>\nhi\n</user_message>',
              },
            ],
          },
        } as unknown as SessionEvent,
        {
          type: 'assistant/message',
          seq: 4 as never,
          time: nowMs - 110_000,
          data: {
            turn: 1,
            message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] },
            usage: { inputTokens: 1000, cacheReadTokens: 1000, outputTokens: 500 },
          },
        } as unknown as SessionEvent,
      ],
    }

    let sessionEventListener: ((session: Session, event: SessionEvent) => void) | undefined
    const fakePersistence = {
      open: async (id: string) => {
        const events = persistedSessions[id]
        if (!events) throw new Error('ENOENT')
        return {
          header: {},
          read: async (offset = 0, len = 300) => ({
            events: events.slice(offset, offset + len),
          }),
          close: async () => {},
        }
      },
    }

    const fakeCtx = {
      on: (name: string, fn: (session: Session, event: SessionEvent) => void) => {
        if (name === 'session/event') sessionEventListener = fn
        return () => {
          sessionEventListener = undefined
        }
      },
      get: (name: string) => (name === 'sessionPersistence' ? fakePersistence : undefined),
    } as unknown as Context

    const svc = new ObservabilityService({
      ctx: fakeCtx,
      dataDir,
      store,
      startedAtMs: nowMs - 120_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        drained: true,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 0,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: nowMs - 120_000,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 1,
    })

    const dispose = svc.install()

    // Live shared thread session: Turn 1 Alex (with union_id), Turn 2 Sam, Turn 3 schedule reuse (no sender!)
    const liveSession = {
      id: 'sess-shared-live',
      header: { agentPreset: 'codex' },
    } as unknown as Session
    sessionEventListener?.(liveSession, {
      type: 'turn/start',
      seq: 1 as never,
      time: nowMs - 18_000,
      data: { turn: 1 },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'user/message',
      seq: 2 as never,
      time: nowMs - 17_000,
      data: {
        content: [
          {
            type: 'text',
            text: '<lark_context bot_id="bot-a" sender_open_id="ou_alex_a" sender_union_id="on_alex_union" sender_name="Alex Chen" sender_type="user" />',
          },
        ],
      },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'assistant/message',
      seq: 3 as never,
      time: nowMs - 16_000,
      data: {
        turn: 1,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          source: { provider: 'openai', model: 'gpt-5.4' },
        },
        usage: { inputTokens: 1000, cacheReadTokens: 1500, outputTokens: 500 },
      },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'turn/start',
      seq: 4 as never,
      time: nowMs - 12_000,
      data: { turn: 2 },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'user/message',
      seq: 5 as never,
      time: nowMs - 11_000,
      data: {
        content: [
          {
            type: 'text',
            text: '<lark_context bot_id="bot-a" sender_open_id="ou_sam_a" sender_name="Sam Lin" sender_type="user" />',
          },
        ],
      },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'assistant/message',
      seq: 6 as never,
      time: nowMs - 10_000,
      data: {
        turn: 2,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'sam reply' }],
          source: { provider: 'openai', model: 'gpt-5.4' },
        },
        usage: { inputTokens: 2000, cacheReadTokens: 2500, outputTokens: 500 },
      },
    } as unknown as SessionEvent)
    // Turn 3: scheduled prompt reused the same session -> MUST clear sender (never attribute to Sam!)
    sessionEventListener?.(liveSession, {
      type: 'turn/start',
      seq: 7 as never,
      time: nowMs - 8_000,
      data: { turn: 3 },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'user/message',
      seq: 8 as never,
      time: nowMs - 7_000,
      data: {
        content: [{ type: 'text', text: '<schedule schedule_id="sch-1" title="Daily Check" />' }],
      },
    } as unknown as SessionEvent)
    sessionEventListener?.(liveSession, {
      type: 'assistant/message',
      seq: 9 as never,
      time: nowMs - 6_000,
      data: {
        turn: 3,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'scheduled done' }],
          source: { provider: 'openai', model: 'gpt-5.4' },
        },
        usage: { inputTokens: 1800, outputTokens: 200 },
      },
    } as unknown as SessionEvent)

    await svc.triggerBackfill()

    const fullPayload = await svc.getPayload({ window: '24h', nowMs })

    // Alex Chen merged across bot-a live (3000) + bot-b historical (2500) + triage (250) = 5750
    const alexRow = fullPayload.product.senderRanking.find((s) => s.senderName === 'Alex Chen')
    expect(alexRow).toBeDefined()
    expect(alexRow?.senderId).toBe('on_alex_union')
    expect(alexRow?.totalTokens).toBe(5750)
    expect(alexRow?.inbound).toBe(1) // repaired from legacy sessionless inbound row via timestamp match
    expect(alexRow?.replied).toBe(1) // repaired from sess-hist-b turn metric
    expect(alexRow?.avatarUrl).toBe('https://cdn.example.com/alex.png')
    expect(alexRow?.topBots?.map((b) => b.botId)).toEqual(['bot-a', 'bot-b'])

    // Sam Lin strictly gets Turn 2 only (5000), NOT Turn 3 schedule (2000)
    const samRow = fullPayload.product.senderRanking.find((s) => s.senderName === 'Sam Lin')
    expect(samRow).toBeDefined()
    expect(samRow?.totalTokens).toBe(5000)

    // Homonym collision: two distinct "林晓" entries preserved separately
    const homonymRows = fullPayload.product.senderRanking.filter((s) => s.senderName === '林晓')
    expect(homonymRows).toHaveLength(2)
    expect(homonymRows.map((r) => r.totalTokens).sort((a, b) => b - a)).toEqual([700, 350])

    // Total ranked senders = 4 (Alex, Sam, 林晓 #1, 林晓 #2); scheduled turns excluded
    expect(fullPayload.product.senderRanking).toHaveLength(4)
    expect(fullPayload.filters.senders).toHaveLength(4)

    // HTTP endpoint with ?senderId=on_alex_union must match Alex's totals & keep full sender filter list
    const fakeManager = {
      store,
      getObservability: (opts: Record<string, unknown>) => svc.getPayload(opts),
      recordApiTiming: () => {},
    }
    const filteredRes = await dispatchLarkApiRequest(fakeCtx, fakeManager as never, {
      method: 'GET',
      path: `/api/workmate/observability?window=24h&senderId=${encodeURIComponent('on_alex_union')}`,
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(filteredRes.status).toBe(200)
    const filteredPayload = filteredRes.payload as typeof fullPayload
    expect(filteredPayload.filters.senderId).toBe('on_alex_union')
    expect(filteredPayload.filters.senders).toHaveLength(4)
    expect(filteredPayload.product.tokens.total).toBe(5750)
    expect(filteredPayload.product.triage.total).toBe(1)
    // Only Alex's 2 managed sessions (sess-shared-live + sess-hist-b), NOT sess-sam-only
    expect(filteredPayload.product.sessions.createdInWindow).toBe(2)

    dispose()
    store.close()
  })

  it('auto-hydrates unnamed bot and 41050-restricted user display names from group member directory and avoids redundant syncs', async () => {
    const dataDir = makeTempDir('lark-obs-bot-names-')
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.now()

    store.upsertBot({
      id: 'bot-monitor',
      name: 'Monitor Assistant',
      larkAppId: 'cli_monitor',
      larkAppSecret: 'sec_monitor',
      defaultWorkingDir: '/Users/demo/monitor',
      agentPreset: 'codex',
    })
    store.upsertGroup({
      botId: 'bot-monitor',
      chatId: 'oc_alert',
      chatName: 'Alert Group',
      enabled: true,
    })

    // Seed historical unnamed bot senders (open_id only + union_id mapped via profile) and a 41050 human
    store.upsertSenderProfile({
      botId: 'bot-monitor',
      openId: 'ou_pipeline_bot',
      unionId: 'on_pipeline_bot',
      senderType: 'bot',
      updatedAtMs: nowMs - 60_000,
    })
    store.recordUsageEvent({
      id: 'step:alert-1:1',
      timestampMs: nowMs - 50_000,
      recordKind: 'llm_step',
      botId: 'bot-monitor',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-alert-1',
      senderId: 'ou_alert_bot',
      senderType: 'bot',
      trigger: 'listener',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 1000,
      outputTokens: 200,
    })
    store.recordUsageEvent({
      id: 'step:pipe-old:1',
      timestampMs: nowMs - 40_000,
      recordKind: 'llm_step',
      botId: 'bot-monitor',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-pipe-1',
      senderId: 'ou_pipeline_bot',
      senderType: 'bot',
      trigger: 'listener',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 500,
      outputTokens: 100,
    })
    store.recordUsageEvent({
      id: 'step:pipe-new:1',
      timestampMs: nowMs - 30_000,
      recordKind: 'llm_step',
      botId: 'bot-monitor',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-pipe-2',
      senderId: 'on_pipeline_bot',
      senderType: 'bot',
      trigger: 'listener',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 400,
      outputTokens: 100,
    })
    store.recordUsageEvent({
      id: 'step:human-41050:1',
      timestampMs: nowMs - 20_000,
      recordKind: 'llm_step',
      botId: 'bot-monitor',
      chatId: 'oc_alert',
      chatType: 'group',
      sessionId: 'sess-human-1',
      senderId: 'ou_colleague_41050',
      senderType: 'user',
      trigger: 'mention',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 300,
      outputTokens: 50,
    })

    // Before sync, listChatsWithUnnamedSenders detects oc_alert
    expect(store.observabilityRepo.listChatsWithUnnamedSenders(10)).toEqual([
      { botId: 'bot-monitor', chatId: 'oc_alert' },
    ])

    const syncCalls: Array<{ botId: string; chatId: string }> = []
    const svc = new ObservabilityService({
      ctx: {} as unknown as Context,
      dataDir,
      store,
      startedAtMs: nowMs - 60_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      syncGroupMemberProfiles: async (botId, chatId) => {
        syncCalls.push({ botId, chatId })
        return store.upsertSenderProfilesBatch([
          {
            botId,
            openId: 'ou_alert_bot',
            name: 'Alert Bot',
            avatarUrl: 'https://cdn.example.com/alert.png',
            senderType: 'bot',
          },
          {
            botId,
            openId: 'ou_pipeline_bot',
            name: 'Pipeline Bot',
            senderType: 'bot',
          },
          {
            botId,
            openId: 'ou_colleague_41050',
            name: '林晓',
          },
        ])
      },
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        persistedPendingTurns: 0,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 0,
    })

    const firstPayload = await svc.getPayload({ window: '24h', nowMs })
    expect(syncCalls).toEqual([{ botId: 'bot-monitor', chatId: 'oc_alert' }])

    // Both filter dropdown options and sender ranking resolve readable bot & colleague names
    expect(
      firstPayload.filters.senders.map((s) => ({
        senderId: s.senderId,
        senderName: s.senderName,
        senderType: s.senderType,
      })),
    ).toEqual([
      { senderId: 'name:alert bot', senderName: 'Alert Bot', senderType: 'bot' },
      { senderId: 'on_pipeline_bot', senderName: 'Pipeline Bot', senderType: 'bot' },
      { senderId: 'name:林晓', senderName: '林晓', senderType: 'user' },
    ])

    const alertRow = firstPayload.product.senderRanking.find((r) => r.senderName === 'Alert Bot')
    expect(alertRow?.senderType).toBe('bot')
    expect(alertRow?.avatarUrl).toBe('https://cdn.example.com/alert.png')
    expect(alertRow?.totalTokens).toBe(1200)

    const pipeRow = firstPayload.product.senderRanking.find((r) => r.senderName === 'Pipeline Bot')
    expect(pipeRow?.senderId).toBe('on_pipeline_bot')
    expect(pipeRow?.senderType).toBe('bot')
    expect(pipeRow?.totalTokens).toBe(1100) // merged ou_pipeline_bot (600) + on_pipeline_bot (500)

    const humanRow = firstPayload.product.senderRanking.find((r) => r.senderName === '林晓')
    expect(humanRow?.senderType).toBe('user')
    expect(humanRow?.totalTokens).toBe(350)

    // Second query must NOT re-trigger group sync because all senders now have readable names
    await svc.getPayload({ window: '24h', nowMs: nowMs + 10_000 })
    expect(syncCalls).toHaveLength(1)
    expect(store.observabilityRepo.listChatsWithUnnamedSenders(10)).toEqual([])

    store.close()
  })

  it('deduplicates BotConnectionPool group member sync, preserves user type on non-app members, and resolves bot/41050 sender names in InboundPipeline', async () => {
    const dataDir = makeTempDir('lark-pool-member-sync-')
    const store = new LarkBridgeStore(dataDir)
    const bot = store.upsertBot({
      id: 'bot-a',
      name: 'Bot Alpha',
      larkAppId: 'cli_a',
      larkAppSecret: 'sec_a',
      defaultWorkingDir: '/Users/demo/a',
      agentPreset: 'codex',
    })

    const fakeMembers: LarkChatMember[] = [
      {
        openId: 'ou_alert_bot',
        name: 'Alert Bot',
        memberType: 'bot',
        larkAppId: 'cli_alert',
        avatarUrl: 'https://cdn.example.com/alert.png',
      },
      {
        // Member flagged without larkAppId must NOT force-flip a human user event into 'bot'
        openId: 'ou_human_agent_flag',
        name: '陈明',
        memberType: 'bot',
      },
      {
        openId: 'ou_colleague_41050',
        name: '林晓',
        memberType: 'user',
      },
    ]

    let releaseList!: () => void
    const listChatMembersAndBots = vi.fn(
      () =>
        new Promise<LarkChatMember[]>((resolve) => {
          releaseList = () => resolve(fakeMembers)
        }),
    )
    const fakeTransport = {
      state: { botOpenId: 'ou_self_bot', name: 'Bot Alpha', connected: true },
      getCachedUserProfile: vi.fn(() => undefined),
      resolveUserSummary: vi.fn(async () => undefined),
      listChatMembersAndBots,
    } as unknown as LarkBotTransport

    const pool = new BotConnectionPool({
      ctx: { logger: { info: () => {}, warn: () => {}, error: () => {} } } as unknown as Context,
      store,
      runtimes: {} as never,
      workspaces: {} as never,
      platform: { getValidUserAccessToken: async () => undefined } as never,
      directoryEnricher: {
        searchByQueries: async () => [],
        resolveAppAvatar: async () => undefined,
      } as never,
      isDisposed: () => false,
      onInboundMessage: async () => {},
      onCardAction: async () => undefined,
      onBotReady: () => {},
    })
    pool.transports.set(bot.id, { config: bot, transport: fakeTransport })

    // Concurrent calls to ensureGroupMembersSynced share one in-flight Feishu API call
    const p1 = pool.ensureGroupMembersSynced(bot.id, 'oc_team', { includeAvatars: false })
    const p2 = pool.ensureGroupMembersSynced(bot.id, 'oc_team', { includeAvatars: false })
    await Promise.resolve()
    releaseList()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(listChatMembersAndBots).toHaveBeenCalledTimes(1)
    expect(r1.updatedProfiles).toBe(3)
    expect(r2.members).toHaveLength(3)

    // Subsequent call within TTL reuses cache without hitting Feishu API again
    const r3 = await pool.ensureGroupMembersSynced(bot.id, 'oc_team', { includeAvatars: false })
    expect(listChatMembersAndBots).toHaveBeenCalledTimes(1)
    expect(r3.updatedProfiles).toBe(0)

    // Verify persisted profiles: confirmed app bot stays 'bot', non-app member stays 'user'
    expect(store.getSenderProfile(bot.id, 'ou_alert_bot')).toMatchObject({
      name: 'Alert Bot',
      avatarUrl: 'https://cdn.example.com/alert.png',
      senderType: 'bot',
    })
    expect(store.getSenderProfile(bot.id, 'ou_human_agent_flag')).toMatchObject({
      name: '陈明',
      senderType: 'user',
    })
    expect(store.getSenderProfile(bot.id, 'ou_colleague_41050')).toMatchObject({
      name: '林晓',
      senderType: 'user',
    })

    // InboundPipeline resolves both bot senders and 41050-restricted human senders via group directory
    const pipeline = new InboundPipeline({
      ctx: { logger: { info: () => {}, warn: () => {}, error: () => {} } } as unknown as Context,
      store,
      runtimes: {} as never,
      connections: pool,
      sessions: {} as never,
      titleGuard: {} as never,
      shutdownSignal: new AbortController().signal,
      isDisposed: () => false,
      sessionWebUrl: (sid) => `http://127.0.0.1:3880/sessions/${sid}`,
    })
    const resolveSenderName = (
      pipeline as unknown as {
        resolveSenderName: (
          botId: string,
          transport: LarkBotTransport,
          msg: InboundLarkMessage,
        ) => Promise<string | undefined>
      }
    ).resolveSenderName.bind(pipeline)

    const botMsg: InboundLarkMessage = {
      botId: bot.id,
      larkAppId: bot.larkAppId,
      messageId: 'om_bot_1',
      chatId: 'oc_team',
      chatType: 'group',
      msgType: 'interactive',
      senderOpenId: 'ou_alert_bot',
      senderUnionId: 'on_alert_bot',
      senderType: 'bot',
      text: 'CPU high',
      rawContent: '{}',
      mentions: [],
      imageKeys: [],
      createTimeMs: Date.now(),
    }
    const resolvedBotName = await resolveSenderName(bot.id, fakeTransport, botMsg)
    expect(resolvedBotName).toBe('Alert Bot')
    expect(store.getSenderProfile(bot.id, 'ou_alert_bot')?.unionId).toBe('on_alert_bot')

    const user41050Msg: InboundLarkMessage = {
      ...botMsg,
      messageId: 'om_user_1',
      senderOpenId: 'ou_colleague_41050',
      senderUnionId: 'on_colleague_41050',
      senderType: 'user',
      text: 'hello',
    }
    const resolvedUserName = await resolveSenderName(bot.id, fakeTransport, user41050Msg)
    expect(resolvedUserName).toBe('林晓')
    expect(store.getSenderProfile(bot.id, 'ou_colleague_41050')?.unionId).toBe('on_colleague_41050')

    // Error backoff: failed sync for another chat caches failure and skips immediate retry
    const failingList = vi.fn(async () => {
      throw new Error('feishu rate limit')
    })
    ;(fakeTransport as unknown as { listChatMembersAndBots: typeof failingList }).listChatMembersAndBots =
      failingList
    const fail1 = await pool.ensureGroupMembersSynced(bot.id, 'oc_broken', { includeAvatars: false })
    const fail2 = await pool.ensureGroupMembersSynced(bot.id, 'oc_broken', { includeAvatars: false })
    expect(fail1.members).toEqual([])
    expect(fail2.members).toEqual([])
    expect(failingList).toHaveBeenCalledTimes(1)

    store.close()
  })

  it('aligns cockpit latency to 24h interactive replies, excludes proactive background jobs, and splits queueWaitMs vs execMs', async () => {
    const dataDir = makeTempDir('lark-obs-p1-split-')
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.UTC(2026, 10, 26, 15, 30, 0)

    store.upsertBot({
      id: 'bot-fast',
      name: 'Fast Bot',
      larkAppId: 'cli_fast',
      larkAppSecret: 'sec_fast',
      defaultWorkingDir: '/Users/demo/fast',
      agentPreset: 'codex',
    })
    store.upsertBot({
      id: 'bot-heavy',
      name: 'Heavy Bot',
      larkAppId: 'cli_heavy',
      larkAppSecret: 'sec_heavy',
      defaultWorkingDir: '/Users/demo/heavy',
      agentPreset: 'agy',
    })

    // 1. Stale 48h-old heavy turn on bot-heavy (must NOT pollute 24h cockpit KPI or bot-heavy 24h avg)
    store.recordMetric({
      botId: 'bot-heavy',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'sess-stale',
      trigger: 'mention',
      kind: 'replied',
      latencyMs: 3_600_000, // 60 minutes, 48h ago
      queueWaitMs: 0,
      execMs: 3_600_000,
      now: nowMs - 48 * 3_600_000,
    })

    // 2. Proactive background tasks in last 24h (reminder + schedule + dreaming) must NOT pollute interactive latency
    store.recordMetric({
      botId: 'bot-fast',
      chatId: 'oc_ops',
      chatType: 'group',
      sessionId: 'sess-rem-1',
      trigger: 'reminder',
      kind: 'replied',
      latencyMs: 600_000, // 10 min reminder
      queueWaitMs: 30_000,
      execMs: 570_000,
      now: nowMs - 2 * 3_600_000,
    })
    store.recordMetric({
      botId: 'bot-heavy',
      chatId: 'oc_dev',
      chatType: 'group',
      sessionId: 'sess-sched-1',
      trigger: 'schedule',
      kind: 'replied',
      latencyMs: 900_000, // 15 min schedule
      now: nowMs - 3_600_000,
    })
    store.recordUsageEvent({
      id: 'dream:sess-dream-1',
      timestampMs: nowMs - 3_600_000,
      recordKind: 'proactive',
      botId: 'bot-heavy',
      chatId: 'dream:internal',
      chatType: 'internal',
      sessionId: 'sess-dream-1',
      trigger: 'dreaming',
      outcome: 'completed',
      latencyMs: 1_200_000, // 20 min dreaming
    })

    // Verify telemetryRepo excluded proactive latency from hourly_buckets & bot_metrics
    const botFastMetrics = store.telemetryRepo.listBotMetricsMap().get('bot-fast')
    expect(botFastMetrics?.latenciesMs ?? []).toEqual([])

    // 3. Interactive replies in last 24h with explicit queueWaitMs vs execMs breakdown
    store.recordMetric({
      botId: 'bot-fast',
      chatId: 'oc_ops',
      chatType: 'group',
      sessionId: 'sess-i1',
      senderId: 'ou_u1',
      senderName: 'Alex',
      senderType: 'user',
      trigger: 'mention',
      kind: 'replied',
      latencyMs: 4_000,
      queueWaitMs: 0,
      execMs: 4_000,
      now: nowMs - 3_600_000,
    })
    store.recordMetric({
      botId: 'bot-fast',
      chatId: 'oc_ops',
      chatType: 'group',
      sessionId: 'sess-i2',
      senderId: 'ou_u1',
      senderName: 'Alex',
      senderType: 'user',
      trigger: 'active-thread',
      kind: 'replied',
      latencyMs: 26_000,
      queueWaitMs: 12_000,
      execMs: 14_000,
      now: nowMs - 1_800_000,
    })
    store.recordMetric({
      botId: 'bot-fast',
      chatId: 'oc_ops',
      chatType: 'group',
      sessionId: 'sess-i3',
      senderId: 'ou_u1',
      senderName: 'Alex',
      senderType: 'user',
      trigger: 'triage',
      kind: 'replied',
      latencyMs: 3_000,
      queueWaitMs: 0,
      execMs: 3_000,
      now: nowMs - 600_000,
    })

    const statuses = [
      {
        botId: 'bot-fast',
        name: 'Fast Bot',
        larkAppId: 'cli_fast',
        enabled: true,
        connected: true,
        activeBindings: 1,
      },
      {
        botId: 'bot-heavy',
        name: 'Heavy Bot',
        larkAppId: 'cli_heavy',
        enabled: true,
        connected: true,
        activeBindings: 0,
      },
    ]

    // Cockpit projection uses 24h interactive window only: [3000, 4000, 26000] -> avg 11000, p95 26000
    const cockpit = store.buildCockpit(statuses, (sid) => `/s/${sid}`, nowMs)
    expect(cockpit.summary.avgLatencyMs).toBe(11_000)
    expect(cockpit.summary.p95LatencyMs).toBe(26_000)
    expect(cockpit.summary.interactiveLatencySamples24h).toBe(3)
    expect(cockpit.summary.queuedReplies24h).toBe(1)
    expect(cockpit.summary.avgQueueWaitMs24h).toBe(4_000)
    expect(cockpit.summary.avgExecMs24h).toBe(7_000)
    expect(cockpit.summary.proactiveSamples24h).toBe(3)
    expect(cockpit.summary.proactiveAvgLatencyMs24h).toBe(900_000)

    const fastRow = cockpit.botRows.find((b) => b.botId === 'bot-fast')
    const heavyRow = cockpit.botRows.find((b) => b.botId === 'bot-heavy')
    expect(fastRow?.avgLatencyMs).toBe(11_000)
    expect(heavyRow?.avgLatencyMs).toBe(0)

    // Observability payload splits interactive latency vs queueWait / exec / proactive
    const fakeCtx = { get: () => undefined } as unknown as Context
    const svc = new ObservabilityService({
      ctx: fakeCtx,
      dataDir,
      store,
      startedAtMs: nowMs - 3_600_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => statuses,
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        drained: true,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 0,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: nowMs - 3_600_000,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 0,
    })

    const obs = await svc.getPayload({ window: '24h', nowMs })
    expect(obs.technical.latency.samples).toBe(3)
    expect(obs.technical.latency.avgMs).toBe(11_000)
    expect(obs.technical.latency.p50Ms).toBe(4_000)
    expect(obs.technical.latency.p95Ms).toBe(26_000)
    expect(obs.technical.latency.breakdown?.queueWait).toMatchObject({
      samples: 3,
      queuedCount: 1,
      avgMs: 4_000,
      p95Ms: 12_000,
      maxMs: 12_000,
    })
    expect(obs.technical.latency.breakdown?.exec).toMatchObject({
      samples: 3,
      avgMs: 7_000,
      p95Ms: 14_000,
      maxMs: 14_000,
    })
    expect(obs.technical.latency.breakdown?.proactive).toMatchObject({
      samples: 3,
      avgMs: 900_000,
      p95Ms: 1_200_000,
      maxMs: 1_200_000,
    })

    // Rankings exclude proactive latency from interactive avgLatencyMs
    const opsChat = obs.product.chatRanking.find((c) => c.chatId === 'oc_ops')
    expect(opsChat?.avgLatencyMs).toBe(11_000)
    const fastBotRank = obs.product.botRanking.find((b) => b.botId === 'bot-fast')
    const heavyBotRank = obs.product.botRanking.find((b) => b.botId === 'bot-heavy')
    expect(fastBotRank?.avgLatencyMs).toBe(11_000)
    expect(heavyBotRank?.avgLatencyMs).toBe(0)

    store.close()
  })

  it('prunes orphan and expired session watermarks while retaining active sessions and recent window', () => {
    const dataDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.UTC(2026, 10, 30, 0, 0, 0)
    const dayMs = 24 * 60 * 60_000

    store.upsertBot({
      id: 'bot-wm',
      name: 'WatermarkBot',
      larkAppId: 'cli_wm',
      larkAppSecret: 'sec_wm',
      defaultWorkingDir: dataDir,
    })
    store.upsertManagedSession({
      sessionId: 'session-active-managed',
      botId: 'bot-wm',
      chatId: 'oc_wm',
      routeKey: 'cli_wm:oc_wm:main',
      workspaceName: 'wm',
      trigger: 'mention',
      createdAtMs: nowMs - 20 * dayMs,
      lastActivityMs: nowMs - 20 * dayMs,
    })

    const repo = store.observabilityRepo
    // 1) Orphan older than 7 days -> should be pruned
    repo.setSessionWatermark('session-orphan-stale', 12, nowMs - 10 * dayMs)
    // 2) Orphan within 7-day grace window -> should be retained
    repo.setSessionWatermark('session-orphan-recent', 5, nowMs - 2 * dayMs)
    // 3) Managed session older than 7 days -> should be retained because still in managed_sessions
    repo.setSessionWatermark('session-active-managed', 42, nowMs - 20 * dayMs)
    // 4) Expired > 90 days -> should be pruned regardless
    repo.setSessionWatermark('session-expired-95d', 99, nowMs - 95 * dayMs)

    repo.prune(nowMs)

    expect(repo.getSessionWatermark('session-orphan-stale')).toBe(-1)
    expect(repo.getSessionWatermark('session-expired-95d')).toBe(-1)
    expect(repo.getSessionWatermark('session-orphan-recent')).toBe(5)
    expect(repo.getSessionWatermark('session-active-managed')).toBe(42)

    store.close()
  })

  it('attributes turn/proactive recordMetric rows with runtime/model and preserves 90d comparison baseline via daily rollups after detail pruning', () => {
    const dataDir = makeTempDir('lark-obs-rollup-90d-')
    const store = new LarkBridgeStore(dataDir)
    const dayMs = 24 * 60 * 60_000
    const nowMs = Date.UTC(2026, 10, 30, 12, 0, 0)

    store.upsertBot({
      id: 'bot-attr',
      name: 'AttrBot',
      larkAppId: 'cli_attr',
      larkAppSecret: 'sec_attr',
      defaultWorkingDir: dataDir,
      agentPreset: 'agy',
      provider: 'agy-cli',
      model: 'gemini-4-neon',
    })

    // Previous 90d window events (120 days ago -> will be deleted from telemetry_usage_events by prune(), retained in telemetry_daily_rollups)
    const prevTs = nowMs - 120 * dayMs
    store.recordMetric({
      botId: 'bot-attr',
      chatId: 'oc_attr',
      chatType: 'group',
      trigger: 'mention',
      kind: 'inbound',
      now: prevTs,
    })
    store.observabilityRepo.recordUsageEvent({
      id: 'step-prev-120d',
      timestampMs: prevTs + 500,
      recordKind: 'llm_step',
      botId: 'bot-attr',
      chatId: 'oc_attr',
      chatType: 'group',
      trigger: 'mention',
      agentPreset: 'agy',
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      outcome: 'completed',
      inputTokens: 4000,
      outputTokens: 1000,
      totalTokens: 5000,
    })
    store.recordMetric({
      botId: 'bot-attr',
      chatId: 'oc_attr',
      chatType: 'group',
      trigger: 'mention',
      kind: 'replied',
      latencyMs: 1200,
      now: prevTs + 1000,
    })

    // Current 90d window: pre-step failed turn should still carry bot runtime/model attribution
    const curTs = nowMs - 5 * dayMs
    store.recordMetric({
      botId: 'bot-attr',
      chatId: 'oc_attr',
      chatType: 'group',
      trigger: 'mention',
      kind: 'inbound',
      now: curTs,
    })
    store.recordMetric({
      botId: 'bot-attr',
      chatId: 'oc_attr',
      chatType: 'group',
      trigger: 'mention',
      kind: 'error',
      errorCode: 'spawn_failed',
      latencyMs: 300,
      now: curTs + 300,
    })

    // Prune >90d raw detail rows
    store.observabilityRepo.prune(nowMs)

    const agg = store.queryObservabilityAggregate({ window: '90d', botId: 'bot-attr', nowMs })
    // Previous window (90d..180d ago) must still report exact counts & tokens from telemetry_daily_rollups!
    expect(agg.previous.inbound).toBe(1)
    expect(agg.previous.replied).toBe(1)
    expect(agg.previous.totalTokens).toBe(5000)

    // Pre-step failed turn in current window must be attributed to 'agy' & 'gemini-4-neon' in both detail & daily rollups
    expect(agg.current.errors).toBe(1)
    const errRow = (store as unknown as { db: { prepare: (s: string) => { get: () => Record<string, unknown> } } }).db
      .prepare("SELECT agent_preset, provider, model FROM telemetry_usage_events WHERE record_kind = 'turn' AND outcome = 'error'")
      .get()
    expect(errRow).toEqual({
      agent_preset: 'agy',
      provider: 'agy-cli',
      model: 'gemini-4-neon',
    })
    const rollupErrRow = (store as unknown as { db: { prepare: (s: string) => { get: () => Record<string, unknown> } } }).db
      .prepare("SELECT model, error_count FROM telemetry_daily_rollups WHERE error_count > 0")
      .get()
    expect(rollupErrRow).toEqual({
      model: 'gemini-4-neon',
      error_count: 1,
    })

    store.close()
  })

  it('matches SQL-pushed-down previous window totals across 7d and 30d windows and preserves O(log N) rowid span bounds', () => {
    const baseDir = makeTempDir('lark-obs-pushdown-')
    const dataDir = join(baseDir, 'workmate')
    mkdirSync(dataDir, { recursive: true })
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.UTC(2026, 10, 30, 10, 0, 0)
    const dayMs = 24 * 3_600_000

    store.upsertBot({
      id: 'bot-pd',
      name: 'Pushdown Bot',
      larkAppId: 'cli_pd_001',
      larkAppSecret: 'sec_pd_001',
      defaultWorkingDir: '/tmp/pd',
      agentPreset: 'codex',
      model: 'gpt-6.1-sol',
    })

    // Seed events in previous 7d window (10 days ago) and previous 30d window (40 days ago)
    for (const [tag, offsetDays, latMs, qwMs] of [
      ['prev7d', 10, 1400, 1200],
      ['prev30d', 40, 2600, 200],
    ] as const) {
      const ts = nowMs - offsetDays * dayMs
      store.recordUsageEvent({
        id: `inb:${tag}`,
        timestampMs: ts,
        recordKind: 'inbound',
        botId: 'bot-pd',
        chatId: 'oc_pd',
        chatType: 'group',
        sessionId: `sess-${tag}`,
        senderId: 'ou_alice_pd',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'mention',
        outcome: 'received',
      })
      store.recordUsageEvent({
        id: `triage:${tag}`,
        timestampMs: ts + 50,
        recordKind: 'triage',
        botId: 'bot-pd',
        chatId: 'oc_pd',
        chatType: 'group',
        sessionId: `sess-${tag}`,
        senderId: 'ou_alice_pd',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'triage',
        outcome: 'handoff',
        latencyMs: 320,
        inputTokens: 200,
        outputTokens: 40,
      })
      store.recordUsageEvent({
        id: `step:${tag}`,
        timestampMs: ts + 200,
        recordKind: 'llm_step',
        botId: 'bot-pd',
        chatId: 'oc_pd',
        chatType: 'group',
        sessionId: `sess-${tag}`,
        senderId: 'ou_alice_pd',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'codex-cli',
        model: 'gpt-6.1-sol',
        outcome: 'completed',
        inputTokens: 1000,
        cacheReadTokens: 2000,
        outputTokens: 500,
        toolCalls: 3,
        toolErrors: 1,
      })
      store.recordUsageEvent({
        id: `turn:${tag}`,
        timestampMs: ts + latMs,
        recordKind: 'turn',
        botId: 'bot-pd',
        chatId: 'oc_pd',
        chatType: 'group',
        sessionId: `sess-${tag}`,
        senderId: 'ou_alice_pd',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'codex',
        provider: 'codex-cli',
        model: 'gpt-6.1-sol',
        outcome: 'replied',
        latencyMs: latMs,
        queueWaitMs: qwMs,
        execMs: latMs - qwMs,
      })
    }

    // Compare unfiltered (SQL pushdown) vs single-sender filtered (in-memory accumulateRow) on 7d & 30d!
    const agg7dAll = store.observabilityRepo.queryAggregate({ window: '7d', botId: 'bot-pd', nowMs })
    const agg7dSender = store.observabilityRepo.queryAggregate({
      window: '7d',
      botId: 'bot-pd',
      senderId: 'name:alice',
      nowMs,
    })
    expect(agg7dAll.previous).toEqual(agg7dSender.previous)

    const agg30dAll = store.observabilityRepo.queryAggregate({ window: '30d', botId: 'bot-pd', nowMs })
    const agg30dSender = store.observabilityRepo.queryAggregate({
      window: '30d',
      botId: 'bot-pd',
      senderId: 'name:alice',
      nowMs,
    })
    expect(agg30dAll.previous.totalTokens).toBe(agg30dSender.previous.totalTokens)
    expect(agg30dAll.previous.inbound).toBe(agg30dSender.previous.inbound)
    expect(agg30dAll.previous.replied).toBe(agg30dSender.previous.replied)
    expect(agg30dAll.previous.latencies).toEqual(agg30dSender.previous.latencies)
    expect(agg30dAll.previous.sessions).toEqual(agg30dSender.previous.sessions)

    store.close()
  })

  it('captures scheduled Turn 1 usage immediately via plugin/record origin, catches up late-attributed live turns, and idempotently repairs watermark-skipped historical gaps', async () => {
    const baseDir = makeTempDir('lark-obs-schedule-gap-')
    const dataDir = join(baseDir, 'workmate')
    mkdirSync(dataDir, { recursive: true })
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.UTC(2026, 11, 2, 10, 0, 0)

    store.upsertBot({
      id: 'bot-sched',
      name: 'SchedBot',
      larkAppId: 'cli_sched',
      larkAppSecret: 'sec_sched',
      defaultWorkingDir: dataDir,
      agentPreset: 'agy',
      model: 'gemini-4-neon',
    })
    store.upsertGroup({
      botId: 'bot-sched',
      chatId: 'oc_sched_room',
      chatName: 'Ops Room',
      enabled: true,
    })
    store.upsertScheduleBinding({
      scheduleId: 'sched-daily',
      enabled: true,
      targets: [{ botId: 'bot-sched', chatId: 'oc_sched_room' }],
      deliveryMode: 'chat',
      notifyOn: 'non_empty',
    })

    // 1) ScheduleNotifier enriches Turn 1 BEFORE execution and attaches LARK_ORIGIN_RECORD_TYPE + managed_session
    let liveListener: ((session: Session, event: SessionEvent) => void) | undefined
    const persistedLogs = new Map<string, SessionEvent[]>()
    const fakePersistence = {
      open: async (sid: SessionId) => {
        const list = persistedLogs.get(String(sid))
        if (!list) throw new Error('not found')
        return {
          header: { agentPreset: 'agy' },
          read: async (offset: number, limit: number) => ({
            events: list.slice(offset, offset + limit),
          }),
          close: async () => {},
        }
      },
    }
    const fakeCtx = {
      on: (name: string, fn: (...args: unknown[]) => void) => {
        if (name === 'session/event') liveListener = fn as (session: Session, event: SessionEvent) => void
        return () => {}
      },
      get: (name: string) => (name === 'sessionPersistence' ? fakePersistence : undefined),
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    } as unknown as Context

    const obs = new ObservabilityService({
      ctx: fakeCtx,
      dataDir,
      store,
      startedAtMs: nowMs - 60_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        persistedPendingTurns: 0,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 1,
    })
    const uninstall = obs.install()

    const notifier = new ScheduleNotifier({
      ctx: fakeCtx,
      store,
      workspaces: { attachSession: async () => {}, archiveSession: async () => {} } as never,
      sendScheduleMessage: async () => {},
    })

    // Fresh scheduled session (not yet in bindings or managed_sessions)
    const schedSid = brandString<SessionId>('session-sched-early')
    const schedSession = Session.create(schedSid, undefined, {
      version: 4,
      id: schedSid,
      createdAt: nowMs - 30_000,
      cwd: dataDir,
      agentPreset: 'agy',
      isSeeded: false,
      delegationDepth: 0,
    })
    notifier.enrichScheduleUserMessage(
      String(schedSession.id),
      {
        id: 'um_sched_1',
        role: 'user',
        source: { kind: 'schedule' },
        content: [{ type: 'text', text: 'schedule_id_json: "sched-daily"\nRun morning check' }],
      } as never,
      schedSession,
    )
    expect(store.getManagedSession('session-sched-early')?.trigger).toBe('schedule')

    // Even if managed_sessions were absent, DSH plugin/record origin event must attribute live Turn 1 usage
    const originSid = brandString<SessionId>('session-origin-only')
    const originOnlySession = Session.create(originSid, undefined, {
      version: 4,
      id: originSid,
      createdAt: nowMs - 25_000,
      cwd: dataDir,
      agentPreset: 'agy',
      isSeeded: false,
      delegationDepth: 0,
    })
    appendPluginRecord(originOnlySession, LARK_ORIGIN_RECORD_TYPE, {
      botId: 'bot-sched',
      botName: 'SchedBot',
      larkAppId: 'cli_sched',
      chatType: 'group',
      chatId: 'oc_sched_room',
      workspaceName: 'Ops',
      routeKey: 'cli_sched:oc_sched_room:schedule:session-origin-only',
      trigger: 'schedule',
    })
    const originStepEv = {
      seq: 8,
      time: nowMs - 20_000,
      type: 'assistant/message',
      data: {
        turn: 1,
        usage: { inputTokens: 1_000, cacheReadTokens: 9_000, outputTokens: 200, totalTokens: 10_200 },
        message: { content: [{ type: 'text', text: 'done' }], source: { provider: 'agy-cli', model: 'gemini-4-neon' } },
      },
    } as unknown as SessionEvent
    liveListener?.(originOnlySession, originStepEv)

    // 2) Late-attributed live session: Turn 1 runs BEFORE managed_session exists, then Turn 2 fires live.
    // catchUpEarlierLiveSessionSteps must recover Turn 1 before advancing the watermark.
    const lateEvents: SessionEvent[] = [
      { seq: 1, time: nowMs - 15_000, type: 'turn/start', data: { turn: 1 } } as unknown as SessionEvent,
      {
        seq: 10,
        time: nowMs - 14_000,
        type: 'assistant/message',
        data: {
          turn: 1,
          usage: { inputTokens: 2_000, cacheReadTokens: 18_000, outputTokens: 500, totalTokens: 20_500 },
          message: { content: [{ type: 'text', text: 'turn 1 done' }], source: { provider: 'agy-cli', model: 'gemini-4-neon' } },
        },
      } as unknown as SessionEvent,
      { seq: 12, time: nowMs - 5_000, type: 'turn/start', data: { turn: 2 } } as unknown as SessionEvent,
      {
        seq: 20,
        time: nowMs - 4_000,
        type: 'assistant/message',
        data: {
          turn: 2,
          usage: { inputTokens: 500, cacheReadTokens: 5_000, outputTokens: 100, totalTokens: 5_600 },
          message: { content: [{ type: 'text', text: 'turn 2 done' }], source: { provider: 'agy-cli', model: 'gemini-4-neon' } },
        },
      } as unknown as SessionEvent,
    ]
    const lateSession = {
      id: brandString<SessionId>('session-late-attr'),
      header: { agentPreset: 'agy' },
      snapshotEvents: () => lateEvents,
    } as unknown as Session
    // Turn 1 fires before managed_session exists -> ignored at the time
    liveListener?.(lateSession, lateEvents[1]!)
    // Session gets registered after Turn 1 completes
    store.upsertManagedSession({
      sessionId: 'session-late-attr',
      botId: 'bot-sched',
      chatId: 'oc_sched_room',
      routeKey: 'cli_sched:oc_sched_room:schedule:session-late-attr',
      trigger: 'schedule',
      createdAtMs: nowMs - 10_000,
      lastActivityMs: nowMs - 4_000,
    })
    // Turn 2 fires live -> must catch up Turn 1 (20_500) + record Turn 2 (5_600)
    liveListener?.(lateSession, lateEvents[3]!)

    // 3) Historical session already watermarked past a skipped Turn 1 (simulates pre-fix DB state)
    store.upsertManagedSession({
      sessionId: 'session-hist-gap',
      botId: 'bot-sched',
      chatId: 'oc_sched_room',
      routeKey: 'cli_sched:oc_sched_room:schedule:session-hist-gap',
      trigger: 'schedule',
      createdAtMs: nowMs - 30_000,
      lastActivityMs: nowMs - 2_000,
    })
    store.recordUsageEvent({
      id: 'step:session-hist-gap:2000',
      timestampMs: nowMs - 2_000,
      recordKind: 'llm_step',
      botId: 'bot-sched',
      chatId: 'oc_sched_room',
      chatType: 'group',
      sessionId: 'session-hist-gap',
      trigger: 'schedule',
      agentPreset: 'agy',
      provider: 'agy-cli',
      model: 'gemini-4-neon',
      outcome: 'completed',
      inputTokens: 1_000,
      cacheReadTokens: 4_000,
      outputTokens: 200,
      totalTokens: 5_200,
    })
    store.observabilityRepo.setSessionWatermark('session-hist-gap', 2000, nowMs - 2_000)
    persistedLogs.set('session-hist-gap', [
      {
        seq: 436,
        time: nowMs - 25_000,
        type: 'assistant/message',
        data: {
          turn: 1,
          usage: { inputTokens: 3_000, cacheReadTokens: 37_000, outputTokens: 800, totalTokens: 40_800 },
          message: { content: [{ type: 'text', text: 'hist turn 1' }], source: { provider: 'agy-cli', model: 'gemini-4-neon' } },
        },
      } as unknown as SessionEvent,
      {
        seq: 2000,
        time: nowMs - 2_000,
        type: 'assistant/message',
        data: {
          turn: 2,
          usage: { inputTokens: 1_000, cacheReadTokens: 4_000, outputTokens: 200, totalTokens: 5_200 },
          message: { content: [{ type: 'text', text: 'hist turn 2' }], source: { provider: 'agy-cli', model: 'gemini-4-neon' } },
        },
      } as unknown as SessionEvent,
    ])

    await obs.triggerBackfill()
    // Second backfill must remain strictly idempotent (zero double-counting)
    await obs.triggerBackfill()

    const agg = store.queryObservabilityAggregate({ window: '24h', botId: 'bot-sched', nowMs })
    // 10_200 (origin-only) + 20_500 + 5_600 (late-attr) + 40_800 + 5_200 (hist-gap) = 82_300
    expect(agg.current.totalTokens).toBe(82_300)
    expect(store.db.getMeta('observability_usage_gap_repair_v2')).toBe('1')

    uninstall()
    store.close()
  })

  it('backfills beyond the legacy 400-session cap and reconciles 7-day external usage gaps idempotently', async () => {
    const dataDir = makeTempDir()
    const store = new LarkBridgeStore(dataDir)
    const nowMs = new Date('2026-12-03T15:00:00+08:00').getTime()
    const hourMs = 3_600_000
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(nowMs)
    try {

    store.upsertBot({
      id: 'bot-main',
      name: 'MainBot',
      enabled: true,
      larkAppId: 'cli_main',
      larkAppSecret: 'sec_main',
      defaultWorkingDir: '/tmp/work',
      agentPreset: 'agy',
      model: 'gemini-4-neon',
    })

    // Seed 420 newer empty managed sessions + 1 older session (#421) with persisted tokens
    // to prove the legacy 400-session backfill cap is completely removed.
    for (let i = 0; i < 420; i += 1) {
      store.upsertManagedSession({
        sessionId: `session-filler-${i}`,
        botId: 'bot-main',
        chatId: 'oc_group_1',
        routeKey: `cli_main:oc_group_1:filler:${i}`,
        trigger: 'mention',
        createdAtMs: nowMs - 60_000 + i,
        lastActivityMs: nowMs - 60_000 + i,
      })
    }
    const oldSid = 'session-old-421'
    store.upsertManagedSession({
      sessionId: oldSid,
      botId: 'bot-main',
      chatId: 'oc_group_1',
      routeKey: 'cli_main:oc_group_1:schedule:old-421',
      trigger: 'schedule',
      createdAtMs: nowMs - 3 * 24 * hourMs,
      lastActivityMs: nowMs - 3 * 24 * hourMs,
    })

    const persistedLogs = new Map<string, SessionEvent[]>([
      [
        oldSid,
        [
          {
            seq: 12,
            time: nowMs - 3 * 24 * hourMs + 10_000,
            type: 'assistant/message',
            data: {
              turn: 1,
              usage: {
                inputTokens: 100_000,
                cacheReadTokens: 900_000,
                outputTokens: 5_000,
                totalTokens: 1_005_000,
              },
              message: {
                content: [{ type: 'text', text: 'old turn 1' }],
                source: { provider: 'agy-cli', model: 'gemini-4-neon' },
              },
            },
          } as unknown as SessionEvent,
        ],
      ],
    ])

    // Session A: Agy turn steered across midnight + subagents -> missing 42M on Dec 3,
    // while Turn 1 (8M) on Dec 2 was recorded cleanly.
    const steeredSid = 'session-steered-agy'
    store.upsertManagedSession({
      sessionId: steeredSid,
      botId: 'bot-main',
      chatId: 'oc_group_1',
      routeKey: 'cli_main:oc_group_1:steered',
      trigger: 'mention',
      createdAtMs: nowMs - 20 * hourMs,
      lastActivityMs: nowMs - 10 * hourMs,
    })
    store.upsertExternalSessionLink('agy-ext-steered', steeredSid, 'agy', nowMs - 10 * hourMs)
    const dec2Ts = new Date('2026-12-02T23:50:00+08:00').getTime()
    const dec3Hr0Ts = new Date('2026-12-03T00:30:00+08:00').getTime()
    const dec3Hr1Ts = new Date('2026-12-03T01:15:00+08:00').getTime()
    store.recordUsageEventsBatch([
      {
        id: `step:${steeredSid}:10`,
        timestampMs: dec2Ts,
        recordKind: 'llm_step',
        botId: 'bot-main',
        chatId: 'oc_group_1',
        chatType: 'group',
        sessionId: steeredSid,
        senderId: 'ou_alice',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'agy',
        provider: 'agy-cli',
        model: 'gemini-4-neon',
        outcome: 'completed',
        inputTokens: 200_000,
        cacheReadTokens: 7_750_000,
        outputTokens: 50_000,
        totalTokens: 8_000_000,
      },
      {
        id: `step:${steeredSid}:20`,
        timestampMs: dec3Hr1Ts,
        recordKind: 'llm_step',
        botId: 'bot-main',
        chatId: 'oc_group_1',
        chatType: 'group',
        sessionId: steeredSid,
        senderId: 'ou_alice',
        senderName: 'Alice',
        senderType: 'user',
        trigger: 'mention',
        agentPreset: 'agy',
        provider: 'agy-cli',
        model: 'gemini-4-neon',
        outcome: 'completed',
        inputTokens: 20_000,
        cacheReadTokens: 975_000,
        outputTokens: 5_000,
        totalTokens: 1_000_000,
      },
    ])

    // Session B: Active in-flight turn started at nowMs - 5m; must reconcile prior missed
    // turn (2M at nowMs - 2h) while NOT reconciling the currently active turn (5M at nowMs - 2m)!
    const activeSid = 'session-active-inflight'
    store.upsertManagedSession({
      sessionId: activeSid,
      botId: 'bot-main',
      chatId: 'oc_group_1',
      routeKey: 'cli_main:oc_group_1:active',
      trigger: 'mention',
      createdAtMs: nowMs - 3 * hourMs,
      lastActivityMs: nowMs - 2 * 60_000,
    })
    store.upsertExternalSessionLink('agy-ext-active', activeSid, 'agy', nowMs - 2 * 60_000)

    const fakePersistence = {
      open: async (id: string) => {
        const events = persistedLogs.get(id)
        if (!events) throw new Error('ENOENT')
        return {
          header: { agentPreset: 'agy' },
          read: async (offset = 0, len = 300) => ({ events: events.slice(offset, offset + len) }),
          close: async () => {},
        }
      },
    }

    const fakeCtx = {
      on: () => () => {},
      get: (name: string) => (name === 'sessionPersistence' ? fakePersistence : undefined),
    } as unknown as Context

    const svc = new ObservabilityService({
      ctx: fakeCtx,
      dataDir,
      store,
      startedAtMs: nowMs - 24 * hourMs,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        drained: false,
        activeTurns: [
          {
            id: 'turn-live-1',
            botId: 'bot-main',
            chatId: 'oc_group_1',
            sessionId: activeSid,
            trigger: 'mention',
            startedAtMs: nowMs - 5 * 60_000,
          },
        ],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 1,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: nowMs - 24 * hourMs,
      }),
      getConcurrencyStats: () => ({ activeActors: 1, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 0,
      readExternalUsageLedger: (runtimeId, externalId, opts) => {
        if (runtimeId !== 'agy') return undefined
        if (externalId === 'agy-ext-steered') {
          const all = [
            {
              timestampMs: dec2Ts,
              usage: {
                inputTokens: 200_000,
                cacheReadTokens: 7_750_000,
                outputTokens: 50_000,
                totalTokens: 8_000_000,
              },
            },
            {
              timestampMs: dec3Hr0Ts,
              usage: {
                inputTokens: 500_000,
                cacheReadTokens: 29_400_000,
                outputTokens: 100_000,
                reasoningTokens: 40_000,
                totalTokens: 30_000_000,
              },
            },
            {
              timestampMs: dec3Hr1Ts,
              usage: {
                inputTokens: 220_000,
                cacheReadTokens: 12_725_000,
                outputTokens: 55_000,
                reasoningTokens: 20_000,
                totalTokens: 13_000_000,
              },
            },
          ].filter((e) => (opts?.untilMs === undefined ? true : e.timestampMs < opts.untilMs))
          return {
            externalId,
            entries: all,
            totalUsage: all.reduce(
              (acc, e) => ({
                inputTokens: acc.inputTokens + e.usage.inputTokens,
                outputTokens: acc.outputTokens + e.usage.outputTokens,
                cacheReadTokens: (acc.cacheReadTokens ?? 0) + (e.usage.cacheReadTokens ?? 0),
                reasoningTokens: (acc.reasoningTokens ?? 0) + (e.usage.reasoningTokens ?? 0),
                totalTokens: (acc.totalTokens ?? 0) + (e.usage.totalTokens ?? 0),
              }),
              { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, totalTokens: 0 },
            ),
          }
        }
        if (externalId === 'agy-ext-active') {
          const all = [
            {
              timestampMs: nowMs - 2 * hourMs,
              usage: {
                inputTokens: 50_000,
                cacheReadTokens: 1_940_000,
                outputTokens: 10_000,
                totalTokens: 2_000_000,
              },
            },
            {
              timestampMs: nowMs - 2 * 60_000,
              usage: {
                inputTokens: 100_000,
                cacheReadTokens: 4_880_000,
                outputTokens: 20_000,
                totalTokens: 5_000_000,
              },
            },
          ].filter((e) => (opts?.untilMs === undefined ? true : e.timestampMs < opts.untilMs))
          return {
            externalId,
            entries: all,
            totalUsage: all.reduce(
              (acc, e) => ({
                inputTokens: acc.inputTokens + e.usage.inputTokens,
                outputTokens: acc.outputTokens + e.usage.outputTokens,
                cacheReadTokens: (acc.cacheReadTokens ?? 0) + (e.usage.cacheReadTokens ?? 0),
                totalTokens: (acc.totalTokens ?? 0) + (e.usage.totalTokens ?? 0),
              }),
              { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, totalTokens: 0 },
            ),
          }
        }
        return undefined
      },
    })

    await svc.triggerBackfill()
    // Re-run with meta flag reset to verify strict INSERT OR IGNORE idempotency
    store.db.setMeta('observability_external_usage_reconcile_7d_v1', '0')
    await svc.triggerBackfill()

    const agg7d = store.queryObservabilityAggregate({ window: '7d', botId: 'bot-main', nowMs })
    // Expected:
    //  - oldSid (#421 beyond legacy 400 cap): 1_005_000
    //  - steeredSid: 8_000_000 (Dec 2) + 1_000_000 (recorded Dec 3) + 42_000_000 (reconciled Dec 3) = 51_000_000
    //  - activeSid: 2_000_000 (prior turn only; 5_000_000 live turn excluded via untilMs cap!)
    expect(agg7d.current.totalTokens).toBe(54_005_000)

    // Verify daily rollups match telemetry_usage_events 100%
    const rollupSum = store.db
      .prepare('SELECT SUM(total_tokens) AS tot FROM telemetry_daily_rollups')
      .get() as { tot: number }
    expect(Number(rollupSum.tot)).toBe(54_005_000)

    // Verify sender attribution preserved on reconciled rows
    const aliceRow = agg7d.senderRanking.find((s) => s.senderName === 'Alice')
    expect(aliceRow?.totalTokens).toBe(51_000_000)
    expect(store.db.getMeta('observability_external_usage_reconcile_7d_v1')).toBe('1')
    } finally {
      vi.useRealTimers()
      store.close()
    }
  })

  it('floors 24h heatmap aggregation to 7d with exact SQLite pushdown parity across bot, chat, and sender filters', () => {
    const baseDir = makeTempDir('lark-obs-heatmap-floor-')
    const dataDir = join(baseDir, 'workmate')
    mkdirSync(dataDir, { recursive: true })
    const store = new LarkBridgeStore(dataDir)
    const nowMs = Date.UTC(2026, 11, 4, 11, 20, 0) // 2026-12-04 19:20 CST
    const dayMs = 24 * 3_600_000

    store.upsertBot({
      id: 'bot-hm',
      name: 'Heatmap Bot',
      larkAppId: 'cli_hm_001',
      larkAppSecret: 'sec_hm_001',
      defaultWorkingDir: '/tmp/hm',
      agentPreset: 'codex',
      model: 'gpt-6.1-sol',
    })
    store.upsertSenderProfile({
      botId: 'bot-hm',
      openId: 'ou_hm_alice',
      unionId: 'on_hm_alice',
      name: 'Alice',
      senderType: 'user',
    })

    // Inside 24h window (today)
    const tsToday = nowMs - 2 * 3_600_000
    store.recordUsageEvent({
      id: 'hm:today:in',
      timestampMs: tsToday,
      recordKind: 'inbound',
      botId: 'bot-hm',
      chatId: 'oc_hm_group',
      chatType: 'group',
      sessionId: 'sess-hm-1',
      senderId: 'ou_hm_alice',
      senderName: 'Alice',
      senderType: 'user',
      trigger: 'mention',
      outcome: 'received',
    })
    store.recordUsageEvent({
      id: 'hm:today:step',
      timestampMs: tsToday + 1_000,
      recordKind: 'llm_step',
      botId: 'bot-hm',
      chatId: 'oc_hm_group',
      chatType: 'group',
      sessionId: 'sess-hm-1',
      senderId: 'ou_hm_alice',
      senderName: 'Alice',
      senderType: 'user',
      trigger: 'mention',
      outcome: 'completed',
      totalTokens: 1_200,
    })

    // 3 days ago (outside 24h, inside 7d) - Alice group + Bob p2p + ignored inbound
    const ts3d = nowMs - 3 * dayMs
    store.recordUsageEvent({
      id: 'hm:3d:alice:turn',
      timestampMs: ts3d,
      recordKind: 'turn',
      botId: 'bot-hm',
      chatId: 'oc_hm_group',
      chatType: 'group',
      sessionId: 'sess-hm-2',
      senderId: 'ou_hm_alice',
      senderName: 'Alice',
      senderType: 'user',
      trigger: 'mention',
      outcome: 'replied',
      totalTokens: 3_500,
    })
    store.recordUsageEvent({
      id: 'hm:3d:ignored:in',
      timestampMs: ts3d + 5_000,
      recordKind: 'inbound',
      botId: 'bot-hm',
      chatId: 'oc_hm_group',
      chatType: 'group',
      sessionId: 'sess-hm-2',
      senderId: 'ou_hm_alice',
      senderName: 'Alice',
      senderType: 'user',
      trigger: 'listener',
      outcome: 'ignored',
      totalTokens: 9_999,
    })
    store.recordUsageEvent({
      id: 'hm:3d:bob:p2p',
      timestampMs: ts3d + 3_600_000,
      recordKind: 'proactive',
      botId: 'bot-hm',
      chatId: 'oc_hm_p2p',
      chatType: 'p2p',
      sessionId: 'sess-hm-3',
      senderId: 'ou_hm_bob',
      senderName: 'Bob',
      senderType: 'user',
      trigger: 'reminder',
      outcome: 'completed',
      totalTokens: 800,
    })

    // 10 days ago (outside 7d, inside 30d)
    const ts10d = nowMs - 10 * dayMs
    store.recordUsageEvent({
      id: 'hm:10d:turn',
      timestampMs: ts10d,
      recordKind: 'turn',
      botId: 'bot-hm',
      chatId: 'oc_hm_group',
      chatType: 'group',
      sessionId: 'sess-hm-4',
      senderId: 'ou_hm_alice',
      senderName: 'Alice',
      senderType: 'user',
      trigger: 'mention',
      outcome: 'replied',
      totalTokens: 6_000,
    })

    const agg24h = store.observabilityRepo.queryAggregate({ window: '24h', botId: 'bot-hm', nowMs })
    const agg7d = store.observabilityRepo.queryAggregate({ window: '7d', botId: 'bot-hm', nowMs })
    const agg30d = store.observabilityRepo.queryAggregate({ window: '30d', botId: 'bot-hm', nowMs })

    // 24h KPIs remain strictly scoped to the last 24h while heatmap floors to 7d with exact parity
    expect(agg24h.current.totalTokens).toBe(1_200)
    expect(agg24h.current.inbound).toBe(1)
    expect(agg24h.heatmap.window).toBe('7d')
    expect(agg24h.heatmap).toEqual(agg7d.heatmap)
    expect(agg24h.heatmap.cells.reduce((sum, c) => sum + c.count, 0)).toBe(3)
    expect(agg24h.heatmap.cells.reduce((sum, c) => sum + c.tokens, 0)).toBe(5_500)

    // 30d heatmap follows the wider 30d window and includes the 10-day-old turn
    expect(agg30d.heatmap.window).toBe('30d')
    expect(agg30d.heatmap.cells.reduce((sum, c) => sum + c.count, 0)).toBe(4)
    expect(agg30d.heatmap.cells.reduce((sum, c) => sum + c.tokens, 0)).toBe(11_500)

    // Chat (including __p2p__) and canonical senderId filters keep exact 24h vs 7d heatmap parity
    const p2p24h = store.observabilityRepo.queryAggregate({
      window: '24h',
      botId: 'bot-hm',
      chatId: '__p2p__',
      nowMs,
    })
    const p2p7d = store.observabilityRepo.queryAggregate({
      window: '7d',
      botId: 'bot-hm',
      chatId: '__p2p__',
      nowMs,
    })
    expect(p2p24h.heatmap).toEqual(p2p7d.heatmap)
    expect(p2p24h.heatmap.cells.reduce((sum, c) => sum + c.count, 0)).toBe(1)

    const alice24h = store.observabilityRepo.queryAggregate({
      window: '24h',
      botId: 'bot-hm',
      senderId: 'on_hm_alice',
      nowMs,
    })
    const alice7d = store.observabilityRepo.queryAggregate({
      window: '7d',
      botId: 'bot-hm',
      senderId: 'on_hm_alice',
      nowMs,
    })
    expect(alice24h.heatmap).toEqual(alice7d.heatmap)
    expect(alice24h.heatmap.cells.reduce((sum, c) => sum + c.count, 0)).toBe(2)
    expect(alice24h.heatmap.cells.reduce((sum, c) => sum + c.tokens, 0)).toBe(4_700)

    store.close()
  })

  it('aggregates rolling 12-month and per-month 7x24 activity matrix with streaks, peak cell, and daily-rollup fallback', () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)

    // Anchor at 2026-06-15 15:30 local time (spans 2025-07 .. 2026-06)
    const nowMs = new Date(2026, 5, 15, 15, 30, 0).getTime()
    const mkTs = (year: number, month1: number, day: number, hour: number, min = 15) =>
      new Date(year, month1 - 1, day, hour, min, 0).getTime()

    // June 2026: 3-day active streak (13, 14, 15) + peak on 2026-06-15 14:xx (Monday)
    store.recordUsageEvent({
      id: 'am-jun-13',
      timestampMs: mkTs(2026, 6, 13, 10),
      recordKind: 'turn',
      botId: 'bot-am',
      outcome: 'replied',
      totalTokens: 1_000,
    })
    store.recordUsageEvent({
      id: 'am-jun-14',
      timestampMs: mkTs(2026, 6, 14, 10),
      recordKind: 'turn',
      botId: 'bot-am',
      outcome: 'replied',
      totalTokens: 2_000,
    })
    store.recordUsageEvent({
      id: 'am-jun-15-a',
      timestampMs: mkTs(2026, 6, 15, 14, 10),
      recordKind: 'inbound',
      botId: 'bot-am',
      outcome: 'received',
    })
    store.recordUsageEvent({
      id: 'am-jun-15-b',
      timestampMs: mkTs(2026, 6, 15, 14, 12),
      recordKind: 'turn',
      botId: 'bot-am',
      outcome: 'replied',
      totalTokens: 3_000,
    })
    // Ignored inbound must not affect activity count or tokens
    store.recordUsageEvent({
      id: 'am-jun-15-ignored',
      timestampMs: mkTs(2026, 6, 15, 14, 20),
      recordKind: 'inbound',
      botId: 'bot-am',
      outcome: 'ignored',
      totalTokens: 9_999,
    })

    // March 2026: 5-day streak (1..5) to verify longestStreakDays > currentStreakDays
    for (let day = 1; day <= 5; day += 1) {
      store.recordUsageEvent({
        id: `am-mar-${day}`,
        timestampMs: mkTs(2026, 3, day, 9),
        recordKind: 'turn',
        botId: 'bot-am',
        outcome: 'replied',
        totalTokens: 500,
      })
    }

    // Legacy >90d daily rollup without hourly rows (2025-10-10) should still surface in year/month totals
    store.db
      .prepare(
        `INSERT INTO telemetry_daily_rollups (
           day_key, bot_id, chat_id, model, trigger,
           inbound_count, replied_count, silent_count, ignored_count, error_count,
           triage_count, triage_quick_count, triage_handoff_count, triage_silent_count, triage_fallback_count,
           llm_steps, tool_calls, tool_errors,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, total_tokens,
           latency_sum_ms, latency_count, latency_max_ms
         ) VALUES ('2025-10-10', 'bot-am', '', '', 'mention', 4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8000, 0, 0, 0)`,
      )
      .run()

    const yearMatrix = store.queryObservabilityActivityMatrix({ nowMs })
    expect(yearMatrix.scope).toBe('year')
    expect(yearMatrix.selectedMonth).toBeNull()
    expect(yearMatrix.rangeStartMonth).toBe('2025-07')
    expect(yearMatrix.rangeEndMonth).toBe('2026-06')
    expect(yearMatrix.months).toHaveLength(12)
    expect(yearMatrix.cells).toHaveLength(168)
    expect(yearMatrix.rangeEndDay).toBe('2026-06-15')
    expect(yearMatrix.days.length).toBeGreaterThanOrEqual(9)
    expect(yearMatrix.days.find((d) => d.dayKey === '2026-06-15')).toMatchObject({
      count: 2,
      tokens: 3_000,
    })
    expect(yearMatrix.days.find((d) => d.dayKey === '2025-10-10')).toMatchObject({
      count: 8,
      tokens: 8_000,
    })
    expect(yearMatrix.summary.activeDays).toBe(9) // 3 in Jun + 5 in Mar + 1 in Oct 2025
    expect(yearMatrix.summary.currentStreakDays).toBe(3)
    expect(yearMatrix.summary.longestStreakDays).toBe(5)
    expect(yearMatrix.summary.totalTokens).toBe(16_500)
    // 2026-06-15 is Monday (dayOfWeek = 0), hour 14 has count 2
    expect(yearMatrix.summary.peakCell).toEqual({
      dayOfWeek: 0,
      hour: 14,
      count: 2,
      tokens: 3_000,
    })

    const octMonth = yearMatrix.months.find((m) => m.monthKey === '2025-10')
    expect(octMonth).toMatchObject({ activeDays: 1, count: 8, tokens: 8_000 })

    // Per-month slice for March 2026
    const marchMatrix = store.queryObservabilityActivityMatrix({ month: '2026-03', nowMs })
    expect(marchMatrix.scope).toBe('month')
    expect(marchMatrix.selectedMonth).toBe('2026-03')
    expect(marchMatrix.summary.activeDays).toBe(5)
    expect(marchMatrix.summary.totalDays).toBe(31)
    expect(marchMatrix.summary.currentStreakDays).toBe(0)
    expect(marchMatrix.summary.longestStreakDays).toBe(5)
    expect(marchMatrix.summary.totalCount).toBe(5)
    expect(marchMatrix.summary.totalTokens).toBe(2_500)

    // Invalid or out-of-range month gracefully falls back to rolling year
    const fallback = store.queryObservabilityActivityMatrix({ month: '2020-01', nowMs })
    expect(fallback.scope).toBe('year')
    expect(fallback.selectedMonth).toBeNull()

    store.close()
  })

  it('backfills telemetry_hourly_rollups idempotently from pre-existing usage events and exposes all active groups in cockpit', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)

    const nowMs = new Date(2026, 5, 15, 11, 0, 0).getTime()
    // Simulate legacy database upgraded to v21: rows exist in telemetry_usage_events, hourly rollups empty
    store.recordUsageEvent({
      id: 'legacy-ev-1',
      timestampMs: nowMs,
      recordKind: 'turn',
      botId: 'bot-bf',
      outcome: 'replied',
      totalTokens: 4_200,
    })
    store.db.prepare('DELETE FROM telemetry_hourly_rollups').run()
    store.db.prepare("DELETE FROM kv_meta WHERE key = 'observability_hourly_rollup_backfill_v1'").run()
    store.close()

    // Reopen fresh store to verify idempotent one-shot backfill
    const reopened = new LarkBridgeStore(dir)
    const matrix = reopened.queryObservabilityActivityMatrix({ nowMs })
    expect(matrix.summary.totalCount).toBe(1)
    expect(matrix.summary.totalTokens).toBe(4_200)
    expect(matrix.summary.activeDays).toBe(1)

    // Cockpit topGroups must return ALL active groups without truncating at 8
    reopened.upsertBot({
      id: 'bot-bf',
      name: 'Bot BF',
      larkAppId: 'cli_test_bf',
      larkAppSecret: 'sec_test',
      defaultWorkingDir: dir,
      workspaceName: 'ws-demo',
      agentPreset: 'codex',
      enabled: true,
    })
    for (let i = 1; i <= 12; i += 1) {
      reopened.recordMetric({
        botId: 'bot-bf',
        chatId: `oc_group_${i}`,
        chatName: `测试群 ${i}`,
        kind: 'inbound',
        now: nowMs + i * 1_000,
      })
    }
    const cockpit = reopened.buildCockpit(
      [
        {
          botId: 'bot-bf',
          name: 'Bot BF',
          larkAppId: 'cli_test_bf',
          enabled: true,
          connected: true,
          reconnecting: false,
        },
      ],
      (sid) => `/s/${sid}`,
      nowMs + 20_000,
    )
    expect(cockpit.topGroups).toHaveLength(12)

    // Route handler GET /observability/activity-matrix returns expected payload under ops_read
    const manager = {
      getObservabilityActivityMatrix: (opts: { month?: string; botId?: string }) =>
        reopened.queryObservabilityActivityMatrix({ ...opts, nowMs }),
    }
    const res = await dispatchLarkApiRequest({} as never, manager as never, {
      method: 'GET',
      path: '/observability/activity-matrix?month=2026-06',
      principalKind: 'owner',
      isCliAuthenticated: false,
      isOperatorAuthenticated: false,
    })
    expect(res.status).toBe(200)
    expect((res.payload as { scope?: string; selectedMonth?: string }).scope).toBe('month')
    expect((res.payload as { selectedMonth?: string }).selectedMonth).toBe('2026-06')

    // Memory & proactive detailed observability breakdown
    const m1 = reopened.upsertMemoryEntry(
      {
        botId: 'bot-bf',
        scope: 'bot',
        type: 'feedback',
        title: '发布前先跑隔离 E2E',
        content: '每次合入前必须在隔离环境完成实测。',
        pinned: true,
      },
      nowMs - 30 * 60_000,
    )
    reopened.upsertMemoryEntry(
      {
        botId: 'bot-bf',
        scope: 'workspace',
        scopeId: 'ws-demo',
        type: 'project',
        title: '观测枢采用 53 周日历热力图',
        content: '概览页顶部 4 卡加全年日历网格。',
      },
      nowMs - 20 * 60_000,
    )
    reopened.recordMemoryRecalls([m1.entry.id], nowMs - 10 * 60_000)
    reopened.recordMemoryRecalls([m1.entry.id], nowMs - 5 * 60_000)

    const memDetail = reopened.getMemoryObservabilityDetail({
      botId: 'bot-bf',
      fromMs: nowMs - 24 * 3_600_000,
      toMs: nowMs + 60_000,
    })
    expect(memDetail.activeCount).toBe(2)
    expect(memDetail.pinnedCount).toBe(1)
    expect(memDetail.createdInWindow).toBe(2)
    expect(memDetail.recalledEntriesCount).toBe(1)
    expect(memDetail.recallCoveragePct).toBe(50)
    expect(memDetail.byType).toEqual({ feedback: 1, project: 1, user: 0, reference: 0 })
    expect(memDetail.byScope).toEqual({ bot: 1, workspace: 1, chat: 0 })
    expect(memDetail.topRecalled).toHaveLength(1)
    expect(memDetail.topRecalled[0]).toMatchObject({
      title: '发布前先跑隔离 E2E',
      recallCount: 2,
      pinned: true,
    })

    reopened.close()
  })

  it('eliminates raw Feishu IDs and internal synthetic chats across topGroups, chatRanking, recentEvents, and peerCollab', async () => {
    const dir = makeTempDir('workmate-obs-raw-ids-')
    const store = new LarkBridgeStore(dir)
    const nowMs = Date.now()

    store.upsertBot({
      id: 'bot-alpha',
      name: 'Alpha',
      larkAppId: 'cli_test_alpha',
      larkAppSecret: 'sec_test_alpha',
      defaultWorkingDir: '/tmp/alpha',
    })
    store.upsertBot({
      id: 'bot-beta',
      name: 'Beta',
      larkAppId: 'cli_test_beta',
      larkAppSecret: 'sec_test_beta',
      defaultWorkingDir: '/tmp/beta',
    })
    // Only Bot Beta has the group configured with a readable name; Bot Alpha does not.
    store.upsertGroup({
      key: 'bot-beta:oc_shared_demo',
      botId: 'bot-beta',
      chatId: 'oc_shared_demo',
      chatName: '研发交付群',
    })

    // 1. Internal dream:internal must be blocked from group_traffic and filtered from topGroups even if legacy row exists
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'dream:internal',
      kind: 'replied',
    })
    store.db
      .prepare(
        `INSERT OR REPLACE INTO group_traffic (key, bot_id, chat_id, chat_name, inbound_total, replied_total, last_active_ms)
         VALUES (?, ?, ?, ?, 0, 1, ?)`,
      )
      .run('bot-alpha:dream:internal', 'bot-alpha', 'dream:internal', 'dream:internal', nowMs)

    // 2. P2P chat with raw oc_ stored in group_traffic + human sender in telemetry_usage_events
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'oc_p2p_demo_001',
      kind: 'inbound',
    })
    store.recordUsageEvent({
      id: 'ev-p2p-1',
      timestampMs: nowMs - 10_000,
      recordKind: 'inbound',
      botId: 'bot-alpha',
      chatId: 'oc_p2p_demo_001',
      chatType: 'p2p',
      sessionId: 'sess-p2p-1',
      senderId: 'ou_user_demo_001',
      senderName: '林晓',
      senderType: 'user',
      trigger: 'p2p',
    })
    // Simulate a mixed legacy row on the same P2P chat with blank/group chat_type
    store.recordUsageEvent({
      id: 'ev-p2p-2',
      timestampMs: nowMs - 9_000,
      recordKind: 'llm_step',
      botId: 'bot-alpha',
      chatId: 'oc_p2p_demo_001',
      chatType: 'group',
      sessionId: 'sess-p2p-1',
      senderId: 'ou_user_demo_001',
      senderName: '',
      senderType: 'user',
      trigger: 'p2p',
      totalTokens: 12_000,
    })

    // 3. Cross-bot group name fallback for Bot Alpha
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'oc_shared_demo',
      kind: 'inbound',
    })
    store.recordUsageEvent({
      id: 'ev-grp-shared',
      timestampMs: nowMs - 8_000,
      recordKind: 'inbound',
      botId: 'bot-alpha',
      chatId: 'oc_shared_demo',
      chatType: 'group',
      sessionId: 'sess-shared-1',
      totalTokens: 5_000,
    })

    // 4. Completely unknown group must fall back to 未命名群聊, never raw oc_
    store.recordMetric({
      botId: 'bot-alpha',
      chatId: 'oc_unknown_demo_999',
      kind: 'inbound',
    })
    store.recordUsageEvent({
      id: 'ev-grp-unk',
      timestampMs: nowMs - 7_000,
      recordKind: 'inbound',
      botId: 'bot-alpha',
      chatId: 'oc_unknown_demo_999',
      chatType: 'group',
      sessionId: 'sess-unk-1',
      totalTokens: 2_000,
    })

    // 5. Legacy lifecycle & error audit events with raw cli_* app ID
    store.recordEvent({
      botId: 'bot-alpha',
      kind: 'lifecycle',
      summary: '长连接已就绪（cli_test_alpha）',
    })
    store.recordEvent({
      botId: 'bot-alpha',
      kind: 'error',
      summary: '长连接异常终止（cli_test_alpha）：network reset',
    })

    const cockpit = store.buildCockpit(
      [
        {
          botId: 'bot-alpha',
          name: 'Alpha',
          larkAppId: 'cli_test_alpha',
          enabled: true,
          connected: true,
          reconnecting: false,
        },
        {
          botId: 'bot-beta',
          name: 'Beta',
          larkAppId: 'cli_test_beta',
          enabled: true,
          connected: true,
          reconnecting: false,
        },
      ],
      (sid) => `/s/${sid}`,
      nowMs,
    )

    expect(cockpit.topGroups.some((g) => g.chatId === 'dream:internal')).toBe(false)
    expect(cockpit.topGroups.every((g) => !/^oc_/.test(g.chatName))).toBe(true)
    const p2pGroup = cockpit.topGroups.find((g) => g.chatId === 'oc_p2p_demo_001')
    expect(p2pGroup).toMatchObject({ chatType: 'p2p', chatName: '私聊 · 林晓' })
    const sharedGroup = cockpit.topGroups.find((g) => g.chatId === 'oc_shared_demo')
    expect(sharedGroup).toMatchObject({ chatType: 'group', chatName: '研发交付群' })
    const unknownGroup = cockpit.topGroups.find((g) => g.chatId === 'oc_unknown_demo_999')
    expect(unknownGroup).toMatchObject({ chatType: 'group', chatName: '未命名群聊' })

    const lifecycleEv = cockpit.recentEvents.find((e) => e.kind === 'lifecycle')
    expect(lifecycleEv?.summary).toBe('长连接已就绪（Alpha）')
    const errorEv = cockpit.recentEvents.find((e) => e.kind === 'error')
    expect(errorEv?.summary).toBe('长连接异常终止（Alpha）：network reset')

    const obsSvc = new ObservabilityService({
      ctx: { on: () => () => {}, get: () => undefined } as unknown as Context,
      dataDir: dir,
      store,
      startedAtMs: nowMs - 60_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        drained: true,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        totalInFlight: 0,
        persistedPendingTurns: 0,
        pid: process.pid,
        startedAtMs: nowMs - 60_000,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 0,
      listKnownRuntimePresets: () => [],
    })
    try {
      const obsPayload = await obsSvc.getPayload({ window: '24h' })
      const recentErrorEv = obsPayload.technical.errors.recent.find((e) => e.botId === 'bot-alpha')
      expect(recentErrorEv?.summary).toBe('长连接异常终止（Alpha）：network reset')
    } finally {
      obsSvc.dispose()
    }

    const agg = store.queryObservabilityAggregate({ window: '24h', nowMs })
    expect(agg.chatRanking.every((c) => !/^oc_/.test(c.chatName) && !c.chatName.includes('demo_001'))).toBe(true)
    const rankedP2p = agg.chatRanking.find((c) => c.chatId === 'oc_p2p_demo_001')
    expect(rankedP2p).toMatchObject({ chatType: 'p2p', chatName: '私聊 · 林晓' })
    const rankedShared = agg.chatRanking.find((c) => c.chatId === 'oc_shared_demo')
    expect(rankedShared).toMatchObject({ chatType: 'group', chatName: '研发交付群' })
    const rankedUnknown = agg.chatRanking.find((c) => c.chatId === 'oc_unknown_demo_999')
    expect(rankedUnknown).toMatchObject({ chatType: 'group', chatName: '未命名群聊' })

    // 6. Peer collab SQL-aggregated routes & readable chatName
    store.recordPeerCollabEvent({
      kind: 'handoff',
      mode: 'local',
      chatId: 'oc_shared_demo',
      fromBotId: 'bot-alpha',
      toBotId: 'bot-beta',
      status: 'ok',
      summary: '交棒执行',
      createdAtMs: nowMs - 5_000,
    })
    store.recordPeerCollabEvent({
      kind: 'ask',
      mode: 'local',
      chatId: 'oc_shared_demo',
      fromBotId: 'bot-alpha',
      toBotId: 'bot-beta',
      status: 'timeout',
      durationMs: 12_000,
      summary: '同机问询超时',
      createdAtMs: nowMs - 4_000,
    })
    const collab = store.summarizePeerCollab({ sinceMs: nowMs - 60_000 })
    expect(collab.routes).toHaveLength(1)
    expect(collab.routes[0]).toMatchObject({
      fromBotName: 'Alpha',
      toBotName: 'Beta',
      total: 2,
      handoff: 1,
      ask: 1,
      timeout: 1,
      avgAskDurationMs: 12_000,
    })
    expect(collab.recent[0]?.chatName).toBe('研发交付群')

    store.close()
  })

  it('caches storageStats across regular observability polls and skips PRAGMA integrity_check unless refreshStorage=true', async () => {
    const dataDir = makeTempDir('lark-obs-hotpath-cache-')
    const store = new LarkBridgeStore(dataDir)
    const storageStatsSpy = vi.spyOn(store, 'getStorageStats')
    const integritySpy = vi.spyOn(store, 'runIntegrityCheck')
    const obsSvc = new ObservabilityService({
      ctx: { on: () => () => {} } as unknown as Context,
      dataDir,
      store,
      startedAtMs: Date.now() - 10_000,
      enableBackgroundTimers: false,
      listBotStatuses: () => [],
      getTransportDiagnostics: () => undefined,
      listSplitBrainAlerts: () => [],
      getLifecycleStatus: () => ({
        phase: 'running',
        draining: false,
        activeTurns: [],
        activeTriageCount: 0,
        activeRemindersCount: 0,
        activeDreamingCount: 0,
        persistedPendingTurns: 0,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
      getDiagnosticAlerts: () => [],
      getConfiguredScheduleCount: () => 0,
    })

    try {
      // Three consecutive regular polls reuse cached storageStats (1 call total) and never invoke runIntegrityCheck
      const p1 = await obsSvc.getPayload({ window: '24h' })
      const p2 = await obsSvc.getPayload({ window: '24h' })
      const p3 = await obsSvc.getPayload({ window: '24h' })
      expect(p1.technical.storage.integrityOk).toBe(true)
      expect(p2.technical.storage.schemaVersion).toBe(p1.technical.storage.schemaVersion)
      expect(p3.technical.storage.dbBytes).toBe(p1.technical.storage.dbBytes)
      expect(storageStatsSpy).toHaveBeenCalledTimes(1)
      expect(integritySpy).toHaveBeenCalledTimes(0)

      // Explicit refreshStorage=true bypasses cache and runs fresh integrity check once
      const refreshed = await obsSvc.getPayload({ window: '24h', refreshStorage: true })
      expect(refreshed.technical.storage.integrityOk).toBe(true)
      expect(storageStatsSpy).toHaveBeenCalledTimes(2)
      expect(integritySpy).toHaveBeenCalledTimes(1)
    } finally {
      obsSvc.dispose()
      store.close()
    }
  })
})
