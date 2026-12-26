import { createRoot } from 'react-dom/client'
import type { LiveResponse } from '@workmate/live'
import { Program } from './Program.js'
import { LIVE_CSS } from '../styles/live.js'

// The fragment identifies this public answer only. No Owner cookie or console API.
const root = createRoot(document.querySelector('main')!)
function mount() {
  const id = location.hash.slice(1)
  async function request(body: object, signal: AbortSignal): Promise<LiveResponse> {
    const response = await fetch('/workmate-live', {
      method: 'POST', credentials: 'omit', signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, id }),
    })
    if (!response.ok) throw Error('Live unavailable')
    return response.json()
  }

  root.render(<>
    <style>{`
      :root {
        color-scheme: light dark;
        --dsw-alias-bg-base: Canvas;
        --dsw-alias-label-primary: CanvasText;
        --dsw-alias-state-success-primary: AccentColor;
        --dsw-alias-border-focus: Highlight;
        --dsw-alias-label-secondary: color-mix(in srgb, CanvasText 68%, Canvas);
        --dsw-alias-border-l2: color-mix(in srgb, CanvasText 16%, Canvas);
        --dsw-font-family: system-ui, sans-serif;
      }
      body { background: var(--dsw-alias-bg-base); margin: 0; }
      main { padding: clamp(16px, 4vw, 44px); max-width: 800px; margin-inline: auto; }
      ${LIVE_CSS}
    `}</style>
    <Program key={id} request={request} sidebar />
  </>)
}

mount()
window.addEventListener('hashchange', mount)
