import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { BotConnectionPool } from '../src/bot-connection-pool.js'
import { BridgeDrainController } from '../src/lifecycle/bridge-drain-controller.js'
import { DreamingService } from '../src/dreaming-service.js'
import { LarkBridgeStore } from '../src/store.js'
import {
  forceActiveDrainOperation,
  orchestratePluginUpdate,
  planUpdateTargets,
  type OrchestratorDeps,
} from '../src/updater/hot-reload-orchestrator.js'
import {
  getPluginManager,
  readLockfileBackup,
  restoreLockfileBackup,
  retryOnMissingTarballIntegrity,
} from '../src/updater/package-swapper.js'
import {
  ReleaseCatalog,
  parseGitHubReleasePayload,
  resolveManagedTarballChecksum,
  summarizeReleaseNotes,
} from '../src/updater/release-catalog.js'
import {
  MANAGED_PLUGINS,
  formatChangeError,
  getGlobalUpdateState,
  resetGlobalUpdateState,
  resolveLoopbackMirrorBase,
  type FetchLike,
  type HostChangeResultLike,
  type HostPluginManagerLike,
  type ManagedPluginId,
  type InstalledProfilePackage,
  type PluginUpdateLifecycleHost,
} from '../src/updater/types.js'

const tempDirs: string[] = []
const originalMirrorEnv = process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetGlobalUpdateState()
  if (originalMirrorEnv === undefined) {
    delete process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL
  } else {
    process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL = originalMirrorEnv
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('updater/types helpers', () => {
  it('formats host change errors with diagnostic, output tail, code, and fallback precedence', () => {
    expect(formatChangeError(undefined, 'fallback')).toBe('fallback')
    expect(
      formatChangeError(
        { application: 'failed', error: { code: 'E_FAIL', diagnostic: 'disk full' } },
        'fallback',
      ),
    ).toBe('disk full (E_FAIL)')
    expect(
      formatChangeError(
        {
          application: 'failed',
          packageResult: { exitCode: 1, output: 'line1\nline2\nline3\nline4\nline5' },
        },
        'fallback',
      ),
    ).toBe('line2 | line3 | line4 | line5')
    expect(formatChangeError({ application: 'failed', error: { code: 'E_ONLY' } }, 'fallback')).toBe(
      'fallback (E_ONLY)',
    )
  })

  it('allows only loopback mirror URLs via WORKMATE_PLUGIN_TEST_MIRROR_URL', () => {
    process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL = 'http://127.0.0.1:8787///'
    expect(resolveLoopbackMirrorBase()).toBe('http://127.0.0.1:8787')

    process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL = 'http://localhost:9000/'
    expect(resolveLoopbackMirrorBase()).toBe('http://localhost:9000')

    process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL = 'https://mirror.example.com/'
    expect(resolveLoopbackMirrorBase()).toBeUndefined()
  })
})

describe('updater/release-catalog', () => {
  const workmateSpec = MANAGED_PLUGINS[0]!

  it('parses GitHub release payload, selects preferred tarball, and summarizes notes', () => {
    const sha = 'a'.repeat(64)
    const info = parseGitHubReleasePayload(workmateSpec, {
      tag_name: 'v0.5.0',
      published_at: '2026-12-01T00:00:00Z',
      html_url: 'https://github.com/harryzhz/workmate/releases/tag/v0.5.0',
      body: '### 通过 GitHub Release 安装\n- Feature A\n- Feature B',
      assets: [
        {
          name: 'workmate.tgz',
          browser_download_url: 'https://github.com/harryzhz/workmate/releases/download/v0.5.0/workmate.tgz',
        },
        {
          name: 'harryzhz-workmate-0.5.0.tgz',
          browser_download_url:
            'https://github.com/harryzhz/workmate/releases/download/v0.5.0/harryzhz-workmate-0.5.0.tgz',
          digest: `sha256:${sha}`,
        },
        {
          name: 'SHA256SUMS.txt',
          browser_download_url:
            'https://github.com/harryzhz/workmate/releases/download/v0.5.0/SHA256SUMS.txt',
        },
      ],
    })
    expect(info.version).toBe('0.5.0')
    expect(info.assetName).toBe('harryzhz-workmate-0.5.0.tgz')
    expect(info.expectedSha256).toBe(sha)
    expect(info.checksumUrl).toContain('SHA256SUMS.txt')
    expect(info.releaseNotes).toBe('- Feature A\n- Feature B')

    expect(() => parseGitHubReleasePayload(workmateSpec, { tag_name: 'not-semver', assets: [] })).toThrow(
      /无法解析/,
    )
    expect(() => parseGitHubReleasePayload(workmateSpec, { tag_name: 'v0.5.0', assets: [] })).toThrow(
      /未包含可用的 .tgz 资产/,
    )
    expect(summarizeReleaseNotes('a'.repeat(500))?.length).toBe(420)
  })

  it('serves cached release on HTTP 304 Not Modified and supports loopback mirror', async () => {
    let calls = 0
    const fetchImpl: FetchLike = async (url, init) => {
      calls += 1
      if (url.startsWith('http://127.0.0.1:4321/')) {
        return new Response(
          JSON.stringify({
            version: '0.6.0',
            tarballUrl: 'http://127.0.0.1:4321/workmate/harryzhz-workmate-0.6.0.tgz',
          }),
          { status: 200 },
        )
      }
      const headers = init?.headers as Record<string, string> | undefined
      if (calls === 1) {
        return new Response(
          JSON.stringify({
            tag_name: 'v0.5.1',
            assets: [
              {
                name: 'harryzhz-workmate-0.5.1.tgz',
                browser_download_url:
                  'https://github.com/harryzhz/workmate/releases/download/v0.5.1/harryzhz-workmate-0.5.1.tgz',
              },
            ],
          }),
          { status: 200, headers: { etag: '"etag-51"' } },
        )
      }
      expect(headers?.['if-none-match']).toBe('"etag-51"')
      return new Response(null, { status: 304 })
    }

    const catalog = new ReleaseCatalog({ fetchImpl, plugins: MANAGED_PLUGINS, cacheTtlMs: 0 })
    const first = await catalog.resolveLatestRelease(workmateSpec, { force: true })
    expect(first.version).toBe('0.5.1')

    const second = await catalog.resolveLatestRelease(workmateSpec, { force: true })
    expect(second.version).toBe('0.5.1')
    expect(calls).toBe(2)

    process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL = 'http://127.0.0.1:4321'
    const mirrored = await catalog.resolveLatestRelease(workmateSpec)
    expect(mirrored.source).toBe('mirror')
    expect(mirrored.version).toBe('0.6.0')
  })

  it('verifies checksumUrl fallback, rejects empty/oversize tarballs, and fails closed on SRI mismatch', async () => {
    const tarballUrl =
      'https://github.com/harryzhz/workmate/releases/download/v0.5.2/harryzhz-workmate-0.5.2.tgz'
    const checksumUrl =
      'https://github.com/harryzhz/workmate/releases/download/v0.5.2/SHA256SUMS.txt'
    const validBytes = Buffer.from('tarball-v0.5.2-content')
    const validSha256 = createHash('sha256').update(validBytes).digest('hex')
    const validSha512 = `sha512-${createHash('sha512').update(validBytes).digest('base64')}`

    expect(resolveManagedTarballChecksum(MANAGED_PLUGINS, tarballUrl)).toEqual({
      checksumUrl,
      assetName: 'harryzhz-workmate-0.5.2.tgz',
    })

    let mode: 'valid' | 'empty' | 'oversize' | 'mismatch' = 'valid'
    const fetchImpl: FetchLike = async (url) => {
      if (url === checksumUrl) {
        return new Response(`${validSha256}  harryzhz-workmate-0.5.2.tgz\n`, { status: 200 })
      }
      if (mode === 'empty') return new Response(Buffer.alloc(0), { status: 200 })
      if (mode === 'oversize') {
        return new Response(Buffer.from('x'), {
          status: 200,
          headers: { 'content-length': String(100 * 1024 * 1024) },
        })
      }
      if (mode === 'mismatch') return new Response(Buffer.from('tampered-bytes'), { status: 200 })
      return new Response(validBytes, { status: 200 })
    }

    const catalog = new ReleaseCatalog({ fetchImpl, plugins: MANAGED_PLUGINS })
    const release = {
      version: '0.5.2',
      tagName: 'v0.5.2',
      releaseUrl: 'https://github.com/harryzhz/workmate/releases/tag/v0.5.2',
      tarballUrl,
      assetName: 'harryzhz-workmate-0.5.2.tgz',
      checksumUrl,
      source: 'github-redirect' as const,
    }

    const verified = await catalog.verifyReleaseAsset(release)
    expect(verified).toEqual({ bytes: validBytes.byteLength, sha256: validSha256 })
    expect(await catalog.computeVerifiedTarballIntegrity(tarballUrl)).toBe(validSha512)

    mode = 'empty'
    await expect(catalog.verifyReleaseAsset(release)).rejects.toThrow(/内容为空/)

    mode = 'oversize'
    await expect(catalog.verifyReleaseAsset(release)).rejects.toThrow(/体积异常/)

    mode = 'mismatch'
    await expect(catalog.verifyReleaseAsset(release)).rejects.toThrow(/SHA256 校验不匹配/)
    expect(await catalog.computeVerifiedTarballIntegrity(tarballUrl)).toBeUndefined()
  })
})

describe('updater/package-swapper helpers', () => {
  it('retries once after clearing lockfile only on missing-integrity errors and respects allowRetry', async () => {
    const dir = makeTempDir('wm-swap-')
    const lockPath = join(dir, 'pnpm-lock.yaml')
    writeFileSync(lockPath, "lockfileVersion: '9.0'\n", 'utf8')

    let attempts = 0
    const action = vi.fn(async (): Promise<HostChangeResultLike> => {
      attempts += 1
      if (attempts === 1) {
        return {
          application: 'failed',
          error: { code: 'operation-error', diagnostic: 'ERR_PNPM_MISSING_TARBALL_INTEGRITY' },
        }
      }
      return { application: 'applied' }
    })

    const res = await retryOnMissingTarballIntegrity(action, lockPath, true)
    expect(res.clearedLockfile).toBe(true)
    expect(res.result.application).toBe('applied')
    expect(attempts).toBe(2)
    expect(existsSync(lockPath)).toBe(false)

    // Non-integrity error must NOT remove lockfile or retry
    writeFileSync(lockPath, 'keep-me\n', 'utf8')
    const netErr = vi.fn(async (): Promise<HostChangeResultLike> => ({
      application: 'failed',
      error: { code: 'ECONNRESET', diagnostic: 'network reset' },
    }))
    const res2 = await retryOnMissingTarballIntegrity(netErr, lockPath, true)
    expect(res2.clearedLockfile).toBe(false)
    expect(netErr).toHaveBeenCalledTimes(1)
    expect(existsSync(lockPath)).toBe(true)

    // allowRetry=false must NOT remove lockfile or retry even on missing-integrity error
    const noRetry = vi.fn(async (): Promise<HostChangeResultLike> => ({
      application: 'failed',
      error: { diagnostic: 'ERR_PNPM_MISSING_TARBALL_INTEGRITY' },
    }))
    const res3 = await retryOnMissingTarballIntegrity(noRetry, lockPath, false)
    expect(res3.clearedLockfile).toBe(false)
    expect(noRetry).toHaveBeenCalledTimes(1)
    expect(readFileSync(lockPath, 'utf8')).toBe('keep-me\n')
  })

  it('backs up and restores pnpm-lock.yaml safely', () => {
    const dir = makeTempDir('wm-lock-')
    const lockPath = join(dir, 'pnpm-lock.yaml')
    expect(readLockfileBackup(lockPath)).toBeUndefined()

    writeFileSync(lockPath, 'original-lock-content\n', 'utf8')
    const backup = readLockfileBackup(lockPath)
    expect(backup).toBe('original-lock-content\n')

    writeFileSync(lockPath, 'corrupted-lock-content\n', 'utf8')
    restoreLockfileBackup(lockPath, backup)
    expect(readFileSync(lockPath, 'utf8')).toBe('original-lock-content\n')
  })
})

describe('updater/hot-reload-orchestrator contracts', () => {
  function makeDeps(overrides: {
    hasPm?: boolean
    hasHmr?: boolean
    installedVersion?: string
    latestVersion?: string
  }): OrchestratorDeps {
    const pm: HostPluginManagerLike = {
      listBundles: vi.fn(async () => []),
      removeBundle: vi.fn(async () => ({ application: 'applied' as const })),
      installBundle: vi.fn(async () => ({ application: 'applied' as const })),
    }
    const services: Record<string, unknown> = {
      ...(overrides.hasPm !== false ? { pluginManager: pm } : {}),
      ...(overrides.hasHmr !== false ? { hmr: { runExclusive: vi.fn(), reconcileProfile: vi.fn() } } : {}),
    }
    const lifecycle: PluginUpdateLifecycleHost = {
      getLifecycleStatus: vi.fn(() => ({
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
        startedAtMs: Date.now(),
      })),
      prepareHotReloadSwap: vi.fn(),
      getDreamingDispatchStatus: () => ({ paused: false, queued: false }),
      beginDrain: vi.fn(),
      waitForDrain: vi.fn(),
      cancelDrain: vi.fn(),
    }
    const installedMap = new Map<ManagedPluginId, InstalledProfilePackage>([
      [
        'workmate',
        {
          installedPackageName: '@harryzhz/workmate',
          rawSpec:
            'https://github.com/harryzhz/workmate/releases/download/v0.5.0/harryzhz-workmate-0.5.0.tgz',
          installedVersion: overrides.installedVersion ?? '0.5.0',
          enabled: true,
          installed: true,
        },
      ],
    ])
    return {
      ctx: { get: (k: string) => services[k] } as unknown as import('@deepseek-ai/cordis').Context,
      dataDir: makeTempDir('wm-orch-'),
      statusFile: join(makeTempDir('wm-orch-status-'), 'plugin-update-status.json'),
      lifecycle,
      plugins: MANAGED_PLUGINS,
      resolveInstalledPackages: vi.fn(async () => installedMap),
      invalidateInstalledPackagesCache: vi.fn(),
      resolveLatestRelease: vi.fn(async () => ({
        version: overrides.latestVersion ?? '0.5.0',
        tagName: `v${overrides.latestVersion ?? '0.5.0'}`,
        releaseUrl: 'https://github.com/harryzhz/workmate/releases/tag/v0.5.0',
        tarballUrl:
          'https://github.com/harryzhz/workmate/releases/download/v0.5.0/harryzhz-workmate-0.5.0.tgz',
        assetName: 'harryzhz-workmate-0.5.0.tgz',
        source: 'github-api',
      })),
      verifyReleaseAsset: vi.fn(async () => ({ bytes: 10, sha256: '0'.repeat(64) })),
      computeVerifiedTarballIntegrity: vi.fn(async () => undefined),
    }
  }

  function makeSwap() {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    vi.setSystemTime(new Date(2026, 0, 2, 3, 5))
    const deps = makeDeps({ latestVersion: '0.5.1' })
    const pm = getPluginManager(deps.ctx)!
    const store = new LarkBridgeStore(deps.dataDir)
    const bot = store.upsertBot({
      id: 'queued', name: 'Test', enabled: true,
      larkAppId: 'cli_test', larkAppSecret: 'sec_test', defaultWorkingDir: deps.dataDir,
      experimental: {
        dreaming: { enabled: true, scheduleTime: '03:00', minNewSessions: 1, deepConsolidation: false },
      },
    })
    const open = vi.fn()
    const onActivityChange = vi.fn()
    const dreaming = new DreamingService({
      ctx: {
        get: (key: string) => key === 'sessionPersistence' ? { open } : undefined,
        logger: { error: vi.fn() },
      } as never,
      dataDir: deps.dataDir, store, runtimes: {} as never, onActivityChange,
      workspaces: {} as never, runTurn: vi.fn(),
    })
    onTestFinished(async () => {
      await dreaming.stop()
      store.close()
      vi.useRealTimers()
    })
    const pause = vi.fn(async () => dreaming.pauseDispatch())
    const resume = vi.fn(async () => dreaming.resumeDispatch())
    const active = vi.fn(() => dreaming.getActiveCount())
    const drain = new BridgeDrainController({
      isDisposed: () => false, isStoreOpen: () => true,
      listActiveTurnSummaries: () => [], getActiveTurnsCount: () => 0,
      getActiveTriageCount: () => 0, getActiveRemindersCount: () => 0,
      getActiveDreamingCount: active, countPendingTurns: () => 0,
      pauseWorkloads: pause, resumeWorkloads: resume, recordLifecycleEvent: vi.fn(),
    })
    drain.setPhase('running')
    const lifecycle: PluginUpdateLifecycleHost = {
      getLifecycleStatus: () => drain.getLifecycleStatus(),
      getDreamingDispatchStatus: () => dreaming.getDispatchStatus(),
      beginDrain: (options) => drain.beginDrain(options),
      waitForDrain: vi.fn(),
      cancelDrain: (id) => drain.cancelDrain(id),
      prepareHotReloadSwap: vi.fn((id) => drain.commitHotReloadSwap(id)),
    }
    const update = async (force = false) => {
      await orchestratePluginUpdate({ ...deps, lifecycle }, { force })
      await vi.runAllTimersAsync()
      expect(getGlobalUpdateState().active).toBeUndefined()
      expect(lifecycle.waitForDrain).not.toHaveBeenCalled()
      const op = getGlobalUpdateState().last!
      if (op.status === 'failed') {
        expect(lifecycle.prepareHotReloadSwap).not.toHaveBeenCalled()
        expect(pm.removeBundle).not.toHaveBeenCalled()
        expect(pm.installBundle).not.toHaveBeenCalled()
      }
      return op
    }
    const enqueue = async (scanTime?: Date) => {
      // Finish a manual run between ticks, leaving just the other bot queued beyond the scan window.
      store.upsertBot({ ...bot, id: 'manual', larkAppId: 'cli_manual' })
      const running = dreaming.runForBot('manual')
      await dreaming.tick(scanTime)
      await running
      vi.setSystemTime(new Date(2026, 0, 2, 6, 5))
      expect(dreaming.getActiveCount()).toBe(0)
      expect(store.getDreamState(bot.id)).toBeUndefined()
      expect(dreaming.getDispatchStatus().queued).toBe(true)
    }
    return {
      deps, pm, drain, pause, resume, active, lifecycle, update, enqueue,
      dreaming, store, bot, open, onActivityChange,
    }
  }

  it('leaves running dreams alone, then allows a normal update once idle', async () => {
    const f = makeSwap()
    const gate = Promise.withResolvers<void>()
    f.store.upsertManagedSession({
      sessionId: 'pending', botId: f.bot.id, trigger: 'mention', chatId: 'oc_demo',
      routeKey: 'demo', createdAtMs: Date.now(), lastActivityMs: Date.now(),
    })
    f.open.mockImplementationOnce(async () => {
      await gate.promise
      return { stat: async () => ({ eventCount: 0 }), close: async () => {} }
    })
    const running = f.dreaming.runForBot(f.bot.id)
    expect(f.dreaming.getActiveCount()).toBe(1)
    expect(await f.update()).toMatchObject({ status: 'failed', message: expect.stringMatching(/整理.*重试/) })
    expect(f.pause).not.toHaveBeenCalled()
    expect(f.dreaming.getActiveCount()).toBe(1)
    gate.resolve()
    await expect(running).resolves.toMatchObject({ status: 'skipped' })
    expect((await f.update()).status).toBe('succeeded')
    expect(f.pm.removeBundle).toHaveBeenCalledTimes(1)
  })

  it('keeps a valid same-day queue intact through rejection and synchronous start failures', async () => {
    const f = makeSwap()
    await f.enqueue()
    expect((await f.update()).status).toBe('failed')
    expect(f.pause).not.toHaveBeenCalled()
    vi.spyOn(f.store, 'upsertDreamState').mockImplementationOnce(() => { throw new Error('write failed') })
    expect(() => f.dreaming.startForBot(f.bot.id)).toThrow('write failed')
    vi.spyOn(f.store, 'getDreamState').mockImplementationOnce(() => { throw new Error('read failed') })
    await expect(f.dreaming.runForBot(f.bot.id)).rejects.toThrow('read failed')
    expect(f.dreaming.getActiveCount()).toBe(0)
    expect(f.dreaming.cancelForBot(f.bot.id).cancelled).toBe(false)
    await f.dreaming.tick()
    expect(f.store.getDreamState(f.bot.id)?.lastCheckedDateKey).toBe('2026-01-02')
    expect((await f.update()).status).toBe('succeeded')
  })

  it('retains the entry until the next tick when admission throws and releases the lock', async () => {
    const f = makeSwap()
    await f.enqueue()
    f.onActivityChange.mockImplementationOnce(() => { throw new Error('activity failed') })
    await f.dreaming.tick()
    expect(f.dreaming.getActiveCount()).toBe(0)
    expect(f.dreaming.getDispatchStatus().queued).toBe(true)
    expect(f.store.getDreamState(f.bot.id)).toBeUndefined()
    await f.dreaming.tick()
    expect(f.store.getDreamState(f.bot.id)?.status).toBe('skipped')
  })

  it('rolls back an operator pause failure before admitting another drain', async () => {
    const f = makeSwap()
    f.pause.mockImplementationOnce(async () => {
      f.dreaming.pauseDispatch()
      throw new Error('pause failed')
    })
    await expect(f.drain.beginDrain()).rejects.toThrow('pause failed')
    expect(f.resume).toHaveBeenCalledTimes(1)
    expect(f.dreaming.getDispatchStatus().paused).toBe(false)
    expect((await f.update()).status).toBe('succeeded')
  })

  it('uses the update day, not a retained scan timestamp, to expire a queued dream', async () => {
    const f = makeSwap()
    await f.enqueue(new Date())
    vi.setSystemTime(new Date(2026, 0, 3, 0, 1))
    expect(f.dreaming.getDispatchStatus().queued).toBe(false)
    expect((await f.update()).status).toBe('succeeded')
  })

  it.each(['yesterday', 'disabled', 'off', 'deleted', 'checked'])('ignores %s queue entries', async (mode) => {
    const f = makeSwap()
    await f.enqueue()
    const { bot, store } = f
    if (mode === 'yesterday') vi.setSystemTime(new Date(2026, 0, 3, 0, 1))
    if (mode === 'disabled') store.upsertBot({ ...bot, enabled: false })
    if (mode === 'off') store.upsertBot({
      ...bot, experimental: { ...bot.experimental, dreaming: { ...bot.experimental.dreaming, enabled: false } },
    })
    if (mode === 'deleted') store.deleteBot(bot.id)
    if (mode === 'checked') store.upsertDreamState({
      botId: bot.id, status: 'skipped', processedSessionIds: [], lastCheckedDateKey: '2026-01-02',
    })
    expect((await f.update()).status).toBe('succeeded')
    expect(f.pm.removeBundle).toHaveBeenCalledTimes(1)
  })

  it('seals the old instance during ordinary removal and through shutdown', async () => {
    const f = makeSwap()
    vi.mocked(f.pm.removeBundle).mockImplementationOnce(async () => {
      expect((await f.drain.cancelDrain()).draining).toBe(true)
      await f.dreaming.tick()
      expect(() => f.dreaming.startForBot(f.bot.id)).toThrow(/暂停/)
      await expect(f.dreaming.runForBot(f.bot.id)).rejects.toThrow(/暂停/)
      expect(f.store.getDreamState(f.bot.id)).toBeUndefined()
      f.drain.setPhase('stopping')
      f.dreaming.prepareShutdown()
      return { application: 'applied', changed: true, stage: 'remove' }
    })
    expect((await f.update()).status).toBe('succeeded')
    f.dreaming.resumeDispatch()
    await expect(f.dreaming.runForBot(f.bot.id)).rejects.toThrow(/暂停/)
    expect(f.resume).not.toHaveBeenCalled()
  })

  it('honors explicit force with known busy work and seals intake until removal finishes', async () => {
    const f = makeSwap()
    await f.enqueue()
    f.active.mockReturnValue(1)
    vi.mocked(f.pm.removeBundle).mockImplementationOnce(async () => {
      expect((await f.drain.cancelDrain()).draining).toBe(true)
      expect(() => f.dreaming.startForBot(f.bot.id, { force: true })).toThrow(/暂停/)
      await expect(f.dreaming.runForBot(f.bot.id, { force: true })).rejects.toThrow(/暂停/)
      f.drain.setPhase('stopping')
      f.dreaming.prepareShutdown()
      return { application: 'applied', changed: true, stage: 'remove' }
    })
    expect(await f.update(true)).toMatchObject({ status: 'succeeded', forced: true })
    expect(f.pm.removeBundle).toHaveBeenCalledTimes(1)
    expect(f.resume).not.toHaveBeenCalled()
  })

  it('rechecks after profile preparation without interrupting intake', async () => {
    const f = makeSwap()
    vi.mocked(f.deps.invalidateInstalledPackagesCache).mockImplementation(() => f.active.mockReturnValue(1))
    expect((await f.update()).status).toBe('failed')
    expect(f.pause).not.toHaveBeenCalled()
  })

  it('does not unpause existing or replacement maintenance', async () => {
    const f = makeSwap()
    await f.drain.beginDrain({ reason: 'maintenance' })
    expect((await f.update()).status).toBe('failed')
    expect(f.resume).not.toHaveBeenCalled()
    await f.drain.cancelDrain()
    vi.spyOn(f.lifecycle, 'beginDrain').mockImplementationOnce(async (options) => {
      const stale = await f.drain.beginDrain(options)
      await f.drain.cancelDrain()
      await f.drain.beginDrain({ reason: 'maintenance' })
      return stale
    })
    expect((await f.update()).status).toBe('failed')
    expect(f.drain.getLifecycleStatus().drainReason).toBe('maintenance')
    expect(f.resume).toHaveBeenCalledTimes(2)
  })

  it('rejects a missing pause receipt even if a subsequent status read looks healthy', async () => {
    const f = makeSwap()
    vi.spyOn(f.lifecycle, 'beginDrain').mockImplementationOnce(async (options) => {
      await f.drain.beginDrain(options)
      return undefined as never
    })
    expect((await f.update()).status).toBe('failed')
    expect(f.resume).toHaveBeenCalledTimes(1)
    expect(f.dreaming.getDispatchStatus().paused).toBe(false)
  })

  it('does not commit or release a replacement drain with the same reason', async () => {
    const f = makeSwap()
    await f.drain.beginDrain({ updateId: 'first', reason: 'same' })
    await f.drain.cancelDrain()
    await f.drain.beginDrain({ reason: 'same' })
    expect(() => f.drain.commitHotReloadSwap('first')).toThrow(/取消或变更/)
    expect((await f.drain.cancelDrain('first')).draining).toBe(true)
    expect(f.dreaming.getDispatchStatus().paused).toBe(true)
    expect(f.resume).toHaveBeenCalledTimes(1)
  })

  it.each(['running', 'queue', 'cancelled', 'status failure', 'pause failure', 'not paused'])(
    'aborts on %s during drain, reopens both entry points and keeps the next tick usable', async (mode) => {
      const f = makeSwap()
      f.pause.mockImplementationOnce(async () => {
        if (mode === 'not paused') return
        if (mode === 'queue') await f.enqueue()
        f.dreaming.pauseDispatch()
        if (mode === 'running') f.active.mockReturnValueOnce(1)
        if (mode === 'pause failure') throw new Error('pause failed')
        if (mode === 'status failure') f.active.mockImplementationOnce(() => { throw new Error('status failed') })
      })
      if (mode === 'cancelled') {
        vi.spyOn(f.lifecycle, 'beginDrain').mockImplementationOnce(async (options) => {
          const stale = await f.drain.beginDrain(options)
          await f.drain.cancelDrain()
          return stale
        })
      }
      expect((await f.update()).status).toBe('failed')
      expect(f.resume).toHaveBeenCalledTimes(1)
      expect(f.drain.phase).toBe('running')
      await f.dreaming.tick()
      expect(f.store.getDreamState(f.bot.id)?.status).toBe('skipped')
      await expect(f.dreaming.runForBot(f.bot.id)).resolves.toMatchObject({ status: 'skipped' })
    },
  )

  it('keeps intake closed for both manual entry points while draining, even if cancellation races pause', async () => {
    const f = makeSwap()
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    f.pause.mockImplementationOnce(async () => {
      f.dreaming.pauseDispatch()
      entered.resolve()
      await gate.promise
    })
    const updating = f.update()
    await entered.promise
    await f.dreaming.tick()
    expect(() => f.dreaming.startForBot(f.bot.id, { force: true })).toThrow(/暂停/)
    await expect(f.dreaming.runForBot(f.bot.id, { force: true })).rejects.toThrow(/暂停/)
    expect(f.store.getDreamState(f.bot.id)).toBeUndefined()
    const cancelling = f.drain.cancelDrain()
    expect(f.resume).not.toHaveBeenCalled()
    gate.resolve()
    await cancelling
    expect((await updating).status).toBe('failed')
    expect(f.resume).toHaveBeenCalledTimes(1)
    await f.dreaming.tick()
    expect(f.store.getDreamState(f.bot.id)?.status).toBe('skipped')
  })

  it('reports a transport failure only after slower pauses finish', async () => {
    const f = makeSwap()
    const pool = new BotConnectionPool({} as never)
    const gate = Promise.withResolvers<void>()
    for (const [id, pauseInbound] of [
      ['failing', async () => { throw new Error('pause failed') }],
      ['slow', async () => gate.promise],
    ] as const) {
      pool.transports.set(id, { config: f.bot, transport: { pauseInbound } as never })
    }
    const entered = Promise.withResolvers<void>()
    f.pause.mockImplementationOnce(async () => {
      f.dreaming.pauseDispatch()
      entered.resolve()
      await pool.pauseAllInbound()
    })
    const updating = f.update()
    await entered.promise
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(f.resume).not.toHaveBeenCalled()
    gate.resolve()
    expect(await updating).toMatchObject({ status: 'failed', message: expect.stringContaining('1 个连接暂停失败') })
    expect(f.resume).toHaveBeenCalledTimes(1)
  })

  it.each([NaN, -1, 0.5, undefined])('rejects untrusted active count %s even with force', async (value) => {
    const f = makeSwap()
    f.active.mockReturnValue(value as number)
    expect((await f.update(true)).status).toBe('failed')
    expect(f.pause).not.toHaveBeenCalled()
  })

  it('fails closed on unreadable queued work and leaves the entry available', async () => {
    const f = makeSwap()
    await f.enqueue()
    vi.spyOn(f.store, 'getDreamState').mockImplementationOnce(() => { throw new Error('queue read failed') })
    expect(await f.update()).toMatchObject({ status: 'failed', message: expect.stringContaining('queue read failed') })
    expect(f.pause).not.toHaveBeenCalled()
    expect(f.dreaming.getDispatchStatus().queued).toBe(true)
  })

  it('surfaces both pause and recovery failures and settles the operation', async () => {
    const f = makeSwap()
    f.pause.mockRejectedValueOnce(new Error('pause failed'))
    f.resume.mockRejectedValueOnce(new Error('resume failed'))
    expect(await f.update(true)).toMatchObject({ status: 'failed', message: expect.stringMatching(/pause failed.*resume failed/) })
    expect(f.resume).toHaveBeenCalledTimes(1)
  })

  it('enforces pluginManager, HMR, and version-upgrade guards in planUpdateTargets', async () => {
    await expect(planUpdateTargets(makeDeps({ hasPm: false }), {})).rejects.toThrow(/pluginManager/)
    await expect(planUpdateTargets(makeDeps({ hasHmr: false }), {})).rejects.toThrow(/HMR/)
    await expect(
      planUpdateTargets(makeDeps({ hasHmr: false, installedVersion: '0.5.0', latestVersion: '0.5.1' }), {
        allowRestartRequired: true,
      }),
    ).resolves.toMatchObject({ targetSelector: 'all' })

    // Already up-to-date rejects without force, succeeds with explicit target + force
    await expect(planUpdateTargets(makeDeps({ installedVersion: '0.5.0', latestVersion: '0.5.0' }), {})).rejects.toThrow(
      /已是最新版本/,
    )
    const forced = await planUpdateTargets(makeDeps({ installedVersion: '0.5.0', latestVersion: '0.5.0' }), {
      target: 'workmate',
      force: true,
    })
    expect(forced.planned).toHaveLength(1)
    expect(forced.planned[0]?.release.version).toBe('0.5.0')
  })

  it('aborts active drain only when status is draining and operationId matches', () => {
    expect(forceActiveDrainOperation()).toEqual({ forced: false })

    const state = getGlobalUpdateState()
    const abort = new AbortController()
    state.drainAbort = abort
    state.active = {
      operationId: 'upd_drain_1',
      status: 'draining',
      message: 'draining',
      startedAtMs: 1,
      updatedAtMs: 1,
      items: [],
      hotReloaded: false,
      restartRequired: false,
    }

    expect(forceActiveDrainOperation('upd_other').forced).toBe(false)
    expect(abort.signal.aborted).toBe(false)

    const preempted = forceActiveDrainOperation('upd_drain_1')
    expect(preempted.forced).toBe(true)
    expect(abort.signal.aborted).toBe(true)
    expect(state.drainForceRequested).toBe(true)
  })
})
