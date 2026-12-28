import { inspectPageFence } from './index.js'
import { isPagePublic } from './page-privacy.js'
import { compilePageSource } from './sandbox.js'

export function readStreamingPage(raw: string) {
  const result = inspectPageFence(raw)
  if (result !== 'rejected') return result
}

// Undefined (including a missing preview on a complete fence) keeps the last
// verified frame. Only a rejected result invalidates it within this page.
export function compileStreamingPage(raw: string, privacy?: (text: string) => boolean) {
  const page = inspectPageFence(raw)
  if (!page) return
  if (page === 'rejected') return { kind: 'rejected' as const }
  const allowed = privacy ? (text: string) => isPagePublic(text) && privacy(text) : isPagePublic
  return compilePageSource(page.source, page.state === 'complete', allowed)
}

export type StreamingPageFrame = Extract<ReturnType<typeof compileStreamingPage>, { kind: 'streaming' }>
