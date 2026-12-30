import { randomUUID } from 'node:crypto'
import type { RuntimeSubscriptionQuotaQueryOptions, RuntimeSubscriptionQuotasPayload } from './types.js'

// Allow a round trip between two RPCs. Neither timer limits the provider query.
export const RECONNECT_MS = 5_000
const LONG_POLL_MS = 10_000
const MAX_READERS = 128

/** One shared probe, with blocking readers and optional change-driven readers. */
export class QuotaProbeRun {
  readonly id = randomUUID()
  private readonly controller = new AbortController()
  readonly signal: AbortSignal = this.controller.signal
  private readonly readers = new Set<() => void>()
  private readonly reconnects = new Map<string, ReturnType<typeof setTimeout>>()
  private serial = 0
  private revision = 0
  private result?: RuntimeSubscriptionQuotasPayload
  private failure?: Error

  constructor(private readonly snapshot: () => RuntimeSubscriptionQuotasPayload) {}

  changed(): void {
    this.revision++
    for (const wake of this.readers) wake()
  }

  finish(result: RuntimeSubscriptionQuotasPayload): void {
    this.result = result
    this.close()
  }

  fail(error: unknown): void {
    this.failure = error instanceof Error ? error : new Error(String(error))
    this.close()
  }

  cancel(result: RuntimeSubscriptionQuotasPayload): void {
    this.finish(result)
    this.controller.abort(new Error('Subscription quota query cancelled'))
  }

  hasCursor(cursor: string): boolean {
    return this.reconnects.has(cursor)
  }

  private close(): void {
    for (const timer of this.reconnects.values()) clearTimeout(timer)
    this.reconnects.clear()
    this.changed()
  }

  private abortIfUnused(): void {
    if (!this.readers.size && !this.reconnects.size) {
      this.controller.abort(new Error('All subscription quota callers cancelled'))
    }
  }

  // Each tab owns its own gap between reads. A sibling disconnect must not cancel it.
  private reserveNextRead(): string {
    const cursor = `${this.id}.${this.revision}.${++this.serial}`
    const timer = setTimeout(() => {
      this.reconnects.delete(cursor)
      this.abortIfUnused()
    }, RECONNECT_MS)
    timer.unref?.()
    this.reconnects.set(cursor, timer)
    return cursor
  }

  read({
    progress,
    signal,
  }: RuntimeSubscriptionQuotaQueryOptions): Promise<RuntimeSubscriptionQuotasPayload> {
    if (progress && this.reconnects.has(progress)) {
      clearTimeout(this.reconnects.get(progress))
      this.reconnects.delete(progress)
    }
    if (this.readers.size + this.reconnects.size >= MAX_READERS) {
      return Promise.reject(new Error('订阅额度查询过多，请稍后重试'))
    }
    const revision = progress?.split('.')[1]
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const release = () => {
        this.readers.delete(wake)
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
      }
      const abort = () => {
        release()
        reject(signal?.reason instanceof Error ? signal.reason : new Error('Subscription quota query aborted'))
        this.abortIfUnused()
      }
      const publish = (force: boolean) => {
        const partial = this.snapshot()
        if (!force && progress === 'start' && !partial.items.length) return
        release()
        resolve({ ...partial, nextCursor: this.reserveNextRead() })
      }
      const wake = () => {
        if (this.failure || this.result) {
          release()
          if (this.failure) reject(this.failure)
          else resolve(this.result!)
        } else if (progress && revision !== String(this.revision)) {
          publish(false)
        }
      }
      this.readers.add(wake)
      if (signal?.aborted) return abort()
      signal?.addEventListener('abort', abort, { once: true })
      if (progress) {
        timer = setTimeout(() => publish(true), LONG_POLL_MS)
        timer.unref?.()
      }
      wake()
    })
  }
}
