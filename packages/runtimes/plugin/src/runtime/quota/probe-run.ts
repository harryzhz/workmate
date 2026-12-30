import { randomUUID } from 'node:crypto'
import type { RuntimeSubscriptionQuotaQueryOptions, RuntimeSubscriptionQuotasPayload } from './types.js'

// Allow a round trip between two RPCs. Neither timer limits the provider query.
const RECONNECT_MS = 5_000
const LONG_POLL_MS = 10_000
const MAX_READERS = 128
const MAX_COMPLETED_RUNS = 64

type Payload = RuntimeSubscriptionQuotasPayload
type Wake = (reply?: Payload) => void

interface Handoff {
  readonly replyTo?: string
  readonly reply: Payload
  readonly expiresAt: number
  readonly timer: ReturnType<typeof setTimeout>
}

/** Keep only public results and exact live cursors, never a completed run's probe closures. */
export class CompletedQuotaReads {
  private readonly runs = new Map<string, {
    payload: Payload
    deadlines: Map<string, number>
    timer: ReturnType<typeof setTimeout>
  }>()

  save(run: QuotaProbeRun, payload: Payload): void {
    const deadlines = run.cursorDeadlines()
    if (!deadlines.size) return
    if (this.runs.size >= MAX_COMPLETED_RUNS) this.remove(this.runs.keys().next().value!)
    const id = run.id
    const timer = setTimeout(() => this.remove(id), RECONNECT_MS)
    timer.unref?.()
    this.runs.set(id, { payload, deadlines, timer })
  }

  lookup(cursor: string, now: number): Payload | undefined {
    const entry = this.runs.get(cursor.split('.', 1)[0]!)
    const deadline = entry?.deadlines.get(cursor)
    return deadline !== undefined && now < deadline ? entry?.payload : undefined
  }

  clear(): void {
    for (const id of this.runs.keys()) this.remove(id)
  }

  private remove(id: string): void {
    clearTimeout(this.runs.get(id)?.timer)
    this.runs.delete(id)
  }
}

/** One shared probe, with blocking readers and optional change-driven readers. */
export class QuotaProbeRun {
  readonly id = randomUUID()
  private readonly controller = new AbortController()
  readonly signal: AbortSignal = this.controller.signal
  private readonly readers = new Set<Wake>()
  private readonly waiting = new Map<string, Set<Wake>>()
  private readonly reconnects = new Map<string, Handoff>()
  private readonly retries = new Map<string, Handoff>()
  private serial = 0
  private revision = 0
  private result?: Payload
  private failure?: Error

  constructor(
    private readonly snapshot: () => Payload,
    private readonly now: () => number = Date.now,
  ) {}

  changed(): void {
    this.revision++
    for (const wake of this.readers) wake()
  }

  finish(result: Payload): void {
    this.result = result
    this.close()
  }

  fail(error: unknown): void {
    this.failure = error instanceof Error ? error : new Error(String(error))
    this.close()
  }

  cancel(result: Payload): void {
    this.finish(result)
    this.controller.abort(new Error('Subscription quota query cancelled'))
  }

  hasCursor(cursor: string): boolean {
    const handoff = this.reconnects.get(cursor) ?? this.retries.get(cursor)
    return handoff ? this.now() < handoff.expiresAt : this.waiting.has(cursor)
  }

  cursorDeadlines(): Map<string, number> {
    const deadlines = new Map<string, number>()
    const expiresAt = this.now() + RECONNECT_MS
    for (const cursor of this.waiting.keys()) deadlines.set(cursor, expiresAt)
    for (const [cursor, handoff] of this.reconnects) {
      deadlines.set(cursor, handoff.expiresAt)
      if (handoff.replyTo) deadlines.set(handoff.replyTo, handoff.expiresAt)
    }
    return deadlines
  }

  private close(): void {
    for (const { timer } of this.reconnects.values()) clearTimeout(timer)
    this.reconnects.clear()
    this.retries.clear()
    this.changed()
  }

  private abortIfUnused(): void {
    if (!this.readers.size && !this.reconnects.size) {
      this.controller.abort(new Error('All subscription quota callers cancelled'))
    }
  }

  private releaseHandoff(cursor: string): void {
    const handoff = this.reconnects.get(cursor)
    if (!handoff) return
    clearTimeout(handoff.timer)
    this.reconnects.delete(cursor)
    if (handoff.replyTo) this.retries.delete(handoff.replyTo)
  }

  // Retrying the previous GET replays its reply until the next cursor acknowledges
  // delivery. It never opens a second subscription or extends the five-second lease.
  private reserveNextRead(partial: Payload, replyTo?: string): Payload {
    const nextCursor = `${this.id}.${this.revision}.${++this.serial}`
    const reply = { ...partial, nextCursor }
    const timer = setTimeout(() => {
      this.releaseHandoff(nextCursor)
      this.abortIfUnused()
    }, RECONNECT_MS)
    timer.unref?.()
    const handoff = { replyTo, reply, timer, expiresAt: this.now() + RECONNECT_MS }
    this.reconnects.set(nextCursor, handoff)
    if (replyTo) this.retries.set(replyTo, handoff)
    return reply
  }

  read({ progress, signal }: RuntimeSubscriptionQuotaQueryOptions): Promise<Payload> {
    const cursor = progress === 'start' ? undefined : progress
    if (cursor) {
      const replay = this.retries.get(cursor)
      if (replay) return Promise.resolve(replay.reply)
      this.releaseHandoff(cursor)
    }
    if (this.readers.size + this.reconnects.size >= MAX_READERS) {
      return Promise.reject(new Error('订阅额度查询过多，请稍后重试'))
    }
    const revision = cursor?.split('.')[1]
    const peers = this.waiting.get(cursor ?? '') ?? new Set<Wake>()
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const release = () => {
        this.readers.delete(wake)
        peers.delete(wake)
        if (cursor && !peers.size) this.waiting.delete(cursor)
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
        const reply = this.reserveNextRead(partial, cursor)
        // Concurrent retries of one GET share a response and exactly one next cursor.
        for (const reader of peers) reader(reply)
      }
      const wake: Wake = (reply = this.result) => {
        if (this.failure) {
          release()
          reject(this.failure)
        } else if (reply) {
          release()
          resolve(reply)
        } else if (progress && revision !== String(this.revision)) {
          publish(false)
        }
      }
      this.readers.add(wake)
      peers.add(wake)
      if (cursor) this.waiting.set(cursor, peers)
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
