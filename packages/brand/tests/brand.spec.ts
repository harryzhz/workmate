import { describe, expect, it, vi } from 'vitest'
import { rewriteIndexHtmlForWorkmate, WORKMATE_BRAND_NAME } from '../src/index.js'
import { applyWorkmateBrandClient, normalizeDocumentTitle } from '../src/client.js'

describe('@workmate/brand', () => {
  it('rewrites host index.html title, mobile app title, and favicons to WorkMate', () => {
    const raw = `<!doctype html>
<html>
  <head>
    <meta name="apple-mobile-web-app-title" content="DSH" />
    <link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />
    <link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />
    <title>DeepSeek Harness</title>
  </head>
  <body><div id="root"></div></body>
</html>`
    const out = rewriteIndexHtmlForWorkmate(raw)
    expect(out).toContain(`<title>${WORKMATE_BRAND_NAME}</title>`)
    expect(out).toContain(`content="${WORKMATE_BRAND_NAME}"`)
    expect(out).not.toContain('DeepSeek Harness')
    expect(out).not.toContain('favicon-dark.svg')
    expect(out.match(/rel="icon"/g)?.length).toBe(1)
    expect(out).toContain('data:image/svg+xml,')
  })

  it('normalizes document titles containing host brand names', () => {
    expect(normalizeDocumentTitle('DeepSeek Harness')).toBe('WorkMate')
    expect(normalizeDocumentTitle('排障会话 — DeepSeek Harness')).toBe('排障会话 — WorkMate')
    expect(normalizeDocumentTitle('排障会话 — DSH')).toBe('排障会话 — WorkMate')
    expect(normalizeDocumentTitle('')).toBe('WorkMate')
  })

  it('registers WorkMate brand slots (mark, name, hero)', () => {
    const registered: string[] = []
    const ctx = {
      slots: {
        inject: (_slot: string, fn: () => unknown) => fn(),
        register: (def: Record<string, unknown>) => {
          registered.push(String(def.name))
          return () => {}
        },
      },
      effect: vi.fn(),
    }
    applyWorkmateBrandClient(ctx)
    expect(registered).toContain('sidebar.brand.mark')
    expect(registered).toContain('sidebar.brand.name')
    expect(registered).toContain('conversation.hero.frame')
  })
})
