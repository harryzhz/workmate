import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import type { Context } from '@deepseek-ai/cordis'
import { LarkPlatformManager } from '@workmate/channel-lark'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotConnectionPool } from '../src/bot-connection-pool.js'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { ensureCliAuthEndpoint, OPERATOR_TOKEN_HEADER } from '../src/cli-support.js'
import { createLarkHttpHandler, type ConnectionAdmitter } from '../src/http-api.js'
import { ObservabilityService } from '../src/observability-service.js'
import { RuntimeCatalog } from '../src/runtime-catalog.js'
import { compareBotsByName, type BotNameSortable } from '../src/storage/config-repo.js'
import { CONFIG_SNAPSHOT_FILENAME } from '../src/storage/database.js'
import { LarkBridgeStore } from '../src/store.js'

const tempDirs: string[] = []
const openStores: LarkBridgeStore[] = []

function makeTempDir(prefix = 'workmate-bot-sort-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeStore(dir = makeTempDir()): { dir: string; store: LarkBridgeStore } {
  const store = new LarkBridgeStore(dir)
  openStores.push(store)
  return { dir, store }
}

function seedBot(
  store: LarkBridgeStore,
  input: { readonly id: string; readonly name: string; readonly enabled?: boolean },
) {
  return store.upsertBot({
    id: input.id,
    name: input.name,
    enabled: input.enabled ?? true,
    larkAppId: `cli_${input.id.replace(/[^a-zA-Z0-9]/g, '_')}`,
    larkAppSecret: `sec_${input.id}`,
    defaultWorkingDir: '~',
  })
}

function invokeHandler(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
  opts: { method?: string; url: string; body?: unknown; headers?: Record<string, string> },
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const rawBody = opts.body !== undefined ? JSON.stringify(opts.body) : ''
    const req = Readable.from(rawBody ? [Buffer.from(rawBody)] : []) as unknown as IncomingMessage
    req.method = opts.method ?? 'GET'
    req.url = opts.url
    req.headers = opts.headers ?? {}

    let status = 200
    let body = ''
    const res = {
      writeHead(code: number) {
        status = code
        return res
      },
      end(chunk?: string | Buffer) {
        if (chunk) body += chunk.toString()
        resolve({ status, json: body ? JSON.parse(body) : {} })
      },
    } as unknown as ServerResponse

    Promise.resolve(handler(req, res)).catch(reject)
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

describe('compareBotsByName (SSOT bot name comparator)', () => {
  it('sorts Chinese names by zh-CN pinyin order', () => {
    const items = [
      { id: 'b1', name: '霜月' },
      { id: 'b2', name: '恒月' },
      { id: 'b3', name: '新月' },
    ]
    const sorted = [...items].sort(compareBotsByName)
    expect(sorted.map((x) => x.name)).toEqual(['恒月', '霜月', '新月'])
  })

  it('sorts English names case-insensitively and numbers in natural numeric order', () => {
    const english = [
      { id: '1', name: 'Gamma' },
      { id: '2', name: 'alpha' },
      { id: '3', name: 'Beta' },
    ]
    expect([...english].sort(compareBotsByName).map((x) => x.name)).toEqual([
      'alpha',
      'Beta',
      'Gamma',
    ])

    const numbered = [
      { id: 'n1', name: 'Partner 10' },
      { id: 'n2', name: 'Partner 2' },
      { id: 'n3', name: 'Partner 1' },
    ]
    expect([...numbered].sort(compareBotsByName).map((x) => x.name)).toEqual([
      'Partner 1',
      'Partner 2',
      'Partner 10',
    ])
  })

  it('trims whitespace and breaks ties deterministically by exact name then id / botId', () => {
    // Case-only difference: deterministic regardless of initial input order
    const caseForward = [
      { id: 'b-upper', name: 'Alpha' },
      { id: 'b-lower', name: 'alpha' },
    ].sort(compareBotsByName)
    const caseReverse = [
      { id: 'b-lower', name: 'alpha' },
      { id: 'b-upper', name: 'Alpha' },
    ].sort(compareBotsByName)
    expect(caseForward.map((x) => x.id)).toEqual(caseReverse.map((x) => x.id))

    // Full-width vs half-width difference: deterministic regardless of input order
    const widthForward = [
      { id: 'w-full', name: 'BotＡ' },
      { id: 'w-half', name: 'BotA' },
    ].sort(compareBotsByName)
    const widthReverse = [
      { id: 'w-half', name: 'BotA' },
      { id: 'w-full', name: 'BotＡ' },
    ].sort(compareBotsByName)
    expect(widthForward.map((x) => x.id)).toEqual(widthReverse.map((x) => x.id))

    // Identical names (after trim): stable fallback by id or botId
    const dupById = [
      { id: 'bot-c', name: '同班助手' },
      { id: 'bot-a', name: '  同班助手  ' },
      { id: 'bot-b', name: '同班助手' },
    ].sort(compareBotsByName)
    expect(dupById.map((x) => x.id)).toEqual(['bot-a', 'bot-b', 'bot-c'])

    // Supports botId field (ObservabilityBotRow / LarkBotStatus) and empty-id fallback to botId
    const dupByBotId: BotNameSortable[] = [
      { id: '', botId: 'bot-2', name: 'Helper' },
      { botId: 'bot-1', name: 'Helper' },
    ]
    expect([...dupByBotId].sort(compareBotsByName).map((x) => x.botId)).toEqual(['bot-1', 'bot-2'])
  })

  it('forms a strict weak ordering (irreflexive, antisymmetric, transitive) across mixed inputs', () => {
    const samples: BotNameSortable[] = [
      { id: 'b1', name: '霜月' },
      { id: 'b2', name: '恒月' },
      { id: 'b3', name: '新月' },
      { id: 'b4', name: 'alpha' },
      { id: 'b5', name: 'Alpha' },
      { id: 'b6', name: 'Beta' },
      { id: 'b7', name: 'Partner 2' },
      { id: 'b8', name: 'Partner 02' },
      { id: 'b9', name: 'Partner 10' },
      { id: 'b10', name: 'Partner 2' },
      { botId: 'b11', name: '' },
    ]

    for (const a of samples) {
      expect(compareBotsByName(a, a)).toBe(0)
      for (const b of samples) {
        const ab = Math.sign(compareBotsByName(a, b))
        const ba = Math.sign(compareBotsByName(b, a))
        expect(ab + ba).toBe(0)
        for (const c of samples) {
          const bc = Math.sign(compareBotsByName(b, c))
          const ac = Math.sign(compareBotsByName(a, c))
          if (ab <= 0 && bc <= 0) {
            expect(ac).toBeLessThanOrEqual(0)
          }
        }
      }
    }
  })
})

describe('ConfigRepo / LarkBridgeStore bot list name sorting', () => {
  it('returns bots sorted by name without grouping by enabled status, re-sorts on rename, and preserves order across reopen and snapshot', () => {
    const { dir, store } = makeStore()
    seedBot(store, { id: 'bot-z', name: '霜月', enabled: false })
    seedBot(store, { id: 'bot-10', name: 'Partner 10', enabled: true })
    seedBot(store, { id: 'bot-m', name: '新月', enabled: true })
    seedBot(store, { id: 'bot-2', name: 'Partner 2', enabled: false })
    seedBot(store, { id: 'bot-a', name: '恒月', enabled: true })
    seedBot(store, { id: 'bot-dup-2', name: 'Alpha', enabled: true })
    seedBot(store, { id: 'bot-dup-1', name: 'alpha', enabled: false })

    const initialIds = store.listBots().map((b) => b.id)
    expect(initialIds).toEqual([
      'bot-a',
      'bot-z',
      'bot-m',
      'bot-dup-1',
      'bot-dup-2',
      'bot-2',
      'bot-10',
    ])

    // Toggling enabled status must not jump row position
    const target = store.getBot('bot-z')!
    store.upsertBot({ ...target, enabled: true })
    expect(store.listBots().map((b) => b.id)).toEqual(initialIds)

    // Renaming a bot invalidates cache and immediately re-sorts
    store.upsertBot({ ...store.getBot('bot-10')!, name: '安澜' })
    expect(store.listBots().map((b) => b.name)).toEqual([
      '安澜',
      '恒月',
      '霜月',
      '新月',
      'alpha',
      'Alpha',
      'Partner 2',
    ])

    // Snapshot export writes bots in sorted order
    store.flushConfigSnapshot()
    const snapshot = JSON.parse(readFileSync(join(dir, CONFIG_SNAPSHOT_FILENAME), 'utf8')) as {
      bots: Array<{ id: string; name: string }>
    }
    expect(snapshot.bots.map((b) => b.id)).toEqual(store.listBots().map((b) => b.id))

    // Re-opening SQLite database preserves identical sorted order
    store.close()
    const reopened = new LarkBridgeStore(dir)
    openStores.push(reopened)
    expect(reopened.listBots().map((b) => b.name)).toEqual([
      '安澜',
      '恒月',
      '霜月',
      '新月',
      'alpha',
      'Alpha',
      'Partner 2',
    ])
  })
})

describe('Downstream consumers: GET /bots, listBotStatuses, Cockpit & ObservabilityService', () => {
  it('returns sorted bots from GET /bots, listBotStatuses(), and buildCockpit() before and after rename', async () => {
    const { dir, store } = makeStore()
    seedBot(store, { id: 'bot-3', name: 'Partner 10', enabled: true })
    seedBot(store, { id: 'bot-1', name: '霜月', enabled: false })
    seedBot(store, { id: 'bot-2', name: '恒月', enabled: true })
    seedBot(store, { id: 'bot-4', name: 'Partner 2', enabled: true })

    const cliAuth = ensureCliAuthEndpoint(dir, 'http://127.0.0.1:3980')
    const platform = new LarkPlatformManager(
      dir,
      vi.fn().mockRejectedValue(new Error('offline')) as unknown as typeof fetch,
    )
    const fakeCtx = {
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
      get: () => undefined,
      llm: { listProviders: () => [], listModels: async () => [] },
      agents: { get: () => undefined },
    } as unknown as Context
    const runtimes = new RuntimeCatalog(fakeCtx)

    const pool = new BotConnectionPool({
      ctx: fakeCtx,
      store,
      runtimes,
      workspaces: {} as never,
      platform,
      directoryEnricher: {} as never,
      isDisposed: () => false,
      onInboundMessage: async () => {},
      onCardAction: async () => undefined,
      onBotReady: () => {},
    })

    // 1. BotConnectionPool.listBotStatuses() & CockpitProjector.buildCockpit().botRows
    const statuses = pool.listBotStatuses()
    expect(statuses.map((s) => s.name)).toEqual(['恒月', '霜月', 'Partner 2', 'Partner 10'])

    const cockpit = store.buildCockpit(statuses, (sid) => `/s/${sid}`)
    expect(cockpit.botRows.map((r) => r.name)).toEqual(['恒月', '霜月', 'Partner 2', 'Partner 10'])

    // 2. GET /bots HTTP route
    const manager = {
      store,
      runtimes,
      platform,
      cliAuth,
      listBotStatuses: () => pool.listBotStatuses(),
      syncBot: vi.fn().mockResolvedValue(undefined),
      ensureBotProfileHydrated: vi.fn().mockResolvedValue(undefined),
    } as unknown as LarkBridgeManager

    const admitter: ConnectionAdmitter = {
      admit: () => ({ role: 'owner' }),
    } as unknown as ConnectionAdmitter
    const handler = createLarkHttpHandler(fakeCtx, admitter, manager)

    const listRes = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/workmate/bots',
      headers: { [OPERATOR_TOKEN_HEADER]: cliAuth.operatorToken },
    })
    expect(listRes.status).toBe(200)
    const bots = listRes.json.bots as Array<{ id: string; name: string }>
    expect(bots.map((b) => b.name)).toEqual(['恒月', '霜月', 'Partner 2', 'Partner 10'])

    // Rename Partner 10 -> 北辰 and verify GET /bots + listBotStatuses reflect the new order
    store.upsertBot({ ...store.getBot('bot-3')!, name: '北辰' })
    const renamedRes = await invokeHandler(handler, {
      method: 'GET',
      url: '/api/workmate/bots',
      headers: { [OPERATOR_TOKEN_HEADER]: cliAuth.operatorToken },
    })
    expect(renamedRes.status).toBe(200)
    const renamedBots = renamedRes.json.bots as Array<{ id: string; name: string }>
    expect(renamedBots.map((b) => b.name)).toEqual(['北辰', '恒月', '霜月', 'Partner 2'])
    expect(pool.listBotStatuses().map((s) => s.name)).toEqual([
      '北辰',
      '恒月',
      '霜月',
      'Partner 2',
    ])
  })

  it('sorts ObservabilityService connections.bots by name (including deleted historical bots) and uses name as botRanking tie-breaker', async () => {
    const { dir, store } = makeStore()
    const nowMs = Date.UTC(2026, 11, 11, 12, 0, 0)

    seedBot(store, { id: 'bot-z', name: '霜月', enabled: true })
    seedBot(store, { id: 'bot-10', name: 'Partner 10', enabled: true })
    seedBot(store, { id: 'bot-2', name: 'Partner 2', enabled: true })
    seedBot(store, { id: 'bot-a', name: '恒月', enabled: true })
    seedBot(store, { id: 'bot-top', name: '星澜', enabled: true })
    seedBot(store, { id: 'bot-inbound', name: '云舟', enabled: true })

    // Record usage events:
    // - bot-top leads by totalTokens (5000)
    // - bot-inbound ties on totalTokens (1000) with the rest, but has 2 inbound turns -> ranks ahead of 1-inbound bots despite name sorting later
    // - bot-z, bot-10, bot-2, bot-a, bot-deleted all tie at 1000 tokens, 1 inbound, 1 session -> tie-broken by compareBotsByName
    // - bot-deleted is no longer in bots table but still has historical telemetry in the window (name falls back to id 'bot-deleted')
    const recordTurn = (
      botId: string,
      tokens: number,
      idx: number,
      sessionSuffix = '1',
    ) => {
      if (tokens > 0) {
        store.recordUsageEvent({
          id: `evt-${botId}-${idx}`,
          timestampMs: nowMs - 60_000 * (idx + 1),
          recordKind: 'llm_step',
          botId,
          chatId: 'oc_demo',
          chatType: 'group',
          sessionId: `sess-${botId}-${sessionSuffix}`,
          trigger: 'mention',
          agentPreset: 'codex',
          outcome: 'completed',
          inputTokens: tokens,
          outputTokens: 0,
        })
      }
      store.recordUsageEvent({
        id: `in-${botId}-${idx}`,
        timestampMs: nowMs - 60_000 * (idx + 1),
        recordKind: 'inbound',
        botId,
        chatId: 'oc_demo',
        chatType: 'group',
        sessionId: `sess-${botId}-${sessionSuffix}`,
        trigger: 'mention',
        agentPreset: 'codex',
        outcome: 'accepted',
      })
      store.recordUsageEvent({
        id: `turn-${botId}-${idx}`,
        timestampMs: nowMs - 60_000 * (idx + 1),
        recordKind: 'turn',
        botId,
        chatId: 'oc_demo',
        chatType: 'group',
        sessionId: `sess-${botId}-${sessionSuffix}`,
        trigger: 'mention',
        agentPreset: 'codex',
        outcome: 'replied',
        latencyMs: 500,
      })
    }

    recordTurn('bot-top', 5000, 1)
    recordTurn('bot-inbound', 600, 2)
    recordTurn('bot-inbound', 400, 3)
    recordTurn('bot-z', 1000, 4)
    recordTurn('bot-10', 1000, 5)
    recordTurn('bot-2', 1000, 6)
    recordTurn('bot-a', 1000, 7)
    recordTurn('bot-deleted', 1000, 8)

    const fakeCtx = { get: () => undefined } as unknown as Context
    const svc = new ObservabilityService({
      ctx: fakeCtx,
      dataDir: dir,
      store,
      startedAtMs: nowMs - 3_600_000,
      enableBackgroundTimers: false,
      // Deliberately return statuses in unsorted order to verify ObservabilityService enforces compareBotsByName
      listBotStatuses: () => [
        {
          botId: 'bot-10',
          larkAppId: 'cli_bot_10',
          name: 'Partner 10',
          enabled: true,
          connected: true,
          activeBindings: 0,
        },
        {
          botId: 'bot-inbound',
          larkAppId: 'cli_bot_inbound',
          name: '云舟',
          enabled: true,
          connected: true,
          activeBindings: 0,
        },
        {
          botId: 'bot-z',
          larkAppId: 'cli_bot_z',
          name: '霜月',
          enabled: true,
          connected: true,
          activeBindings: 0,
        },
        {
          botId: 'bot-top',
          larkAppId: 'cli_bot_top',
          name: '星澜',
          enabled: true,
          connected: true,
          activeBindings: 0,
        },
        {
          botId: 'bot-2',
          larkAppId: 'cli_bot_2',
          name: 'Partner 2',
          enabled: true,
          connected: false,
          activeBindings: 0,
        },
        {
          botId: 'bot-a',
          larkAppId: 'cli_bot_a',
          name: '恒月',
          enabled: true,
          connected: true,
          activeBindings: 0,
        },
      ],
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

    const payload = await svc.getPayload({ window: '24h', nowMs })

    // connections.bots strictly sorted by compareBotsByName (Chinese pinyin -> English natural, including deleted bot)
    expect(payload.technical.connections.bots.map((b) => b.name)).toEqual([
      '恒月',
      '霜月',
      '星澜',
      '云舟',
      'bot-deleted',
      'Partner 2',
      'Partner 10',
    ])

    // product.botRanking preserves totalTokens DESC -> inbound DESC -> sessions DESC, then breaks ties by compareBotsByName
    expect(payload.product.botRanking.map((b) => b.name)).toEqual([
      '星澜',
      '云舟',
      '恒月',
      '霜月',
      'bot-deleted',
      'Partner 2',
      'Partner 10',
    ])
  })
})
