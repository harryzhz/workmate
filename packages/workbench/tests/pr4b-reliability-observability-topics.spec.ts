import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  LarkBotConfigSchema,
  LarkBotTransport,
  MAX_SDK_ERRORS,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkHistoryMessage,
} from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotConnectionPool } from '../src/bot-connection-pool.js'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import {
  InboundPayloadHydrator,
  MAX_SENT_MESSAGE_IDS_PER_SESSION,
} from '../src/inbound/payload-hydrator.js'
import {
  MAX_TIER_TARGET_COOLDOWNS,
  TurnRoutingCoordinator,
} from '../src/inbound/routing-coordinator.js'
import { AUDIT_PRESET_REPAIR_META_KEY } from '../src/observability-backfill.js'
import {
  MAX_SENDER_TURNS_PER_SESSION,
  ObservabilityService,
  type ObservabilityServiceHost,
} from '../src/observability-service.js'
import {
  formatReminderRecentSnapshot,
  ProactiveReminderService,
  REMINDER_BACKGROUND_PROMOTE_WAIT_MS,
} from '../src/reminder-service.js'
import {
  fetchReminderRecentSnapshot,
  REMINDER_RECENT_SNAPSHOT_MAX_ITEM_CHARS,
  REMINDER_RECENT_SNAPSHOT_MAX_TOTAL_CHARS,
} from '../src/reminders/recent-snapshot.js'
import {
  DEFAULT_BACKGROUND_PROMOTE_WAIT_MS,
  RuntimeConcurrencyLimiter,
} from '../src/runtime-concurrency.js'
import {
  LarkSessionViewerService,
  MAX_VIEWER_PEERS,
  VIEWER_PEER_IDLE_TTL_MS,
} from '../src/session-viewer.js'
import { LarkBridgeStore } from '../src/store.js'
import {
  MEMBER_AUTH_CACHE_TTL_MS,
  TopicBoardService,
} from '../src/topics/topic-board-service.js'
import { TopicService } from '../src/topics/topic-service.js'

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []

function makeStoreFixture(prefix = 'workmate-pr4b-'): {
  readonly baseDir: string
  readonly dataDir: string
  readonly store: LarkBridgeStore
} {
  const baseDir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(baseDir)
  const dataDir = join(baseDir, 'workmate')
  mkdirSync(dataDir, { recursive: true })
  const store = new LarkBridgeStore(dataDir)
  openStores.push(store)
  return { baseDir, dataDir, store }
}

function makeMockCtx(extra: Record<string, unknown> = {}): Context {
  const registry = new Map<string, unknown>(Object.entries(extra))
  return {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    get: (key: string) => registry.get(key),
    agents: registry.get('agents') ?? { get: () => undefined },
  } as unknown as Context
}

function makeBot(overrides: Partial<LarkBotConfig> = {}): LarkBotConfig {
  return LarkBotConfigSchema.parse({
    id: overrides.id ?? 'bot_alpha',
    name: overrides.name ?? 'Alpha Bot',
    larkAppId: overrides.larkAppId ?? 'cli_alpha',
    larkAppSecret: overrides.larkAppSecret ?? 'sec_alpha',
    defaultWorkingDir: overrides.defaultWorkingDir ?? tmpdir(),
    agentPreset: overrides.agentPreset ?? 'codex',
    ...overrides,
  })
}

function makeObservabilityService(
  dataDir: string,
  store: LarkBridgeStore,
  nowMs: number,
  overrides: Partial<ObservabilityServiceHost> = {},
): ObservabilityService {
  return new ObservabilityService({
    ctx: makeMockCtx(),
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

afterEach(() => {
  vi.useRealTimers()
  while (openStores.length > 0) {
    const s = openStores.pop()
    if (s?.isOpen) s.close()
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

// ── Module 1: Reminder Anti-Starvation & Recent Thread Snapshot ──────────────

describe('PR-4B Module 1: RuntimeConcurrencyLimiter aging & reminder recent thread snapshot', () => {
  it('promotes starving background waiters once maxBackgroundWaitMs elapses without starving behind continuous interactive traffic', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T10:00:00Z'))

    expect(DEFAULT_BACKGROUND_PROMOTE_WAIT_MS).toBe(15 * 60_000)
    expect(REMINDER_BACKGROUND_PROMOTE_WAIT_MS).toBe(3 * 60_000)

    const limiter = new RuntimeConcurrencyLimiter(1)
    const order: string[] = []

    const initialLease = await limiter.acquire({ runtimeKey: 'codex', priority: 'interactive' })
    expect(initialLease).toBeDefined()

    // Background waiter enqueued at T+0 with 3m aging cap
    const bgPromise = limiter
      .acquire({
        runtimeKey: 'codex',
        priority: 'background',
        maxBackgroundWaitMs: 3 * 60_000,
      })
      .then((lease) => {
        order.push('background')
        return lease
      })

    // Interactive waiter #1 arrives at T+30s -> must still go BEFORE unpromoted background waiter
    vi.advanceTimersByTime(30_000)
    const int1Promise = limiter
      .acquire({ runtimeKey: 'codex', priority: 'interactive' })
      .then((lease) => {
        order.push('interactive-1')
        return lease
      })

    initialLease!.release()
    const int1Lease = await int1Promise
    expect(order).toEqual(['interactive-1'])

    // Advance past 3m aging threshold (T+3m10s); interactive #2 arrives AFTER bg's enqueue time
    vi.advanceTimersByTime(3 * 60_000)
    const int2Promise = limiter
      .acquire({ runtimeKey: 'codex', priority: 'interactive' })
      .then((lease) => {
        order.push('interactive-2')
        return lease
      })

    // Releasing interactive-1 MUST promote the aged background waiter ahead of interactive-2
    int1Lease!.release()
    const bgLease = await bgPromise
    expect(bgLease).toBeDefined()
    expect(order).toEqual(['interactive-1', 'background'])

    bgLease!.release()
    const int2Lease = await int2Promise
    expect(order).toEqual(['interactive-1', 'background', 'interactive-2'])
    int2Lease!.release()
    limiter.dispose()
  })

  it('formats up to 6 recent messages with card markdown, truncates items & total budget, and redacts PII', () => {
    const baseMs = Date.UTC(2026, 11, 19, 10, 0, 0)
    const messages: LarkHistoryMessage[] = Array.from({ length: 8 }, (_, idx) => ({
      messageId: `msg_${idx + 1}`,
      senderName: idx % 2 === 0 ? '林晓' : '同伴助手',
      senderType: idx % 2 === 0 ? 'user' : 'bot',
      msgType: idx % 2 === 0 ? 'text' : 'interactive',
      text:
        idx === 7
          ? `联系 13812345678 或 ops@example.com，卡片结论：${'A'.repeat(400)}`
          : `第 ${idx + 1} 条消息正文内容`,
      createTimeMs: baseMs + idx * 60_000,
      resources: [],
    }))

    const rendered = formatReminderRecentSnapshot(messages)
    expect(rendered).toBeDefined()
    expect(rendered).toContain('<recent_thread_snapshot>')
    expect(rendered).toContain('</recent_thread_snapshot>')
    expect(rendered).toContain('workmate silence')
    // Must drop oldest 2 of 8 messages and keep newest 6
    expect(rendered).not.toContain('第 1 条消息正文内容')
    expect(rendered).not.toContain('第 2 条消息正文内容')
    expect(rendered).toContain('第 3 条消息正文内容')
    expect(rendered).toContain('同伴助手(Bot)')
    // Must redact phone and email
    expect(rendered).not.toContain('13812345678')
    expect(rendered).not.toContain('ops@example.com')
    expect(rendered).toContain('[已脱敏号码]')
    expect(rendered).toContain('[已脱敏邮箱]')
    // Strict length bounds
    expect(rendered!.length).toBeLessThanOrEqual(REMINDER_RECENT_SNAPSHOT_MAX_TOTAL_CHARS)
    const lastLine = rendered!
      .split('\n')
      .find((line) => line.includes('卡片结论：'))
    expect(lastLine).toBeDefined()
    const bodyPart = lastLine!.split('): ')[1] ?? ''
    expect(bodyPart.length).toBeLessThanOrEqual(REMINDER_RECENT_SNAPSHOT_MAX_ITEM_CHARS)
  })

  it('injects <recent_thread_snapshot> on due group reminder, uses interactive priority for high urgency, and degrades silently on fetch failure/timeout', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-rem-')
    const bot = store.upsertBot(makeBot({ id: 'bot-rem', defaultWorkingDir: dataDir }))

    const capturedPrompts: string[] = []
    const acquireSpy = vi.fn(async () => ({
      runtimeKey: 'codex',
      waitMs: 0,
      release: vi.fn(),
    }))
    const fakeLimiter = {
      acquire: acquireSpy,
    } as unknown as RuntimeConcurrencyLimiter

    const fakeSession = { id: 'sess-mock' } as unknown as Session
    const fakeAgents = {
      create: vi.fn(async ({ sessionId }: { sessionId: string }) => ({
        agent: { session: { ...fakeSession, id: sessionId } } as unknown as Agent,
        dispose: vi.fn(async () => {}),
      })) as unknown as () => Promise<AgentHandle>,
    }

    const createService = (
      listRecentMessages: Parameters<typeof fetchReminderRecentSnapshot>[0],
    ) =>
      new ProactiveReminderService({
        ctx: makeMockCtx({ agents: fakeAgents }),
        store,
        runtimes: {
          resolveAgentLaunch: vi.fn(async () => ({
            provider: 'openai',
            model: 'gpt-5.4',
            mountPreset: vi.fn(async () => {}),
          })),
        } as never,
        workspaces: {
          attachSession: vi.fn(async () => {}),
        } as never,
        runtimeLimiter: fakeLimiter,
        listRecentMessages,
        runTurn: vi.fn(async (_agent, blocks) => {
          const text = blocks
            .map((b) => (b.type === 'text' ? b.text : ''))
            .join('\n')
          capturedPrompts.push(text)
          return '<reminder_silent/>'
        }),
        sendOriginCard: vi.fn(async () => ({})),
        patchOriginCard: vi.fn(async () => {}),
        deliverReminderOutput: vi.fn(async () => ({})),
      })

    // Case 1: group reminder with backfilled card reply in recent messages + normal urgency
    const listMock = vi.fn(async () => [
      {
        messageId: 'm1',
        senderName: '林晓',
        senderType: 'user' as const,
        msgType: 'text',
        text: '请看下 PR 进度',
        createTimeMs: Date.now() - 120_000,
        resources: [],
      },
      {
        messageId: 'm2',
        senderName: '同行Bot',
        senderType: 'bot' as const,
        msgType: 'interactive',
        text: 'PR 已合入主干，本轮闭环',
        createTimeMs: Date.now() - 60_000,
        resources: [],
      },
    ])
    const svc1 = createService(listMock)
    const r1 = store.upsertReminder({
      id: 'rem-1',
      title: '跟进 PR 闭环',
      prompt: '检查 PR 是否已合入',
      kind: 'general',
      status: 'scheduled',
      urgency: 'normal',
      scheduledAt: new Date(Date.now() - 10_000).toISOString(),
      scheduledAtMs: Date.now() - 10_000,
      origin: {
        botId: bot.id,
        chatType: 'group',
        chatId: 'chat_group_1',
        deliveryMode: 'thread',
        replyToMessageId: 'msg_root_1',
      },
      createdAtMs: Date.now() - 60_000,
      updatedAtMs: Date.now() - 60_000,
    })

    const res1 = await svc1.runNow(r1.id)
    expect(res1?.status).toBe('archived')
    expect(listMock).toHaveBeenCalledWith(bot.id, {
      chatId: 'chat_group_1',
      threadId: 'msg_root_1',
      limit: 6,
    })
    expect(capturedPrompts[0]).toContain('<recent_thread_snapshot>')
    expect(capturedPrompts[0]).toContain('PR 已合入主干，本轮闭环')
    expect(acquireSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        priority: 'background',
        maxBackgroundWaitMs: REMINDER_BACKGROUND_PROMOTE_WAIT_MS,
      }),
    )

    // Case 2: high urgency uses interactive priority; listRecentMessages rejection degrades silently
    const failingSvc = createService(async () => {
      throw new Error('feishu_offline')
    })
    const r2 = store.upsertReminder({
      id: 'rem-2',
      title: '紧急告警复查',
      prompt: '检查线上告警',
      kind: 'general',
      status: 'scheduled',
      urgency: 'high',
      scheduledAt: new Date(Date.now() - 10_000).toISOString(),
      scheduledAtMs: Date.now() - 10_000,
      origin: {
        botId: bot.id,
        chatType: 'group',
        chatId: 'chat_group_1',
        deliveryMode: 'chat',
      },
      createdAtMs: Date.now() - 60_000,
      updatedAtMs: Date.now() - 60_000,
    })
    const res2 = await failingSvc.runNow(r2.id)
    expect(res2?.status).toBe('archived')
    expect(capturedPrompts[1]).not.toContain('<recent_thread_snapshot>')
    expect(acquireSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        priority: 'interactive',
      }),
    )

    // Case 3: timeout guardrail never hangs
    const timedOut = await fetchReminderRecentSnapshot(
      () => new Promise(() => {}),
      bot.id,
      { botId: bot.id, chatType: 'group', chatId: 'chat_group_1', deliveryMode: 'chat' },
      { timeoutMs: 60 },
    )
    expect(timedOut).toBeUndefined()
  })
})

// ── Module 2: Observability Backfill & 3 Aggregation Fixes ───────────────────

describe('PR-4B Module 2: Observability audit:* preset backfill & aggregation fixes', () => {
  it('idempotently backfills empty agent_preset on historical audit:* rows via session events, bindings, or bot default', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-audit-')
    const nowMs = Date.UTC(2026, 11, 19, 10, 0, 0)

    store.upsertBot(makeBot({ id: 'bot-codex', agentPreset: 'codex', defaultWorkingDir: dataDir }))
    store.upsertBot(
      makeBot({
        id: 'bot-claude',
        name: 'Claude Bot',
        larkAppId: 'cli_claude',
        agentPreset: 'claude',
        defaultWorkingDir: dataDir,
      }),
    )

    // Source 1: same-session non-empty telemetry_usage_events overrides bot default
    store.recordUsageEvent({
      id: 'step:sess-from-event:1',
      timestampMs: nowMs - 7200_000,
      recordKind: 'llm_step',
      botId: 'bot-codex',
      chatId: 'chat_1',
      chatType: 'group',
      sessionId: 'sess-from-event',
      trigger: 'mention',
      agentPreset: 'antigravity',
      outcome: 'completed',
      inputTokens: 100,
      outputTokens: 50,
    })
    store.recordUsageEvent({
      id: 'audit:ev-1',
      timestampMs: nowMs - 7200_000,
      recordKind: 'turn',
      botId: 'bot-codex',
      chatId: 'chat_1',
      chatType: 'group',
      sessionId: 'sess-from-event',
      trigger: 'mention',
      agentPreset: '',
      outcome: 'replied',
    })

    // Source 2: session_bindings fallback
    store.upsertBinding({
      routeKey: 'rk-binding',
      sessionId: 'sess-from-binding',
      botId: 'bot-codex',
      larkAppId: 'cli_alpha',
      chatType: 'group',
      chatId: 'chat_1',
      workspaceName: 'ws',
      agentPreset: 'claude',
      workingDir: dataDir,
      trigger: 'mention',
      createdAtMs: nowMs - 7200_000,
      lastActivityMs: nowMs - 3600_000,
    })
    store.recordUsageEvent({
      id: 'audit:ev-2',
      timestampMs: nowMs - 7100_000,
      recordKind: 'turn',
      botId: 'bot-codex',
      chatId: 'chat_1',
      chatType: 'group',
      sessionId: 'sess-from-binding',
      trigger: 'mention',
      agentPreset: '',
      outcome: 'replied',
    })

    // Source 3: bot default agentPreset fallback (no session_id match)
    store.recordUsageEvent({
      id: 'audit:ev-3',
      timestampMs: nowMs - 7000_000,
      recordKind: 'inbound',
      botId: 'bot-claude',
      chatId: 'chat_1',
      chatType: 'group',
      sessionId: 'sess-missing',
      trigger: 'mention',
      agentPreset: '',
      outcome: 'received',
    })

    // Non-audit row with empty agent_preset must NOT be touched by audit repair
    store.recordUsageEvent({
      id: 'step:untouched:1',
      timestampMs: nowMs - 6900_000,
      recordKind: 'llm_step',
      botId: 'bot-claude',
      chatId: 'chat_1',
      chatType: 'group',
      sessionId: 'sess-other',
      trigger: 'mention',
      agentPreset: '',
      outcome: 'completed',
    })

    // Simulate pre-existing DB that already finished initial SQLite backfill
    store.db.setMeta('observability_sqlite_backfill_v1', '1')
    expect(store.db.getMeta(AUDIT_PRESET_REPAIR_META_KEY)).toBeUndefined()

    const svc = makeObservabilityService(dataDir, store, nowMs)
    await svc.getPayload({ window: '24h', nowMs })

    expect(store.db.getMeta(AUDIT_PRESET_REPAIR_META_KEY)).toBe('1')
    const readPreset = (id: string) =>
      (
        store.db
          .prepare('SELECT agent_preset FROM telemetry_usage_events WHERE id = ?')
          .get(id) as { agent_preset: string }
      ).agent_preset

    expect(readPreset('audit:ev-1')).toBe('antigravity')
    expect(readPreset('audit:ev-2')).toBe('claude')
    expect(readPreset('audit:ev-3')).toBe('claude')
    expect(readPreset('step:untouched:1')).toBe('')

    // Second run is strictly idempotent: inserting another empty audit row won't re-run full scan
    store.recordUsageEvent({
      id: 'audit:ev-4-after-flag',
      timestampMs: nowMs - 6800_000,
      recordKind: 'inbound',
      botId: 'bot-codex',
      chatId: 'chat_1',
      chatType: 'group',
      agentPreset: '',
      outcome: 'received',
    })
    await svc.getPayload({ window: '24h', nowMs })
    expect(readPreset('audit:ev-4-after-flag')).toBe('')
  })

  it('excludes dreaming & triage from avgPerReply, merges multi-bot chatRanking by chat_id, and filters managed peer bots while keeping external Alert Bot in senderRanking', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-obs-')
    const nowMs = Date.UTC(2026, 11, 19, 10, 0, 0)

    store.upsertBot(
      makeBot({
        id: 'bot-a',
        name: 'Alpha',
        larkAppId: 'cli_managed_a',
        defaultWorkingDir: dataDir,
      }),
    )
    store.upsertBot(
      makeBot({
        id: 'bot-b',
        name: 'Beta',
        larkAppId: 'cli_managed_b',
        defaultWorkingDir: dataDir,
      }),
    )
    store.upsertGroup({ botId: 'bot-a', chatId: 'chat_shared', chatName: 'Core Group', enabled: true })
    store.upsertGroup({ botId: 'bot-b', chatId: 'chat_shared', chatName: 'Core Group', enabled: true })

    // 1. Human interactive turn on bot-a (1,000 tokens, 1 replied)
    store.recordUsageEvent({
      id: 'ev-human-in',
      timestampMs: nowMs - 1800_000,
      recordKind: 'inbound',
      botId: 'bot-a',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-human',
      senderId: 'user_lin',
      senderName: '林晓',
      senderType: 'user',
      trigger: 'mention',
      outcome: 'accepted',
    })
    store.recordUsageEvent({
      id: 'ev-human-step',
      timestampMs: nowMs - 1790_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-human',
      senderId: 'user_lin',
      senderName: '林晓',
      senderType: 'user',
      trigger: 'mention',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 800,
      outputTokens: 200,
      totalTokens: 1000,
    })
    store.recordUsageEvent({
      id: 'ev-human-turn',
      timestampMs: nowMs - 1780_000,
      recordKind: 'turn',
      botId: 'bot-a',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-human',
      senderId: 'user_lin',
      senderName: '林晓',
      senderType: 'user',
      trigger: 'mention',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'replied',
      latencyMs: 1200,
    })

    // 2. External Alert Bot turn on bot-b in SAME chat_shared (2,000 tokens, 1 replied)
    store.recordUsageEvent({
      id: 'ev-alert-in',
      timestampMs: nowMs - 1600_000,
      recordKind: 'inbound',
      botId: 'bot-b',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-alert',
      senderId: 'ext_alert_bot',
      senderName: 'Alert Bot',
      senderType: 'bot',
      trigger: 'listener',
      outcome: 'accepted',
    })
    store.recordUsageEvent({
      id: 'ev-alert-step',
      timestampMs: nowMs - 1590_000,
      recordKind: 'llm_step',
      botId: 'bot-b',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-alert',
      senderId: 'ext_alert_bot',
      senderName: 'Alert Bot',
      senderType: 'bot',
      trigger: 'listener',
      agentPreset: 'claude',
      model: 'claude-sonnet-4',
      outcome: 'completed',
      inputTokens: 1500,
      outputTokens: 500,
      totalTokens: 2000,
    })
    store.recordUsageEvent({
      id: 'ev-alert-turn',
      timestampMs: nowMs - 1580_000,
      recordKind: 'turn',
      botId: 'bot-b',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-alert',
      senderId: 'ext_alert_bot',
      senderName: 'Alert Bot',
      senderType: 'bot',
      trigger: 'listener',
      agentPreset: 'claude',
      model: 'claude-sonnet-4',
      outcome: 'replied',
      latencyMs: 1800,
    })

    // 3. Heavy background Dreaming (10,000 tokens) + Triage (5,000 tokens) -> MUST NOT inflate avgPerReply!
    store.recordUsageEvent({
      id: 'ev-dream-step',
      timestampMs: nowMs - 1500_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'dream:bot-a',
      chatType: 'internal',
      sessionId: 'sess-dream',
      trigger: 'dreaming',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      inputTokens: 9000,
      outputTokens: 1000,
      totalTokens: 10000,
    })
    store.recordUsageEvent({
      id: 'ev-triage',
      timestampMs: nowMs - 1400_000,
      recordKind: 'triage',
      botId: 'bot-a',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-triage',
      trigger: 'triage',
      model: 'gpt-5-mini',
      outcome: 'silent',
      inputTokens: 4500,
      outputTokens: 500,
      totalTokens: 5000,
    })

    // 4. Managed peer bot events (must be EXCLUDED from senderRanking):
    // 4a. trigger === 'peer-collab'
    store.recordUsageEvent({
      id: 'ev-peer-collab',
      timestampMs: nowMs - 1300_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-peer',
      senderId: 'peer_open_other',
      senderName: 'Remote Peer',
      senderType: 'bot',
      trigger: 'peer-collab',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      totalTokens: 300,
    })
    // 4b. sender_id matches managed bot's live botOpenId
    store.recordUsageEvent({
      id: 'ev-managed-open-id',
      timestampMs: nowMs - 1250_000,
      recordKind: 'llm_step',
      botId: 'bot-a',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-peer-2',
      senderId: 'bot_open_beta',
      senderName: 'Beta',
      senderType: 'bot',
      trigger: 'mention',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      totalTokens: 400,
    })
    // 4c. sender_id matches managed bot's larkAppId
    store.recordUsageEvent({
      id: 'ev-managed-app-id',
      timestampMs: nowMs - 1200_000,
      recordKind: 'llm_step',
      botId: 'bot-b',
      chatId: 'chat_shared',
      chatType: 'group',
      sessionId: 'sess-peer-3',
      senderId: 'cli_managed_a',
      senderName: 'Alpha',
      senderType: 'bot',
      trigger: 'mention',
      agentPreset: 'codex',
      model: 'gpt-5.4',
      outcome: 'completed',
      totalTokens: 300,
    })

    const statuses: LarkBotStatus[] = [
      {
        botId: 'bot-a',
        name: 'Alpha',
        larkAppId: 'cli_managed_a',
        botOpenId: 'bot_open_alpha',
        enabled: true,
        connected: true,
        activeBindings: 0,
      },
      {
        botId: 'bot-b',
        name: 'Beta',
        larkAppId: 'cli_managed_b',
        botOpenId: 'bot_open_beta',
        enabled: true,
        connected: true,
        activeBindings: 0,
      },
    ]

    const svc = makeObservabilityService(dataDir, store, nowMs, {
      listBotStatuses: () => statuses,
    })

    const allPayload = await svc.getPayload({ window: '24h', nowMs })

    // tokens.total keeps ALL tokens: 1000 + 2000 + 10000 + 5000 + 300 + 400 + 300 = 19,000
    expect(allPayload.product.tokens.total).toBe(19_000)
    // avgPerReply excludes dreaming (10,000) + triage (5,000) => replyScoped = 4,000 across 2 replied => 2,000
    expect(allPayload.product.traffic.replied).toBe(2)
    expect(allPayload.product.tokens.avgPerReply).toBe(2_000)

    // All-bots chatRanking merges chat_shared into 1 physical chat row
    expect(allPayload.product.chatRanking).toHaveLength(1)
    const mergedChat = allPayload.product.chatRanking[0]!
    expect(mergedChat.chatId).toBe('chat_shared')
    expect(mergedChat.botId).toBe('bot-a') // bot-a has 1000+5000+300+400=6700 > bot-b 2000+300=2300
    expect(mergedChat.botIds).toEqual(['bot-a', 'bot-b'])
    expect(mergedChat.inbound).toBe(2)
    expect(mergedChat.replied).toBe(2)
    expect(mergedChat.totalTokens).toBe(9_000)

    // Single-bot chatRanking preserves per-bot breakdown
    const botBPayload = await svc.getPayload({ window: '24h', botId: 'bot-b', nowMs })
    expect(botBPayload.product.chatRanking).toHaveLength(1)
    expect(botBPayload.product.chatRanking[0]?.botId).toBe('bot-b')
    expect(botBPayload.product.chatRanking[0]?.botIds).toBeUndefined()
    expect(botBPayload.product.chatRanking[0]?.totalTokens).toBe(2_300)

    // senderRanking excludes peer-collab + managed bot openId/appId, while KEEPING external Alert Bot & human
    const senderNames = allPayload.product.senderRanking.map((s) => s.senderName)
    expect(senderNames).toEqual(['Alert Bot', '林晓'])
    expect(senderNames).not.toContain('Remote Peer')
    expect(senderNames).not.toContain('Beta')
    expect(senderNames).not.toContain('Alpha')
  })
})

// ── Module 3: 4 Memory Caps & BotConnectionPool.stopAll() Cleanup ────────────

describe('PR-4B Module 3: Memory caps & BotConnectionPool.stopAll() full cleanup', () => {
  it('enforces MAX_VIEWER_PEERS LRU eviction and VIEWER_PEER_IDLE_TTL_MS idle sweep on LarkSessionViewerService', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-19T10:00:00Z'))

    expect(MAX_VIEWER_PEERS).toBe(32)
    expect(VIEWER_PEER_IDLE_TTL_MS).toBe(30 * 60_000)

    const { dataDir, store } = makeStoreFixture('workmate-pr4b-viewer-')
    const bot = store.upsertBot(
      makeBot({
        id: 'bot-v',
        defaultWorkingDir: dataDir,
        guestReadOnly: true,
        sessionLinkEnabled: true,
      }),
    )

    const disposedSessions: string[] = []
    const createdPeers = new Map<string, { signal: AbortSignal; dispose: ReturnType<typeof vi.fn> }>()
    const connection = {
      createPeer: vi.fn(({ principal }: { principal: { sessionId: string } }) => {
        const ac = new AbortController()
        const peer = {
          principal,
          signal: ac.signal,
          dispose: vi.fn(() => {
            ac.abort()
            disposedSessions.push(principal.sessionId)
          }),
        }
        createdPeers.set(principal.sessionId, peer)
        return peer
      }),
    }
    const viewer = new LarkSessionViewerService(
      makeMockCtx({
        connection,
        remoteAccess: { registerPolicy: () => () => {}, invalidate: () => {} },
        webServer: {
          readResource: async () => new Response('<html><head></head><body>ok</body></html>'),
        },
        typertGateway: { wireStream: { open: vi.fn(), failure: vi.fn() } },
      }),
      store,
    )

    const openSession = async (idx: number) => {
      const sid = `sess-${idx}`
      store.upsertManagedSession({
        sessionId: sid,
        botId: bot.id,
        chatId: 'chat_v',
        createdAtMs: Date.now(),
        lastActivityMs: Date.now(),
      })
      const ticket = viewer.signTicket(sid)
      const res = await viewer.renderViewerPage(sid, ticket)
      expect(res.status).toBe(200)
      return sid
    }

    // Open 32 sessions (reaches exact MAX_VIEWER_PEERS)
    for (let i = 1; i <= MAX_VIEWER_PEERS; i += 1) {
      await openSession(i)
    }
    // Touch sess-1 so sess-2 becomes the true LRU victim
    await openSession(1)

    // Opening session #33 must evict sess-2 (not sess-1) and call dispose()
    await openSession(MAX_VIEWER_PEERS + 1)
    expect(disposedSessions).toEqual(['sess-2'])

    // Manual sweep at now + 31m disposes all remaining idle peers (and periodic timer also sweeps cleanly)
    const swept = viewer.sweepIdlePeers(Date.now() + VIEWER_PEER_IDLE_TTL_MS + 60_000)
    expect(swept).toBe(MAX_VIEWER_PEERS)
    expect(disposedSessions).toContain('sess-1')
    expect(disposedSessions).toContain(`sess-${MAX_VIEWER_PEERS + 1}`)

    // Re-open 1 peer and verify periodic idle timer sweeps it automatically after 30m
    await openSession(99)
    vi.advanceTimersByTime(VIEWER_PEER_IDLE_TTL_MS + 5 * 60_000)
    expect(disposedSessions).toContain('sess-99')

    viewer.dispose()
  })

  it('bounds ObservabilityService.byTurn, InboundPayloadHydrator.sentMessageIdsBySession, LarkBotTransport.sdkErrors, and TurnRoutingCoordinator.tierTargetCooldowns', () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-caps-')
    const nowMs = Date.UTC(2026, 11, 19, 10, 0, 0)

    // 1. ObservabilityService SessionSenderState.byTurn <= 256
    const obsSvc = makeObservabilityService(dataDir, store, nowMs)
    const obsInternal = obsSvc as unknown as {
      handleLiveSessionEvent: (session: Session, event: SessionEvent) => void
      sessionSenders: Map<string, { byTurn: Map<number, unknown> }>
    }
    const fakeSession = { id: 'sess-long', header: {} } as unknown as Session
    for (let t = 1; t <= MAX_SENDER_TURNS_PER_SESSION + 40; t += 1) {
      obsInternal.handleLiveSessionEvent(fakeSession, {
        type: 'user/message',
        seq: t,
        time: nowMs + t,
        data: { turn: t, content: [{ type: 'text', text: `turn ${t}` }] },
      } as unknown as SessionEvent)
    }
    const senderState = obsInternal.sessionSenders.get('sess-long')!
    expect(senderState.byTurn.size).toBe(MAX_SENDER_TURNS_PER_SESSION)
    expect(senderState.byTurn.has(1)).toBe(false)
    expect(senderState.byTurn.has(MAX_SENDER_TURNS_PER_SESSION + 40)).toBe(true)

    // 2. InboundPayloadHydrator sentMessageIdsBySession inner Set <= 500
    const hydrator = new InboundPayloadHydrator({} as never)
    for (let i = 1; i <= MAX_SENT_MESSAGE_IDS_PER_SESSION + 50; i += 1) {
      hydrator.recordSentLarkMessage('sess-hydrator', undefined, `msg_${i}`)
    }
    const injected = hydrator.collectInjectedMessageIds('sess-hydrator')
    expect(injected.size).toBe(MAX_SENT_MESSAGE_IDS_PER_SESSION)
    expect(injected.has('msg_1')).toBe(false)
    expect(injected.has(`msg_${MAX_SENT_MESSAGE_IDS_PER_SESSION + 50}`)).toBe(true)

    // 3. LarkBotTransport sdkErrors <= 100
    const transport = new LarkBotTransport(makeBot({ defaultWorkingDir: dataDir }), {
      onMessage: async () => {},
    })
    const recordSdkErrorCode = (
      transport as unknown as { recordSdkErrorCode: (code: string, hint?: string) => void }
    ).recordSdkErrorCode.bind(transport)
    for (let i = 1; i <= MAX_SDK_ERRORS + 25; i += 1) {
      recordSdkErrorCode(`err_${i}`)
    }
    const diag = transport.getDiagnosticsSnapshot()
    expect(diag.sdkErrors).toHaveLength(MAX_SDK_ERRORS)
    expect(diag.sdkErrors.some((e) => e.code === 'err_1')).toBe(false)
    expect(diag.sdkErrors.some((e) => e.code === `err_${MAX_SDK_ERRORS + 25}`)).toBe(true)

    // 4. TurnRoutingCoordinator tierTargetCooldowns purges expired & caps at 256
    const coordinator = new TurnRoutingCoordinator({} as never, {} as never, hydrator, {} as never)
    const cooldowns = (coordinator as unknown as { tierTargetCooldowns: Map<string, number> })
      .tierTargetCooldowns
    // Expired entry should be purged on next write
    coordinator.markTierTargetCooldown('codex', 'expired-prof', 'm-exp', 1_000)
    for (let i = 1; i <= MAX_TIER_TARGET_COOLDOWNS + 30; i += 1) {
      coordinator.markTierTargetCooldown('codex', `prof_${i}`, `m_${i}`, 10_000_000 + i)
    }
    expect(cooldowns.size).toBe(MAX_TIER_TARGET_COOLDOWNS)
    expect(
      coordinator.isTierTargetInCooldown(
        { agentPreset: 'codex', runtimeProfileId: 'expired-prof', model: 'm-exp', weight: 1 },
        10_000_500,
      ),
    ).toBe(false)
    expect(
      coordinator.isTierTargetInCooldown(
        { agentPreset: 'codex', runtimeProfileId: 'prof_1', model: 'm_1', weight: 1 },
        10_000_500,
      ),
    ).toBe(false)
    expect(
      coordinator.isTierTargetInCooldown(
        {
          agentPreset: 'codex',
          runtimeProfileId: `prof_${MAX_TIER_TARGET_COOLDOWNS + 30}`,
          model: `m_${MAX_TIER_TARGET_COOLDOWNS + 30}`,
          weight: 1,
        },
        10_000_500,
      ),
    ).toBe(true)
  })

  it('clears all 12 auxiliary state collections in BotConnectionPool.stopAll()', async () => {
    const { store } = makeStoreFixture('workmate-pr4b-pool-')
    const pool = new BotConnectionPool({
      ctx: makeMockCtx(),
      store,
      onMessage: async () => {},
      onStatusChange: () => {},
    })

    const internal = pool as unknown as {
      botSyncQueues: Map<string, Promise<void>>
      preserveLocalDescriptionBots: Set<string>
      hydratedProfileBots: Set<string>
      profileAttemptedBots: Set<string>
      botCreatorOpenIds: Map<string, string>
      creatorAdminSeedInFlight: Map<string, Promise<boolean>>
      handledBotAddedEvents: Map<string, number>
      recentBotAddedChats: Map<string, number>
      autoCallbackSyncedAppIds: Set<string>
      callbackRefreshInFlight: Map<string, Promise<undefined>>
      groupMemberSyncCache: Map<string, unknown>
      groupMemberSyncInFlight: Map<string, Promise<unknown>>
    }

    internal.botSyncQueues.set('b1', Promise.resolve())
    internal.preserveLocalDescriptionBots.add('b1')
    internal.hydratedProfileBots.add('b1')
    internal.profileAttemptedBots.add('b1')
    internal.botCreatorOpenIds.set('b1', 'open_1')
    internal.creatorAdminSeedInFlight.set('b1', Promise.resolve(true))
    internal.handledBotAddedEvents.set('ev1', 1)
    internal.recentBotAddedChats.set('b1:c1', 1)
    internal.autoCallbackSyncedAppIds.add('cli_1')
    internal.callbackRefreshInFlight.set('b1', Promise.resolve(undefined))
    internal.groupMemberSyncCache.set('b1:c1', { syncedAtMs: 1, ttlMs: 1000, includeAvatars: false, members: [] })
    internal.groupMemberSyncInFlight.set('b1:c1', Promise.resolve({ members: [], updatedProfiles: 0 }))

    await pool.stopAll()

    expect(pool.transports.size).toBe(0)
    expect(internal.botSyncQueues.size).toBe(0)
    expect(internal.preserveLocalDescriptionBots.size).toBe(0)
    expect(internal.hydratedProfileBots.size).toBe(0)
    expect(internal.profileAttemptedBots.size).toBe(0)
    expect(internal.botCreatorOpenIds.size).toBe(0)
    expect(internal.creatorAdminSeedInFlight.size).toBe(0)
    expect(internal.handledBotAddedEvents.size).toBe(0)
    expect(internal.recentBotAddedChats.size).toBe(0)
    expect(internal.autoCallbackSyncedAppIds.size).toBe(0)
    expect(internal.callbackRefreshInFlight.size).toBe(0)
    expect(internal.groupMemberSyncCache.size).toBe(0)
    expect(internal.groupMemberSyncInFlight.size).toBe(0)
  })
})

// ── Module 4: Topic Board Lifecycle, ownerBotId Self-Heal & 60s Auth Cache ───

describe('PR-4B Module 4: Topic board lifecycle closure, ownerBotId self-heal & 60s memberAuthCache', () => {
  function mockTabRemoval(store: LarkBridgeStore) {
    return vi.fn(async (chatId: string, botId: string) => {
      store.topicBoardRepo.clearBoardTab(chatId, { botId })
      return { ok: true as const }
    })
  }

  it('hands off chat_topics & chat_topic_boards on deleteBot when a successor exists, and cleans up + unpins remote board when last bot is deleted', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-delbot-')
    store.upsertBot(makeBot({ id: 'bot-1', name: 'Bot 1', larkAppId: 'cli_1', defaultWorkingDir: dataDir }))
    store.upsertBot(makeBot({ id: 'bot-2', name: 'Bot 2', larkAppId: 'cli_2', defaultWorkingDir: dataDir }))

    // chat_shared has bot-1 and enabled successor bot-2 (with board enabled); chat_solo has only bot-1
    store.upsertGroup({
      botId: 'bot-1',
      chatId: 'chat_shared',
      chatName: 'Shared',
      enabled: true,
      topicBoardEnabled: 'on',
    })
    store.upsertGroup({
      botId: 'bot-2',
      chatId: 'chat_shared',
      chatName: 'Shared',
      enabled: true,
      topicBoardEnabled: 'on',
    })
    store.upsertGroup({
      botId: 'bot-1',
      chatId: 'chat_solo',
      chatName: 'Solo',
      enabled: true,
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'on',
    })

    store.topicRepo.upsertTopic({
      chatId: 'chat_shared',
      topicAnchor: 'root_shared',
      rootMessageId: 'root_shared',
      ownerBotId: 'bot-1',
      title: 'Shared Topic',
      status: 'active',
    })
    store.topicBoardRepo.upsertBoard({
      chatId: 'chat_shared',
      botId: 'bot-1',
      boardMessageId: 'msg_board_shared',
      pinnedMode: 'top_notice',
    })

    store.topicRepo.upsertTopic({
      chatId: 'chat_solo',
      topicAnchor: 'root_solo',
      rootMessageId: 'root_solo',
      ownerBotId: 'bot-1',
      title: 'Solo Topic',
      status: 'active',
    })
    store.topicBoardRepo.upsertBoard({
      chatId: 'chat_solo',
      botId: 'bot-1',
      boardMessageId: 'msg_board_solo',
      pinnedMode: 'top_notice',
      chatTabId: 'tab_solo',
    })

    const unpinBoard = vi.fn(async () => ({ ok: true as const }))
    const removeChatTab = mockTabRemoval(store)
    const fakeManager = {
      store,
      syncBot: vi.fn(async () => {}),
      topicBoard: { unpinBoard, removeChatTab },
      sessionViewer: { invalidateAccess: vi.fn() },
    } as unknown as LarkBridgeManager

    const resp = await dispatchLarkApiRequest(makeMockCtx(), fakeManager, {
      method: 'DELETE',
      path: '/bots/bot-1',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(resp.status).toBe(200)

    // Solo chat had no successor -> remote unpin + removeChatTab called AND DB rows deleted
    expect(unpinBoard).toHaveBeenCalledTimes(1)
    expect(unpinBoard).toHaveBeenCalledWith('chat_solo', 'bot-1')
    expect(removeChatTab).toHaveBeenCalledTimes(1)
    expect(removeChatTab).toHaveBeenCalledWith('chat_solo', 'bot-1', 'if-unused')
    expect(store.topicRepo.getTopic('chat_solo', 'root_solo')).toBeUndefined()
    expect(store.topicBoardRepo.getBoard('chat_solo')).toBeUndefined()

    // Shared chat handed off atomically to bot-2 (and NOT unpinned)
    expect(store.topicRepo.getTopic('chat_shared', 'root_shared')?.ownerBotId).toBe('bot-2')
    expect(store.topicBoardRepo.getBoard('chat_shared')?.botId).toBe('bot-2')
  })

  it('self-heals stale/deleted/disabled ownerBotId in TopicService so root-message emoji sync never deadlocks', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-owner-')
    const oldBot = store.upsertBot(
      makeBot({
        id: 'bot-old',
        name: 'Old Bot',
        larkAppId: 'cli_old',
        enabled: false,
        defaultWorkingDir: dataDir,
      }),
    )
    const liveBot = store.upsertBot(
      makeBot({
        id: 'bot-live',
        name: 'Live Bot',
        larkAppId: 'cli_live',
        enabled: true,
        defaultWorkingDir: dataDir,
      }),
    )
    store.upsertGroup({
      botId: oldBot.id,
      chatId: 'chat_heal',
      chatName: 'Heal Room',
      enabled: true,
      topicStatusReaction: 'on',
    })
    store.upsertGroup({
      botId: liveBot.id,
      chatId: 'chat_heal',
      chatName: 'Heal Room',
      enabled: true,
      topicStatusReaction: 'on',
    })

    // Seed topic owned by disabled bot-old (simulating pre-existing stale ownerBotId)
    store.topicRepo.upsertTopic({
      chatId: 'chat_heal',
      topicAnchor: 'root_1',
      rootMessageId: 'root_1',
      ownerBotId: oldBot.id,
      title: 'Stale Owner Topic',
      status: 'active',
    })

    const addedReactions: Array<{ messageId: string; emoji: string }> = []
    const liveTransport = {
      addReaction: vi.fn(async (messageId: string, emoji: string) => {
        addedReactions.push({ messageId, emoji })
        return 'react_healed_1'
      }),
      removeReaction: vi.fn(async () => {}),
    }

    const topicService = new TopicService({
      ctx: makeMockCtx(),
      store,
      getTransport: (botId) => (botId === liveBot.id ? (liveTransport as never) : undefined),
    })

    // Marking topic done triggers performReactionSync: MUST self-heal ownerBotId to bot-live and add DONE emoji
    await topicService.markDone({
      chatId: 'chat_heal',
      botId: liveBot.id,
      topicAnchor: 'root_1',
    })
    // Wait for queued reaction sync to flush
    await new Promise((resolve) => setTimeout(resolve, 20))

    const healed = store.topicRepo.getTopic('chat_heal', 'root_1')
    expect(healed?.ownerBotId).toBe(liveBot.id)
    expect(healed?.statusReactionBotId).toBe(liveBot.id)
    expect(healed?.statusReactionId).toBe('react_healed_1')
    expect(addedReactions).toHaveLength(1)
    expect(addedReactions[0]?.messageId).toBe('root_1')

    // Also test recordReplyDelivery when existing owner was completely deleted
    store.topicRepo.upsertTopic({
      chatId: 'chat_heal',
      topicAnchor: 'root_2',
      rootMessageId: 'root_2',
      ownerBotId: 'bot-deleted-ghost',
      title: 'Ghost Owner Topic',
      status: 'active',
    })
    const recorded = await topicService.recordReplyDelivery({
      bot: liveBot,
      sessionMode: 'thread',
      msg: {
        botId: liveBot.id,
        chatId: 'chat_heal',
        chatType: 'group',
        messageId: 'root_2',
        rootId: 'root_2',
        senderType: 'user',
        text: 'hello',
        imageKeys: [],
        mentions: [],
        resources: [],
        createTimeMs: Date.now(),
        msgType: 'text',
      } as never,
      sessionId: 'sess-heal-2',
    })
    expect(recorded?.ownerBotId).toBe(liveBot.id)
    expect(store.topicRepo.getTopic('chat_heal', 'root_2')?.ownerBotId).toBe(liveBot.id)
  })

  it('unpins board & removes chat tab when toggles are turned off and deletes board record when last group binding is removed', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-groups-')
    store.upsertBot(
      makeBot({
        id: 'bot-a',
        larkAppId: 'cli_a',
        defaultWorkingDir: dataDir,
        topicBoardEnabled: false,
        topicChatTabEnabled: false,
      }),
    )
    store.upsertBot(
      makeBot({
        id: 'bot-b',
        larkAppId: 'cli_b',
        defaultWorkingDir: dataDir,
        topicBoardEnabled: false,
        topicChatTabEnabled: false,
      }),
    )
    store.upsertGroup({
      botId: 'bot-a',
      chatId: 'chat_g',
      chatName: 'Board Group',
      enabled: true,
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'on',
    })
    store.upsertGroup({
      botId: 'bot-b',
      chatId: 'chat_g',
      chatName: 'Board Group',
      enabled: true,
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'off',
    })
    store.topicBoardRepo.upsertBoard({
      chatId: 'chat_g',
      botId: 'bot-a',
      boardMessageId: 'msg_board_g',
      pinnedMode: 'top_notice',
      chatTabId: 'tab_g',
      chatTabUrl: 'https://example.com/workmate/chat-board?chat=chat_g',
    })

    const unpinBoard = vi.fn(async () => ({ ok: true as const }))
    const removeChatTab = mockTabRemoval(store)
    const fakeManager = {
      store,
      syncGroupWorkspace: vi.fn(async () => {}),
      cancelDisabledTurns: vi.fn(),
      peerCollab: { syncLocalPeerGroupConfigs: vi.fn(async () => []) },
      topicBoard: { unpinBoard, removeChatTab },
      sessionViewer: { invalidateAccess: vi.fn() },
    } as unknown as LarkBridgeManager

    // 1. Turning off bot-a's toggles while bot-b STILL has topicBoardEnabled='on':
    //    should remove chat tab (neither has tab enabled now), but NOT unpin board yet!
    const put1 = await dispatchLarkApiRequest(makeMockCtx(), fakeManager, {
      method: 'PUT',
      path: '/groups/bot-a/chat_g',
      body: { topicBoardEnabled: 'off', topicChatTabEnabled: 'off' },
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(put1.status).toBe(200)
    expect(unpinBoard).not.toHaveBeenCalled()
    expect(removeChatTab).toHaveBeenCalledTimes(1)
    expect(removeChatTab).toHaveBeenCalledWith('chat_g', 'bot-a', 'if-unused')

    // 2. Turning off bot-b's topicBoardEnabled -> now NO enabled bot wants the board -> unpins!
    const put2 = await dispatchLarkApiRequest(makeMockCtx(), fakeManager, {
      method: 'PUT',
      path: '/groups/bot-b/chat_g',
      body: { topicBoardEnabled: 'off' },
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(put2.status).toBe(200)
    expect(unpinBoard).toHaveBeenCalledTimes(1)
    expect(unpinBoard).toHaveBeenCalledWith('chat_g', 'bot-b')

    // 3. Deleting bot-a leaves bot-b bound -> board record still exists
    unpinBoard.mockClear()
    removeChatTab.mockClear()
    const del1 = await dispatchLarkApiRequest(makeMockCtx(), fakeManager, {
      method: 'DELETE',
      path: '/groups/bot-a/chat_g',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(del1.status).toBe(200)
    expect(store.topicBoardRepo.getBoard('chat_g')).toBeDefined()

    // Deleting the final binding must not try to remove the already cleared Tab again.
    expect(store.topicBoardRepo.getBoard('chat_g')?.chatTabId).toBeUndefined()
    const del2 = await dispatchLarkApiRequest(makeMockCtx(), fakeManager, {
      method: 'DELETE',
      path: '/groups/bot-b/chat_g',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(del2.status).toBe(200)
    expect(unpinBoard).toHaveBeenCalledWith('chat_g', 'bot-b')
    expect(removeChatTab).not.toHaveBeenCalled()
    expect(store.topicBoardRepo.getBoard('chat_g')).toBeUndefined()
  })

  it('tightens TopicBoardService memberAuthCache TTL to 60s so removed members lose card action access promptly', async () => {
    expect(MEMBER_AUTH_CACHE_TTL_MS).toBe(60_000)

    const { dataDir, store } = makeStoreFixture('workmate-pr4b-authcache-')
    const bot = store.upsertBot(makeBot({ id: 'bot-auth', defaultWorkingDir: dataDir }))
    store.upsertGroup({
      botId: bot.id,
      chatId: 'chat_auth',
      chatName: 'Auth Room',
      enabled: true,
      topicBoardEnabled: 'on',
    })
    store.topicRepo.upsertTopic({
      chatId: 'chat_auth',
      topicAnchor: 'root_auth',
      rootMessageId: 'root_auth',
      ownerBotId: bot.id,
      title: 'Auth Topic',
      status: 'active',
    })

    let currentNowMs = 1_000_000
    let memberStillInChat = true
    const listChatMembers = vi.fn(async () =>
      memberStillInChat ? [{ openId: 'user_member_1' }] : [],
    )
    const topicService = new TopicService({
      ctx: makeMockCtx(),
      store,
      getTransport: () => undefined,
    })
    const boardService = new TopicBoardService({
      ctx: makeMockCtx(),
      store,
      topics: topicService,
      getTransport: () => undefined,
      getAdvertisedWebOrigin: () => '',
      sessionWebUrl: (sid) => `https://example.com/s/${sid}`,
      buildPublicBoardUrl: () => undefined,
      listChatMembers,
      now: () => currentNowMs,
    })

    const makeCardEvent = () => ({
      botId: bot.id,
      operatorOpenId: 'user_member_1',
      openMessageId: 'msg_board',
      openChatId: 'chat_auth',
      actionValue: {
        kind: 'topic_board',
        op: 'refresh',
        chatId: 'chat_auth',
      },
    })

    // T=0: member is in chat -> allowed & cached (toastType !== 'error' because refresh succeeded/offline, not auth-rejected)
    const r1 = await boardService.handleCardAction(makeCardEvent() as never)
    expect(r1?.toast).not.toContain('无权操作')
    expect(listChatMembers).toHaveBeenCalledTimes(1)

    // Member leaves chat at T+30s -> still within 60s cache window
    memberStillInChat = false
    currentNowMs += 30_000
    const r2 = await boardService.handleCardAction(makeCardEvent() as never)
    expect(r2?.toast).not.toContain('无权操作')
    expect(listChatMembers).toHaveBeenCalledTimes(1)

    // Advance past 60s (T+61s) -> cache expired, re-fetches members, and rejects removed member!
    currentNowMs += 31_000
    const r3 = await boardService.handleCardAction(makeCardEvent() as never)
    expect(r3?.toastType).toBe('error')
    expect(r3?.toast).toContain('无权操作')
    expect(listChatMembers).toHaveBeenCalledTimes(2)
  })

  it('self-heals stale/disabled ownerBotId before emitChange on markDone & renameTopic and refreshes TopicBoardService via live successor bot', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-board-heal-')
    const disabledOldBot = store.upsertBot(
      makeBot({
        id: 'bot-old-owner',
        name: 'Disabled Owner',
        larkAppId: 'cli_old_owner',
        enabled: false,
        defaultWorkingDir: dataDir,
      }),
    )
    const liveSuccessorBot = store.upsertBot(
      makeBot({
        id: 'bot-live-board',
        name: 'Live Successor',
        larkAppId: 'cli_live_board',
        enabled: true,
        defaultWorkingDir: dataDir,
      }),
    )

    store.upsertGroup({
      botId: disabledOldBot.id,
      chatId: 'chat_board_heal',
      chatName: 'Board Heal Group',
      enabled: true,
      topicBoardEnabled: 'on',
    })
    store.upsertGroup({
      botId: liveSuccessorBot.id,
      chatId: 'chat_board_heal',
      chatName: 'Board Heal Group',
      enabled: true,
      topicBoardEnabled: 'on',
    })

    // Seed two topics still owned by disabledOldBot (and a deleted ghost bot)
    store.topicRepo.upsertTopic({
      chatId: 'chat_board_heal',
      topicAnchor: 'root_done_heal',
      rootMessageId: 'root_done_heal',
      ownerBotId: disabledOldBot.id,
      title: '待闭环任务',
      status: 'active',
    })
    store.topicRepo.upsertTopic({
      chatId: 'chat_board_heal',
      topicAnchor: 'root_rename_heal',
      rootMessageId: 'root_rename_heal',
      ownerBotId: 'bot-deleted-owner',
      title: '旧标题',
      status: 'active',
    })

    const sentCards: Array<{ chatId: string; card: Record<string, unknown> }> = []
    const patchedCards: Array<{ messageId: string; card: Record<string, unknown> }> = []
    let boardMsgSeq = 0
    const liveTransport = {
      state: { larkAppId: liveSuccessorBot.larkAppId },
      sendProactiveMessage: vi.fn(async (input: { receiveId?: string; content: string }) => {
        boardMsgSeq += 1
        sentCards.push({
          chatId: input.receiveId ?? '',
          card: JSON.parse(input.content) as Record<string, unknown>,
        })
        return { messageId: `msg_live_board_${boardMsgSeq}` }
      }),
      patchMessageCard: vi.fn(async (messageId: string, card: Record<string, unknown>) => {
        patchedCards.push({ messageId, card })
      }),
      putChatTopNotice: vi.fn(async () => {}),
      pinMessage: vi.fn(async () => {}),
      addReaction: vi.fn(async () => 'react_live_1'),
      removeReaction: vi.fn(async () => {}),
    }

    const topicService = new TopicService({
      ctx: makeMockCtx(),
      store,
      getTransport: (botId) => (botId === liveSuccessorBot.id ? (liveTransport as never) : undefined),
    })
    const boardService = new TopicBoardService({
      ctx: makeMockCtx(),
      store,
      topics: topicService,
      getTransport: (botId) => (botId === liveSuccessorBot.id ? (liveTransport as never) : undefined),
      getAdvertisedWebOrigin: () => '',
      sessionWebUrl: (sid) => `https://example.com/s/${sid}`,
      buildPublicBoardUrl: () => undefined,
      debounceMs: 10,
    })

    try {
      // 1. markDone on topic owned by disabledOldBot -> heals ownerBotId to liveSuccessorBot BEFORE emitChange
      //    so TopicBoardService creates & pins board card via liveSuccessorBot!
      const doneRes = await topicService.markDone({
        chatId: 'chat_board_heal',
        botId: disabledOldBot.id,
        topicAnchor: 'root_done_heal',
      })
      expect(doneRes?.ownerBotId).toBe(liveSuccessorBot.id)
      expect(store.topicRepo.getTopic('chat_board_heal', 'root_done_heal')?.ownerBotId).toBe(
        liveSuccessorBot.id,
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(sentCards).toHaveLength(1)
      expect(sentCards[0]?.chatId).toBe('chat_board_heal')

      // 2. renameTopic on topic owned by deleted ghost bot -> heals ownerBotId BEFORE emitChange
      //    so TopicBoardService patches the live board card via liveSuccessorBot!
      const renameRes = topicService.renameTopic({
        chatId: 'chat_board_heal',
        botId: 'bot-deleted-owner',
        topicAnchor: 'root_rename_heal',
        rawTitle: '自愈后新标题',
      })
      expect(renameRes.ok).toBe(true)
      if (renameRes.ok) {
        expect(renameRes.topic.ownerBotId).toBe(liveSuccessorBot.id)
      }
      expect(store.topicRepo.getTopic('chat_board_heal', 'root_rename_heal')?.ownerBotId).toBe(
        liveSuccessorBot.id,
      )
      await new Promise((resolve) => setTimeout(resolve, 60))
      expect(patchedCards.length).toBeGreaterThanOrEqual(1)
      expect(patchedCards[patchedCards.length - 1]?.messageId).toBe('msg_live_board_1')
    } finally {
      boardService.dispose()
      topicService.dispose()
    }
  })

  it('unpins remote board & removes chat tab on DELETE /bots/:botId when remaining co-group bots are disabled or have toggles turned off', async () => {
    const { dataDir, store } = makeStoreFixture('workmate-pr4b-delbot-surface-')
    store.upsertBot(
      makeBot({
        id: 'bot-owner',
        name: 'Owner Bot',
        larkAppId: 'cli_owner',
        enabled: true,
        defaultWorkingDir: dataDir,
      }),
    )
    store.upsertBot(
      makeBot({
        id: 'bot-disabled',
        name: 'Disabled Peer',
        larkAppId: 'cli_disabled',
        enabled: false,
        defaultWorkingDir: dataDir,
      }),
    )
    store.upsertBot(
      makeBot({
        id: 'bot-toggles-off',
        name: 'No-Board Peer',
        larkAppId: 'cli_toggles_off',
        enabled: true,
        topicBoardEnabled: false,
        topicChatTabEnabled: false,
        defaultWorkingDir: dataDir,
      }),
    )

    // Chat A: remaining peer bot-disabled is disabled (enabled=false)
    store.upsertGroup({
      botId: 'bot-owner',
      chatId: 'chat_disabled_peer',
      chatName: 'Disabled Peer Chat',
      enabled: true,
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'on',
    })
    store.upsertGroup({
      botId: 'bot-disabled',
      chatId: 'chat_disabled_peer',
      chatName: 'Disabled Peer Chat',
      enabled: true,
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'on',
    })
    store.topicBoardRepo.upsertBoard({
      chatId: 'chat_disabled_peer',
      botId: 'bot-owner',
      boardMessageId: 'msg_board_a',
      pinnedMode: 'top_notice',
      chatTabId: 'tab_a',
      chatTabUrl: 'https://example.com/workmate/chat-board?chat=chat_disabled_peer',
    })

    // Chat B: remaining peer bot-toggles-off is enabled, but explicitly turned off board & chat tab
    store.upsertGroup({
      botId: 'bot-owner',
      chatId: 'chat_toggles_off_peer',
      chatName: 'Toggles Off Peer Chat',
      enabled: true,
      topicBoardEnabled: 'on',
      topicChatTabEnabled: 'on',
    })
    store.upsertGroup({
      botId: 'bot-toggles-off',
      chatId: 'chat_toggles_off_peer',
      chatName: 'Toggles Off Peer Chat',
      enabled: true,
      topicBoardEnabled: 'off',
      topicChatTabEnabled: 'off',
    })
    store.topicBoardRepo.upsertBoard({
      chatId: 'chat_toggles_off_peer',
      botId: 'bot-owner',
      boardMessageId: 'msg_board_b',
      pinnedMode: 'pin',
      chatTabId: 'tab_b',
      chatTabUrl: 'https://example.com/workmate/chat-board?chat=chat_toggles_off_peer',
    })

    const unpinBoard = vi.fn(async () => ({ ok: true as const }))
    const removeChatTab = mockTabRemoval(store)
    const fakeManager = {
      store,
      syncBot: vi.fn(async () => {}),
      topicBoard: { unpinBoard, removeChatTab },
      sessionViewer: { invalidateAccess: vi.fn() },
    } as unknown as LarkBridgeManager

    const resp = await dispatchLarkApiRequest(makeMockCtx(), fakeManager, {
      method: 'DELETE',
      path: '/bots/bot-owner',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(resp.status).toBe(200)

    // Both chats have NO remaining enabled bot keeping board/tab active -> MUST unpin & remove tab for BOTH!
    expect(unpinBoard).toHaveBeenCalledTimes(2)
    expect(unpinBoard).toHaveBeenCalledWith('chat_disabled_peer', 'bot-owner')
    expect(unpinBoard).toHaveBeenCalledWith('chat_toggles_off_peer', 'bot-owner')
    expect(removeChatTab).toHaveBeenCalledTimes(2)
    expect(removeChatTab).toHaveBeenCalledWith('chat_disabled_peer', 'bot-owner', 'if-unused')
    expect(removeChatTab).toHaveBeenCalledWith('chat_toggles_off_peer', 'bot-owner', 'if-unused')
  })
})
