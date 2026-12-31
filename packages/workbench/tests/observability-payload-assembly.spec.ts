import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { LarkBotStatus, TransportDiagnosticsSnapshot } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ObservabilityService, type ObservabilityServiceHost } from '../src/observability-service.js'
import { P2P_CHAT_FILTER_VALUE } from '../src/storage/observability-repo.js'
import { LarkBridgeStore } from '../src/store.js'
import type { LarkAuditEvent, LarkDreamSession, LarkSessionBinding } from '../src/types.js'
import { errorAttributionCases } from './observability-error-cases.js'

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []

function makeStoreFixture(prefix = 'workmate-obs-assembly-'): {
  readonly dataDir: string
  readonly store: LarkBridgeStore
} {
  const baseDir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(baseDir)
  const dataDir = join(baseDir, 'workmate')
  mkdirSync(dataDir, { recursive: true })
  const store = new LarkBridgeStore(dataDir)
  openStores.push(store)
  return { dataDir, store }
}

function makeService(
  dataDir: string,
  store: LarkBridgeStore,
  nowMs: number,
  overrides: Partial<ObservabilityServiceHost> = {},
): ObservabilityService {
  const fakeCtx = { get: () => undefined } as unknown as Context
  return new ObservabilityService({
    ctx: fakeCtx,
    dataDir,
    store,
    startedAtMs: nowMs - 3_600_000,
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
      startedAtMs: nowMs - 3_600_000,
    }),
    getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
    getDiagnosticAlerts: () => [],
    getConfiguredScheduleCount: () => 0,
    ...overrides,
  })
}

function seedBot(
  store: LarkBridgeStore,
  input: {
    readonly id: string
    readonly name: string
    readonly appId: string
    readonly enabled?: boolean
  },
): void {
  store.upsertBot({
    id: input.id,
    name: input.name,
    enabled: input.enabled ?? true,
    larkAppId: input.appId,
    larkAppSecret: `sec_${input.id}`,
    defaultWorkingDir: `/Users/demo/${input.id}`,
    agentPreset: 'codex',
    model: 'gpt-5.4',
  })
}

function seedBinding(
  store: LarkBridgeStore,
  input: Partial<LarkSessionBinding> & {
    readonly routeKey: string
    readonly sessionId: string
    readonly botId: string
    readonly chatId: string
    readonly nowMs: number
  },
): void {
  store.upsertBinding({
    routeKey: input.routeKey,
    sessionId: input.sessionId,
    botId: input.botId,
    larkAppId: input.larkAppId ?? `cli_${input.botId}`,
    chatType: input.chatType ?? 'group',
    chatId: input.chatId,
    ...(input.chatName ? { chatName: input.chatName } : {}),
    ...(input.userOpenId ? { userOpenId: input.userOpenId } : {}),
    workspaceName: 'demo',
    agentPreset: 'codex',
    model: 'gpt-5.4',
    workingDir: '/Users/demo/project',
    trigger: input.trigger ?? 'mention',
    createdAtMs: input.createdAtMs ?? input.nowMs - 60_000,
    lastActivityMs: input.lastActivityMs ?? input.nowMs - 10_000,
  })
}

function insertAuditEventRow(
  store: LarkBridgeStore,
  event: {
    readonly id: string
    readonly timestampMs: number
    readonly botId: string
    readonly botName?: string
    readonly chatId?: string
    readonly chatName?: string
    readonly sessionId?: string
    readonly kind: LarkAuditEvent['kind']
    readonly summary: string
  },
): void {
  store.db
    .prepare(
      `INSERT INTO audit_events (
         id, timestamp_ms, bot_id, bot_name, chat_id, chat_name,
         route_key, session_id, trace_id, duration_ms, kind, summary
       ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, ?, ?)`,
    )
    .run(
      event.id,
      event.timestampMs,
      event.botId,
      event.botName ?? null,
      event.chatId ?? null,
      event.chatName ?? null,
      event.sessionId ?? null,
      event.kind,
      event.summary,
    )
}

function seedDreamSession(
  store: LarkBridgeStore,
  overrides: Partial<LarkDreamSession> & {
    readonly sessionId: string
    readonly botId: string
    readonly dateKey: string
    readonly lastActivityMs: number
  },
): void {
  store.upsertDreamSession({
    workspaceName: 'demo',
    workingDir: '/Users/demo/project',
    agentPreset: 'codex',
    status: 'succeeded',
    outcome: 'memory_updated',
    processedCount: 3,
    createdAtMs: overrides.lastActivityMs - 30_000,
    ...overrides,
  })
}

afterEach(() => {
  while (openStores.length > 0) {
    const store = openStores.pop()
    if (store?.isOpen) store.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('ObservabilityService.getPayload assembly contracts', () => {
  it('uses the same error codes for live metrics and backfilled audits, preserving explicit codes', async () => {
    const { dataDir, store } = makeStoreFixture()
    const nowMs = store.getObservabilityInstalledAtMs()
    const event = { botId: 'bot-a', kind: 'error' } as const
    const expectedCounts: Record<string, number> = { delivery_error: 1, timeout: 1 }
    for (const [id, [summary, code]] of errorAttributionCases.entries()) {
      expectedCounts[code] = (expectedCounts[code] ?? 0) + 2
      store.recordMetric({
        ...event,
        sessionId: `live-${id}`,
        now: nowMs,
        errorCode: '  ',
        errorSummary: summary,
      })
      insertAuditEventRow(store, {
        ...event,
        id: `audit-${id}`,
        sessionId: `past-${id}`,
        timestampMs: nowMs - 1000,
        summary,
      })
    }
    store.recordMetric({
      ...event,
      sessionId: 'explicit',
      now: nowMs,
      errorCode: 'delivery_error',
      errorSummary: 'HTTP 401',
    })

    // A previously assigned code must survive both the initial audit backfill and a reopen.
    store.recordMetric({
      ...event,
      sessionId: 'explicit-timeout',
      now: nowMs,
      errorCode: 'timeout',
      errorSummary: 'Plugin not installed: HTTP 403',
    })

    async function checkRecords(currentStore: LarkBridgeStore) {
      const svc = makeService(dataDir, currentStore, nowMs)
      const payload = await svc.getPayload({ window: '24h', nowMs: nowMs + 1 })
      svc.dispose()
      const rows = currentStore.db.prepare(
        "SELECT session_id, error_code FROM telemetry_usage_events WHERE outcome = 'error'",
      ).all()
      expect(rows).toHaveLength(2 * errorAttributionCases.length + 2)
      const codes = Object.fromEntries(rows.map((row) => [row.session_id, row.error_code]))
      for (const [id, [summary, code]] of errorAttributionCases.entries()) {
        expect(codes[`live-${id}`], summary).toBe(code)
        expect(codes[`past-${id}`], summary).toBe(code)
      }
      expect(codes.explicit).toBe('delivery_error')
      expect(codes['explicit-timeout']).toBe('timeout')
      const counts = Object.fromEntries(payload.technical.errors.breakdown.map((e) => [e.code, e.count]))
      expect(counts).toEqual(expectedCounts)
    }

    await checkRecords(store)
    store.close()
    const reopened = new LarkBridgeStore(dataDir)
    openStores.push(reopened)
    await checkRecords(reopened)
  })

  it('pre-aggregates activeBindings accurately per bot and per (botId, chatId) and filters liveBindings', async () => {
    const { dataDir, store } = makeStoreFixture()
    const nowMs = Date.UTC(2026, 11, 17, 10, 0, 0)

    seedBot(store, { id: 'bot-a', name: 'Alpha', appId: 'cli_alpha', enabled: true })
    seedBot(store, { id: 'bot-b', name: 'Beta', appId: 'cli_beta', enabled: true })
    seedBot(store, { id: 'bot-idle', name: 'Gamma', appId: 'cli_gamma', enabled: false })

    store.upsertGroup({ botId: 'bot-a', chatId: 'oc_room_a', chatName: 'Room A', enabled: true })
    store.upsertGroup({ botId: 'bot-b', chatId: 'oc_room_b', chatName: 'Room B', enabled: true })
    store.upsertGroup({ botId: 'bot-a', chatId: 'oc_shared', chatName: 'Shared Room', enabled: true })
    store.upsertGroup({ botId: 'bot-b', chatId: 'oc_shared', chatName: 'Shared Room', enabled: true })

    // Bindings:
    // - bot-a -> 2 in oc_room_a, 1 in oc_shared, 1 P2P (via chatType) => total 4
    // - bot-b -> 1 in oc_room_b, 2 in oc_shared, 1 P2P (via trigger)  => total 4
    seedBinding(store, {
      routeKey: 'rk-1',
      sessionId: 'sess-a-1',
      botId: 'bot-a',
      chatId: 'oc_room_a',
      userOpenId: 'ou_alice',
      nowMs,
    })
    seedBinding(store, {
      routeKey: 'rk-2',
      sessionId: 'sess-a-2',
      botId: 'bot-a',
      chatId: 'oc_room_a',
      userOpenId: 'ou_bob',
      nowMs,
    })
    seedBinding(store, {
      routeKey: 'rk-3',
      sessionId: 'sess-a-3',
      botId: 'bot-a',
      chatId: 'oc_shared',
      userOpenId: 'ou_alice',
      nowMs,
    })
    seedBinding(store, {
      routeKey: 'rk-4',
      sessionId: 'sess-a-p2p',
      botId: 'bot-a',
      chatId: 'oc_p2p_a',
      chatType: 'p2p',
      trigger: 'mention',
      userOpenId: 'ou_carol',
      nowMs,
    })
    seedBinding(store, {
      routeKey: 'rk-5',
      sessionId: 'sess-b-1',
      botId: 'bot-b',
      chatId: 'oc_room_b',
      userOpenId: 'ou_alice',
      nowMs,
    })
    seedBinding(store, {
      routeKey: 'rk-6',
      sessionId: 'sess-b-2',
      botId: 'bot-b',
      chatId: 'oc_shared',
      nowMs,
    })
    seedBinding(store, {
      routeKey: 'rk-7',
      sessionId: 'sess-b-3',
      botId: 'bot-b',
      chatId: 'oc_shared',
      nowMs,
    })
    seedBinding(store, {
      routeKey: 'rk-8',
      sessionId: 'sess-b-p2p',
      botId: 'bot-b',
      chatId: 'oc_p2p_b',
      chatType: 'group',
      trigger: 'p2p',
      userOpenId: 'ou_dave',
      nowMs,
    })

    // Seed telemetry so all bots & chats appear in rankings and senderId matches sess-b-2 via telemetry
    const usageBase = {
      timestampMs: nowMs - 1_800_000,
      recordKind: 'llm_step' as const,
      chatType: 'group' as const,
      trigger: 'mention',
      agentPreset: 'codex',
      provider: 'openai',
      model: 'gpt-5.4',
      outcome: 'completed',
    }
    store.recordUsageEvent({
      ...usageBase,
      id: 'step:a:room_a',
      botId: 'bot-a',
      chatId: 'oc_room_a',
      sessionId: 'sess-a-1',
      senderId: 'ou_alice',
      inputTokens: 500,
      outputTokens: 100,
    })
    store.recordUsageEvent({
      ...usageBase,
      id: 'step:a:shared',
      botId: 'bot-a',
      chatId: 'oc_shared',
      sessionId: 'sess-a-3',
      senderId: 'ou_alice',
      inputTokens: 200,
      outputTokens: 50,
    })
    store.recordUsageEvent({
      ...usageBase,
      id: 'step:b:room_b',
      botId: 'bot-b',
      chatId: 'oc_room_b',
      sessionId: 'sess-b-1',
      senderId: 'ou_bob',
      inputTokens: 1200,
      outputTokens: 300,
    })
    store.recordUsageEvent({
      ...usageBase,
      id: 'step:b:shared',
      botId: 'bot-b',
      chatId: 'oc_shared',
      sessionId: 'sess-b-2',
      senderId: 'ou_alice',
      inputTokens: 300,
      outputTokens: 100,
    })

    const statuses: LarkBotStatus[] = [
      {
        botId: 'bot-a',
        name: 'Alpha',
        larkAppId: 'cli_alpha',
        enabled: true,
        connected: true,
        activeBindings: 99, // Must reflect actual store bindings count, not status hint
      },
      {
        botId: 'bot-b',
        name: 'Beta',
        larkAppId: 'cli_beta',
        enabled: true,
        connected: false,
        activeBindings: 99,
      },
    ]
    const diags: Record<string, TransportDiagnosticsSnapshot> = {
      'bot-a': {
        ackP50Ms: 40,
        ackP95Ms: 120,
        ackSamples: 5,
        sdkErrors: [{ timestampMs: nowMs, level: 'error', message: 'e1' }],
      },
      'bot-b': { ackP50Ms: 80, ackP95Ms: 250, ackSamples: 3, sdkErrors: [] },
    }
    const svc = makeService(dataDir, store, nowMs, {
      listBotStatuses: () => statuses,
      getTransportDiagnostics: (id) => diags[id],
      listSplitBrainAlerts: () => [
        {
          botId: 'bot-b',
          botName: 'Beta',
          reason: 'duplicate',
          detectedAtMs: nowMs - 5_000,
          recentErrorCount: 2,
          active: true,
        },
      ],
    })

    const full = await svc.getPayload({ window: '24h', nowMs })
    expect(full.product.sessions.liveBindings).toBe(8)

    // connections.bots sorted by name (Alpha, Beta, Gamma); botRanking sorted by totalTokens desc (Beta > Alpha > Gamma)
    expect(full.technical.connections.bots.map((b) => [b.botId, b.activeBindings])).toEqual([
      ['bot-a', 4],
      ['bot-b', 4],
      ['bot-idle', 0],
    ])
    expect(full.product.botRanking.map((b) => [b.botId, b.activeBindings])).toEqual([
      ['bot-b', 4],
      ['bot-a', 4],
      ['bot-idle', 0],
    ])
    expect(full.technical.connections.onlineBots).toBe(1)
    expect(full.technical.connections.enabledBots).toBe(2)
    expect(full.technical.connections.totalBots).toBe(3)
    expect(full.technical.connections.avgAckP50Ms).toBe(60)
    expect(full.technical.connections.maxAckP95Ms).toBe(250)
    expect(full.technical.connections.totalSdkErrors).toBe(1)
    expect(full.technical.connections.splitBrainCount).toBe(1)

    // All-bots view merges shared physical chats (oc_shared) by chatId and sums activeBindings
    const chatById = new Map(full.product.chatRanking.map((row) => [row.chatId, row]))
    expect(chatById.get('oc_room_a')?.activeBindings).toBe(2)
    expect(chatById.get('oc_room_b')?.activeBindings).toBe(1)
    expect(chatById.get('oc_shared')?.activeBindings).toBe(3)
    expect(chatById.get('oc_shared')?.totalTokens).toBe(650)
    expect(chatById.get('oc_shared')?.botId).toBe('bot-b')
    expect(chatById.get('oc_shared')?.botIds).toEqual(['bot-a', 'bot-b'])

    // Filter liveBindings by botId, chatId, P2P, and senderId (both matchedSessionIds and userOpenId)
    const byBot = await svc.getPayload({ window: '24h', botId: 'bot-a', nowMs })
    expect(byBot.product.sessions.liveBindings).toBe(4)
    expect(byBot.technical.connections.bots.map((b) => b.botId)).toEqual(['bot-a'])
    const byBotShared = byBot.product.chatRanking.find((row) => row.chatId === 'oc_shared')
    expect(byBotShared?.botId).toBe('bot-a')
    expect(byBotShared?.activeBindings).toBe(1)
    expect(byBotShared?.totalTokens).toBe(250)

    const byChat = await svc.getPayload({ window: '24h', chatId: 'oc_shared', nowMs })
    expect(byChat.product.sessions.liveBindings).toBe(3)

    const byP2p = await svc.getPayload({ window: '24h', chatId: P2P_CHAT_FILTER_VALUE, nowMs })
    expect(byP2p.product.sessions.liveBindings).toBe(2)

    // ou_alice matches: sess-a-1 (userOpenId + matchedSession), sess-a-3 (userOpenId + matchedSession),
    // sess-b-1 (userOpenId only), sess-b-2 (matchedSession only) => 4 bindings
    const bySender = await svc.getPayload({ window: '24h', senderId: 'ou_alice', nowMs })
    expect(bySender.product.sessions.liveBindings).toBe(4)
  })

  it('queries listEvents(200) once per getPayload, caps recentErrors to top 120 with redaction, and counts interruptedRecoveries across top 200', async () => {
    const { dataDir, store } = makeStoreFixture()
    const nowMs = Date.UTC(2026, 11, 17, 10, 0, 0)

    seedBot(store, { id: 'bot-a', name: 'Alpha Bot', appId: 'cli_alpha' })
    seedBot(store, { id: 'bot-b', name: 'Beta Bot', appId: 'cli_beta' })
    store.upsertGroup({ botId: 'bot-a', chatId: 'oc_known', chatName: 'Ops Room', enabled: true })

    // Record 1 matching session for senderId filter verification
    store.recordUsageEvent({
      id: 'step:sender-match:1',
      timestampMs: nowMs - 60_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'oc_known',
      chatType: 'group',
      sessionId: 'sess-err-match',
      senderId: 'ou_alice',
      trigger: 'mention',
      outcome: 'completed',
      inputTokens: 10,
      outputTokens: 5,
    })

    // Complete one-time SQLite backfill before spying on per-request listEvents calls
    const svc = makeService(dataDir, store, nowMs)
    await svc.getPayload({ window: '24h', nowMs })

    // Seed 202 audit events ordered by timestamp_ms DESC (rank 0 = newest, rank 201 = oldest):
    // - Ranks 0..9 (10 items within top 120): error events covering formatting/redaction cases
    // - Ranks 10..119 (110 items): benign reply events (fills top 120 so rank 120+ is strictly beyond 120)
    // - Rank 120 (121st event): error event -> MUST NOT appear in recentErrors even though recentErrors has only 10 < 12
    // - Ranks 121..123 (within top 200): lifecycle recovery events (恢复 / 续跑 / 重连)
    // - Rank 124 (within top 200): lifecycle event without recovery keywords -> NOT counted
    // - Ranks 125..198: benign reply events
    // - Rank 199 (200th event): lifecycle recovery event older than 24h window -> excluded in 24h, counted in 7d
    // - Rank 200 (201st event): lifecycle recovery event inside 24h? (older timestamp places it at rank 200+)
    const baseTs = nowMs - 1_000
    const tsAt = (rank: number) => baseTs - rank * 1_000

    insertAuditEventRow(store, {
      id: 'err-0-cli-redact',
      timestampMs: tsAt(0),
      botId: 'bot-a',
      chatId: 'oc_known',
      chatName: 'oc_known', // unreadable -> should resolve via resolveChatTarget to "Ops Room"
      sessionId: 'sess-err-match',
      kind: 'error',
      summary: 'WS failed for cli_alpha_demo and cli_other_99',
    })
    insertAuditEventRow(store, {
      id: 'err-1-dream-internal',
      timestampMs: tsAt(1),
      botId: 'bot-a',
      chatId: 'dream:bot-a',
      kind: 'error',
      summary: 'Dream step timeout',
    })
    insertAuditEventRow(store, {
      id: 'err-2-other-internal',
      timestampMs: tsAt(2),
      botId: 'bot-a',
      chatId: 'schedule:nightly',
      kind: 'error',
      summary: 'Schedule job failed',
    })
    insertAuditEventRow(store, {
      id: 'err-3-unresolved-group',
      timestampMs: tsAt(3),
      botId: 'bot-a',
      chatId: 'oc_unknown_room',
      chatName: 'oc_unknown_room',
      kind: 'error',
      summary: 'Dispatch error',
    })
    insertAuditEventRow(store, {
      id: 'err-4-unchanged-readable',
      timestampMs: tsAt(4),
      botId: 'bot-a',
      chatId: 'oc_known',
      chatName: 'Readable Chat',
      kind: 'error',
      summary: 'Plain error message',
    })
    for (let i = 5; i < 10; i += 1) {
      insertAuditEventRow(store, {
        id: `err-${i}`,
        timestampMs: tsAt(i),
        botId: 'bot-a',
        chatId: 'oc_known',
        chatName: 'Ops Room',
        kind: 'error',
        summary: `Error #${i}`,
      })
    }
    for (let i = 10; i < 120; i += 1) {
      insertAuditEventRow(store, {
        id: `ok-${i}`,
        timestampMs: tsAt(i),
        botId: 'bot-a',
        chatId: 'oc_known',
        kind: 'reply',
        summary: `Reply #${i}`,
      })
    }
    // 121st event (0-based rank 120): error outside top-120 scan window
    insertAuditEventRow(store, {
      id: 'err-beyond-120',
      timestampMs: tsAt(120),
      botId: 'bot-a',
      chatId: 'oc_known',
      chatName: 'Ops Room',
      kind: 'error',
      summary: 'Must not appear in recentErrors',
    })
    // Recovery events inside 121..200 window
    insertAuditEventRow(store, {
      id: 'rec-121',
      timestampMs: tsAt(121),
      botId: 'bot-a',
      kind: 'lifecycle',
      summary: '启动时恢复中断任务',
    })
    insertAuditEventRow(store, {
      id: 'rec-122',
      timestampMs: tsAt(122),
      botId: 'bot-a',
      kind: 'lifecycle',
      summary: '自动续跑未完成回合',
    })
    insertAuditEventRow(store, {
      id: 'rec-123',
      timestampMs: tsAt(123),
      botId: 'bot-b',
      kind: 'lifecycle',
      summary: '长连接重连成功',
    })
    insertAuditEventRow(store, {
      id: 'lifecycle-124-non-recovery',
      timestampMs: tsAt(124),
      botId: 'bot-a',
      kind: 'lifecycle',
      summary: '服务启动完成',
    })
    for (let i = 125; i < 199; i += 1) {
      insertAuditEventRow(store, {
        id: `ok-${i}`,
        timestampMs: tsAt(i),
        botId: 'bot-a',
        chatId: 'oc_known',
        kind: 'reply',
        summary: `Reply #${i}`,
      })
    }
    // 200th event (0-based rank 199): 30h old -> outside 24h window, inside 7d window
    insertAuditEventRow(store, {
      id: 'rec-199-older-than-24h',
      timestampMs: nowMs - 30 * 3_600_000,
      botId: 'bot-a',
      kind: 'lifecycle',
      summary: '30 小时前重连恢复',
    })
    // 201st event (0-based rank 200): strictly beyond listEvents(200) limit
    insertAuditEventRow(store, {
      id: 'rec-200-beyond-limit',
      timestampMs: nowMs - 36 * 3_600_000,
      botId: 'bot-a',
      kind: 'lifecycle',
      summary: '超出 200 条的恢复事件',
    })

    const listEventsSpy = vi.spyOn(store, 'listEvents')

    const payload = await svc.getPayload({ window: '24h', nowMs })

    // Single SQLite query with limit 200 (never calls listEvents(120) separately)
    expect(listEventsSpy).toHaveBeenCalledTimes(1)
    expect(listEventsSpy).toHaveBeenCalledWith(200)

    // Only the 10 errors in top 120 are returned; err-beyond-120 (rank 120) is strictly excluded
    expect(payload.technical.errors.recent).toHaveLength(10)
    expect(payload.technical.errors.recent.map((e) => e.id)).not.toContain('err-beyond-120')

    // Redaction & chatName resolution contracts
    expect(payload.technical.errors.recent[0]?.summary).toBe('WS failed for Alpha Bot and Alpha Bot')
    expect(payload.technical.errors.recent[0]?.chatName).toBe('Ops Room')
    expect(payload.technical.errors.recent[1]?.chatName).toBe('Auto-Dream')
    expect(payload.technical.errors.recent[2]?.chatName).toBe('系统任务')
    expect(payload.technical.errors.recent[3]?.chatName).toBe('未命名群聊')
    expect(payload.technical.errors.recent[4]?.chatName).toBe('Readable Chat')
    expect(payload.technical.errors.recent[4]?.summary).toBe('Plain error message')

    // 24h recoveries in top 200: rec-121 + rec-122 + rec-123 = 3
    // (rec-199 is older than 24h; rec-200 is beyond top 200; lifecycle-124 lacks keyword)
    expect(payload.technical.sla.interruptedRecoveries).toBe(3)

    // 7d window includes rec-199 (200th item), still excludes rec-200 (201st item) -> 4
    const sevenDayPayload = await svc.getPayload({ window: '7d', nowMs })
    expect(sevenDayPayload.technical.sla.interruptedRecoveries).toBe(4)

    // Filter by bot-a: interruptedRecoveries excludes bot-b's rec-123 -> 2
    listEventsSpy.mockClear()
    const botAOnly = await svc.getPayload({ window: '24h', botId: 'bot-a', nowMs })
    expect(listEventsSpy).toHaveBeenCalledTimes(1)
    expect(listEventsSpy).toHaveBeenCalledWith(200)
    expect(botAOnly.technical.sla.interruptedRecoveries).toBe(2)

    // Filter by chatId: only oc_known errors match (7 items: err-0, err-4, err-5..9)
    const chatFiltered = await svc.getPayload({ window: '24h', chatId: 'oc_known', nowMs })
    expect(chatFiltered.technical.errors.recent).toHaveLength(7)

    // Filter by P2P_CHAT_FILTER_VALUE: preserves legacy behavior of not filtering recentErrors by chatId
    const p2pFiltered = await svc.getPayload({
      window: '24h',
      chatId: P2P_CHAT_FILTER_VALUE,
      nowMs,
    })
    expect(p2pFiltered.technical.errors.recent).toHaveLength(10)

    // Filter by senderId: only err-0-cli-redact has sessionId in matchedSessionIds
    const senderFiltered = await svc.getPayload({ window: '24h', senderId: 'ou_alice', nowMs })
    expect(senderFiltered.technical.errors.recent.map((e) => e.id)).toEqual(['err-0-cli-redact'])

    // Add 5 more newest errors so total in top 120 exceeds 12 -> verify cap at 12
    for (let i = 1; i <= 5; i += 1) {
      insertAuditEventRow(store, {
        id: `err-extra-${i}`,
        timestampMs: nowMs - 100 + i,
        botId: 'bot-a',
        chatId: 'oc_known',
        chatName: 'Ops Room',
        kind: 'error',
        summary: `Extra error #${i}`,
      })
    }
    const capped = await svc.getPayload({ window: '24h', nowMs })
    expect(capped.technical.errors.recent).toHaveLength(12)
    expect(capped.technical.errors.recent[0]?.id).toBe('err-extra-5')
  })

  it('selects the most recent succeeded Dreaming session with ruleReflectionRan and non-empty summary', async () => {
    const { dataDir, store } = makeStoreFixture()
    const nowMs = Date.UTC(2026, 11, 17, 10, 0, 0)

    seedBot(store, { id: 'bot-a', name: 'Alpha Bot', appId: 'cli_alpha' })
    seedBot(store, { id: 'bot-b', name: 'Beta Bot', appId: 'cli_beta' })

    // 1. Most recent overall: failed -> must skip
    seedDreamSession(store, {
      sessionId: 'dream-1-failed',
      botId: 'bot-a',
      dateKey: '2026-12-17',
      status: 'failed',
      outcome: 'failed',
      proactiveStats: {
        ruleReflectionRan: true,
        rulesEvaluated: 5,
        ruleSuggestionsCount: 2,
        ruleReflectionSummary: 'Failed run should be ignored',
      },
      lastActivityMs: nowMs - 1_000,
    })

    // 2. Succeeded but ruleReflectionRan is false -> must skip
    seedDreamSession(store, {
      sessionId: 'dream-2-no-reflection',
      botId: 'bot-a',
      dateKey: '2026-12-16',
      status: 'succeeded',
      proactiveStats: {
        ruleReflectionRan: false,
        ruleReflectionSummary: 'Should be ignored when flag is false',
      },
      lastActivityMs: nowMs - 2_000,
    })

    // 3. Succeeded + ruleReflectionRan=true but both summaries are whitespace -> must skip
    seedDreamSession(store, {
      sessionId: 'dream-3-blank-summary',
      botId: 'bot-a',
      dateKey: '2026-12-15',
      status: 'succeeded',
      summary: '   ',
      proactiveStats: {
        ruleReflectionRan: true,
        ruleReflectionSummary: '   ',
      },
      lastActivityMs: nowMs - 3_000,
    })

    // 4. Succeeded + ruleReflectionRan=true on bot-b with fallback to ds.summary
    seedDreamSession(store, {
      sessionId: 'dream-4-bot-b-valid',
      botId: 'bot-b',
      dateKey: '2026-12-14',
      status: 'succeeded',
      summary: '  Fallback reflection summary for Beta  ',
      proactiveStats: {
        ruleReflectionRan: true,
        rulesEvaluated: 4,
        ruleSuggestionsCount: 1,
      },
      lastActivityMs: nowMs - 4_000,
    })

    // 5. Older valid reflection on bot-a with explicit ruleReflectionSummary
    seedDreamSession(store, {
      sessionId: 'dream-5-bot-a-valid',
      botId: 'bot-a',
      dateKey: '2026-12-13',
      status: 'succeeded',
      summary: 'Generic dream summary',
      proactiveStats: {
        ruleReflectionRan: true,
        rulesEvaluated: 7,
        ruleSuggestionsCount: 3,
        ruleReflectionSummary: 'Tighten alert listener debounce window',
      },
      lastActivityMs: nowMs - 5_000,
    })

    // 6. Removed/unconfigured bot keeps its persisted ds.botName on reflection
    seedDreamSession(store, {
      sessionId: 'dream-6-removed-bot',
      botId: 'bot-removed',
      botName: 'Archived Bot',
      dateKey: '2026-12-12',
      status: 'succeeded',
      proactiveStats: {
        ruleReflectionRan: true,
        rulesEvaluated: 2,
        ruleSuggestionsCount: 0,
        ruleReflectionSummary: 'Rules look steady',
      },
      lastActivityMs: nowMs - 6_000,
    })

    const svc = makeService(dataDir, store, nowMs)

    // Unfiltered: picks dream-4-bot-b-valid (newest valid across bots)
    const allPayload = await svc.getPayload({ window: '7d', nowMs })
    expect(allPayload.product.listeners.latestReflection).toEqual({
      botId: 'bot-b',
      botName: 'Beta Bot',
      dateKey: '2026-12-14',
      sessionId: 'dream-4-bot-b-valid',
      evaluatedRules: 4,
      suggestionsCount: 1,
      summary: 'Fallback reflection summary for Beta',
      generatedAtMs: nowMs - 4_000,
    })

    // Filtered by bot-a: picks dream-5-bot-a-valid
    const botAPayload = await svc.getPayload({ window: '7d', botId: 'bot-a', nowMs })
    expect(botAPayload.product.listeners.latestReflection).toEqual({
      botId: 'bot-a',
      botName: 'Alpha Bot',
      dateKey: '2026-12-13',
      sessionId: 'dream-5-bot-a-valid',
      evaluatedRules: 7,
      suggestionsCount: 3,
      summary: 'Tighten alert listener debounce window',
      generatedAtMs: nowMs - 5_000,
    })

    // Filtered by removed bot: falls back cleanly to persisted ds.botName
    const removedPayload = await svc.getPayload({ window: '7d', botId: 'bot-removed', nowMs })
    expect(removedPayload.product.listeners.latestReflection).toEqual({
      botId: 'bot-removed',
      botName: 'Archived Bot',
      dateKey: '2026-12-12',
      sessionId: 'dream-6-removed-bot',
      evaluatedRules: 2,
      suggestionsCount: 0,
      summary: 'Rules look steady',
      generatedAtMs: nowMs - 6_000,
    })

    // Bot with no qualifying reflection: latestReflection is omitted
    seedBot(store, { id: 'bot-c', name: 'Gamma Bot', appId: 'cli_gamma' })
    const botCPayload = await svc.getPayload({ window: '7d', botId: 'bot-c', nowMs })
    expect(botCPayload.product.listeners.latestReflection).toBeUndefined()
  })

  it('re-queries aggregate after hydrating unresolved sender profiles and force-checks storage integrity when refreshStorage is true', async () => {
    const { dataDir, store } = makeStoreFixture()
    const nowMs = Date.UTC(2026, 11, 17, 10, 0, 0)

    seedBot(store, { id: 'bot-a', name: 'Alpha Bot', appId: 'cli_alpha' })
    store.upsertGroup({ botId: 'bot-a', chatId: 'oc_team', chatName: 'Team Room', enabled: true })

    // Unresolved sender (raw open_id as senderId, no profile name yet)
    store.recordUsageEvent({
      id: 'step:unresolved:1',
      timestampMs: nowMs - 120_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: 'sess-unresolved',
      senderId: 'ou_unknown_1',
      senderType: 'user',
      trigger: 'mention',
      outcome: 'completed',
      inputTokens: 100,
      outputTokens: 50,
    })

    const syncGroupMemberProfiles = vi.fn(async (botId: string) => {
      store.upsertSenderProfile({
        botId,
        openId: 'ou_unknown_1',
        name: 'Alex Chen',
        senderType: 'user',
        updatedAtMs: nowMs,
      })
      return 1
    })
    const queryAggSpy = vi.spyOn(store, 'queryObservabilityAggregate')
    const integritySpy = vi.spyOn(store, 'runIntegrityCheck')

    const svc = makeService(dataDir, store, nowMs, { syncGroupMemberProfiles })
    const payload = await svc.getPayload({ window: '24h', refreshStorage: true, nowMs })

    expect(syncGroupMemberProfiles).toHaveBeenCalledWith('bot-a', 'oc_team')
    expect(queryAggSpy).toHaveBeenCalledTimes(2)
    expect(integritySpy).toHaveBeenCalledWith({ force: true })
    expect(payload.product.senderRanking[0]?.senderName).toBe('Alex Chen')
    expect(payload.technical.storage.integrityOk).toBe(true)
  })

  it('preserves 5s live aggregateCache when nowMs is omitted, caches hydrated re-queries, and forwards explicit nowMs', async () => {
    const { dataDir, store } = makeStoreFixture()
    const liveNowMs = Date.now()

    seedBot(store, { id: 'bot-a', name: 'Alpha Bot', appId: 'cli_alpha' })
    store.upsertGroup({ botId: 'bot-a', chatId: 'oc_team', chatName: 'Team Room', enabled: true })
    store.recordUsageEvent({
      id: 'step:live-cache:1',
      timestampMs: liveNowMs - 60_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'oc_team',
      chatType: 'group',
      sessionId: 'sess-live-cache',
      senderId: 'ou_live_1',
      senderType: 'user',
      trigger: 'mention',
      outcome: 'completed',
      inputTokens: 320,
      outputTokens: 80,
    })

    const syncGroupMemberProfiles = vi.fn(async (botId: string) => {
      store.upsertSenderProfile({
        botId,
        openId: 'ou_live_1',
        name: 'Sam Lin',
        senderType: 'user',
        updatedAtMs: Date.now(),
      })
      return 1
    })

    const queryAggSpy = vi.spyOn(store, 'queryObservabilityAggregate')
    const listProfilesSpy = vi.spyOn(store.observabilityRepo, 'listSenderProfiles')

    const svc = makeService(dataDir, store, liveNowMs, { syncGroupMemberProfiles })

    // 1. Live call without nowMs: initial miss + sender hydration invalidates & repopulates 5s cache
    const first = await svc.getPayload({ window: '24h' })
    expect(first.product.senderRanking[0]?.senderName).toBe('Sam Lin')
    expect(first.product.tokens.total).toBe(400)
    expect(queryAggSpy).toHaveBeenCalledTimes(2)
    expect(queryAggSpy).toHaveBeenNthCalledWith(1, { window: '24h' })
    expect(queryAggSpy).toHaveBeenNthCalledWith(2, { window: '24h' })
    expect(listProfilesSpy).toHaveBeenCalledTimes(2)

    // 2. Immediate live follow-up without nowMs: must hit 5s aggregateCache (no full SQLite rescan)
    const second = await svc.getPayload({ window: '24h' })
    expect(second.product.senderRanking[0]?.senderName).toBe('Sam Lin')
    expect(second.product.tokens.total).toBe(400)
    expect(queryAggSpy).toHaveBeenCalledTimes(3)
    expect(queryAggSpy).toHaveBeenNthCalledWith(3, { window: '24h' })
    expect(listProfilesSpy).toHaveBeenCalledTimes(2)

    // 3. Explicit nowMs: forwarded intact and bypasses live cache
    const explicitNowMs = liveNowMs - 1_000
    const third = await svc.getPayload({ window: '24h', nowMs: explicitNowMs })
    expect(third.generatedAtMs).toBe(explicitNowMs)
    expect(queryAggSpy).toHaveBeenCalledTimes(4)
    expect(queryAggSpy).toHaveBeenNthCalledWith(4, { window: '24h', nowMs: explicitNowMs })
    expect(listProfilesSpy).toHaveBeenCalledTimes(3)
  })
})
