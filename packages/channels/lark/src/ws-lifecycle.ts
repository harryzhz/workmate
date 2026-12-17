import { createRequire } from 'node:module'
import * as lark from '@larksuiteoapi/node-sdk'

/**
 * Cap WebSocket handshake duration so stuck DNS / proxy / NAT paths cannot
 * leave `WSClient.connect()` hanging indefinitely without settling.
 */
export const DEFAULT_LARK_WS_HANDSHAKE_TIMEOUT_MS = 15_000

/**
 * Enable `@larksuiteoapi/node-sdk`'s built-in pong liveness watchdog so
 * half-open / blackhole WebSocket connections (where client pings succeed at
 * the TCP layer but the remote gateway stops returning pongs or events) are
 * forcefully terminated and reconnected automatically.
 */
export const DEFAULT_LARK_WS_PING_TIMEOUT_SEC = 15

type WsTeardownMode = 'terminate' | 'close'

interface WsSocketLike {
  removeAllListeners?: () => void
  on?: (event: string, listener: (...args: unknown[]) => void) => unknown
  off?: (event: string, listener: (...args: unknown[]) => void) => unknown
  removeListener?: (event: string, listener: (...args: unknown[]) => void) => unknown
  terminate?: () => void
  close?: () => void
}

type WsSocketConstructor = new (
  address: string,
  options?: { readonly agent?: unknown },
) => WsSocketLike

interface WsClientConfigLike {
  updateWs?: (patch: { autoReconnect?: boolean }) => void
  getWS?: (key?: string) => unknown
  getWSInstance?: () => WsSocketLike | null | undefined
  setWSInstance?: (ws: WsSocketLike | null) => void
}

interface WsClientLoggerLike {
  error?: (...args: unknown[]) => void
  warn?: (...args: unknown[]) => void
  debug?: (...args: unknown[]) => void
}

interface WsClientWithInternals {
  wsConfig?: WsClientConfigLike
  agent?: unknown
  logger?: WsClientLoggerLike
  handshakeTimeoutMs?: number
  pingLoop?: () => void
  connect?: () => Promise<boolean>
  close?: (params?: { force?: boolean }) => void
}

interface PendingHandshakeHandle {
  readonly abort: (mode: WsTeardownMode) => void
}

const NOOP_ERROR_LISTENER = (): void => {}
const pendingHandshakes = new WeakMap<lark.WSClient, PendingHandshakeHandle>()
let cachedSdkWsCtor: WsSocketConstructor | null | undefined

function resolveSdkWebSocketConstructor(logger?: lark.Logger): WsSocketConstructor | null {
  if (cachedSdkWsCtor !== undefined) return cachedSdkWsCtor
  try {
    const localRequire = createRequire(import.meta.url)
    const sdkEntry = localRequire.resolve('@larksuiteoapi/node-sdk')
    const sdkRequire = createRequire(sdkEntry)
    const wsModule = sdkRequire('ws') as { default?: unknown } | WsSocketConstructor
    const ctor =
      typeof wsModule === 'function'
        ? wsModule
        : typeof wsModule?.default === 'function'
          ? (wsModule.default as WsSocketConstructor)
          : null
    cachedSdkWsCtor = ctor
    if (!ctor) {
      logger?.warn?.('[ws]', 'unable to resolve WebSocket constructor from @larksuiteoapi/node-sdk')
    }
  } catch (err) {
    cachedSdkWsCtor = null
    logger?.warn?.(
      '[ws]',
      `failed to resolve SDK WebSocket constructor, falling back to default connect(): ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
  return cachedSdkWsCtor
}

/**
 * Safely tears down a `ws` socket without letting `abortHandshake()`'s async
 * `process.nextTick('error')` escape as an `uncaughtException` when `readyState`
 * is still `CONNECTING`.
 */
function safeTerminateWsSocket(
  sock: WsSocketLike | null | undefined,
  mode: WsTeardownMode = 'terminate',
): void {
  if (!sock) return
  try {
    sock.removeAllListeners?.()
  } catch {
    // Non-fatal cleanup guard when tearing down a closing socket.
  }
  try {
    // Re-attach a silent error listener before terminate()/close() so `ws`
    // async handshake-abort errors are absorbed instead of crashing the host.
    sock.on?.('error', NOOP_ERROR_LISTENER)
  } catch {
    // Minimal test stubs may omit EventEmitter.on.
  }
  try {
    if (mode === 'terminate' && typeof sock.terminate === 'function') {
      sock.terminate()
    } else if (typeof sock.close === 'function') {
      sock.close()
    } else {
      sock.terminate?.()
    }
  } catch {
    // Socket teardown is best-effort during timeout or forced shutdown.
  }
}

function abortClientSockets(ws: lark.WSClient, mode: WsTeardownMode): void {
  const pending = pendingHandshakes.get(ws)
  if (pending) {
    pendingHandshakes.delete(ws)
    pending.abort(mode)
  }
  try {
    const internals = ws as unknown as WsClientWithInternals
    const activeSocket = internals.wsConfig?.getWSInstance?.()
    if (activeSocket) {
      internals.wsConfig?.setWSInstance?.(null)
      safeTerminateWsSocket(activeSocket, mode)
    }
  } catch {
    // Non-critical SDK internal guard during socket teardown.
  }
}

function detachPreOpenCloseListener(sock: WsSocketLike, listener: () => void): void {
  if (typeof sock.off === 'function') {
    sock.off('close', listener)
    return
  }
  sock.removeListener?.('close', listener)
}

function awaitSocketHandshake(
  ws: lark.WSClient,
  internals: WsClientWithInternals,
  wsInstance: WsSocketLike,
  isActive: () => boolean,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const settleOnce = (ok: boolean): void => {
      if (settled) return
      settled = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      if (pendingHandshakes.get(ws) === handle) {
        pendingHandshakes.delete(ws)
      }
      resolve(ok)
    }

    const handle: PendingHandshakeHandle = {
      abort: (mode) => {
        safeTerminateWsSocket(wsInstance, mode)
        settleOnce(false)
      },
    }
    const onPreOpenClose = (): void => {
      settleOnce(false)
    }

    pendingHandshakes.set(ws, handle)

    const timeoutMs = internals.handshakeTimeoutMs
    if (timeoutMs && timeoutMs > 0) {
      timer = setTimeout(() => {
        internals.logger?.error?.('[ws]', `handshake timeout after ${timeoutMs}ms`)
        safeTerminateWsSocket(wsInstance, 'terminate')
        settleOnce(false)
      }, timeoutMs)
      timer.unref?.()
    }

    wsInstance.on?.('open', () => {
      detachPreOpenCloseListener(wsInstance, onPreOpenClose)
      if (!isActive()) {
        safeTerminateWsSocket(wsInstance, 'terminate')
        settleOnce(false)
        return
      }
      internals.logger?.debug?.('[ws]', 'ws connect success')
      internals.wsConfig?.setWSInstance?.(wsInstance)
      internals.pingLoop?.()
      settleOnce(true)
    })

    wsInstance.on?.('error', () => {
      if (!settled) {
        internals.logger?.error?.('[ws]', 'ws connect failed')
      }
      settleOnce(false)
    })

    wsInstance.on?.('close', onPreOpenClose)
  })
}

function createGuardedConnect(
  ws: lark.WSClient,
  options: CreateGuardedLarkWsClientOptions,
  WebSocketCtor: WsSocketConstructor,
): () => Promise<boolean> {
  return () => {
    if (!options.isActive()) {
      return Promise.resolve(false)
    }
    const internals = ws as unknown as WsClientWithInternals
    const connectUrl = internals.wsConfig?.getWS?.('connectUrl')
    if (typeof connectUrl !== 'string' || !connectUrl) {
      internals.logger?.error?.('[ws]', 'new WebSocket error')
      return Promise.resolve(false)
    }

    let wsInstance: WsSocketLike
    try {
      wsInstance = new WebSocketCtor(connectUrl, { agent: internals.agent })
    } catch {
      internals.logger?.error?.('[ws]', 'new WebSocket error')
      return Promise.resolve(false)
    }

    const prevPending = pendingHandshakes.get(ws)
    if (prevPending) {
      pendingHandshakes.delete(ws)
      prevPending.abort('terminate')
    }

    return awaitSocketHandshake(ws, internals, wsInstance, options.isActive)
  }
}

function installGuardedSocketLifecycle(
  ws: lark.WSClient,
  options: CreateGuardedLarkWsClientOptions,
): void {
  const internals = ws as unknown as WsClientWithInternals
  const WebSocketCtor = resolveSdkWebSocketConstructor(options.logger)
  if (WebSocketCtor) {
    internals.connect = createGuardedConnect(ws, options, WebSocketCtor)
  }
  internals.close = (params = {}) => {
    const mode: WsTeardownMode = params.force ? 'terminate' : 'close'
    abortClientSockets(ws, mode)
    lark.WSClient.prototype.close.call(ws, params)
  }
}

/**
 * Force-closes a Feishu SDK `WSClient` and disables `autoReconnect` so an
 * in-flight `reConnect(true)` call cannot resurrect a zombie socket after `stop()`.
 *
 * `@larksuiteoapi/node-sdk` does not await `reConnect(true)` in `WSClient.start()`
 * and does not check `reconnectGeneration` after the initial `tryConnect()` resolves.
 * Disabling `autoReconnect` before `close({ force: true })` stops the failure branch
 * from scheduling a new reconnect loop, while lifecycle callbacks handle the success branch.
 */
export function forceCloseLarkWsClient(ws: lark.WSClient): void {
  try {
    const internals = ws as unknown as WsClientWithInternals
    internals.wsConfig?.updateWs?.({ autoReconnect: false })
  } catch {
    // Non-critical SDK internal guard; proceed to socket teardown and ws.close().
  }
  abortClientSockets(ws, 'terminate')
  try {
    ws.close({ force: true })
  } catch {
    // SDK close is best-effort during shutdown or stale-epoch teardown.
  }
}

export type StaleWsLifecyclePhase = 'onReady' | 'onReconnecting' | 'onReconnected' | 'onError'

export interface CreateGuardedLarkWsClientOptions {
  readonly appId: string
  readonly appSecret: string
  readonly logger: lark.Logger
  readonly isActive: () => boolean
  readonly onStaleClose?: (phase: StaleWsLifecyclePhase) => void
  readonly onReady?: () => void
  readonly onReconnecting?: () => void
  readonly onReconnected?: () => void
  readonly onError?: (err: Error) => void
  readonly handshakeTimeoutMs?: number
  /**
   * Seconds to wait for a pong or any inbound frame after sending a ping before
   * terminating the socket to trigger reconnect. Defaults to
   * {@link DEFAULT_LARK_WS_PING_TIMEOUT_SEC}; pass `0` to disable explicitly.
   */
  readonly pingTimeoutSec?: number
}

function resolvePingTimeoutSec(pingTimeoutSec: number | undefined): number | undefined {
  if (pingTimeoutSec === undefined) return DEFAULT_LARK_WS_PING_TIMEOUT_SEC
  if (!Number.isFinite(pingTimeoutSec) || pingTimeoutSec <= 0) return undefined
  return pingTimeoutSec
}

/**
 * Creates a Feishu `WSClient` with pong liveness watchdog and stale-epoch
 * lifecycle guards that immediately terminate late-completing handshakes or
 * reconnects after `stop()` has already run.
 */
export function createGuardedLarkWsClient(
  options: CreateGuardedLarkWsClientOptions,
): lark.WSClient {
  let ws: lark.WSClient | undefined
  const guardPhase = (phase: StaleWsLifecyclePhase, onActive?: () => void): void => {
    if (!options.isActive()) {
      if (ws) forceCloseLarkWsClient(ws)
      options.onStaleClose?.(phase)
      return
    }
    onActive?.()
  }

  const pingTimeout = resolvePingTimeoutSec(options.pingTimeoutSec)
  ws = new lark.WSClient({
    appId: options.appId,
    appSecret: options.appSecret,
    loggerLevel: lark.LoggerLevel.warn,
    logger: options.logger,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? DEFAULT_LARK_WS_HANDSHAKE_TIMEOUT_MS,
    ...(pingTimeout !== undefined ? { wsConfig: { pingTimeout } } : {}),
    onReady: () => guardPhase('onReady', options.onReady),
    onReconnecting: () => guardPhase('onReconnecting', options.onReconnecting),
    onReconnected: () => guardPhase('onReconnected', options.onReconnected),
    onError: (err) => guardPhase('onError', () => options.onError?.(err)),
  })
  installGuardedSocketLifecycle(ws, options)
  return ws
}
