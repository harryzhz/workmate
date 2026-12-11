import { afterEach, describe, expect, it, vi } from 'vitest'
import { bridgeApi, configureBridgeTransport, type BridgeConnectionRpcLike } from '../src/api.js'

afterEach(() => {
  configureBridgeTransport(undefined)
  vi.restoreAllMocks()
})

describe('bridgeApi Desktop & Web Connection RPC transport', () => {
  it('routes all API methods through ctx.connection.rpc without calling global fetch', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('should not call fetch'))
    const calls: Array<{ channel: string; endpoint: string; payload: unknown }> = []
    const rpc: BridgeConnectionRpcLike = {
      async call(channel, endpoint, payload) {
        calls.push({ channel, endpoint, payload })
        const req = payload as { method: string; path: string; body?: unknown }
        if (req.path === '/bots' && req.method === 'GET') {
          return { ok: true, value: { ok: true, bots: [{ id: 'atlas', name: 'Atlas' }] } }
        }
        if (req.path === '/fs/dirs' && req.method === 'POST') {
          return { ok: true, value: { ok: true, path: '/tmp/new-dir' } }
        }
        if (req.path === '/auth/open-platform/apps' && req.method === 'GET') {
          return {
            ok: true,
            value: {
              ok: true,
              authenticated: true,
              apps: [{ appId: 'cli_demo', name: 'Demo', description: '', hasBotAbility: true, abilities: ['bot'], appStatus: 2, alreadyConnected: false }],
            },
          }
        }
        if (req.path === '/bots/import-existing' && req.method === 'POST') {
          return { ok: true, value: { ok: true, bot: { id: 'demo', name: 'Demo', larkAppId: 'cli_demo' } } }
        }
        if (req.path === '/bindings' && req.method === 'GET') {
          return {
            ok: true,
            value: {
              ok: true,
              bindings: [{ routeKey: 'atlas:oc_1', sessionId: 'sess-chat-1' }],
              dreamSessions: [{ sessionId: 'sess-dream-1', botId: 'atlas', status: 'succeeded' }],
            },
          }
        }
        if (req.path === '/dream-sessions' && req.method === 'GET') {
          return {
            ok: true,
            value: {
              ok: true,
              dreamSessions: [{ sessionId: 'sess-dream-1', botId: 'atlas', status: 'succeeded' }],
            },
          }
        }
        if (req.path === '/sessions/sess-dream-1/preview' && req.method === 'GET') {
          return {
            ok: true,
            value: {
              ok: true,
              preview: {
                sessionId: 'sess-dream-1',
                found: true,
                live: false,
                totalEvents: 2,
                truncated: false,
                stats: { turns: 1, toolCalls: 0, toolErrors: 0, totalTokens: 0 },
                items: [],
              },
            },
          }
        }
        if (req.path === '/dream-sessions/sess-dream-1' && req.method === 'DELETE') {
          return { ok: true, value: { ok: true } }
        }
        if (req.path === '/approvals' && req.method === 'GET') {
          return { ok: true, value: { ok: true, pending: [{ id: 'appr_1', toolName: 'bash' }], recent: [] } }
        }
        if (req.path === '/approvals/appr_1/decide' && req.method === 'POST') {
          return { ok: true, value: { ok: true, pending: [] } }
        }
        if (req.path === '/questions' && req.method === 'GET') {
          return { ok: true, value: { ok: true, pending: [{ id: 'ask_1', questions: [] }], recent: [] } }
        }
        if (req.path === '/questions/ask_1/answer' && req.method === 'POST') {
          return { ok: true, value: { ok: true, pending: [] } }
        }
        if (req.path === '/bots/atlas/sync-events' && req.method === 'POST') {
          return {
            ok: true,
            value: {
              ok: true,
              result: { synced: true, addedEvents: [], addedCallbacks: ['card.action.trigger'], callbackReady: true },
              cardCallback: { status: 'ready', checkedAtMs: 1, consoleUrl: 'https://open.feishu.cn/app/cli_demo/event?tab=callback' },
              bot: { id: 'atlas', name: 'Atlas' },
            },
          }
        }
        if (req.path === '/bots/atlas/dream' && req.method === 'POST') {
          return {
            ok: true,
            value: {
              ok: true,
              accepted: true,
              dreamState: { botId: 'atlas', status: 'running', processedSessionIds: [] },
            },
          }
        }
        if (req.path === '/bots/atlas/dream/cancel' && req.method === 'POST') {
          return {
            ok: true,
            value: {
              ok: true,
              cancelled: true,
              dreamState: { botId: 'atlas', status: 'failed', lastSummary: '整理已取消', processedSessionIds: [] },
            },
          }
        }
        return { ok: false, error: { code: 'workmate/error', message: 'not_found' } }
      },
    }

    configureBridgeTransport(rpc)
    const bots = await bridgeApi.bots()
    expect(bots).toHaveLength(1)
    expect(bots[0]?.id).toBe('atlas')

    const createdPath = await bridgeApi.createDir('/tmp', 'new-dir')
    expect(createdPath).toBe('/tmp/new-dir')

    const opApps = await bridgeApi.openPlatformApps()
    expect(opApps.authenticated).toBe(true)
    expect(opApps.apps[0]?.appId).toBe('cli_demo')

    const imported = await bridgeApi.importExistingBot({
      larkAppId: 'cli_demo',
      defaultWorkingDir: '~',
      agentPreset: 'standard',
    })
    expect(imported.bot.name).toBe('Demo')

    const overview = await bridgeApi.sessionsOverview()
    expect(overview.bindings).toHaveLength(1)
    expect(overview.dreamSessions).toHaveLength(1)
    expect(overview.dreamSessions[0]?.sessionId).toBe('sess-dream-1')

    const dreamList = await bridgeApi.dreamSessions()
    expect(dreamList).toHaveLength(1)
    expect(dreamList[0]?.sessionId).toBe('sess-dream-1')

    const preview = await bridgeApi.sessionPreview('sess-dream-1')
    expect(preview.found).toBe(true)
    expect(preview.sessionId).toBe('sess-dream-1')

    await bridgeApi.deleteDreamSession('sess-dream-1')

    const approvals = await bridgeApi.approvals()
    expect(approvals.pending).toHaveLength(1)
    const decided = await bridgeApi.decideApproval('appr_1', 'allow_once')
    expect(decided.pending).toEqual([])

    const qs = await bridgeApi.questions()
    expect(qs.pending).toHaveLength(1)
    const answered = await bridgeApi.answerQuestion('ask_1', {
      answers: [{ id: 'q1', selected: ['A'] }],
    })
    expect(answered.pending).toEqual([])

    const syncedEvents = await bridgeApi.syncBotEvents('atlas', { callbacksOnly: true })
    expect(syncedEvents.result.callbackReady).toBe(true)
    expect(syncedEvents.cardCallback?.status).toBe('ready')

    const startedDream = await bridgeApi.runBotDream('atlas', true)
    expect(startedDream).toMatchObject({ botId: 'atlas', status: 'running' })
    const cancelledDream = await bridgeApi.cancelBotDream('atlas')
    expect(cancelledDream).toMatchObject({
      ok: true,
      cancelled: true,
      dreamState: { status: 'failed', lastSummary: '整理已取消' },
    })

    await expect(bridgeApi.deleteBot('missing')).rejects.toThrow('not_found')

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(calls).toEqual([
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'GET', path: '/bots' } },
      {
        channel: '/api',
        endpoint: 'workmate-rpc',
        payload: { method: 'POST', path: '/fs/dirs', body: { parentPath: '/tmp', name: 'new-dir' } },
      },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'GET', path: '/auth/open-platform/apps' } },
      {
        channel: '/api',
        endpoint: 'workmate-rpc',
        payload: {
          method: 'POST',
          path: '/bots/import-existing',
          body: { larkAppId: 'cli_demo', defaultWorkingDir: '~', agentPreset: 'standard' },
        },
      },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'GET', path: '/bindings' } },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'GET', path: '/dream-sessions' } },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'GET', path: '/sessions/sess-dream-1/preview' } },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'DELETE', path: '/dream-sessions/sess-dream-1' } },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'GET', path: '/approvals' } },
      {
        channel: '/api',
        endpoint: 'workmate-rpc',
        payload: { method: 'POST', path: '/approvals/appr_1/decide', body: { decision: 'allow_once' } },
      },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'GET', path: '/questions' } },
      {
        channel: '/api',
        endpoint: 'workmate-rpc',
        payload: {
          method: 'POST',
          path: '/questions/ask_1/answer',
          body: { answers: [{ id: 'q1', selected: ['A'] }] },
        },
      },
      {
        channel: '/api',
        endpoint: 'workmate-rpc',
        payload: {
          method: 'POST',
          path: '/bots/atlas/sync-events',
          body: { callbacksOnly: true },
        },
      },
      {
        channel: '/api',
        endpoint: 'workmate-rpc',
        payload: {
          method: 'POST',
          path: '/bots/atlas/dream',
          body: { force: true },
        },
      },
      {
        channel: '/api',
        endpoint: 'workmate-rpc',
        payload: {
          method: 'POST',
          path: '/bots/atlas/dream/cancel',
        },
      },
      { channel: '/api', endpoint: 'workmate-rpc', payload: { method: 'DELETE', path: '/bots/missing' } },
    ])
  })

  it('ignores stale disposer calls when a newer transport is active', async () => {
    const staleRpc: BridgeConnectionRpcLike = {
      call: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, bots: [] } }),
    }
    const freshRpc: BridgeConnectionRpcLike = {
      call: vi.fn().mockResolvedValue({ ok: true, value: { ok: true, bots: [{ id: 'fresh' }] } }),
    }

    configureBridgeTransport(staleRpc)
    configureBridgeTransport(freshRpc)
    configureBridgeTransport(undefined, staleRpc)

    const bots = await bridgeApi.bots()
    expect(bots).toEqual([{ id: 'fresh' }])
    expect(freshRpc.call).toHaveBeenCalledTimes(1)
    expect(staleRpc.call).not.toHaveBeenCalled()
  })

  it('retries idempotent GET RPC requests once on transient HTTP 502 or network resets without retrying mutations or business errors', async () => {
    let botsAttempts = 0
    let groupsAttempts = 0
    let deleteAttempts = 0
    let authErrAttempts = 0

    const rpc: BridgeConnectionRpcLike = {
      call: vi.fn(async (_channel, _endpoint, payload) => {
        const req = payload as { method: string; path: string }
        if (req.path === '/bots' && req.method === 'GET') {
          botsAttempts += 1
          if (botsAttempts === 1) {
            throw new Error('transport failure for /api/workmate-rpc: HTTP 502')
          }
          return { ok: true, value: { ok: true, bots: [{ id: 'atlas', name: 'Atlas' }] } }
        }
        if (req.path === '/groups' && req.method === 'GET') {
          groupsAttempts += 1
          if (groupsAttempts === 1) {
            throw new TypeError('Failed to fetch')
          }
          return { ok: true, value: { ok: true, groups: [] } }
        }
        if (req.path === '/bots/atlas' && req.method === 'DELETE') {
          deleteAttempts += 1
          throw new Error('transport failure for /api/workmate-rpc: HTTP 502')
        }
        if (req.path === '/events?limit=120' && req.method === 'GET') {
          authErrAttempts += 1
          return { ok: false, error: { code: 'workmate/error', message: 'unauthorized' } }
        }
        return { ok: true, value: { ok: true } }
      }),
    }

    configureBridgeTransport(rpc)

    const bots = await bridgeApi.bots()
    expect(bots).toHaveLength(1)
    expect(botsAttempts).toBe(2)

    const groups = await bridgeApi.groups()
    expect(groups).toEqual([])
    expect(groupsAttempts).toBe(2)

    // Mutations must never auto-retry on transient transport failures
    await expect(bridgeApi.deleteBot('atlas')).rejects.toThrow('HTTP 502')
    expect(deleteAttempts).toBe(1)

    // Application/business RPC errors must never auto-retry
    await expect(bridgeApi.events()).rejects.toThrow('unauthorized')
    expect(authErrAttempts).toBe(1)
  })

  it('retries direct HTTP GET requests once on proxy HTML 502 responses and throws clean HTTP status if still failing', async () => {
    let attempts = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      attempts += 1
      if (attempts === 1) {
        return new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        })
      }
      return new Response(JSON.stringify({ ok: true, bots: [{ id: 'recovered' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    })

    const bots = await bridgeApi.bots()
    expect(bots).toEqual([{ id: 'recovered' }])
    expect(attempts).toBe(2)

    // Persistent 502 surfaces clean HTTP 502 instead of HTML JSON parse error
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response('<html>502 Bad Gateway</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }),
    )
    await expect(bridgeApi.bots()).rejects.toThrow('HTTP 502')

    // Aborted GET must not retry after transient transport failure
    const abortCtrl = new AbortController()
    let abortedAttempts = 0
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      abortedAttempts += 1
      abortCtrl.abort()
      return new Response('<html>502 Bad Gateway</html>', { status: 502 })
    })
    await expect(
      bridgeApi.sessionPreview('sess-abort', { signal: abortCtrl.signal }),
    ).rejects.toThrow('HTTP 502')
    expect(abortedAttempts).toBe(1)
  })
})
