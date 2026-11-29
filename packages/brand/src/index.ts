import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

export const WORKMATE_BRAND_NAME = 'WorkMate'
export const WORKMATE_BRAND_TAGLINE = '24/7 团队数字伙伴控制台'

export const WORKMATE_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="wm-shell" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#1E293B"/><stop offset="100%" stop-color="#0F172A"/></linearGradient><linearGradient id="wm-partner" x1="31" y1="20" x2="50" y2="48" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FB923C"/><stop offset="100%" stop-color="#EA580C"/></linearGradient></defs><rect x="4" y="4" width="56" height="56" rx="16" fill="url(#wm-shell)"/><rect x="4.75" y="4.75" width="54.5" height="54.5" rx="15.25" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="1.5"/><path d="M16.5 23.5L23.5 43.5L32 29.5" stroke="#F8FAFC" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M32 29.5L40.5 43.5L47.5 23.5" stroke="url(#wm-partner)" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M32 13.2L33.6 17.4L37.8 19L33.6 20.6L32 24.8L30.4 20.6L26.2 19L30.4 17.4L32 13.2Z" fill="#FDE68A"/></svg>`

export const WORKMATE_FAVICON_DATA_URI = `data:image/svg+xml,${encodeURIComponent(WORKMATE_ICON_SVG)}`

export const WORKSPACE_VIEW_STORAGE_KEY = 'dsh.workspace.view.v5'

const WORKSPACE_TREE_DEFAULT_SCRIPT = `<script>try{if(localStorage.getItem('${WORKSPACE_VIEW_STORAGE_KEY}')===null){localStorage.setItem('${WORKSPACE_VIEW_STORAGE_KEY}',JSON.stringify({groupBy:'workspace-tree',orderBy:'updated',groupExpansion:{},sessionOrderByAccount:{},archivedFilter:'default'}));}}catch(e){}</script>`

export function rewriteIndexHtmlForWorkmate(html: string): string {
  let next = html

  if (/<title>[^<]*<\/title>/i.test(next)) {
    next = next.replace(/<title>[^<]*<\/title>/i, `<title>${WORKMATE_BRAND_NAME}</title>`)
  } else if (/<\/head>/i.test(next)) {
    next = next.replace(/<\/head>/i, `  <title>${WORKMATE_BRAND_NAME}</title>\n  </head>`)
  }

  next = next.replace(
    /(<meta\s+name=["']apple-mobile-web-app-title["']\s+content=["'])[^"']*(["']\s*\/?>)/i,
    `$1${WORKMATE_BRAND_NAME}$2`,
  )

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

  if (!next.includes(WORKSPACE_VIEW_STORAGE_KEY) && /<\/head>/i.test(next)) {
    next = next.replace(/<\/head>/i, `  ${WORKSPACE_TREE_DEFAULT_SCRIPT}\n  </head>`)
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
