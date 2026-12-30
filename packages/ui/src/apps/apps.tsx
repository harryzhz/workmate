import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { Sidebar } from './Sidebar.js'
import { PreviewSidebar } from './PreviewSidebar.js'
import { APPS_CSS } from '../styles/apps.js'

// The nonce-bearing shell owns navigation, including while this bundle downloads.
declare function connectWorkMateApps(mount: (hash?: string) => void): void

const root = createRoot(document.querySelector('main')!)
let generation = 0
connectWorkMateApps(hash => {
  if (hash === undefined) return flushSync(() => root.render(null))
  const preview = hash.startsWith('preview.')
  generation++
  // Dispose the previous stream and sandbox before another entry can paint.
  flushSync(() => root.render(<>
    <style>{`
      :root {
        color-scheme: light dark;
        --dsw-alias-bg-base: Canvas;
        --dsw-alias-label-primary: CanvasText;
        --dsw-alias-state-business-primary: color-mix(in srgb, LinkText 72%, CanvasText);
        --dsw-alias-state-success-primary: var(--dsw-alias-state-business-primary);
        --dsw-alias-border-focus: var(--dsw-alias-state-business-primary);
        --dsw-alias-label-secondary: color-mix(in srgb, CanvasText 68%, Canvas);
        --dsw-alias-border-l2: color-mix(in srgb, CanvasText 16%, Canvas);
        --dsw-font-family: system-ui, sans-serif;
      }
      @supports (color: AccentColor) {
        :root { --dsw-alias-state-business-primary: color-mix(in srgb, AccentColor 80%, CanvasText); }
      }
      body { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary);
        font: 14px/1.55 var(--dsw-font-family); margin: 0; }
      main { --apps-inset: 4px; padding: var(--apps-inset) clamp(8px, 1.25vw, 20px); }
      main .wm-sandbox iframe {
        min-height: clamp(180px, calc(100dvh - 2 * var(--apps-inset) - 46px), 2400px);
      }
      ${APPS_CSS}
    `}</style>
    {preview ? <PreviewSidebar key={generation} id={hash.slice('preview.'.length)} />
      : /^[\w-]{32}$/.test(hash) ? <Sidebar key={generation} id={hash} />
      : <section className="wm-apps wm-sandbox"><p role="status">请从原会话的本题回复重新打开 Apps。</p></section>}
  </>))
})
