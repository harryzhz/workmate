import type { ComponentType } from 'react'

export const WORKMATE_PRODUCT_TITLE = 'WorkMate'

const WORKMATE_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="wm-bg" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0F766E"/><stop offset="55%" stop-color="#0D9488"/><stop offset="100%" stop-color="#0284C7"/></linearGradient></defs><rect x="4" y="4" width="56" height="56" rx="16" fill="url(#wm-bg)"/><path d="M17 22.5L23.2 42.5L32 27.5L40.8 42.5L47 22.5" stroke="#FFFFFF" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="32" cy="17.5" r="3.2" fill="#FDE68A"/></svg>`

export function WorkmateBrandMark({ size = 24 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      fill="none"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <defs>
        <linearGradient id="wm-mark-bg" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0F766E" />
          <stop offset="55%" stopColor="#0D9488" />
          <stop offset="100%" stopColor="#0284C7" />
        </linearGradient>
      </defs>
      <rect x="4" y="4" width="56" height="56" rx="16" fill="url(#wm-mark-bg)" />
      <path
        d="M17 22.5L23.2 42.5L32 27.5L40.8 42.5L47 22.5"
        stroke="#FFFFFF"
        strokeWidth="4.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="32" cy="17.5" r="3.3" fill="#FDE68A" />
    </svg>
  )
}

export function WorkmateBrandName() {
  return (
    <span
      data-workmate-brand-name="true"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 15,
        fontWeight: 700,
        letterSpacing: '-0.02em',
        color: 'var(--text-primary, inherit)',
        lineHeight: 1,
        userSelect: 'none',
      }}
    >
      <span>WorkMate</span>
    </span>
  )
}

export function WorkmateHeroFrame() {
  return (
    <div
      data-workmate-hero="true"
      aria-hidden="true"
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        overflow: 'hidden',
        background:
          'radial-gradient(620px 320px at 50% 0%, rgba(13, 148, 136, 0.08), transparent 70%), radial-gradient(420px 260px at 85% 15%, rgba(2, 132, 199, 0.06), transparent 70%)',
      }}
    />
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

export interface BrandClientContext {
  slots: {
    inject: (slot: string, fn: () => unknown) => void
    register: (def: Record<string, unknown>, component: ComponentType<any>) => unknown
  }
  effect?: (fn: () => () => void, label?: string) => void
}

export function applyWorkmateBrandClient(ctx: BrandClientContext): void {
  ctx.slots.inject('conversation.hero.frame', () =>
    ctx.slots.register(
      {
        name: 'conversation.hero.frame',
        id: 'workmate-hero',
      },
      WorkmateHeroFrame,
    ),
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

    // Ensure favicon is updated even in carriers that bypass HTTP index HTML tapping.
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
