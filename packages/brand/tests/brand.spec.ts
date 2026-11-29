import { describe, expect, it, vi } from 'vitest'
import {
  rewriteIndexHtmlForWorkmate,
  WORKMATE_BRAND_NAME,
  WORKSPACE_VIEW_STORAGE_KEY,
} from '../src/index.js'
import {
  applyConversationHeroCopy,
  applyWorkmateBrandClient,
  normalizeDocumentTitle,
  WORKMATE_HERO_BADGE,
  WORKMATE_HERO_BADGE_EN,
  WORKMATE_HERO_HEADLINE_EN,
  WORKMATE_HERO_HEADLINE_ZH,
  WorkmateHeroFrame,
} from '../src/client.js'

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
    expect(out).toContain(WORKSPACE_VIEW_STORAGE_KEY)
    expect(out).toContain("groupBy:'workspace-tree'")
  })

  it('normalizes document titles containing host brand names', () => {
    expect(normalizeDocumentTitle('DeepSeek Harness')).toBe('WorkMate')
    expect(normalizeDocumentTitle('排障会话 — DeepSeek Harness')).toBe('排障会话 — WorkMate')
    expect(normalizeDocumentTitle('排障会话 — DSH')).toBe('排障会话 — WorkMate')
    expect(normalizeDocumentTitle('')).toBe('WorkMate')
  })

  it('registers WorkMate brand slots (mark, name, hero frame, hero brand mark) and renders HOC children', () => {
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
    expect(registered).toEqual([
      'conversation.hero.frame',
      'conversation.hero.brand.mark',
      'sidebar.brand.mark',
      'sidebar.brand.name',
    ])

    // Regression guard: conversation.hero.frame is an HOC and must render children to avoid blank new-chat page.
    const el = WorkmateHeroFrame({ hero: true, children: 'composer-body' }) as {
      props: { style: { display: string }; children: unknown[] }
    }
    expect(el.props.style.display).toBe('contents')
    expect(el.props.children).toContain('composer-body')
  })

  it('overrides conversation hero headline and preview badge in locale dictionaries', () => {
    const zhDict: Record<string, string> = { 'hero.headline': '探索未至之境', 'hero.preview': 'v0.1' }
    const enDict: Record<string, string> = { 'hero.headline': 'Into the Unknown', 'hero.preview': 'v0.1' }
    const publish = vi.fn()
    const locale = {
      dicts: new Map([['conversation', new Map([['zh', zhDict], ['en', enDict]])]]),
      getSnapshot: () => ({ active: 'zh' }),
      publish,
    }
    expect(applyConversationHeroCopy(locale)).toBe(true)
    expect(zhDict['hero.headline']).toBe('与工作搭子并肩协作')
    expect(zhDict['hero.headline']).toBe(WORKMATE_HERO_HEADLINE_ZH)
    expect(zhDict['hero.preview']).toBe('预览版')
    expect(zhDict['hero.preview']).toBe(WORKMATE_HERO_BADGE)
    expect(enDict['hero.headline']).toBe(WORKMATE_HERO_HEADLINE_EN)
    expect(enDict['hero.preview']).toBe(WORKMATE_HERO_BADGE_EN)
    expect(publish).toHaveBeenCalledWith('zh', false)
  })
})
