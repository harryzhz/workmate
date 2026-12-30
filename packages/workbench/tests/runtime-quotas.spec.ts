import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, vi } from 'vitest'
import type { LarkBridgeManager } from '../src/bridge-manager.js'
import { dispatchLarkApiRequest } from '../src/http-api.js'
import { LARK_API_ROUTER, normalizeApiRouteLabel } from '../src/routes/index.js'
import { RuntimeCatalog, type RuntimeSubscriptionQuotasPayload } from '../src/runtime-catalog.js'

describe('GET /observability/runtime-quotas & RuntimeCatalog capability passthrough', () => {
  it('registers GET /observability/runtime-quotas with ops_read policy and distinct telemetry route label', () => {
    const matched = LARK_API_ROUTER.match('GET', ['observability', 'runtime-quotas'])
    expect(matched?.definition.pattern).toBe('/observability/runtime-quotas')
    expect(matched?.definition.policy).toBe('ops_read')
    expect(normalizeApiRouteLabel('GET', ['observability', 'runtime-quotas'])).toBe(
      'GET /observability/runtime-quotas',
    )
  })

  it('enforces ops_read authorization and forwards refresh=1 and AbortSignal to manager', async () => {
    const samplePayload: RuntimeSubscriptionQuotasPayload = {
      generatedAtMs: 1_700_000_000_000,
      ttlMs: 300_000,
      items: [
        {
          key: 'agy',
          runtimeId: 'agy',
          runtimeName: 'Antigravity',
          planName: 'Pro',
          status: 'ok',
          groups: [
            {
              id: 'gemini',
              name: 'Gemini Models',
              windows: [
                {
                  id: 'w5',
                  kind: 'five_hour',
                  label: '5 小时窗口',
                  remainingPct: 68.5,
                  resetsAtMs: 1_700_003_600_000,
                },
              ],
            },
          ],
          fetchedAtMs: 1_700_000_000_000,
        },
      ],
    }

    const getRuntimeSubscriptionQuotas = vi.fn(async () => samplePayload)
    const timings: string[] = []
    const manager = {
      recordApiTiming: vi.fn((label: string) => timings.push(label)),
      getRuntimeSubscriptionQuotas,
    } as unknown as LarkBridgeManager
    const ctx = {} as Context

    // Viewer / unauthenticated web principal -> 403 fail-closed
    const denied = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET',
      path: '/observability/runtime-quotas',
      isCliAuthenticated: false,
      principalKind: 'viewer',
    })
    expect(denied.status).toBe(403)
    expect(getRuntimeSubscriptionQuotas).not.toHaveBeenCalled()

    // Owner session without refresh -> refresh: false
    const ownerRes = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET',
      path: '/observability/runtime-quotas',
      isCliAuthenticated: false,
      principalKind: 'owner',
    })
    expect(ownerRes.status).toBe(200)
    expect(ownerRes.payload).toEqual({ ok: true, ...samplePayload })
    expect(getRuntimeSubscriptionQuotas).toHaveBeenLastCalledWith({ refresh: false })

    // CLI Bearer with ?refresh=1 + AbortSignal -> forwarded cleanly
    const controller = new AbortController()
    const cliRes = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET',
      path: '/observability/runtime-quotas?refresh=1',
      isCliAuthenticated: true,
      principalKind: 'cli',
      signal: controller.signal,
    })
    expect(cliRes.status).toBe(200)
    expect(getRuntimeSubscriptionQuotas).toHaveBeenLastCalledWith({
      refresh: true,
      signal: controller.signal,
    })

    // Pure operator token -> allowed by ops_read
    const opRes = await dispatchLarkApiRequest(ctx, manager, {
      method: 'GET',
      path: '/observability/runtime-quotas?refresh=true',
      isCliAuthenticated: false,
      isOperatorAuthenticated: true,
      principalKind: 'operator',
    })
    expect(opRes.status).toBe(200)
    expect(getRuntimeSubscriptionQuotas).toHaveBeenLastCalledWith({ refresh: true })
    expect(timings).toContain('GET /observability/runtime-quotas')
  })

  it('authorizes each progress read and forwards its cursor without forcing another probe', async () => {
    const getRuntimeSubscriptionQuotas = vi.fn(async () => ({
      generatedAtMs: 200, ttlMs: 300_000, nextCursor: 'next', items: [],
    }))
    const manager = { getRuntimeSubscriptionQuotas } as unknown as LarkBridgeManager
    const signal = new AbortController().signal
    const read = (query: string, principalKind = 'owner') =>
      dispatchLarkApiRequest({} as Context, manager, {
        method: 'GET', path: '/observability/runtime-quotas?' + query,
        isCliAuthenticated: false, principalKind, signal,
      })
    expect((await read('progress=next', 'viewer')).status).toBe(403)
    expect((await read('progress=' + 'x'.repeat(81))).status).toBe(400)
    expect(getRuntimeSubscriptionQuotas).not.toHaveBeenCalled()
    const early = await read('progress=start&refresh=1')
    expect(early.payload).toMatchObject({ nextCursor: 'next' })
    expect(getRuntimeSubscriptionQuotas).toHaveBeenCalledWith({ refresh: true, progress: 'start', signal })
    await read('progress=next')
    expect(getRuntimeSubscriptionQuotas).toHaveBeenLastCalledWith({ refresh: false, progress: 'next', signal })
  })

  it('RuntimeCatalog delegates to externalRuntimes.listSubscriptionQuotas and falls back to empty items when unavailable', async () => {
    const emptyCtx = { get: () => undefined } as unknown as Context
    const emptyCatalog = new RuntimeCatalog(emptyCtx)
    const fallback = await emptyCatalog.listSubscriptionQuotas({ refresh: true })
    expect(fallback.items).toEqual([])
    expect(fallback.ttlMs).toBe(300_000)

    const delegatedPayload: RuntimeSubscriptionQuotasPayload = {
      generatedAtMs: 1_700_000_000_000,
      ttlMs: 300_000,
      items: [],
    }
    const listSubscriptionQuotas = vi.fn(async () => delegatedPayload)
    const richCtx = {
      get: (name: string) =>
        name === 'externalRuntimes' ? { list: () => [], get: () => undefined, listSubscriptionQuotas } : undefined,
    } as unknown as Context
    const catalog = new RuntimeCatalog(richCtx)
    const res = await catalog.listSubscriptionQuotas({ refresh: true })
    expect(res).toBe(delegatedPayload)
    expect(listSubscriptionQuotas).toHaveBeenCalledWith({ refresh: true })
  })
})
