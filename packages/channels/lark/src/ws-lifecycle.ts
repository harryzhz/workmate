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

interface WsClientConfigLike {
  updateWs?: (patch: { autoReconnect?: boolean }) => void
}

interface WsClientWithInternals {
  wsConfig?: WsClientConfigLike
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
    // Non-critical SDK internal guard; proceed to `ws.close({ force: true })`.
  }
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
  return ws
}
