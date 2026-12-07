import type { IncomingMessage, ServerResponse } from 'node:http'

export interface SendHtmlOptions {
  readonly referrerPolicy?: 'no-referrer' | 'same-origin'
  readonly contentSecurityPolicy?: string
}

/** Encodes a binary buffer using unpadded URL-safe Base64 (RFC 4648 §5). */
export function encodeBase64Url(buf: Buffer): string {
  return buf.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/u, '')
}

/** Normalizes a single HTTP header value, ignoring multi-value arrays. */
export function singleHeader(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' ? value.trim() : undefined
}

/** Checks whether an HTTP `Host` header matches a single trusted origin's authority (`host[:port]`). */
export function matchesOriginAuthority(hostHeader: string | undefined, origin: string): boolean {
  if (!hostHeader || !origin) return false
  try {
    const target = new URL(origin)
    const reqUrl = new URL(`${target.protocol}//${hostHeader}`)
    return reqUrl.host === target.host
  } catch {
    return false
  }
}

/** Checks whether an HTTP `Host` header matches any non-empty trusted origin authority. */
export function matchesAnyAllowedAuthority(
  hostHeader: string | undefined,
  origins: readonly string[],
): boolean {
  if (!hostHeader) return false
  for (const origin of origins) {
    if (origin && matchesOriginAuthority(hostHeader, origin)) return true
  }
  return false
}

/**
 * Guards GET handoff/login endpoints so cross-origin `fetch()`/XHR/iframe probes
 * cannot consume single-use tickets; only top-level browser navigations pass.
 */
export function isTopLevelDocumentNavigation(req: IncomingMessage): boolean {
  if (singleHeader(req.headers.origin)) return false
  const fetchMode = singleHeader(req.headers['sec-fetch-mode'])?.toLowerCase()
  if (fetchMode && fetchMode !== 'navigate') return false
  const fetchDest = singleHeader(req.headers['sec-fetch-dest'])?.toLowerCase()
  if (fetchDest && fetchDest !== 'document') return false
  return true
}

/** Sends a hardened `text/plain` response with `no-store`, `no-referrer`, and `nosniff`. */
export function sendPlainText(
  res: ServerResponse,
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  })
  res.end(message)
}

/** Sends a hardened `text/html` document response (omitting body on `HEAD`). */
export function sendHtml(
  res: ServerResponse,
  method: string,
  html: string,
  status = 200,
  options: SendHtmlOptions = {},
): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'referrer-policy': options.referrerPolicy ?? 'no-referrer',
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    ...(options.contentSecurityPolicy
      ? { 'content-security-policy': options.contentSecurityPolicy }
      : {}),
  })
  res.end(method === 'HEAD' ? undefined : html)
}
