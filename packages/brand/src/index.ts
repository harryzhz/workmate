import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

export const WORKMATE_BRAND_NAME = 'WorkMate'
export const WORKMATE_BRAND_TAGLINE = '24/7 团队数字伙伴控制台'

export const WORKMATE_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none"><defs><linearGradient id="wm-shell" x1="6" y1="4" x2="58" y2="60" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#1E293B"/><stop offset="100%" stop-color="#0F172A"/></linearGradient><linearGradient id="wm-partner" x1="31" y1="20" x2="50" y2="48" gradientUnits="userSpaceOnUse"><stop offset="0%" stop-color="#FB923C"/><stop offset="100%" stop-color="#EA580C"/></linearGradient></defs><rect x="4" y="4" width="56" height="56" rx="16" fill="url(#wm-shell)"/><rect x="4.75" y="4.75" width="54.5" height="54.5" rx="15.25" stroke="#FFFFFF" stroke-opacity="0.12" stroke-width="1.5"/><path d="M16.5 23.5L23.5 43.5L32 29.5" stroke="#F8FAFC" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M32 29.5L40.5 43.5L47.5 23.5" stroke="url(#wm-partner)" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M32 13.2L33.6 17.4L37.8 19L33.6 20.6L32 24.8L30.4 20.6L26.2 19L30.4 17.4L32 13.2Z" fill="#FDE68A"/></svg>`

export const WORKMATE_FAVICON_DATA_URI = `data:image/svg+xml,${encodeURIComponent(WORKMATE_ICON_SVG)}`

export const WORKSPACE_VIEW_STORAGE_KEY = 'dsh.workspace.view.v5'

export const WORKMATE_BOOT_LOADING_HINT = '正在加载工作台…'
export const WORKMATE_BOOT_FAILED_TITLE = '工作台组件加载失败'

const WORKSPACE_TREE_DEFAULT_SCRIPT = `<script>try{if(localStorage.getItem('${WORKSPACE_VIEW_STORAGE_KEY}')===null){localStorage.setItem('${WORKSPACE_VIEW_STORAGE_KEY}',JSON.stringify({groupBy:'workspace-tree',orderBy:'updated',groupExpansion:{},sessionOrderByAccount:{},archivedFilter:'default'}));}}catch(e){}</script>`

const WORKMATE_BOOT_STYLE_TAG = `<style data-workmate-boot="1">[data-dsh-boot]{--dsh-boot-brand:#ea580c;--dsh-boot-border:rgba(15,23,42,.10)}body[data-ds-dark-theme] [data-dsh-boot]{--dsh-boot-bg:#151517;--dsh-boot-label-primary:#f9fafb;--dsh-boot-label-tertiary:#adb2b8;--dsh-boot-brand:#fb923c;--dsh-boot-border:rgba(255,255,255,.14);background:var(--dsw-alias-bg-base,#151517)}@media(prefers-color-scheme:dark){body:not([data-ds-light-theme]) [data-dsh-boot]{--dsh-boot-bg:#151517;--dsh-boot-label-primary:#f9fafb;--dsh-boot-label-tertiary:#adb2b8;--dsh-boot-brand:#fb923c;--dsh-boot-border:rgba(255,255,255,.14)}}[data-dsh-boot]:not([data-workmate-branded="1"])>*{opacity:0;animation:wm-boot-fallback 0s linear .35s forwards}@keyframes wm-boot-fallback{to{opacity:1}}[data-dsh-boot][data-workmate-branded="1"]>*{opacity:1;animation:none}[data-workmate-boot-brand="1"]{display:inline-flex;flex-direction:column;align-items:center;gap:12px;letter-spacing:-.02em}[data-workmate-boot-brand="1"] svg{width:44px;height:44px;display:block;border-radius:12px;box-shadow:0 8px 24px -10px rgba(15,23,42,.28)}[data-workmate-boot-title="1"]{font-size:18px;line-height:24px;font-weight:700;letter-spacing:-.02em;color:var(--dsw-alias-label-primary,var(--dsh-boot-label-primary,#0f172a))}</style>`

const WORKMATE_BOOT_SCRIPT_TAG = `<script data-workmate-boot="1">(function(){var ICON=${JSON.stringify(WORKMATE_ICON_SVG)};var BRAND=${JSON.stringify(WORKMATE_BRAND_NAME)};var HINT=${JSON.stringify(WORKMATE_BOOT_LOADING_HINT)};var FAIL=${JSON.stringify(WORKMATE_BOOT_FAILED_TITLE)};var seen=false;function brandBoot(root){if(!root)return false;seen=true;var card=root.firstElementChild;if(!card)return true;var children=card.children;var wm=children[0];if(wm&&wm.getAttribute('data-workmate-boot-brand')!=='1'){wm.setAttribute('data-workmate-boot-brand','1');wm.innerHTML=ICON+'<span data-workmate-boot-title="1">'+BRAND+'</span>';}for(var i=1;i<children.length;i++){var el=children[i];if(el.hasAttribute('data-dsh-boot-spinner'))continue;var txt=(el.textContent||'').trim();if(/^Loading plugins/i.test(txt)){el.textContent=HINT;}else if(el.firstElementChild&&/^Failed to load plugins/i.test((el.firstElementChild.textContent||'').trim())){el.firstElementChild.textContent=FAIL;}}root.setAttribute('data-workmate-branded','1');return true;}function scan(){var root=document.querySelector('[data-dsh-boot]');if(root)return brandBoot(root);if(seen&&obs){obs.disconnect();obs=null;}return false;}var obs=null;if(typeof MutationObserver==='function'&&document.documentElement){obs=new MutationObserver(function(){scan();});obs.observe(document.documentElement,{childList:true,subtree:true});}scan();})();</script>`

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

  if (!next.includes('data-workmate-boot="1"') && /<\/head>/i.test(next)) {
    next = next.replace(
      /<\/head>/i,
      `  ${WORKMATE_BOOT_STYLE_TAG}\n  ${WORKMATE_BOOT_SCRIPT_TAG}\n  </head>`,
    )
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
