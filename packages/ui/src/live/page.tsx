import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { Sidebar } from './Sidebar.js'
import { PreviewSidebar } from './PreviewSidebar.js'
import { LIVE_CSS } from '../styles/live.js'

// The nonce-bearing shell owns navigation, including while this bundle downloads.
declare function connectWorkMatePage(mount: (hash?: string) => void): void

const root = createRoot(document.querySelector('main')!)
let generation = 0
connectWorkMatePage(hash => {
  if (hash === undefined) return flushSync(() => root.render(null))
  const [id = '', ticket, extra] = hash.split('~')
  const preview = hash.startsWith('preview.')
  generation++
  // Dispose the previous stream and sandbox before another entry can paint.
  flushSync(() => root.render(<>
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
    {preview ? <PreviewSidebar key={generation} id={hash.slice('preview.'.length)} />
      : /^[\w-]{32}$/.test(id) ? <Sidebar key={generation} id={id} ticket={extra === undefined ? ticket : undefined} />
      : <section className="wm-live wm-program wm-sandbox"><p role="status">请从原会话的本题回复重新打开交互页。</p></section>}
  </>))
})
