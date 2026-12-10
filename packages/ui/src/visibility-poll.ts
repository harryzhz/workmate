export interface VisibilityPollWindowLike {
  setInterval(handler: () => void, timeout?: number): ReturnType<typeof setInterval>
  clearInterval(id: ReturnType<typeof setInterval>): void
}

export interface VisibilityPollDocumentLike {
  readonly visibilityState: DocumentVisibilityState
  addEventListener(type: 'visibilitychange', listener: () => void): void
  removeEventListener(type: 'visibilitychange', listener: () => void): void
}

export interface VisibilityAwarePollOptions {
  readonly intervalMs: number
  readonly onTick: () => void
  readonly win?: VisibilityPollWindowLike
  readonly doc?: VisibilityPollDocumentLike
}

/**
 * Starts a periodic poll that pauses while the browser tab is hidden
 * (`document.visibilityState !== 'visible'`) and triggers an immediate catch-up
 * tick as soon as the tab becomes visible again.
 */
export function startVisibilityAwarePolling(options: VisibilityAwarePollOptions): () => void {
  const win = options.win ?? (typeof window !== 'undefined' ? window : undefined)
  const doc = options.doc ?? (typeof document !== 'undefined' ? document : undefined)
  let disposed = false

  const isVisible = (): boolean => !doc || doc.visibilityState === 'visible'

  const timer = win
    ? win.setInterval(() => {
        if (disposed || !isVisible()) return
        options.onTick()
      }, options.intervalMs)
    : undefined

  const handleVisibilityChange = () => {
    if (disposed || !isVisible()) return
    options.onTick()
  }

  doc?.addEventListener('visibilitychange', handleVisibilityChange)

  return () => {
    disposed = true
    if (timer !== undefined && win) {
      win.clearInterval(timer)
    }
    doc?.removeEventListener('visibilitychange', handleVisibilityChange)
  }
}
