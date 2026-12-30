import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LarkBotConfigSchema,
  LarkBotTransport,
  createLarkSdkLogger,
  describeLarkApiError,
  explainLarkErrorCode,
} from '@workmate/channel-lark'
import * as lark from '@larksuiteoapi/node-sdk'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BotConnectionPool } from '../src/bot-connection-pool.js'
import {
  assessWalBloat,
  buildBridgeDiagnostics,
  buildDiagnosticAlerts,
  isNodeVersionEngineRecommended,
  isNodeVersionSqliteReady,
  runOfflineDoctor,
} from '../src/diagnostics.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import {
  INSTANCE_LOCK_FILENAME,
  InstanceLock,
  InstanceLockConflictError,
} from '../src/instance-lock.js'
import { SplitBrainDetector } from '../src/split-brain-detector.js'
import { LarkBridgeStore } from '../src/store.js'
import { loopbackCliEnv } from './loopback-cli-env.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '../../..')
const tempDirs: string[] = []

function makeTempDir(prefix = 'dsh-lark-phaseb-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('InstanceLock, SplitBrainDetector, SDK Logger & Diagnostics/Doctor', () => {
  it('acquires exclusive bridge.lock, rejects alive foreign PID conflict, and reclaims stale dead-PID lock', () => {
    const dir = makeTempDir()
    const lock1 = new InstanceLock(dir, 'test')
    const st1 = lock1.acquire()
    expect(st1.held).toBe(true)
    expect(existsSync(join(dir, INSTANCE_LOCK_FILENAME))).toBe(true)
    lock1.release()
    expect(existsSync(join(dir, INSTANCE_LOCK_FILENAME))).toBe(false)

    // Write a lock held by an alive different PID (parent process PID).
    const aliveOtherPid = process.ppid > 0 && process.ppid !== process.pid ? process.ppid : 1
    writeFileSync(
      join(dir, INSTANCE_LOCK_FILENAME),
      JSON.stringify({
        pid: aliveOtherPid,
        host: hostname(),
        instanceId: 'foreign-instance',
        startedAtMs: Date.now() - 10_000,
        heartbeatAtMs: Date.now(),
        mode: 'web',
      }),
      'utf8',
    )
    const lock2 = new InstanceLock(dir, 'test')
    expect(() => lock2.acquire()).toThrow(InstanceLockConflictError)

    // Write a stale lock held by a guaranteed non-existent PID.
    writeFileSync(
      join(dir, INSTANCE_LOCK_FILENAME),
      JSON.stringify({
        pid: 99999999,
        host: hostname(),
        instanceId: 'dead-instance',
        startedAtMs: Date.now() - 300_000,
        heartbeatAtMs: Date.now() - 300_000,
        mode: 'web',
      }),
      'utf8',
    )
    const lock3 = new InstanceLock(dir, 'test')
    const recovered = lock3.acquire()
    expect(recovered.held).toBe(true)
    expect(recovered.recoveredStaleLock?.pid).toBe(99999999)
    lock3.release()
  })

  it('redacts secrets in SDK logs, downgrades optional-scope 41050/99992402 to warn with Chinese hints, and counts error codes', () => {
    const logs: Array<{ level: string; message: string }> = []
    const codes: Array<{ code: string; hint?: string }> = []
    const logger = createLarkSdkLogger({
      botId: 'bot-obs',
      botName: 'ObsBot',
      emit: (level, message) => logs.push({ level, message }),
      onErrorCode: (code, hint) => codes.push({ code, hint }),
    })

    logger.error({
      response: { data: { code: 41050, msg: 'no user authority error' } },
    })
    const fakeToken = `${'t'}-${'mocktoken1234567890'.repeat(2)}`
    const fakeSecret = `${'mock'}${'Value1234567890'}`
    logger.error(`Authorization: Bearer ${fakeToken} app_secret=${fakeSecret}`)

    expect(logs[0]?.level).toBe('warn')
    expect(logs[0]?.message).toContain('41050')
    expect(logs[0]?.message).toContain('通讯录权限范围不足')
    expect(codes[0]?.code).toBe('41050')
    expect(explainLarkErrorCode('99992402')).toContain('application:application:self_manage')
    expect(explainLarkErrorCode('230002')).toContain('机器人不在目标群聊')
    expect(explainLarkErrorCode('230013')).toContain('可用范围')

    const axiosErr = Object.assign(new Error('Request failed with status code 400'), {
      response: { data: { code: 230013, msg: 'Bot has NO availability to this user.' } },
    })
    const described = describeLarkApiError(axiosErr)
    expect(described.code).toBe('230013')
    expect(described.message).toBe('Bot has NO availability to this user.')
    expect(described.hint).toContain('可用范围')

    const tupleDescribed = describeLarkApiError([
      new Error('Request failed with status code 400'),
      { code: 230013, msg: 'Bot has NO availability to this user.' },
    ])
    expect(tupleDescribed.code).toBe('230013')
    expect(tupleDescribed.message).toBe('Bot has NO availability to this user.')

    expect(logs[1]?.message).not.toContain(fakeToken)
    expect(logs[1]?.message).not.toContain(fakeSecret)
    expect(logs[1]?.message).toContain('[REDACTED]')

    // Unhandled Feishu SDK event warnings must be suppressed to keep stderr clean,
    // while actionable non-matching warnings remain visible.
    const countBefore = logs.length
    logger.warn(['no im.message.reaction.created_v1 handle'])
    logger.warn(['no im.message.message_read_v1 handle'])
    expect(logs).toHaveLength(countBefore)

    logger.warn('ws reconnect backoff 5000ms')
    expect(logs).toHaveLength(countBefore + 1)
    expect(logs[countBefore]?.message).toContain('ws reconnect backoff')
  })

  it('detects cross-host split-brain when receiving own botOpenId message not sent by this instance, without false positives on own replies', async () => {
    const bot = LarkBotConfigSchema.parse({
      id: 'bot-sb',
      name: 'SplitBot',
      larkAppId: 'cli_sb_1',
      larkAppSecret: 'mock-secret-value',
      defaultWorkingDir: '~',
    })
    const externalEvents: Array<{ messageId: string; chatId: string }> = []
    const transport = new LarkBotTransport(bot, {
      onMessage: () => {},
      onExternalSelfMessage: (ev) =>
        externalEvents.push({ messageId: ev.messageId, chatId: ev.chatId }),
    })

    // Access private client & start state cleanly for deterministic transport test.
    const internal = transport as unknown as {
      client: {
        request: (opts: unknown) => Promise<unknown>
        im: { message: { create: (opts: unknown) => Promise<unknown> } }
      }
      botOpenId?: string
      startedAtMs?: number
      wsClient?: unknown
    }
    internal.botOpenId = 'ou_self_bot'
    internal.startedAtMs = 1_700_000_000_000
    internal.client.im.message.create = vi.fn().mockResolvedValue({
      data: { message_id: 'om_local_sent_1' },
    })

    await transport.sendReply({
      chatId: 'oc_group_1',
      replyMode: 'chat',
      text: 'hello from local',
    })
    expect(transport.wasSentByThisInstance('om_local_sent_1')).toBe(true)
    expect(transport.wasSentByThisInstance('om_remote_other_host_2')).toBe(false)

    // Verify SplitBrainDetector deduplicates audit emission within 10-minute cooldown.
    const detector = new SplitBrainDetector()
    const first = detector.recordExternalSelfMessage(
      {
        botId: 'bot-sb',
        larkAppId: 'cli_sb_1',
        botOpenId: 'ou_self_bot',
        chatId: 'oc_group_1',
        messageId: 'om_remote_1',
        createTimeMs: 1_700_000_020_000,
      },
      'SplitBot',
      1_700_000_020_000,
    )
    expect(first.shouldAudit).toBe(true)
    expect(first.alert.observedCount).toBe(1)

    const second = detector.recordExternalSelfMessage(
      {
        botId: 'bot-sb',
        larkAppId: 'cli_sb_1',
        botOpenId: 'ou_self_bot',
        chatId: 'oc_group_1',
        messageId: 'om_remote_2',
        createTimeMs: 1_700_000_040_000,
      },
      'SplitBot',
      1_700_000_040_000,
    )
    expect(second.shouldAudit).toBe(false)
    expect(second.alert.observedCount).toBe(2)

    expect(detector.clearAlert('bot-sb')).toBe(true)
    expect(detector.listAlerts()).toEqual([])
  })

  it('serves /diagnostics, /cockpit alerts, /events?traceId=, and offline lark-bridge doctor', async () => {
    const dir = makeTempDir()
    const store = new LarkBridgeStore(dir)
    const detector = new SplitBrainDetector()
    const lock = new InstanceLock(dir, 'test')
    lock.acquire()
    try {
      store.upsertBot({
        id: 'bot-diag',
        name: 'DiagBot',
        larkAppId: 'cli_diag_1',
        larkAppSecret: 'mock-secret-value',
        defaultWorkingDir: '~',
      })
      store.recordEvent({
        botId: 'bot-diag',
        chatId: 'oc_diag',
        traceId: 'tr_deadbeef',
        kind: 'inbound',
        summary: 'traced inbound',
      })
      detector.recordExternalSelfMessage(
        {
          botId: 'bot-diag',
          larkAppId: 'cli_diag_1',
          botOpenId: 'ou_bot_diag',
          chatId: 'oc_diag',
          messageId: 'om_ext_1',
          createTimeMs: Date.now(),
        },
        'DiagBot',
      )

      const fakeManager = {
        store,
        listBotStatuses: () => [
          {
            botId: 'bot-diag',
            larkAppId: 'cli_diag_1',
            name: 'DiagBot',
            enabled: true,
            connected: true,
            botOpenId: 'ou_bot_diag',
            activeBindings: 0,
          },
        ],
        sessionWebUrl: (sid: string) => `http://127.0.0.1:3880/#session=${sid}`,
        getDiagnostics: () =>
          buildBridgeDiagnostics({
            store,
            botStatuses: [
              {
                botId: 'bot-diag',
                larkAppId: 'cli_diag_1',
                name: 'DiagBot',
                enabled: true,
                connected: true,
                botOpenId: 'ou_bot_diag',
                activeBindings: 0,
              },
            ],
            getTransportDiagnostics: () => ({
              ackP50Ms: 0.4,
              ackP95Ms: 1.2,
              ackSamples: 12,
              sentCacheSize: 5,
              sdkErrors: [],
            }),
            splitBrainAlerts: detector.listAlerts(),
            instanceLock: lock.status(),
            startedAtMs: Date.now() - 5_000,
          }),
        clearSplitBrainAlert: (botId: string) => detector.clearAlert(botId),
      }

      const diagRes = await dispatchLarkApiRequest({} as never, fakeManager as never, {
        method: 'GET',
        path: '/api/workmate/diagnostics',
        isCliAuthenticated: true,
        principalKind: 'cli',
      })
      expect(diagRes.status).toBe(200)
      const diagBody = diagRes.payload as {
        ok: boolean
        storage: { backend: string; integrity: { ok: boolean } }
        splitBrainAlerts: unknown[]
        alerts: Array<{ code: string }>
      }
      expect(diagBody.ok).toBe(false) // split-brain active
      expect(diagBody.storage.backend).toBe('sqlite_wal')
      expect(diagBody.storage.integrity.ok).toBe(true)
      expect(diagBody.splitBrainAlerts).toHaveLength(1)
      expect(diagBody.alerts.some((a) => a.code === 'split_brain')).toBe(true)

      // Cockpit embeds alerts; events filterable by traceId.
      const cockpitRes = await dispatchLarkApiRequest({} as never, fakeManager as never, {
        method: 'GET',
        path: '/api/workmate/cockpit',
        isCliAuthenticated: false,
        principalKind: 'owner',
      })
      expect((cockpitRes.payload as { alerts: unknown[] }).alerts).toHaveLength(1)

      const traceRes = await dispatchLarkApiRequest({} as never, fakeManager as never, {
        method: 'GET',
        path: '/api/workmate/events?traceId=tr_deadbeef',
        isCliAuthenticated: true,
        principalKind: 'cli',
      })
      expect((traceRes.payload as { events: Array<{ traceId?: string }> }).events).toHaveLength(1)

      // Clear split-brain requires owner session.
      const cliClear = await dispatchLarkApiRequest({} as never, fakeManager as never, {
        method: 'POST',
        path: '/api/workmate/diagnostics/split-brain/bot-diag/clear',
        isCliAuthenticated: true,
        principalKind: 'cli',
      })
      expect(cliClear.status).toBe(403)

      const ownerClear = await dispatchLarkApiRequest({} as never, fakeManager as never, {
        method: 'POST',
        path: '/api/workmate/diagnostics/split-brain/bot-diag/clear',
        isCliAuthenticated: false,
        principalKind: 'owner',
      })
      expect(ownerClear.status).toBe(200)
      expect(detector.listAlerts()).toHaveLength(0)

      // Offline doctor checks DB integrity and lock state cleanly.
      const offline = runOfflineDoctor(dir)
      expect(offline.ok).toBe(true)
      expect(offline.storage.backend).toBe('sqlite_wal')
      expect(offline.instanceLock.alive).toBe(true)

      const bundledCli = join(repoRoot, 'dist', 'workmate.mjs')
      const out = execFileSync(process.execPath, [bundledCli, 'doctor', '--data-dir', dir, '--json'], {
        encoding: 'utf8',
        env: loopbackCliEnv({ WORKMATE_ENDPOINT_FILE: join(dir, 'nonexistent-endpoint.json') }),
      })
      expect(JSON.parse(out)).toMatchObject({
        ok: true,
        offline: { storage: { backend: 'sqlite_wal' } },
        liveUnavailableReason: expect.stringContaining('nonexistent-endpoint.json'),
      })
    } finally {
      lock.release()
      store.close()
    }
  })

  it('checkpoints SQLite WAL cleanly (PASSIVE + idle truncate) and raises wal_bloated diagnostic alerts only above thresholds', () => {
    const dir = makeTempDir('dsh-lark-wal-')
    const store = new LarkBridgeStore(dir)
    try {
      // Generate enough writes to grow the WAL file past a small threshold.
      const filler = 'x'.repeat(2048)
      for (let i = 0; i < 60; i += 1) {
        store.recordEvent({
          botId: 'bot-wal',
          kind: 'inbound',
          summary: `evt-${i}-${filler}`,
        })
      }
      const beforeStats = store.getStorageStats()
      expect(beforeStats.walBytes).toBeGreaterThan(0)

      // PASSIVE checkpoint flushes frames without truncating when below truncateAboveBytes.
      const passive = store.checkpointWal({ mode: 'PASSIVE' })
      expect(passive.busy).toBe(0)
      expect(passive.checkpointed).toBe(passive.log)

      // PASSIVE + truncateAboveBytes=0 cleanly truncates WAL back to 0 bytes when idle.
      const truncated = store.checkpointWal({ mode: 'PASSIVE', truncateAboveBytes: 0 })
      expect(truncated.busy).toBe(0)
      expect(truncated.truncated).toBe(true)
      expect(truncated.afterWalBytes).toBe(0)

      // Threshold checks: normal/small WAL does not alert; >16 MB or (>=4 MB && >2x DB) alerts.
      expect(assessWalBloat({ dbBytes: 3 * 1024 * 1024, walBytes: 4 * 1024 * 1024 }).bloated).toBe(false)
      expect(assessWalBloat({ dbBytes: 100 * 1024, walBytes: 500 * 1024 }).bloated).toBe(false)
      expect(assessWalBloat({ dbBytes: 2 * 1024 * 1024, walBytes: 5 * 1024 * 1024 }).bloated).toBe(true)
      expect(assessWalBloat({ dbBytes: 20 * 1024 * 1024, walBytes: 17 * 1024 * 1024 }).bloated).toBe(true)

      const alerts = buildDiagnosticAlerts({
        integrity: { ok: true, messages: ['ok'], foreignKeyErrors: 0 },
        stats: { dbBytes: 2 * 1024 * 1024, walBytes: 6 * 1024 * 1024 },
        splitBrainAlerts: [],
        botStatuses: [],
      })
      expect(alerts.some((a) => a.code === 'wal_bloated' && a.severity === 'warning')).toBe(true)
    } finally {
      store.close()
    }
  })

  it('distinguishes sqlite availability (>=22.13.0) from recommended engine range (^24.22.3 || >=26.13.1) in offline doctor', () => {
    const dir = makeTempDir('dsh-lark-node-ver-')
    const store = new LarkBridgeStore(dir)
    store.close()

    expect(isNodeVersionSqliteReady('v20.19.0')).toBe(false)
    expect(isNodeVersionSqliteReady('v22.13.0')).toBe(true)
    expect(isNodeVersionEngineRecommended('v24.21.0')).toBe(false)
    expect(isNodeVersionEngineRecommended('v24.22.3')).toBe(true)
    expect(isNodeVersionEngineRecommended('v25.9.0')).toBe(false)
    expect(isNodeVersionEngineRecommended('v26.13.1')).toBe(true)

    const tooOld = runOfflineDoctor(dir, { nodeVersion: 'v20.19.0' })
    expect(tooOld.ok).toBe(false)
    expect(tooOld.runtime.sqliteAvailable).toBe(false)
    expect(tooOld.runtime.engineRecommended).toBe(false)
    expect(tooOld.issues.some((m) => m.includes('22.13.0'))).toBe(true)

    const sqliteOkButOldMinor = runOfflineDoctor(dir, { nodeVersion: 'v24.21.0' })
    expect(sqliteOkButOldMinor.ok).toBe(true)
    expect(sqliteOkButOldMinor.runtime.sqliteAvailable).toBe(true)
    expect(sqliteOkButOldMinor.runtime.engineRecommended).toBe(false)
    expect(sqliteOkButOldMinor.warnings.some((w) => w.includes('^24.22.3 || >=26.13.1'))).toBe(true)

    const recommended = runOfflineDoctor(dir, { nodeVersion: 'v24.22.3' })
    expect(recommended.ok).toBe(true)
    expect(recommended.runtime.engineRecommended).toBe(true)
    expect(recommended.warnings).toHaveLength(0)
  })

  it('records audit events and toggles bot_disconnected diagnostic alerts across WS reconnect and terminal errors', async () => {
    const dir = makeTempDir('dsh-lark-ws-reconnect-')
    const store = new LarkBridgeStore(dir)
    const bot = store.upsertBot({
      id: 'bot-ws-reconnect',
      name: 'ReconnectBot',
      enabled: true,
      larkAppId: 'cli_demo_reconnect',
      larkAppSecret: 'mock_secret',
      defaultWorkingDir: dir,
    })

    const onBotReady = vi.fn()
    const onBotReconnected = vi.fn()
    const pool = new BotConnectionPool({
      ctx: { logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } } as unknown as Context,
      store,
      runtimes: {} as unknown as ConstructorParameters<typeof BotConnectionPool>[0]['runtimes'],
      workspaces: {
        syncBot: vi.fn(async () => {}),
        reconcileBindings: vi.fn(async () => {}),
      } as unknown as ConstructorParameters<typeof BotConnectionPool>[0]['workspaces'],
      platform: {
        getConsoleOrigin: () => 'https://open.larkoffice.com',
        inspectOpenPlatformSession: async () => ({ authenticated: false as const }),
      } as unknown as ConstructorParameters<typeof BotConnectionPool>[0]['platform'],
      directoryEnricher: {} as unknown as ConstructorParameters<
        typeof BotConnectionPool
      >[0]['directoryEnricher'],
      isDisposed: () => false,
      onInboundMessage: async () => {},
      onCardAction: async () => undefined,
      onBotReady,
      onBotReconnected,
    })

    let capturedWs: lark.WSClient | undefined
    const wsStartSpy = vi
      .spyOn(lark.WSClient.prototype, 'start')
      .mockImplementation(async function (this: lark.WSClient) {
        capturedWs = this
      })
    const wsCloseSpy = vi.spyOn(lark.WSClient.prototype, 'close').mockImplementation(() => {})
    const fetchProfileSpy = vi
      .spyOn(LarkBotTransport.prototype, 'fetchBotProfile')
      .mockResolvedValue({ openId: 'ou_bot_reconnect', name: bot.name })
    const listChatsSpy = vi
      .spyOn(LarkBotTransport.prototype, 'listJoinedChats')
      .mockResolvedValue([])

    try {
      await pool.startAllEnabled()
      expect(capturedWs).toBeDefined()

      const hooks = capturedWs as unknown as {
        onReconnecting?: () => void
        onReconnected?: () => void
        onError?: (err: Error) => void
      }

      // Initially connected: no bot_disconnected alert.
      expect(pool.listBotStatuses()[0]?.connected).toBe(true)
      expect(
        buildDiagnosticAlerts({
          integrity: { ok: true, messages: ['ok'], foreignKeyErrors: 0 },
          splitBrainAlerts: [],
          botStatuses: pool.listBotStatuses(),
        }).some((a) => a.code === 'bot_disconnected'),
      ).toBe(false)

      // Enter reconnect loop -> connected flips false, bot_disconnected alert fires, audit recorded.
      hooks.onReconnecting?.()
      const reconnectingStatus = pool.listBotStatuses()[0]
      expect(reconnectingStatus?.connected).toBe(false)
      expect(reconnectingStatus?.lastError).toContain('自动重连')
      expect(
        buildDiagnosticAlerts({
          integrity: { ok: true, messages: ['ok'], foreignKeyErrors: 0 },
          splitBrainAlerts: [],
          botStatuses: pool.listBotStatuses(),
        }).some((a) => a.code === 'bot_disconnected' && a.botId === bot.id),
      ).toBe(true)

      // Reconnect succeeds -> connected flips back true, alert clears, audit recorded.
      expect(onBotReconnected).not.toHaveBeenCalled()
      hooks.onReconnected?.()
      expect(onBotReconnected).toHaveBeenCalledExactlyOnceWith(bot.id)
      expect(onBotReady).toHaveBeenCalledTimes(1)
      const recoveredStatus = pool.listBotStatuses()[0]
      expect(recoveredStatus?.connected).toBe(true)
      expect(recoveredStatus?.lastError).toBeUndefined()
      expect(
        buildDiagnosticAlerts({
          integrity: { ok: true, messages: ['ok'], foreignKeyErrors: 0 },
          splitBrainAlerts: [],
          botStatuses: pool.listBotStatuses(),
        }).some((a) => a.code === 'bot_disconnected'),
      ).toBe(false)

      // Terminal error -> disconnected with error audit event and alert detail.
      hooks.onError?.(new Error('credential invalid'))
      const failedStatus = pool.listBotStatuses()[0]
      expect(failedStatus?.connected).toBe(false)
      expect(failedStatus?.lastError).toBe('credential invalid')

      const events = store.listEvents(20).filter((e) => e.botId === bot.id)
      expect(events.some((e) => e.kind === 'lifecycle' && e.summary === `长连接中断，正在自动重连（${bot.name}）`)).toBe(true)
      expect(events.some((e) => e.kind === 'lifecycle' && e.summary === `长连接已自动恢复（${bot.name}）`)).toBe(true)
      expect(
        events.some(
          (e) =>
            e.kind === 'error' &&
            e.summary === `长连接异常终止（${bot.name}）：credential invalid`,
        ),
      ).toBe(true)
      expect(events.every((e) => !e.summary.includes(bot.larkAppId))).toBe(true)
    } finally {
      await pool.stopAll()
      wsStartSpy.mockRestore()
      wsCloseSpy.mockRestore()
      fetchProfileSpy.mockRestore()
      listChatsSpy.mockRestore()
      store.close()
    }
  })
})
