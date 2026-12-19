import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LarkPlatformManager, slugifyBotId } from '@workmate/channel-lark'
import { detectAvatarImageMime } from '../../channels/lark/src/open-platform.js'
import { ConsoleLoginHandoff } from '../src/console-login.js'
import { BridgeDrainController, withShutdownBudget } from '../src/lifecycle/bridge-drain-controller.js'
import { ObservabilityRuntimeVitalsScanner } from '../src/observability/runtime-vitals-scanner.js'
import {
  MAX_SENDER_TURNS_PER_SESSION,
  ObservabilityService,
  extractSenderFromUserMessageEvent,
} from '../src/observability-service.js'
import { ScheduleNotifier, formatScheduleRuleSummary } from '../src/schedule-notifier.js'
import { LoopbackSessionHandoff } from '../src/session-handoff.js'
import { WebOriginResolver } from '../src/web-origin-resolver.js'

const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('PR-5A modularized backend unit contracts', () => {
  it('BridgeDrainController transitions phase cleanly, wakes drain waiters, and cancels drain', async () => {
    let activeTurns = 1
    const events: string[] = []
    const pauseWorkloads = vi.fn().mockResolvedValue(undefined)
    const resumeWorkloads = vi.fn().mockResolvedValue(undefined)
    const controller = new BridgeDrainController({
      isDisposed: () => false,
      isStoreOpen: () => true,
      listActiveTurnSummaries: () => [],
      getActiveTurnsCount: () => activeTurns,
      getActiveTriageCount: () => 0,
      getActiveRemindersCount: () => 0,
      getActiveDreamingCount: () => 0,
      countPendingTurns: () => 0,
      pauseWorkloads,
      resumeWorkloads,
      recordLifecycleEvent: (summary) => events.push(summary),
    })

    controller.setPhase('running')
    const draining = await controller.beginDrain({ reason: 'upgrade_check' })
    expect(draining.phase).toBe('draining')
    expect(draining.draining).toBe(true)
    expect(draining.drained).toBe(false)
    expect(draining.drainReason).toBe('upgrade_check')
    expect(pauseWorkloads).toHaveBeenCalledTimes(1)

    const waitPromise = controller.waitForDrain(5_000)
    activeTurns = 0
    controller.notifyWaitersIfQuiescent()
    const drained = await waitPromise
    expect(drained.drained).toBe(true)

    const resumed = await controller.cancelDrain()
    expect(resumed.phase).toBe('running')
    expect(resumed.draining).toBe(false)
    expect(resumeWorkloads).toHaveBeenCalledTimes(1)
    expect(events).toHaveLength(2)

    await expect(withShutdownBudget(Promise.resolve('ok'), 200)).resolves.toBeUndefined()
  })

  it('WebOriginResolver binds live origin, updates CLI endpoint when lock is held, and issues console login links', () => {
    const updateBaseUrl = vi.fn()
    const consoleLogin = new ConsoleLoginHandoff()
    const sessionHandoff = new LoopbackSessionHandoff()
    const resolver = new WebOriginResolver({
      ctx: { get: () => undefined } as never,
      publicBaseUrl: 'http://127.0.0.1:4100',
      enableInstanceLock: true,
      instanceLock: { status: () => ({ held: true }) } as never,
      cliAuth: { updateBaseUrl } as never,
      runtimes: { listAmbientSessionEnvKeys: () => ['TEST_SESSION_ID'] } as never,
      sessionHandoff,
      consoleLogin,
      sessionViewer: { issueViewerUrl: () => undefined } as never,
    })

    resolver.bindLiveWebOrigin('http://127.0.0.1:4200/', {
      authenticatedUrl: (base) => `${base}/?token=demo_token`,
    })
    expect(resolver.getLiveWebOrigin()).toBe('http://127.0.0.1:4200')
    expect(updateBaseUrl).toHaveBeenCalledWith('http://127.0.0.1:4200', {
      ambientSessionEnvKeys: ['TEST_SESSION_ID'],
    })
    expect(resolver.canResolveAuthenticatedEntryUrl('http://127.0.0.1:4200')).toBe(true)
    expect(resolver.resolveAuthenticatedEntryUrl('http://127.0.0.1:4200')).toBe(
      'http://127.0.0.1:4200/?token=demo_token',
    )

    const link = resolver.issueConsoleLoginLink({
      botId: 'bot-demo',
      botName: 'Demo Bot',
      adminOpenId: 'demo_admin_user',
    })
    expect(link?.url).toContain('/api/workmate/console-login?code=')
    consoleLogin.dispose()
    sessionHandoff.dispose()
  })

  it('ObservabilityRuntimeVitalsScanner records API timings, builds runtime metrics, and disposes cleanly', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workmate-pr5a-vitals-'))
    tempDirs.push(dir)
    const scanner = new ObservabilityRuntimeVitalsScanner({
      dataDir: dir,
      store: {
        getStorageStats: () => ({
          dbBytes: 1024,
          walBytes: 0,
          shmBytes: 0,
          journalMode: 'wal',
          schemaVersion: 33,
          pageCount: 1,
          pageSize: 4096,
          tableCounts: { bots: 1 },
        }),
        getCachedIntegrityCheck: () => ({ ok: true, messages: [], foreignKeyErrors: 0 }),
      } as never,
      startedAtMs: Date.now() - 5_000,
      isDisposed: () => false,
      listBotStatuses: () => [],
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
        startedAtMs: Date.now() - 5_000,
      }),
      getConcurrencyStats: () => ({ activeActors: 0, queuedTurns: 0 }),
    })

    scanner.install(false)
    scanner.recordApiTiming('/api/workmate/status', 12)
    scanner.recordApiTiming('/api/workmate/status', 28)
    const perf = scanner.getApiPerfSnapshot()
    expect(perf).toHaveLength(1)
    expect(perf[0]!.route).toBe('/api/workmate/status')
    expect(perf[0]!.count).toBe(2)

    const runtime = scanner.buildRuntimeMetrics(Date.now())
    expect(runtime.vitalsSeries.length).toBeGreaterThanOrEqual(1)
    expect(runtime.phase).toBe('running')
    scanner.dispose()
  })

  it('preserves public facade exports across ScheduleNotifier, ObservabilityService, and LarkPlatformManager', () => {
    const dir = mkdtempSync(join(tmpdir(), 'workmate-pr5a-platform-'))
    tempDirs.push(dir)

    expect(typeof ScheduleNotifier).toBe('function')
    expect(typeof formatScheduleRuleSummary).toBe('function')
    expect(typeof ObservabilityService).toBe('function')
    expect(typeof extractSenderFromUserMessageEvent).toBe('function')
    expect(MAX_SENDER_TURNS_PER_SESSION).toBe(256)

    const platform = new LarkPlatformManager(dir)
    expect(platform.getConsoleOrigin()).toBe('https://open.feishu.cn')
    expect(platform.listUserAuthStatuses(['bot-a'])).toEqual([{ botId: 'bot-a', authorized: false }])
    expect(slugifyBotId('Release Bot')).toBe('release-bot')
    expect(
      detectAvatarImageMime(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])),
    ).toEqual({ mime: 'image/png', ext: 'png' })
  })
})
