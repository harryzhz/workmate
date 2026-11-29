import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('@deepseek-ai/dsh-client-ui-primitives', () => ({}))

import { configureBridgeTransport, type BridgeConnectionRpcLike } from '../src/api.js'
import {
  fetchBridgeBots,
  fetchBridgeCockpit,
  fetchBridgeGroups,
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
        if (req.path === '/cockpit') {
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
})
