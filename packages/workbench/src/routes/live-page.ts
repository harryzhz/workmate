import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isTopLevelDocumentNavigation, matchesAnyAllowedAuthority, sendHtml, sendPlainText } from '../http-navigation-guard.js'
import { servePreview } from './live-stream.js'
import type { LiveService } from '../live/service.js'

export const LIVE_PAGE = '/workmate-live'

// Isolated from /api/workmate and the Owner session. GET only serves a static shell.
// A handle opens one immutable answer. Page-local actions never write back.
export async function serveLivePage(req: IncomingMessage, res: ServerResponse,
  options: {
    origins: string[]
    service: LiveService
    read: (req: IncomingMessage, limit: number) => Promise<unknown>
  }) {
  const { origins, service } = options
  const deny = () => sendPlainText(res, 403, 'Forbidden')
  if (!matchesAnyAllowedAuthority(req.headers.host, origins)) return deny()
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (req.url === LIVE_PAGE + '?client') {
      const script = await readFile(new URL('./live-page.js', import.meta.url))
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'no-store',
        'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff' })
      return res.end(req.method === 'HEAD' ? undefined : script)
    }
    if (req.url !== LIVE_PAGE || !isTopLevelDocumentNavigation(req)) return deny()
    // srcdoc inherits script-src. Only nonce-bearing inline code may run in
    // the shell and sandbox. External frames remain forbidden.
    const nonce = randomBytes(18).toString('base64')
    return sendHtml(res, req.method, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
      <title>WorkMate 交互页</title></head>
      <body><main><p id="opening" role="status">正在打开交互页…</p></main>
      <script nonce="${nonce}" src="/workmate-live?client"></script>
      <script nonce="${nonce}">
        // A successful synchronous mount replaces the placeholder.
        const opening = document.getElementById('opening')
        if (opening) {
          if (location.hash.startsWith('#preview.') || location.hash.includes('~')) {
            history.replaceState(null, '', location.pathname)
          }
          opening.textContent = location.hash ? '交互页未能加载，请刷新重试。' : '交互页未能加载，请从原会话的本题回复重新打开。'
          // Reopening a card in the same sidebar can be a fragment-only navigation.
          window.addEventListener('hashchange', () => { if (location.hash) location.reload() })
        }
      </script></body></html>`, 200, {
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
    if (req.url !== LIVE_PAGE || Object.keys(request).length !== 2 ||
        typeof request.id !== 'string' || !/^[\w-]{32}$/.test(request.id)) return deny()
    return servePreview(res, service.previews, request.id)
  }
  const result = await service.sidebar(request)
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' })
  res.end(JSON.stringify(result))
}
