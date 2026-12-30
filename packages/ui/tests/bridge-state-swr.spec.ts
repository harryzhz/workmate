import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({}))

import { bridgeApi, configureBridgeTransport, type BridgeConnectionRpcLike } from '../src/api.js'
import { startVisibilityAwarePolling } from '../src/visibility-poll.js'
import {
  fetchBridgeAuth,
  fetchBridgeBots,
  fetchBridgeCockpit,
  fetchBridgeGroups,
  fetchBridgePluginUpdates,
  fetchBridgeRuntimes,
  getBridgeStoreErrorForTests,
  getBridgeStoreSnapshotForTests,
  prefetchScopeDependencies,
  refreshBridgeScopeForTests,
  resetBridgeStoreForTests,
} from '../src/state.js'

afterEach(() => {
  configureBridgeTransport(undefined)
  resetBridgeStoreForTests()
  vi.restoreAllMocks()
})

describe('shared bridge SWR store', () => {
  it('deduplicates concurrent requests and skips redundant fetches inside the freshness window', async () => {
    let botsCallCount = 0
    let groupsCallCount = 0
    let cockpitCallCount = 0

    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { path: string }
        if (req.path === '/bots') {
          botsCallCount += 1
          await new Promise((r) => setTimeout(r, 15))
          return { ok: true, value: { ok: true, bots: [{ id: 'bot-1', name: 'DemoBot' }] } }
        }
        if (req.path === '/groups') {
          groupsCallCount += 1
          return { ok: true, value: { ok: true, groups: [] } }
        }
        if (req.path === '/cockpit?includePending=0') {
          cockpitCallCount += 1
          return {
            ok: true,
            value: {
              ok: true,
              summary: {
                serviceHealthy: true,
                onlineBots: 1,
                totalBots: 1,
                configuredGroups: 0,
                activeListeners: 0,
                activeBindings: 0,
                inbound24h: 0,
                replied24h: 0,
                errors24h: 0,
                successRate24h: 100,
                avgLatencyMs: 0,
                p95LatencyMs: 0,
              },
              hourlySeries: [],
              botRows: [],
              topGroups: [],
              recentEvents: [],
            },
          }
        }
        return { ok: true, value: { ok: true } }
      }),
    }

    configureBridgeTransport(rpc)

    // Concurrent calls share a single in-flight RPC
    const [b1, b2] = await Promise.all([fetchBridgeBots(), fetchBridgeBots()])
    expect(botsCallCount).toBe(1)
    expect(b1).toHaveLength(1)
    expect(b2).toHaveLength(1)

    // Subsequent call within freshness window uses shared cache with 0 RPC calls
    const b3 = await fetchBridgeBots()
    expect(botsCallCount).toBe(1)
    expect(b3).toHaveLength(1)

    // Force refresh bypasses freshness window
    await fetchBridgeBots(true)
    expect(botsCallCount).toBe(2)

    await Promise.all([fetchBridgeGroups(), fetchBridgeGroups()])
    expect(groupsCallCount).toBe(1)

    await Promise.all([fetchBridgeCockpit(), fetchBridgeCockpit()])
    expect(cockpitCallCount).toBe(1)
    await fetchBridgeCockpit()
    expect(cockpitCallCount).toBe(1)
  })

  it('returns only the accepted runtime and model pair for late, partial and cached refreshes', async () => {
    const stale = Promise.withResolvers<Awaited<ReturnType<typeof bridgeApi.runtimeCatalog>>>()
    const runtimes = [{
      id: 'demo', name: 'Demo', kind: 'external' as const, description: '',
      isDefault: true, supportsReasoningEffort: true,
    }]
    const models = [{ provider: 'demo-cli', models: [{ id: 'primary', name: 'Primary' }] }]
    const catalog = vi.spyOn(bridgeApi, 'runtimeCatalog')
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce({ runtimes, exposedPresets: [] })
      .mockResolvedValueOnce({ runtimes: [], exposedPresets: [] })
    vi.spyOn(bridgeApi, 'models')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(models)
      .mockRejectedValueOnce(new Error('models unavailable'))

    const older = fetchBridgeRuntimes(true)
    const accepted = await fetchBridgeRuntimes()
    expect(accepted).toEqual({ runtimes, models })
    stale.resolve({ runtimes: [], exposedPresets: [] })
    expect(await older).toEqual(accepted)
    expect(await fetchBridgeRuntimes(true)).toEqual(accepted)
    expect(await fetchBridgeRuntimes()).toEqual(accepted)
    expect(getBridgeStoreSnapshotForTests()).toMatchObject(accepted)
    expect(catalog).toHaveBeenCalledTimes(3)
  })

  it('prevents slow non-forced responses from overwriting newer forced refreshes', async () => {
    let resolveStaleAuth!: () => void
    const staleAuthBarrier = new Promise<void>((r) => {
      resolveStaleAuth = r
    })
    let resolveStaleUpdates!: () => void
    const staleUpdatesBarrier = new Promise<void>((r) => {
      resolveStaleUpdates = r
    })

    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { method: string; path: string }
        if (req.path === '/auth/status') {
          await staleAuthBarrier
          return {
            ok: true,
            value: {
              ok: true,
              openPlatform: { authenticated: false, message: 'stale' },
              userAuth: [],
            },
          }
        }
        if (req.path === '/auth/status?refresh=1') {
          return {
            ok: true,
            value: {
              ok: true,
              openPlatform: { authenticated: true, source: 'local_cache' },
              userAuth: [],
            },
          }
        }
        if (req.path === '/plugins/updates') {
          await staleUpdatesBarrier
          return {
            ok: true,
            value: {
              ok: true,
              hmrAvailable: true,
              pluginManagerAvailable: true,
              hotReloadSupported: true,
              inFlightTurns: 0,
              activeExternalAgents: 0,
              bridgeSeamlessReload: true,
              updatableCount: 0,
              plugins: [],
            },
          }
        }
        if (req.method === 'POST' && req.path === '/plugins/check') {
          return {
            ok: true,
            value: {
              ok: true,
              hmrAvailable: true,
              pluginManagerAvailable: true,
              hotReloadSupported: true,
              inFlightTurns: 0,
              activeExternalAgents: 0,
              bridgeSeamlessReload: true,
              updatableCount: 1,
              plugins: [],
            },
          }
        }
        return { ok: true, value: { ok: true } }
      }),
    }

    configureBridgeTransport(rpc)

    const slowAuth = fetchBridgeAuth(false)
    await fetchBridgeAuth(true)
    expect(getBridgeStoreSnapshotForTests().auth?.openPlatform.authenticated).toBe(true)

    resolveStaleAuth()
    await slowAuth
    expect(getBridgeStoreSnapshotForTests().auth?.openPlatform.authenticated).toBe(true)

    const slowUpdates = fetchBridgePluginUpdates({ check: false })
    await fetchBridgePluginUpdates({ force: true })
    expect(getBridgeStoreSnapshotForTests().pluginUpdates?.updatableCount).toBe(1)

    resolveStaleUpdates()
    await slowUpdates
    expect(getBridgeStoreSnapshotForTests().pluginUpdates?.updatableCount).toBe(1)
  })

  it('prefetches auth and plugin updates for Console (workbench) but not Observatory (cockpit)', async () => {
    const calledPaths: string[] = []
    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { path: string }
        calledPaths.push(req.path)
        if (req.path === '/runtimes') {
          return { ok: true, value: { ok: true, runtimes: [], exposedPresets: [] } }
        }
        if (req.path === '/models') {
          return { ok: true, value: { ok: true, groups: [] } }
        }
        if (req.path === '/auth/status') {
          return {
            ok: true,
            value: { ok: true, openPlatform: { authenticated: false }, userAuth: [] },
          }
        }
        if (req.path.startsWith('/plugins/updates')) {
          return {
            ok: true,
            value: {
              ok: true,
              hmrAvailable: true,
              pluginManagerAvailable: true,
              hotReloadSupported: true,
              inFlightTurns: 0,
              activeExternalAgents: 0,
              bridgeSeamlessReload: true,
              updatableCount: 0,
              plugins: [],
            },
          }
        }
        return { ok: true, value: { ok: true } }
      }),
    }

    configureBridgeTransport(rpc)

    prefetchScopeDependencies('cockpit')
    await new Promise((r) => setTimeout(r, 20))
    expect(calledPaths).toContain('/runtimes')
    expect(calledPaths).toContain('/models')
    expect(calledPaths).not.toContain('/auth/status')
    expect(calledPaths.some((p) => p.startsWith('/plugins/updates'))).toBe(false)

    calledPaths.length = 0
    resetBridgeStoreForTests()

    prefetchScopeDependencies('workbench', 'bots')
    await new Promise((r) => setTimeout(r, 20))
    expect(calledPaths).toContain('/runtimes')
    expect(calledPaths).toContain('/models')
    expect(calledPaths).toContain('/auth/status')
    expect(calledPaths).toContain('/plugins/updates')
    expect(calledPaths).toContain('/plugins/updates?check=1')
  })

  it('prevents error banner flashing when one sibling request fails transiently while another succeeds', async () => {
    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { path: string }
        if (req.path === '/bots') {
          // Business failure avoids GET transport retry so we exercise store-level allSettled directly
          return { ok: false, error: { code: 'workmate/error', message: 'transient_sibling_err' } }
        }
        if (req.path === '/groups') {
          await new Promise((r) => setTimeout(r, 25))
          return { ok: true, value: { ok: true, groups: [] } }
        }
        return { ok: true, value: { ok: true } }
      }),
    }

    configureBridgeTransport(rpc)
    // Seed initial data so store mirrors steady-state Console polling
    await fetchBridgeGroups(true)
    expect(getBridgeStoreErrorForTests()).toBe('')

    // Even when /bots rejects 25ms before /groups resolves, store error must never flash mid-flight
    const refreshPromise = refreshBridgeScopeForTests('workbench', 'bots', true)
    await new Promise((r) => setTimeout(r, 8))
    expect(getBridgeStoreErrorForTests()).toBe('')
    await refreshPromise
    expect(getBridgeStoreErrorForTests()).toBe('')
  })

  it('debounces a single full refresh failure when cached data exists, surfaces persistent outages, and fails fast on cold start', async () => {
    let failAll = true
    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { path: string }
        if (failAll) {
          return { ok: false, error: { code: 'workmate/error', message: 'service_unreachable' } }
        }
        if (req.path === '/bots') {
          return { ok: true, value: { ok: true, bots: [{ id: 'bot-1', name: 'DemoBot' }] } }
        }
        if (req.path === '/groups') {
          return { ok: true, value: { ok: true, groups: [] } }
        }
        return { ok: true, value: { ok: true } }
      }),
    }

    configureBridgeTransport(rpc)

    // Cold start (no cached data yet): first failure surfaces immediately
    await refreshBridgeScopeForTests('workbench', 'bots', false)
    expect(getBridgeStoreErrorForTests()).toBe('service_unreachable')

    // Service recovers: error clears immediately
    failAll = false
    await refreshBridgeScopeForTests('workbench', 'bots', true)
    expect(getBridgeStoreErrorForTests()).toBe('')
    expect(getBridgeStoreSnapshotForTests().bots).toHaveLength(1)

    // With cached data already displayed, a single full-batch transient failure does NOT flash error
    failAll = true
    await refreshBridgeScopeForTests('workbench', 'bots', true)
    expect(getBridgeStoreErrorForTests()).toBe('')

    // Second consecutive full-batch failure confirms outage and surfaces error
    await refreshBridgeScopeForTests('workbench', 'bots', true)
    expect(getBridgeStoreErrorForTests()).toBe('service_unreachable')

    // Recovery resets failure counter so a later single glitch stays silent
    failAll = false
    await refreshBridgeScopeForTests('workbench', 'bots', true)
    expect(getBridgeStoreErrorForTests()).toBe('')

    failAll = true
    await refreshBridgeScopeForTests('workbench', 'bots', true)
    expect(getBridgeStoreErrorForTests()).toBe('')
  })
})

describe('startVisibilityAwarePolling', () => {
  it('pauses interval ticks while document is hidden, refreshes immediately on return to visible, and cleans up on dispose', () => {
    vi.useFakeTimers()
    try {
      let visibilityState: DocumentVisibilityState = 'hidden'
      const listeners = new Set<() => void>()
      const mockDoc = {
        get visibilityState() {
          return visibilityState
        },
        addEventListener: vi.fn((_type: 'visibilitychange', listener: () => void) => {
          listeners.add(listener)
        }),
        removeEventListener: vi.fn((_type: 'visibilitychange', listener: () => void) => {
          listeners.delete(listener)
        }),
      }
      const mockWin = {
        setInterval: (fn: () => void, ms?: number) => setInterval(fn, ms),
        clearInterval: (id: ReturnType<typeof setInterval>) => clearInterval(id),
      }
      const onTick = vi.fn()

      const dispose = startVisibilityAwarePolling({
        intervalMs: 6_000,
        onTick,
        win: mockWin,
        doc: mockDoc,
      })

      // Hidden tab: 5 intervals elapse with 0 polling calls
      vi.advanceTimersByTime(30_000)
      expect(onTick).toHaveBeenCalledTimes(0)

      // Tab returns to visible: immediate catch-up tick fires once
      visibilityState = 'visible'
      for (const listener of listeners) listener()
      expect(onTick).toHaveBeenCalledTimes(1)

      // While visible, regular interval ticks proceed normally
      vi.advanceTimersByTime(12_000)
      expect(onTick).toHaveBeenCalledTimes(3)

      // Tab hidden again: polling pauses immediately
      visibilityState = 'hidden'
      for (const listener of listeners) listener()
      vi.advanceTimersByTime(24_000)
      expect(onTick).toHaveBeenCalledTimes(3)

      // Dispose clears interval & listener so returning to visible does nothing
      dispose()
      expect(listeners.size).toBe(0)
      visibilityState = 'visible'
      vi.advanceTimersByTime(18_000)
      expect(onTick).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })
})
