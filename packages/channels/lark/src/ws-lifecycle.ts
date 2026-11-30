import * as lark from '@larksuiteoapi/node-sdk'

/**
 * Cap WebSocket handshake duration so stuck DNS / proxy / NAT paths cannot
 * leave `WSClient.connect()` hanging indefinitely without settling.
 */
export const DEFAULT_LARK_WS_HANDSHAKE_TIMEOUT_MS = 15_000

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

export type StaleWsLifecyclePhase = 'onReady' | 'onReconnecting' | 'onReconnected'

export interface CreateGuardedLarkWsClientOptions {
  readonly appId: string
  readonly appSecret: string
  readonly logger: lark.Logger
  readonly isActive: () => boolean
  readonly onStaleClose?: (phase: StaleWsLifecyclePhase) => void
  readonly handshakeTimeoutMs?: number
}

/**
 * Creates a Feishu `WSClient` with stale-epoch lifecycle guards that immediately
 * terminate late-completing handshakes or reconnects after `stop()` has already run.
 */
export function createGuardedLarkWsClient(
  options: CreateGuardedLarkWsClientOptions,
): lark.WSClient {
  let ws: lark.WSClient | undefined
  const closeIfStale = (phase: StaleWsLifecyclePhase): void => {
    if (options.isActive()) return
    if (ws) forceCloseLarkWsClient(ws)
    options.onStaleClose?.(phase)
  }

  ws = new lark.WSClient({
    appId: options.appId,
    appSecret: options.appSecret,
    loggerLevel: lark.LoggerLevel.warn,
    logger: options.logger,
    handshakeTimeoutMs: options.handshakeTimeoutMs ?? DEFAULT_LARK_WS_HANDSHAKE_TIMEOUT_MS,
    onReady: () => closeIfStale('onReady'),
    onReconnecting: () => closeIfStale('onReconnecting'),
    onReconnected: () => closeIfStale('onReconnected'),
  })
  return ws
}
