import { createRoot } from 'react-dom/client'
import { Sidebar } from './Sidebar.js'
import { PreviewSidebar } from './PreviewSidebar.js'
import { LIVE_CSS } from '../styles/live.js'

// Neither preview nor legacy follow grants may remain in the address bar or session history.
const root = createRoot(document.querySelector('main')!)
let generation = 0
function mount() {
  const hash = location.hash.slice(1)
  const [id = '', ticket, extra] = hash.split('~')
  const preview = hash.startsWith('preview.')
  if (preview) history.replaceState(null, '', location.pathname)
  else if (hash.includes('~')) history.replaceState(null, '', location.pathname + '#' + id)
  root.render(<>
    <style>{`
      :root {
        color-scheme: light dark;
        --dsw-alias-bg-base: Canvas;
        --dsw-alias-label-primary: CanvasText;
        --dsw-alias-state-success-primary: AccentColor;
        --dsw-alias-state-business-primary: color-mix(in srgb, LinkText 65%, CanvasText);
        --dsw-alias-border-focus: var(--dsw-alias-state-business-primary);
        --dsw-alias-label-secondary: color-mix(in srgb, CanvasText 68%, Canvas);
        --dsw-alias-border-l2: color-mix(in srgb, CanvasText 16%, Canvas);
        --dsw-font-family: system-ui, sans-serif;
      }
      body { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
        font: 14px/1.55 var(--dsw-font-family); margin: 0; }
      main { --page-inset: clamp(12px, 2vw, 32px); padding: var(--page-inset); }
      main:has(.wm-sandbox) { --page-inset: 4px; padding-inline: clamp(8px, 1.25vw, 20px); }
      main .wm-sandbox iframe {
        min-height: clamp(180px, calc(100dvh - 2 * var(--page-inset) - 40px), 2400px);
      }
      ${LIVE_CSS}
    `}</style>
    {preview ? <PreviewSidebar key={++generation} id={hash.slice('preview.'.length)} />
      : <Sidebar key={++generation} id={id} ticket={extra === undefined ? ticket : undefined} />}
  </>)
}

mount()
window.addEventListener('hashchange', mount)
