import { describe, expect, it, vi } from 'vitest'
import {
  rewriteIndexHtmlForWorkmate,
  WORKMATE_BOOT_FAILED_TITLE,
  WORKMATE_BOOT_LOADING_HINT,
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
  WORKMATE_POWERED_BY_BADGE,
  WORKMATE_POWERED_BY_TOOLTIP,
  WorkmateBrandName,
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
    expect(out).toContain('data-workmate-boot="1"')
    expect(out).toContain(WORKMATE_BOOT_LOADING_HINT)
    expect(out).toContain(WORKMATE_BOOT_FAILED_TITLE)

    // Idempotent: rewriting twice does not duplicate style/script blocks
    const second = rewriteIndexHtmlForWorkmate(out)
    expect(second.match(/data-workmate-boot="1"/g)?.length).toBe(2)
  })

  it('replaces DSH boot splash HARNESS / Loading plugins DOM with WorkMate brand via injected script', () => {
    const html = rewriteIndexHtmlForWorkmate('<!doctype html><html><head><title>DSH</title></head><body><div id="root"></div></body></html>')
    const match = html.match(/<script data-workmate-boot="1">([\s\S]*?)<\/script>/)
    expect(match?.[1]).toBeTruthy()

    const attrs = new Map<string, string>()
    const wmAttrs = new Map<string, string>()
    const wordmark = {
      textContent: 'HARNESS',
      innerHTML: 'HARNESS',
      getAttribute: (k: string) => wmAttrs.get(k) ?? null,
      setAttribute: (k: string, v: string) => {
        wmAttrs.set(k, v)
      },
      hasAttribute: (k: string) => wmAttrs.has(k),
    }
    const spinner = {
      textContent: '',
      hasAttribute: (k: string) => k === 'data-dsh-boot-spinner',
    }
    const hint = {
      textContent: 'Loading plugins…',
      hasAttribute: () => false,
    }
    const card = {
      children: [wordmark, spinner, hint],
    }
    let bootNode: unknown = {
      firstElementChild: card,
      setAttribute: (k: string, v: string) => {
        attrs.set(k, v)
      },
    }

    let observerCb: (() => void) | undefined
    const disconnect = vi.fn()
    class FakeMutationObserver {
      constructor(cb: () => void) {
        observerCb = cb
      }
      observe() {}
      disconnect() {
        disconnect()
      }
    }

    const fakeDocument = {
      documentElement: {},
      querySelector: (selector: string) => (selector === '[data-dsh-boot]' ? bootNode : null),
    }

    const run = new Function('document', 'MutationObserver', match![1]!)
    run(fakeDocument, FakeMutationObserver)

    expect(attrs.get('data-workmate-branded')).toBe('1')
    expect(wmAttrs.get('data-workmate-boot-brand')).toBe('1')
    expect(wordmark.innerHTML).toContain('<svg')
    expect(wordmark.innerHTML).toContain('WorkMate')
    expect(hint.textContent).toBe(WORKMATE_BOOT_LOADING_HINT)
    expect(disconnect).not.toHaveBeenCalled()

    // Once DSH disposes `[data-dsh-boot]`, the observer disconnects automatically.
    bootNode = null
    observerCb?.()
    expect(disconnect).toHaveBeenCalledTimes(1)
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

  it('renders understated DSH attribution badge next to the sidebar product name', () => {
    const el = WorkmateBrandName() as {
      props: {
        'data-workmate-brand-lockup': string
        children: [
          { props: { 'data-workmate-brand-name': string; children: string } },
          { props: { 'data-workmate-dsh-badge': string; title: string; children: string } },
        ]
      }
    }
    expect(el.props['data-workmate-brand-lockup']).toBe('true')
    const [titleNode, badgeNode] = el.props.children
    expect(titleNode.props['data-workmate-brand-name']).toBe('true')
    expect(titleNode.props.children).toBe('WorkMate')
    expect(badgeNode.props['data-workmate-dsh-badge']).toBe('true')
    expect(badgeNode.props.title).toBe(WORKMATE_POWERED_BY_TOOLTIP)
    expect(badgeNode.props.children).toBe(WORKMATE_POWERED_BY_BADGE)
    expect(badgeNode.props.children).toBe('base DSH')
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
    expect(zhDict['hero.preview']).toBe('base DSH')
    expect(zhDict['hero.preview']).toBe(WORKMATE_HERO_BADGE)
    expect(enDict['hero.headline']).toBe(WORKMATE_HERO_HEADLINE_EN)
    expect(enDict['hero.preview']).toBe(WORKMATE_HERO_BADGE_EN)
    expect(enDict['hero.preview']).toBe(WORKMATE_POWERED_BY_BADGE)
    expect(publish).toHaveBeenCalledWith('zh', false)
  })
})
