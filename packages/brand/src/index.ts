import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

export const WORKMATE_BRAND_NAME = 'WorkMate'
export const WORKMATE_BRAND_TAGLINE = '24/7 团队数字同事工作台'

export const WORKMATE_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="wm-bg" x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#0F766E"/><stop offset="55%" stop-color="#0D9488"/><stop offset="100%" stop-color="#0284C7"/></linearGradient></defs><rect x="4" y="4" width="56" height="56" rx="16" fill="url(#wm-bg)"/><path d="M17 22.5L23.2 42.5L32 27.5L40.8 42.5L47 22.5" stroke="#FFFFFF" stroke-width="4.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="32" cy="17.5" r="3.2" fill="#FDE68A"/></svg>`

export const WORKMATE_FAVICON_DATA_URI = `data:image/svg+xml,${encodeURIComponent(WORKMATE_ICON_SVG)}`

export function rewriteIndexHtmlForWorkmate(html: string): string {
  let next = html

  // Replace <title>...</title>
  if (/<title>[^<]*<\/title>/i.test(next)) {
    next = next.replace(/<title>[^<]*<\/title>/i, `<title>${WORKMATE_BRAND_NAME}</title>`)
  } else if (/<\/head>/i.test(next)) {
    next = next.replace(/<\/head>/i, `  <title>${WORKMATE_BRAND_NAME}</title>\n  </head>`)
  }

  // Replace Apple mobile web app title ("DSH" -> "WorkMate")
  next = next.replace(
    /(<meta\s+name=["']apple-mobile-web-app-title["']\s+content=["'])[^"']*(["']\s*\/?>)/i,
    `$1${WORKMATE_BRAND_NAME}$2`,
  )

  // Replace existing favicon links with WorkMate inline SVG icon
  const faviconTag = `<link rel="icon" type="image/svg+xml" href="${WORKMATE_FAVICON_DATA_URI}" />`
  if (/<link\s+[^>]*rel=["'](?:shortcut\s+)?icon["'][^>]*>/i.test(next)) {
    let replaced = false
    next = next.replace(/<link\s+[^>]*rel=["'](?:shortcut\s+)?icon["'][^>]*>\s*/gi, () => {
      if (replaced) return ''
      replaced = true
      return `${faviconTag}\n    `
    })
  } else if (/<\/head>/i.test(next)) {
    next = next.replace(/<\/head>/i, `  ${faviconTag}\n  </head>`)
  }

  return next
}

export function applyWorkmateBrandHost(ctx: Context): void {
  ctx.inject(['webServer'], (webCtx) => {
    const webServer = webCtx.webServer as {
      tapIndex?: (transform: (html: string) => string) => () => void
    }
    if (typeof webServer?.tapIndex !== 'function') return
    webCtx.effect(
      () => webServer.tapIndex!(rewriteIndexHtmlForWorkmate),
      'workmate-brand.index-html',
    )
  })
}
