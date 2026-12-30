import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isTopLevelDocumentNavigation, matchesAnyAllowedAuthority, sendHtml, sendPlainText } from '../http-navigation-guard.js'
import { APPS_BOOTSTRAP } from './apps-shell.js'
import { servePreview } from './apps-stream.js'
import type { AppsService } from '../apps/service.js'

export const APPS_ROUTE = '/workmate-apps'

// Isolated from /api/workmate and the Owner session. GET only serves a static shell.
// A handle opens one immutable answer. Page-local actions never write back.
export async function serveApps(req: IncomingMessage, res: ServerResponse,
  options: {
    origins: string[]
    service: AppsService
    read: (req: IncomingMessage, limit: number) => Promise<unknown>
  }) {
  const { origins, service } = options
  const deny = () => sendPlainText(res, 403, 'Forbidden')
  if (!matchesAnyAllowedAuthority(req.headers.host, origins)) return deny()
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (req.url === APPS_ROUTE + '?client') {
      const script = await readFile(new URL('./apps.js', import.meta.url))
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store',
        'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' })
      return res.end(req.method === 'HEAD' ? undefined : script)
    }
    if (req.url !== APPS_ROUTE || !isTopLevelDocumentNavigation(req)) return deny()
    // srcdoc inherits script-src. Only nonce-bearing inline code may run in
    // the shell and sandbox. External frames remain forbidden.
    const nonce = randomBytes(18).toString('base64')
    return sendHtml(res, req.method, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
      <title>WorkMate Apps</title></head>
      <body><main><p id="opening" role="status">正在打开 Apps…</p></main>
      <script nonce="${nonce}">${APPS_BOOTSTRAP}</script></body></html>`, 200, {
      contentSecurityPolicy: `default-src 'none'; script-src 'self' 'nonce-${nonce}'; frame-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    })
  }
  if (req.method !== 'POST' || req.headers['content-type'] !== 'application/json' ||
      !origins.some(origin => origin && req.headers.origin === new URL(origin).origin &&
        new URL(origin).host === req.headers.host)) return deny()
  let body: unknown
  try {
    body = await options.read(req, 2048)
  } catch {
    return sendPlainText(res, 400, 'Invalid request')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return deny()
  const request = body as Record<string, unknown>
  if (request.op === 'stream') {
    if (req.url !== APPS_ROUTE || Object.keys(request).length !== 2 ||
        typeof request.id !== 'string' || !/^[\w-]{32}$/.test(request.id)) return deny()
    return servePreview(res, service.previews, request.id)
  }
  const result = await service.sidebar(request)
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(result))
}
