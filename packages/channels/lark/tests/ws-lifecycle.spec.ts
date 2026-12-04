import * as lark from '@larksuiteoapi/node-sdk'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LARK_WS_PING_TIMEOUT_SEC,
  LarkBotConfigSchema,
  LarkBotTransport,
  type LarkConnectionLifecycleEvent,
} from '../src/index.js'
import { createGuardedLarkWsClient, forceCloseLarkWsClient } from '../src/ws-lifecycle.js'

afterEach(() => {
  vi.useRealTimers()
})

function createBot() {
  return LarkBotConfigSchema.parse({
    id: 'bot-ws-guard',
    name: 'WsGuardBot',
    larkAppId: 'cli_demo_ws',
    larkAppSecret: 'sec_demo_guard',
    defaultWorkingDir: '~',
  })
}

describe('WSClient stale-epoch & zombie connection guard', () => {
  it('disables autoReconnect and force-closes real SDK WSClient', () => {
    const ws = new lark.WSClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      loggerLevel: lark.LoggerLevel.fatal,
    })
    const closeSpy = vi.spyOn(ws, 'close')
    const wsConfig = (
      ws as unknown as {
        wsConfig: { getWS: (key?: string) => unknown }
      }
    ).wsConfig
    expect(wsConfig.getWS('autoReconnect')).toBe(true)

    forceCloseLarkWsClient(ws)

    expect(wsConfig.getWS('autoReconnect')).toBe(false)
    expect(closeSpy).toHaveBeenCalledWith({ force: true })
  })

  it('enables SDK pong liveness watchdog by default and terminates blackhole sockets when pong times out', () => {
    vi.useFakeTimers()
    const logger = {
      error: vi.fn(),
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      trace: vi.fn(),
    }

    const ws = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger,
      isActive: () => true,
    })

    const internals = ws as unknown as {
      pingTimeoutSec: number
      wsConfig: {
        setWSInstance: (sock: unknown) => void
        updateWs: (patch: Record<string, unknown>) => void
      }
      pingLoop: () => void
      clearLiveness: () => void
    }
    expect(internals.pingTimeoutSec).toBe(DEFAULT_LARK_WS_PING_TIMEOUT_SEC)

    const fakeSocket = {
      readyState: 1, // WebSocket.OPEN
      send: vi.fn((_buf: unknown, cb?: (err?: Error) => void) => cb?.()),
      terminate: vi.fn(),
      removeAllListeners: vi.fn(),
      close: vi.fn(),
    }
    internals.wsConfig.updateWs({ serviceId: '1', pingInterval: 90_000 })
    internals.wsConfig.setWSInstance(fakeSocket)

    // Healthy path: inbound frame clears liveness watchdog before pingTimeoutSec elapses.
    internals.pingLoop()
    expect(fakeSocket.send).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime((DEFAULT_LARK_WS_PING_TIMEOUT_SEC - 1) * 1000)
    internals.clearLiveness()
    vi.advanceTimersByTime(5_000)
    expect(fakeSocket.terminate).not.toHaveBeenCalled()

    // Blackhole path: next ping gets zero inbound response -> socket is terminated after pingTimeoutSec.
    vi.advanceTimersByTime(90_000)
    expect(fakeSocket.send).toHaveBeenCalledTimes(2)
    expect(fakeSocket.terminate).toHaveBeenCalledTimes(1)
    expect(
      logger.warn.mock.calls.some((args) =>
        args.join(' ').includes(`no pong/inbound within ${DEFAULT_LARK_WS_PING_TIMEOUT_SEC}s`),
      ),
    ).toBe(true)

    forceCloseLarkWsClient(ws)

    // Explicit opt-out (`pingTimeoutSec: 0`) leaves SDK watchdog disabled; custom values propagate.
    const disabledWs = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger,
      isActive: () => true,
      pingTimeoutSec: 0,
    })
    expect((disabledWs as unknown as { pingTimeoutSec: number }).pingTimeoutSec).toBe(0)
    forceCloseLarkWsClient(disabledWs)

    const customWs = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger,
      isActive: () => true,
      pingTimeoutSec: 25,
    })
    expect((customWs as unknown as { pingTimeoutSec: number }).pingTimeoutSec).toBe(25)
    forceCloseLarkWsClient(customWs)
  })

  it('closes late-completing handshakes and reconnect loops when epoch is already stopped', () => {
    let active = true
    const stalePhases: string[] = []
    const activePhases: string[] = []
    const ws = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger: {
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
        debug: vi.fn(),
        trace: vi.fn(),
      },
      isActive: () => active,
      onReady: () => activePhases.push('onReady'),
      onReconnecting: () => activePhases.push('onReconnecting'),
      onReconnected: () => activePhases.push('onReconnected'),
      onError: (err) => activePhases.push(`onError:${err.message}`),
      onStaleClose: (phase) => stalePhases.push(phase),
    })

    const closeSpy = vi.spyOn(ws, 'close').mockImplementation(() => {})
    const hooks = ws as unknown as {
      onReady?: () => void
      onReconnecting?: () => void
      onReconnected?: () => void
      onError?: (err: Error) => void
    }

    // Active lifecycle transitions forward to callbacks and must NOT close the live client.
    hooks.onReady?.()
    hooks.onReconnecting?.()
    hooks.onReconnected?.()
    hooks.onError?.(new Error('auth failed'))
    expect(closeSpy).not.toHaveBeenCalled()
    expect(stalePhases).toEqual([])
    expect(activePhases).toEqual([
      'onReady',
      'onReconnecting',
      'onReconnected',
      'onError:auth failed',
    ])

    // Once invalidated (e.g. stop() raced with in-flight reConnect(true)), late hooks force-close and do not forward.
    active = false
    hooks.onReady?.()
    hooks.onReconnecting?.()
    hooks.onReconnected?.()
    hooks.onError?.(new Error('late error'))
    expect(closeSpy).toHaveBeenCalledTimes(4)
    expect(stalePhases).toEqual(['onReady', 'onReconnecting', 'onReconnected', 'onError'])
    expect(activePhases).toHaveLength(4)
  })

  it('syncs transport connected/lastError state and lifecycle events across reconnects and terminal errors', async () => {
    const events: LarkConnectionLifecycleEvent[] = []
    const onStatusChange = vi.fn()
    const transport = new LarkBotTransport(createBot(), {
      onMessage: vi.fn(),
      onStatusChange,
      onConnectionEvent: (ev) => events.push(ev),
    })

    const internalClient = (
      transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }
    ).client
    internalClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'WsGuardBot' } }
      }
      return {}
    })

    let capturedWs: lark.WSClient | undefined
    const wsStartSpy = vi
      .spyOn(lark.WSClient.prototype, 'start')
      .mockImplementation(async function (this: lark.WSClient) {
        capturedWs = this
      })
    const wsCloseSpy = vi.spyOn(lark.WSClient.prototype, 'close').mockImplementation(() => {})

    try {
      await transport.start()
      expect(transport.state.connected).toBe(true)
      expect(transport.state.lastError).toBeUndefined()

      const hooks = capturedWs as unknown as {
        onReady?: () => void
        onReconnecting?: () => void
        onReconnected?: () => void
        onError?: (err: Error) => void
      }

      // Disconnect enters reconnecting state and surfaces a clear lastError for diagnostics/UI.
      hooks.onReconnecting?.()
      expect(transport.state.connected).toBe(false)
      expect(transport.state.lastError).toContain('自动重连')

      // Reconnect restores connected=true and clears lastError.
      hooks.onReconnected?.()
      expect(transport.state.connected).toBe(true)
      expect(transport.state.lastError).toBeUndefined()

      // Terminal error marks disconnected and preserves the error message.
      hooks.onError?.(new Error('pullConnectConfig failed: code=99991664'))
      expect(transport.state.connected).toBe(false)
      expect(transport.state.lastError).toBe('pullConnectConfig failed: code=99991664')

      // Recovery via onReady clears lastError and marks connected again.
      hooks.onReady?.()
      expect(transport.state.connected).toBe(true)
      expect(transport.state.lastError).toBeUndefined()

      expect(events).toEqual([
        { type: 'reconnecting' },
        { type: 'reconnected' },
        { type: 'error', error: 'pullConnectConfig failed: code=99991664' },
        { type: 'ready' },
      ])
      expect(onStatusChange).toHaveBeenCalled()

      // Stop ignores any subsequent late hooks from the torn-down WSClient.
      await transport.stop()
      const countBeforeLate = events.length
      hooks.onReconnecting?.()
      hooks.onReconnected?.()
      hooks.onError?.(new Error('stale boom'))
      expect(transport.state.connected).toBe(false)
      expect(events).toHaveLength(countBeforeLate)
    } finally {
      wsStartSpy.mockRestore()
      wsCloseSpy.mockRestore()
    }
  })

  it('does not overwrite an immediate onError fired during start() with connected=true', async () => {
    const transport = new LarkBotTransport(createBot(), {
      onMessage: vi.fn(),
    })
    const internalClient = (
      transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }
    ).client
    internalClient.request = vi.fn(async () => ({
      bot: { open_id: 'ou_bot_self', app_name: 'WsGuardBot' },
    }))

    const wsStartSpy = vi
      .spyOn(lark.WSClient.prototype, 'start')
      .mockImplementation(async function (this: lark.WSClient) {
        const hooks = this as unknown as { onError?: (err: Error) => void }
        hooks.onError?.(new Error('invalid app secret'))
      })
    const wsCloseSpy = vi.spyOn(lark.WSClient.prototype, 'close').mockImplementation(() => {})

    try {
      await transport.start()
      expect(transport.state.connected).toBe(false)
      expect(transport.state.lastError).toBe('invalid app secret')
    } finally {
      await transport.stop()
      wsStartSpy.mockRestore()
      wsCloseSpy.mockRestore()
    }
  })

  it('terminates zombie WSClient on late onReady or stale inbound events after stop()', async () => {
    const onMessage = vi.fn()
    const logs: string[] = []
    const transport = new LarkBotTransport(createBot(), {
      onMessage,
      logger: (level, message) => logs.push(`${level}:${message}`),
    })

    const internalClient = (
      transport as unknown as { client: { request: ReturnType<typeof vi.fn> } }
    ).client
    internalClient.request = vi.fn(async (req: { url: string }) => {
      if (req.url === '/open-apis/bot/v3/info/') {
        return { bot: { open_id: 'ou_bot_self', app_name: 'WsGuardBot' } }
      }
      return {}
    })

    let capturedWs: lark.WSClient | undefined
    let capturedDispatcher: lark.EventDispatcher | undefined
    const wsStartSpy = vi
      .spyOn(lark.WSClient.prototype, 'start')
      .mockImplementation(async function (
        this: lark.WSClient,
        params: { eventDispatcher: lark.EventDispatcher },
      ) {
        capturedWs = this
        capturedDispatcher = params.eventDispatcher
      })
    const wsCloseSpy = vi.spyOn(lark.WSClient.prototype, 'close').mockImplementation(() => {})

    try {
      await transport.start()
      expect(capturedWs).toBeDefined()
      expect(capturedDispatcher).toBeDefined()

      // Active quiet events return undefined (never serialized into SDK ACK payload).
      const activeQuietResult = await capturedDispatcher!.invoke(
        { schema: '2.0', header: { event_type: 'im.message.reaction.created_v1' }, event: {} },
        { needCheck: false },
      )
      expect(activeQuietResult).toBeUndefined()

      // Stop transport: closes once and disables autoReconnect.
      await transport.stop()
      expect(wsCloseSpy).toHaveBeenCalledTimes(1)

      // Simulate SDK `reConnect(true)` finishing late after `stop()` already ran.
      const hooks = capturedWs as unknown as { onReady?: () => void }
      hooks.onReady?.()
      expect(wsCloseSpy).toHaveBeenCalledTimes(2)
      expect(logs.some((line) => line.includes('Closed stale Lark WSClient (onReady)'))).toBe(true)

      // Simulate a stale inbound message arriving before socket teardown: must force-close and skip onMessage.
      const staleMsgResult = await capturedDispatcher!.invoke(
        {
          schema: '2.0',
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_user_1' }, sender_type: 'user' },
            message: {
              message_id: 'om_stale_1',
              chat_id: 'oc_group_1',
              chat_type: 'group',
              message_type: 'text',
              content: '{"text":"hello"}',
            },
          },
        },
        { needCheck: false },
      )
      expect(staleMsgResult).toBeUndefined()
      expect(onMessage).not.toHaveBeenCalled()
      expect(wsCloseSpy).toHaveBeenCalledTimes(3)

      // Stale quiet event also triggers self-healing force-close and returns undefined.
      const staleQuietResult = await capturedDispatcher!.invoke(
        { schema: '2.0', header: { event_type: 'im.message.updated_v1' }, event: {} },
        { needCheck: false },
      )
      expect(staleQuietResult).toBeUndefined()
      expect(wsCloseSpy).toHaveBeenCalledTimes(4)
    } finally {
      wsStartSpy.mockRestore()
      wsCloseSpy.mockRestore()
    }
  })
})
