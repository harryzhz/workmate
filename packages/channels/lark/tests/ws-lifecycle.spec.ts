import { createRequire } from 'node:module'
import { createServer, type AddressInfo, type Socket } from 'node:net'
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

type RawWsConstructor = new (url: string) => {
  readyState: number
  terminate: () => void
  close: () => void
}

type RawWsServerConstructor = new (options: { host: string; port: number }) => {
  address: () => AddressInfo | string | null
  once: (event: string, listener: (...args: unknown[]) => void) => unknown
  off: (event: string, listener: (...args: unknown[]) => void) => unknown
  close: (cb?: () => void) => void
  clients: Set<{ terminate: () => void }>
}

function loadSdkWsModule(): {
  readonly WebSocket: RawWsConstructor
  readonly WebSocketServer: RawWsServerConstructor
} {
  const localRequire = createRequire(import.meta.url)
  const sdkEntry = localRequire.resolve('@larksuiteoapi/node-sdk')
  const sdkRequire = createRequire(sdkEntry)
  const mod = sdkRequire('ws') as RawWsConstructor & { WebSocketServer: RawWsServerConstructor }
  return { WebSocket: mod, WebSocketServer: mod.WebSocketServer }
}

interface BlackholeTcpServer {
  readonly wsUrl: string
  readonly waitForAccept: () => Promise<void>
  readonly close: () => Promise<void>
}

async function startBlackholeTcpServer(): Promise<BlackholeTcpServer> {
  const sockets = new Set<Socket>()
  let acceptedCount = 0
  const waiters: Array<() => void> = []

  const server = createServer((socket) => {
    sockets.add(socket)
    acceptedCount += 1
    while (waiters.length > 0) {
      waiters.shift()?.()
    }
    socket.on('close', () => {
      sockets.delete(socket)
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const { port } = server.address() as AddressInfo
  return {
    wsUrl: `ws://127.0.0.1:${port}/ws/blackhole`,
    waitForAccept: () => {
      if (acceptedCount > 0) return Promise.resolve()
      return new Promise<void>((resolve) => {
        waiters.push(resolve)
      })
    },
    close: async () => {
      for (const sock of sockets) {
        sock.destroy()
      }
      sockets.clear()
      await new Promise<void>((resolve) => {
        server.close(() => resolve())
      })
    },
  }
}

async function flushAsyncErrorWindow(ms = 60): Promise<void> {
  await new Promise<void>((resolve) => process.nextTick(resolve))
  await new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function createSilentLogger(): lark.Logger {
  return {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    trace: vi.fn(),
  }
}

describe('WSClient handshake timeout & forced teardown crash guard', () => {
  it('resolves false with zero uncaughtException when handshake times out against a blackhole TCP server', async () => {
    const server = await startBlackholeTcpServer()
    const uncaught: Error[] = []
    const onUncaught = (err: Error): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)

    const logger = createSilentLogger()
    const ws = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger,
      isActive: () => true,
      handshakeTimeoutMs: 60,
    })

    try {
      const internals = ws as unknown as {
        wsConfig: { updateWs: (patch: Record<string, unknown>) => void }
        connect: () => Promise<boolean>
      }
      internals.wsConfig.updateWs({ connectUrl: server.wsUrl })

      const connected = await internals.connect()
      expect(connected).toBe(false)
      expect(
        (logger.error as ReturnType<typeof vi.fn>).mock.calls.some((args) =>
          args.join(' ').includes('handshake timeout after 60ms'),
        ),
      ).toBe(true)

      await flushAsyncErrorWindow()
      expect(uncaught).toEqual([])
    } finally {
      forceCloseLarkWsClient(ws)
      await flushAsyncErrorWindow(20)
      process.off('uncaughtException', onUncaught)
      await server.close()
    }
  })

  it('aborts an in-flight blackhole handshake cleanly on forceCloseLarkWsClient with zero uncaughtException', async () => {
    const server = await startBlackholeTcpServer()
    const uncaught: Error[] = []
    const onUncaught = (err: Error): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)

    const ws = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger: createSilentLogger(),
      isActive: () => true,
      handshakeTimeoutMs: 10_000,
    })

    try {
      const internals = ws as unknown as {
        wsConfig: {
          updateWs: (patch: Record<string, unknown>) => void
          getWSInstance: () => unknown
        }
        connect: () => Promise<boolean>
      }
      internals.wsConfig.updateWs({ connectUrl: server.wsUrl })

      const connectPromise = internals.connect()
      await server.waitForAccept()
      forceCloseLarkWsClient(ws)

      const connected = await connectPromise
      expect(connected).toBe(false)
      expect(internals.wsConfig.getWSInstance()).toBeNull()

      await flushAsyncErrorWindow()
      expect(uncaught).toEqual([])
    } finally {
      forceCloseLarkWsClient(ws)
      await flushAsyncErrorWindow(20)
      process.off('uncaughtException', onUncaught)
      await server.close()
    }
  })

  it('tears down a mounted CONNECTING socket via ws.close({ force: true }), ws.close(), and forceCloseLarkWsClient with zero uncaughtException', async () => {
    const server = await startBlackholeTcpServer()
    const { WebSocket: RawWebSocket } = loadSdkWsModule()
    const uncaught: Error[] = []
    const onUncaught = (err: Error): void => {
      uncaught.push(err)
    }
    process.on('uncaughtException', onUncaught)

    try {
      // 1. Guarded WSClient closed via ws.close({ force: true })
      const guardedForceWs = createGuardedLarkWsClient({
        appId: 'cli_demo_ws',
        appSecret: 'sec_demo_guard',
        logger: createSilentLogger(),
        isActive: () => true,
      })
      const sockForce = new RawWebSocket(server.wsUrl)
      expect(sockForce.readyState).toBe(0)
      ;(
        guardedForceWs as unknown as {
          wsConfig: { setWSInstance: (sock: unknown) => void; getWSInstance: () => unknown }
        }
      ).wsConfig.setWSInstance(sockForce)
      guardedForceWs.close({ force: true })
      expect(
        (
          guardedForceWs as unknown as {
            wsConfig: { getWSInstance: () => unknown }
          }
        ).wsConfig.getWSInstance(),
      ).toBeNull()

      // 2. Guarded WSClient closed via graceful ws.close()
      const guardedGracefulWs = createGuardedLarkWsClient({
        appId: 'cli_demo_ws',
        appSecret: 'sec_demo_guard',
        logger: createSilentLogger(),
        isActive: () => true,
      })
      const sockGraceful = new RawWebSocket(server.wsUrl)
      expect(sockGraceful.readyState).toBe(0)
      ;(
        guardedGracefulWs as unknown as {
          wsConfig: { setWSInstance: (sock: unknown) => void; getWSInstance: () => unknown }
        }
      ).wsConfig.setWSInstance(sockGraceful)
      guardedGracefulWs.close()
      expect(
        (
          guardedGracefulWs as unknown as {
            wsConfig: { getWSInstance: () => unknown }
          }
        ).wsConfig.getWSInstance(),
      ).toBeNull()

      // 3. Raw SDK WSClient torn down via forceCloseLarkWsClient(ws)
      const rawWs = new lark.WSClient({
        appId: 'cli_demo_ws',
        appSecret: 'sec_demo_guard',
        loggerLevel: lark.LoggerLevel.fatal,
      })
      const sockRaw = new RawWebSocket(server.wsUrl)
      expect(sockRaw.readyState).toBe(0)
      ;(
        rawWs as unknown as {
          wsConfig: { setWSInstance: (sock: unknown) => void; getWSInstance: () => unknown }
        }
      ).wsConfig.setWSInstance(sockRaw)
      forceCloseLarkWsClient(rawWs)
      expect(
        (
          rawWs as unknown as {
            wsConfig: { getWSInstance: () => unknown }
          }
        ).wsConfig.getWSInstance(),
      ).toBeNull()

      await flushAsyncErrorWindow()
      expect(uncaught).toEqual([])
    } finally {
      await flushAsyncErrorWindow(20)
      process.off('uncaughtException', onUncaught)
      await server.close()
    }
  })

  it('connects cleanly to a real WebSocket server and refuses mounting sockets when epoch becomes inactive', async () => {
    const { WebSocketServer } = loadSdkWsModule()
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>((resolve, reject) => {
      const onError = (err: unknown): void => reject(err)
      wss.once('error', onError)
      wss.once('listening', () => {
        wss.off('error', onError)
        resolve()
      })
    })
    const addr = wss.address() as AddressInfo
    const wsUrl = `ws://127.0.0.1:${addr.port}`

    let active = true
    const ws = createGuardedLarkWsClient({
      appId: 'cli_demo_ws',
      appSecret: 'sec_demo_guard',
      logger: createSilentLogger(),
      isActive: () => active,
      handshakeTimeoutMs: 2_000,
    })

    try {
      const internals = ws as unknown as {
        wsConfig: {
          updateWs: (patch: Record<string, unknown>) => void
          getWSInstance: () => { readyState?: number } | null
        }
        connect: () => Promise<boolean>
      }
      internals.wsConfig.updateWs({ connectUrl: wsUrl, serviceId: '1', pingInterval: 60_000 })

      const ok = await internals.connect()
      expect(ok).toBe(true)
      expect(internals.wsConfig.getWSInstance()?.readyState).toBe(1)

      forceCloseLarkWsClient(ws)
      expect(internals.wsConfig.getWSInstance()).toBeNull()

      active = false
      const staleOk = await internals.connect()
      expect(staleOk).toBe(false)
      expect(internals.wsConfig.getWSInstance()).toBeNull()
    } finally {
      forceCloseLarkWsClient(ws)
      for (const client of wss.clients) {
        client.terminate()
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  })
})
