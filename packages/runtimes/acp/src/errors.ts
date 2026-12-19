import type { AcpJsonRpcError } from './types.js'

/** JSON-RPC 2.0 "method not found". */
export const JSON_RPC_METHOD_NOT_FOUND = -32601

/** JSON-RPC 2.0 "invalid params". */
export const JSON_RPC_INVALID_PARAMS = -32602

/** A JSON-RPC error response returned by the ACP agent, preserving its code. */
export class AcpRpcError extends Error {
  readonly method: string
  readonly code?: number
  readonly data?: unknown

  constructor(method: string, error: AcpJsonRpcError) {
    super(error.message || JSON.stringify(error))
    this.name = 'AcpRpcError'
    this.method = method
    if (error.code !== undefined) this.code = error.code
    if (error.data !== undefined) this.data = error.data
  }
}

export function isMethodNotFound(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === JSON_RPC_METHOD_NOT_FOUND
}

/** ACP "authentication required" error returned before `authenticate` succeeds. */
export const ACP_AUTH_REQUIRED = -32000

export function isAuthRequired(error: unknown): boolean {
  return (
    error instanceof AcpRpcError &&
    error.code === ACP_AUTH_REQUIRED &&
    (!error.message || /auth/i.test(error.message))
  )
}

/**
 * Raised when ACP `authenticate` fails or times out (for example, a headless
 * server opening an interactive browser OAuth flow with no user present).
 */
export class AcpAuthError extends Error {
  readonly methodId: string
  readonly timedOut: boolean

  constructor(
    message: string,
    options: { readonly methodId: string; readonly timedOut?: boolean; readonly cause?: unknown },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'AcpAuthError'
    this.methodId = options.methodId
    this.timedOut = options.timedOut === true
  }
}

export function isAcpAuthError(error: unknown): error is AcpAuthError {
  return error instanceof AcpAuthError
}

/** ACP "resource not found", e.g. resuming a session the agent never persisted. */
export const ACP_RESOURCE_NOT_FOUND = -32002

export function isResourceNotFound(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === ACP_RESOURCE_NOT_FOUND
}

/** ACP "quota exceeded" error returned when an account rate or usage limit is reached. */
export const ACP_QUOTA_EXCEEDED = -32003

export function isQuotaExceeded(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === ACP_QUOTA_EXCEEDED
}

/** ACP "unsupported protocol version" error returned by `initialize` on version mismatch. */
export const ACP_UNSUPPORTED_PROTOCOL_VERSION = -32022

export function isUnsupportedProtocolVersion(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === ACP_UNSUPPORTED_PROTOCOL_VERSION
}

/** ACP "request cancelled" error (e.g. `$/cancel_request` response or cancelled `session/prompt`). */
export const ACP_REQUEST_CANCELLED = -32800

export function isRequestCancelled(error: unknown): boolean {
  return error instanceof AcpRpcError && error.code === ACP_REQUEST_CANCELLED
}

/**
 * True when a `session/resume` JSON-RPC error explicitly instructs the client
 * to fall back to `session/load` (e.g. Antigravity ACP returning `-32603`
 * `"Failed to read session <id>; retry, or load it with session/load"`).
 */
export function isResumeLoadFallbackHint(error: unknown): boolean {
  return (
    error instanceof AcpRpcError &&
    error.method === 'session/resume' &&
    error.code !== ACP_AUTH_REQUIRED &&
    error.code !== ACP_RESOURCE_NOT_FOUND &&
    /\bsession\/load\b/i.test(error.message)
  )
}
