import { MAX_PROGRAM_ANSWER, APPS_PREVIEW_TTL_MS } from '@workmate/apps'
import { compileStreamingApps, type StreamingAppsFrame } from '@workmate/apps/stream-apps'

type Preview = Readonly<StreamingAppsFrame>
type Terminal = 'commit' | 'abort' | 'revoke'
export type AppsStreamEvent =
  | { type: 'snapshot'; frame?: Preview }
  | { type: 'frame'; frame: Preview }
  | { type: Terminal }

type Listener = (event: AppsStreamEvent) => void
interface Entry {
  frame?: Preview
  readonly listeners: Map<Listener, () => void>
  readonly cleanup: () => void
}

const MAX_STREAMS = 32
const MAX_LISTENERS = 8

// A broken listener must not block revocation for peers or cleanup of other streams.
function notifyAll<T>(items: Iterable<T>, run: (item: T) => void) {
  const errors: unknown[] = []
  for (const item of items) {
    try {
      run(item)
    } catch (error) {
      errors.push(error)
    }
  }
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Apps预览通知失败')
}

// Explicitly opt in for each attempt. The key is process-local, never a public
// grant. Retain only the latest sanitized static view, not raw text or a script.
export class AppsStreamHub {
  private readonly entries = new Map<symbol, Entry>()
  private disposed = false

  constructor(private readonly onBackgroundError: (error: unknown) => void = () => {
    process.emitWarning('Apps预览取消时订阅者异常')
  }) {}

  open(signal: AbortSignal, onClose?: () => void): symbol | undefined {
    if (this.disposed || signal.aborted || this.entries.size >= MAX_STREAMS) return
    const key = Symbol()
    const cancel = () => {
      try {
        this.abort(key)
      } catch (error) {
        // An AbortSignal or timer cannot return subscriber failures to a caller.
        this.onBackgroundError(error)
      }
    }
    const timer = setTimeout(cancel, APPS_PREVIEW_TTL_MS)
    timer.unref?.()
    signal.addEventListener('abort', cancel, { once: true })
    this.entries.set(key, {
      listeners: new Map(),
      cleanup() {
        onClose?.()
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
      },
    })
    return key
  }

  snapshot(key: symbol): Preview | undefined {
    return this.entries.get(key)?.frame
  }

  subscribe(key: symbol, listener: Listener, signal: AbortSignal) {
    const entry = this.entries.get(key)
    if (!entry || signal.aborted || entry.listeners.size >= MAX_LISTENERS || entry.listeners.has(listener)) return
    const off = () => {
      if (entry.listeners.get(listener) !== off) return
      entry.listeners.delete(listener)
      signal.removeEventListener('abort', off)
    }
    signal.addEventListener('abort', off, { once: true })
    entry.listeners.set(listener, off)
    try {
      listener({ type: 'snapshot', frame: entry.frame })
    } catch (error) {
      off()
      throw error
    }
    return off
  }

  frame(key: symbol, text: string) {
    const entry = this.entries.get(key)
    if (!entry) return
    const result = compileStreamingApps(text)
    if (!result) return
    if (result.kind === 'rejected') return this.revoke(key)
    this.paint(key, result)
  }

  paint(key: symbol, apps: StreamingAppsFrame) {
    const entry = this.entries.get(key)
    if (!entry) return
    if (Buffer.byteLength(apps.markup) + Buffer.byteLength(apps.styles) > MAX_PROGRAM_ANSWER) return this.abort(key)
    const previous = entry.frame
    if (previous && previous.markup === apps.markup && previous.styles === apps.styles &&
        previous.hasScriptPending === apps.hasScriptPending) return
    entry.frame = Object.freeze(apps)
    notifyAll([...entry.listeners], ([listener, off]) => {
      if (entry.listeners.get(listener) === off && entry.frame === apps) listener({ type: 'frame', frame: apps })
    })
  }

  commit(key: symbol) { this.finish(key, 'commit') }
  abort(key: symbol) { this.finish(key, 'abort') }
  revoke(key: symbol) { this.finish(key, 'revoke') }

  private finish(key: symbol, type: Terminal) {
    const entry = this.entries.get(key)
    if (!entry) return
    this.entries.delete(key)
    entry.cleanup()
    entry.frame = undefined
    const listeners = [...entry.listeners.keys()]
    for (const off of entry.listeners.values()) off()
    notifyAll(listeners, listener => listener({ type }))
  }

  dispose() {
    this.disposed = true
    notifyAll(this.entries.keys(), key => this.abort(key))
  }
}
