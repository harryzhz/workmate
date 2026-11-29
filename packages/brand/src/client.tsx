import { useId, type ComponentType, type ReactNode } from 'react'

export const WORKMATE_PRODUCT_TITLE = 'WorkMate'
export const WORKMATE_POWERED_BY_BADGE = 'base DSH'
export const WORKMATE_POWERED_BY_TOOLTIP = 'Powered by DeepSeek Harness (DSH)'
export const WORKMATE_HERO_HEADLINE_ZH = '与工作搭子并肩协作'
export const WORKMATE_HERO_HEADLINE_EN = 'Work Alongside Your WorkMate'
export const WORKMATE_HERO_BADGE = WORKMATE_POWERED_BY_BADGE
export const WORKMATE_HERO_BADGE_EN = WORKMATE_POWERED_BY_BADGE

const WORKMATE_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="wm-shell" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#1E293B"/><stop offset="100%" stop-color="#0F172A"/></linearGradient><linearGradient id="wm-partner" x1="31" y1="20" x2="50" y2="48" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FB923C"/><stop offset="100%" stop-color="#EA580C"/></linearGradient></defs><rect x="4" y="4" width="56" height="56" rx="16" fill="url(#wm-shell)"/><rect x="4.75" y="4.75" width="54.5" height="54.5" rx="15.25" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="1.5"/><path d="M16.5 23.5L23.5 43.5L32 29.5" stroke="#F8FAFC" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M32 29.5L40.5 43.5L47.5 23.5" stroke="url(#wm-partner)" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M32 13.2L33.6 17.4L37.8 19L33.6 20.6L32 24.8L30.4 20.6L26.2 19L30.4 17.4L32 13.2Z" fill="#FDE68A"/></svg>`

export function WorkmateBrandMark({
  size = 24,
  className,
}: {
  readonly size?: number
  readonly className?: string
}) {
  const uid = useId()
  const shellId = `wm-mark-shell-${uid}`
  const partnerId = `wm-mark-partner-${uid}`
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      className={className}
      style={{ display: 'block', flexShrink: 0 }}
    >
      <defs>
        <linearGradient id={shellId} x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E293B" />
          <stop offset="100%" stopColor="#0F172A" />
        </linearGradient>
        <linearGradient id={partnerId} x1="31" y1="20" x2="50" y2="48" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FB923C" />
          <stop offset="100%" stopColor="#EA580C" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="56" height="56" rx="16" fill={`url(#${shellId})`} />
      <rect
        x="4.75"
        y="4.75"
        width="54.5"
        height="54.5"
        rx="15.25"
        stroke="#FFFFFF"
        strokeOpacity="0.12"
        strokeWidth="1.5"
      />
      <path
        d="M16.5 23.5L23.5 43.5L32 29.5"
        stroke="#F8FAFC"
        strokeWidth="5.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M32 29.5L40.5 43.5L47.5 23.5"
        stroke={`url(#${partnerId})`}
        strokeWidth="5.2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M32 13.2L33.6 17.4L37.8 19L33.6 20.6L32 24.8L30.4 20.6L26.2 19L30.4 17.4L32 13.2Z"
        fill="#FDE68A"
      />
    </svg>
  )
}

export function WorkmateBrandName() {
  return (
    <span
      data-workmate-brand-lockup="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        minWidth: 0,
        fontSize: 15,
        fontWeight: 700,
        letterSpacing: '-0.02em',
        color: 'var(--dsw-alias-label-primary, inherit)',
        lineHeight: 1,
        userSelect: 'none',
        whiteSpace: 'nowrap',
      }}
    >
      <span data-workmate-brand-name="true">{WORKMATE_PRODUCT_TITLE}</span>
      <span
        data-workmate-dsh-badge="true"
        title={WORKMATE_POWERED_BY_TOOLTIP}
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          padding: '2px 6px',
          borderRadius: 999,
          border: '0.5px solid var(--dsw-alias-border-l2)',
          background: 'color-mix(in srgb, var(--dsw-alias-label-primary) 4%, transparent)',
          color: 'var(--dsw-alias-label-tertiary)',
          fontFamily: 'var(--ds-font-family-code, ui-monospace, SFMono-Regular, Menlo, monospace)',
          fontSize: 10,
          fontWeight: 500,
          lineHeight: 1.2,
          letterSpacing: '0.02em',
          flexShrink: 0,
          whiteSpace: 'nowrap',
        }}
      >
        {WORKMATE_POWERED_BY_BADGE}
      </span>
    </span>
  )
}

/**
 * HOC frame around Conversation content (`conversation.hero.frame` contract).
 * MUST render `{children}` inside a layout-neutral `display: contents` container
 * so the New Session hero & composer stay visible and interactive.
 */
export function WorkmateHeroFrame({
  hero,
  children,
}: {
  readonly hero?: boolean
  readonly children?: ReactNode
}) {
  return (
    <div style={{ display: 'contents' }}>
      {hero && (
        <div
          data-workmate-hero="true"
          aria-hidden="true"
          style={{
            position: 'absolute',
            inset: 0,
            zIndex: -1,
            pointerEvents: 'none',
            overflow: 'hidden',
            background:
              'radial-gradient(640px 300px at 50% 0%, rgba(251, 146, 60, 0.08), transparent 72%), radial-gradient(460px 260px at 82% 18%, rgba(30, 41, 59, 0.05), transparent 70%)',
          }}
        />
      )}
      {children}
    </div>
  )
}

const HOST_TITLE_PATTERN = /\b(?:DeepSeek\s+Harness|DSH)\b/gi

export function normalizeDocumentTitle(rawTitle: string): string {
  const trimmed = rawTitle.trim()
  if (!trimmed) return WORKMATE_PRODUCT_TITLE
  if (HOST_TITLE_PATTERN.test(trimmed)) {
    const replaced = trimmed.replace(HOST_TITLE_PATTERN, WORKMATE_PRODUCT_TITLE)
    return replaced.replace(/\s+—\s+WorkMate\s+—\s+WorkMate$/i, ` — ${WORKMATE_PRODUCT_TITLE}`)
  }
  return trimmed
}

export interface BrandLocaleServiceLike {
  readonly dicts?: Map<string, Map<string, Record<string, string>>>
  subscribe?: (fn: () => void) => () => void
  getSnapshot?: () => { readonly active?: string }
  publish?: (active: string, persist?: boolean) => void
}

export interface BrandClientContext {
  slots: {
    inject: (slot: string, fn: () => unknown) => void
    register: (def: Record<string, unknown>, component: ComponentType<any>) => unknown
    entriesOfSlot?: (key: string) => readonly { readonly options?: Record<string, unknown> }[]
    subscribe?: (key: string, fn: () => void) => () => void
  }
  get?: (name: string) => unknown
  inject?: (deps: readonly string[], callback: (scope: any) => void) => unknown
  effect?: (fn: () => () => void, label?: string) => void
}

export function applyConversationHeroCopy(locale: BrandLocaleServiceLike | undefined): boolean {
  const convMap = locale?.dicts?.get('conversation')
  if (!convMap) return false
  let changed = false
  for (const [lang, dict] of convMap.entries()) {
    if (!dict || typeof dict !== 'object') continue
    const isZh = lang.toLowerCase().startsWith('zh')
    const targetHeadline = isZh ? WORKMATE_HERO_HEADLINE_ZH : WORKMATE_HERO_HEADLINE_EN
    const targetBadge = isZh ? WORKMATE_HERO_BADGE : WORKMATE_HERO_BADGE_EN
    if (dict['hero.headline'] !== targetHeadline) {
      dict['hero.headline'] = targetHeadline
      changed = true
    }
    if (dict['hero.preview'] !== targetBadge) {
      dict['hero.preview'] = targetBadge
      changed = true
    }
  }
  if (changed && typeof locale?.publish === 'function') {
    const active = locale.getSnapshot?.().active
    if (active) {
      try {
        locale.publish(active, false)
      } catch {
        // Non-fatal if locale service disallows external publish.
      }
    }
  }
  return changed
}

export function applyWorkmateBrandClient(ctx: BrandClientContext): void {
  const boundLocales = new WeakSet<BrandLocaleServiceLike>()
  const bindLocaleOverrides = (locale: BrandLocaleServiceLike | undefined, hostCtx: { effect?: BrandClientContext['effect'] }) => {
    if (!locale || boundLocales.has(locale)) return
    boundLocales.add(locale)
    let patching = false
    const sync = () => {
      if (patching) return
      patching = true
      try {
        applyConversationHeroCopy(locale)
      } finally {
        patching = false
      }
    }
    sync()
    if (typeof locale.subscribe === 'function') {
      const unsub = locale.subscribe(sync)
      hostCtx.effect?.(() => unsub, 'workmate-brand.locale-hero-copy')
    }
  }

  const immediateLocale = ctx.get?.('locale') as BrandLocaleServiceLike | undefined
  if (immediateLocale) {
    bindLocaleOverrides(immediateLocale, ctx)
  }
  ctx.inject?.(['locale'], (scope: { locale?: BrandLocaleServiceLike; effect?: BrandClientContext['effect'] }) => {
    bindLocaleOverrides(scope.locale, scope)
  })

  ctx.slots.inject('conversation.hero.frame', () =>
    ctx.slots.register(
      {
        name: 'conversation.hero.frame',
        id: 'workmate-hero',
      },
      WorkmateHeroFrame,
    ),
  )

  ctx.slots.inject('conversation.hero.brand.mark', () =>
    ctx.slots.register({ name: 'conversation.hero.brand.mark' }, WorkmateBrandMark),
  )

  ctx.slots.inject('sidebar.brand.mark', () =>
    ctx.slots.register({ name: 'sidebar.brand.mark' }, WorkmateBrandMark),
  )

  ctx.slots.inject('sidebar.brand.name', () =>
    ctx.slots.register({ name: 'sidebar.brand.name' }, WorkmateBrandName),
  )

  if (typeof document !== 'undefined') {
    const syncTitle = () => {
      const normalized = normalizeDocumentTitle(document.title)
      if (document.title !== normalized) {
        document.title = normalized
      }
    }
    syncTitle()

    try {
      const dataUri = `data:image/svg+xml,${encodeURIComponent(WORKMATE_FAVICON_SVG)}`
      const existingIcons = Array.from(document.querySelectorAll('link[rel*="icon"]'))
      if (existingIcons.length > 0) {
        for (const el of existingIcons) {
          el.setAttribute('href', dataUri)
          el.setAttribute('type', 'image/svg+xml')
          el.removeAttribute('media')
        }
      } else {
        const link = document.createElement('link')
        link.rel = 'icon'
        link.type = 'image/svg+xml'
        link.href = dataUri
        document.head?.appendChild(link)
      }
    } catch {
      // Ignore DOM restrictions.
    }

    if (typeof MutationObserver !== 'undefined') {
      const titleEl = document.querySelector('title')
      const target = titleEl ?? document.head
      if (target) {
        const observer = new MutationObserver(() => {
          syncTitle()
        })
        observer.observe(target, { childList: true, subtree: true, characterData: true })
        ctx.effect?.(() => () => observer.disconnect(), 'workmate-brand.title-sync')
      }
    }
  }
}
