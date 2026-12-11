import type { ExternalRuntimeProfile } from '../../types.js'
import type { ExternalRuntimeDefinition } from '../definition.js'
import type {
  RuntimeQuotaProbeOutcome,
  RuntimeSubscriptionQuotaItem,
  RuntimeSubscriptionQuotaQueryOptions,
  RuntimeSubscriptionQuotasPayload,
} from './types.js'

export const DEFAULT_QUOTA_TTL_MS = 5 * 60_000
export const DEFAULT_QUOTA_STALE_MAX_AGE_MS = 60 * 60_000
export const DEFAULT_QUOTA_MAX_CONCURRENCY = 4
const MAX_STALE_SNAPSHOT_ENTRIES = 64

export interface RuntimeQuotaTarget {
  readonly runtime: ExternalRuntimeDefinition
  readonly profile?: ExternalRuntimeProfile
}

export interface RuntimeSubscriptionQuotaServiceOptions {
  readonly getTargets: () => readonly RuntimeQuotaTarget[]
  readonly ttlMs?: number
  readonly staleMaxAgeMs?: number
  readonly maxConcurrency?: number
  readonly now?: () => number
}

interface StaleSnapshotEntry {
  readonly item: RuntimeSubscriptionQuotaItem
  readonly savedAtMs: number
}

interface ActiveProbeRun {
  readonly promise: Promise<RuntimeSubscriptionQuotasPayload>
  readonly abortController: AbortController
  readonly generation: number
  waiters: number
  settled: boolean
}

interface TargetProbeResult {
  readonly target: RuntimeQuotaTarget
  readonly outcome: RuntimeQuotaProbeOutcome
}

function makeItemKey(runtimeId: string, profileId?: string): string {
  return profileId ? `${runtimeId}:${profileId}` : runtimeId
}

function makeDedupKey(runtimeId: string, profileId: string | undefined, fingerprint?: string): string {
  return fingerprint ? `${runtimeId}::fp:${fingerprint}` : `${runtimeId}::slot:${profileId ?? 'default'}`
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  const cap = Math.max(1, Math.min(limit, items.length))
  let nextIdx = 0

  const runners = Array.from({ length: cap }, async () => {
    while (true) {
      const idx = nextIdx++
      if (idx >= items.length) return
      results[idx] = await worker(items[idx]!, idx)
    }
  })
  await Promise.all(runners)
  return results
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error('Subscription quota query aborted'),
    )
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new Error('Subscription quota query aborted'),
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort)
        resolve(val)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      },
    )
  })
}

/**
 * Bounded, singleflight, TTL-cached aggregator for external runtime subscription quotas.
 * Deduplicates multi-profile probes that map to the same underlying account via one-way
 * server-side fingerprints (never exposed to callers) and degrades gracefully to recent
 * snapshots when an authenticated subscription encounters transient network failures.
 */
export class RuntimeSubscriptionQuotaService {
  private readonly getTargets: () => readonly RuntimeQuotaTarget[]
  private readonly ttlMs: number
  private readonly staleMaxAgeMs: number
  private readonly maxConcurrency: number
  private readonly now: () => number

  private generation = 0
  private cached?: RuntimeSubscriptionQuotasPayload
  private activeRun?: ActiveProbeRun
  private readonly lastSuccessByKey = new Map<string, StaleSnapshotEntry>()
  private readonly lastFingerprintBySlot = new Map<string, string>()
  private disposed = false

  constructor(options: RuntimeSubscriptionQuotaServiceOptions) {
    this.getTargets = options.getTargets
    this.ttlMs =
      typeof options.ttlMs === 'number' && options.ttlMs >= 0 ? options.ttlMs : DEFAULT_QUOTA_TTL_MS
    this.staleMaxAgeMs =
      typeof options.staleMaxAgeMs === 'number' && options.staleMaxAgeMs >= 0
        ? options.staleMaxAgeMs
        : DEFAULT_QUOTA_STALE_MAX_AGE_MS
    this.maxConcurrency =
      typeof options.maxConcurrency === 'number' && options.maxConcurrency >= 1
        ? Math.floor(options.maxConcurrency)
        : DEFAULT_QUOTA_MAX_CONCURRENCY
    this.now = options.now ?? Date.now
  }

  async list(
    options: RuntimeSubscriptionQuotaQueryOptions = {},
  ): Promise<RuntimeSubscriptionQuotasPayload> {
    if (this.disposed) {
      return { generatedAtMs: this.now(), ttlMs: this.ttlMs, items: [] }
    }
    if (options.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Subscription quota query aborted')
    }

    const nowMs = this.now()
    if (!options.refresh && this.cached && nowMs < this.cached.generatedAtMs + this.ttlMs) {
      return this.cached
    }

    const run = this.getOrStartRun()
    run.waiters += 1
    let released = false
    const releaseWaiter = () => {
      if (released) return
      released = true
      run.waiters = Math.max(0, run.waiters - 1)
      if (run.waiters === 0 && !run.settled && this.activeRun === run) {
        this.activeRun = undefined
        run.abortController.abort(new Error('All subscription quota callers cancelled'))
      }
    }

    const onCallerAbort = () => releaseWaiter()
    options.signal?.addEventListener('abort', onCallerAbort, { once: true })

    try {
      return await awaitWithSignal(run.promise, options.signal)
    } finally {
      options.signal?.removeEventListener('abort', onCallerAbort)
      releaseWaiter()
    }
  }

  invalidate(): void {
    this.generation += 1
    this.cached = undefined
    this.lastFingerprintBySlot.clear()
    this.activeRun = undefined
  }

  dispose(): void {
    this.disposed = true
    this.generation += 1
    this.cached = undefined
    this.lastSuccessByKey.clear()
    this.lastFingerprintBySlot.clear()
    if (this.activeRun) {
      this.activeRun.settled = true
      this.activeRun.abortController.abort(new Error('RuntimeSubscriptionQuotaService disposed'))
      this.activeRun = undefined
    }
  }

  private getOrStartRun(): ActiveProbeRun {
    if (
      this.activeRun &&
      !this.activeRun.settled &&
      !this.activeRun.abortController.signal.aborted &&
      this.activeRun.generation === this.generation
    ) {
      return this.activeRun
    }
    const abortController = new AbortController()
    const runGeneration = this.generation
    let run!: ActiveProbeRun
    const promise = this.executeProbe(abortController.signal, runGeneration)
      .then((payload) => {
        if (
          !this.disposed &&
          !abortController.signal.aborted &&
          runGeneration === this.generation
        ) {
          this.cached = payload
        }
        return payload
      })
      .finally(() => {
        run.settled = true
        if (this.activeRun === run) {
          this.activeRun = undefined
        }
      })
    run = {
      promise,
      abortController,
      generation: runGeneration,
      waiters: 0,
      settled: false,
    }
    this.activeRun = run
    return run
  }

  private async executeProbe(
    signal: AbortSignal,
    runGeneration: number,
  ): Promise<RuntimeSubscriptionQuotasPayload> {
    const targets = this.getTargets().filter((t) => typeof t.runtime.probeSubscriptionQuota === 'function')
    const rawResults = await mapWithConcurrency(
      targets,
      this.maxConcurrency,
      async (target): Promise<TargetProbeResult | undefined> => {
        if (signal.aborted) return undefined
        try {
          const outcome = await target.runtime.probeSubscriptionQuota?.(target.profile, { signal })
          return outcome ? { target, outcome } : undefined
        } catch {
          // Unexpected probe error is isolated per-target so healthy runtimes still render.
          return undefined
        }
      },
    )

    const nowMs = this.now()
    const canPersist = !this.disposed && !signal.aborted && runGeneration === this.generation

    // First pass: learn slot -> accountFingerprint mappings from fresh ok results so
    // errors within the same or future runs match the real account fingerprint.
    if (canPersist) {
      for (const entry of rawResults) {
        if (!entry || entry.outcome.status !== 'ok' || !entry.outcome.accountFingerprint) continue
        const slotKey = makeItemKey(entry.target.runtime.id, entry.target.profile?.id)
        this.recordSlotFingerprint(slotKey, entry.outcome.accountFingerprint)
      }
    }

    const deduped = new Map<
      string,
      { readonly target: RuntimeQuotaTarget; readonly outcome: RuntimeQuotaProbeOutcome }
    >()
    for (const entry of rawResults) {
      if (!entry) continue
      const slotKey = makeItemKey(entry.target.runtime.id, entry.target.profile?.id)
      const effectiveFingerprint =
        entry.outcome.accountFingerprint ?? this.lastFingerprintBySlot.get(slotKey)
      const dedupKey = makeDedupKey(
        entry.target.runtime.id,
        entry.target.profile?.id,
        effectiveFingerprint,
      )
      const existing = deduped.get(dedupKey)
      if (!existing) {
        deduped.set(dedupKey, entry)
      } else if (existing.outcome.status === 'error' && entry.outcome.status === 'ok') {
        deduped.set(dedupKey, entry)
      }
    }

    const items: RuntimeSubscriptionQuotaItem[] = []
    for (const [dedupKey, { target, outcome }] of deduped) {
      if (outcome.status === 'ok') {
        const item: RuntimeSubscriptionQuotaItem = {
          key: makeItemKey(target.runtime.id, target.profile?.id),
          runtimeId: target.runtime.id,
          runtimeName: target.runtime.displayName,
          ...(target.profile ? { profileId: target.profile.id, profileName: target.profile.name } : {}),
          ...(outcome.planName ? { planName: outcome.planName } : {}),
          ...(outcome.credits ? { credits: outcome.credits } : {}),
          status: 'ok',
          groups: outcome.groups,
          fetchedAtMs: outcome.fetchedAtMs,
        }
        if (canPersist) {
          this.recordSuccessSnapshot(dedupKey, item, nowMs)
        }
        items.push(item)
        continue
      }

      const staleEntry = this.lastSuccessByKey.get(dedupKey)
      if (staleEntry && nowMs - staleEntry.savedAtMs <= this.staleMaxAgeMs) {
        items.push({
          ...staleEntry.item,
          stale: true,
          error: outcome.error,
        })
      } else {
        items.push({
          key: makeItemKey(target.runtime.id, target.profile?.id),
          runtimeId: target.runtime.id,
          runtimeName: target.runtime.displayName,
          ...(target.profile ? { profileId: target.profile.id, profileName: target.profile.name } : {}),
          status: 'error',
          error: outcome.error,
          groups: [],
          fetchedAtMs: outcome.fetchedAtMs,
        })
      }
    }

    return {
      generatedAtMs: nowMs,
      ttlMs: this.ttlMs,
      items,
    }
  }

  private recordSlotFingerprint(slotKey: string, fingerprint: string): void {
    if (this.lastFingerprintBySlot.has(slotKey)) {
      this.lastFingerprintBySlot.delete(slotKey)
    }
    this.lastFingerprintBySlot.set(slotKey, fingerprint)
    while (this.lastFingerprintBySlot.size > MAX_STALE_SNAPSHOT_ENTRIES) {
      const oldest = this.lastFingerprintBySlot.keys().next().value
      if (oldest === undefined) break
      this.lastFingerprintBySlot.delete(oldest)
    }
  }

  private recordSuccessSnapshot(
    key: string,
    item: RuntimeSubscriptionQuotaItem,
    savedAtMs: number,
  ): void {
    if (this.lastSuccessByKey.has(key)) {
      this.lastSuccessByKey.delete(key)
    }
    this.lastSuccessByKey.set(key, { item, savedAtMs })
    while (this.lastSuccessByKey.size > MAX_STALE_SNAPSHOT_ENTRIES) {
      const oldest = this.lastSuccessByKey.keys().next().value
      if (oldest === undefined) break
      this.lastSuccessByKey.delete(oldest)
    }
  }
}
