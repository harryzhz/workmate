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
})
