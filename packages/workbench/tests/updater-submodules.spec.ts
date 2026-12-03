import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  forceActiveDrainOperation,
  planUpdateTargets,
  type OrchestratorDeps,
} from '../src/updater/hot-reload-orchestrator.js'
import {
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
