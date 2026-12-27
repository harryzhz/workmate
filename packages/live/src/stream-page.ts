import { inspectPageFence } from './index.js'
import { isPagePublic } from './page-privacy.js'
import { compilePageSource } from './sandbox.js'

export function readStreamingPage(raw: string) {
  const result = inspectPageFence(raw)
  if (result !== 'rejected') return result
}

// Undefined is transient. Only a rejected result invalidates an earlier frame.
export function compileStreamingPage(raw: string, privacy?: (text: string) => boolean) {
  const page = inspectPageFence(raw)
  if (!page) return
  if (page === 'rejected') return { kind: 'rejected' as const }
  const allowed = privacy ? (text: string) => isPagePublic(text) && privacy(text) : isPagePublic
  return compilePageSource(page.source, page.state === 'complete', allowed)
}

export type StreamingPageFrame = Extract<ReturnType<typeof compileStreamingPage>, { kind: 'streaming' }>
