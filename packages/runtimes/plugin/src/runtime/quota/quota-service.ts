import { createHash } from 'node:crypto'
import type { ExternalRuntimeProfile } from '../../types.js'
import { BUILTIN_RUNTIMES } from '../config.js'
import type { ExternalRuntimeDefinition } from '../definition.js'
import { CompletedQuotaReads, QuotaProbeRun } from './probe-run.js'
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
  readonly getTargets: (refreshDiscovery?: boolean) => readonly RuntimeQuotaTarget[]
  readonly ttlMs?: number
  readonly staleMaxAgeMs?: number
  readonly maxConcurrency?: number
  readonly now?: () => number
}

interface Reading {
  readonly accountKey: string
  readonly item: RuntimeSubscriptionQuotaItem
}

interface ProbeSlot {
  readonly target: RuntimeQuotaTarget
  readonly key: string
  reading?: Reading
}

function remember<T>(map: Map<string, T>, key: string, entry: T): void {
  map.delete(key)
  map.set(key, entry)
  if (map.size > MAX_STALE_SNAPSHOT_ENTRIES) map.delete(map.keys().next().value!)
}

function priority(item: RuntimeSubscriptionQuotaItem): number {
  if (item.refreshing) return 0
  return item.status === 'ok' && !item.stale ? 2 : 1
}

/** Preserve catalog order even when a later profile finishes first. */
function collectItems(slots: readonly ProbeSlot[]): RuntimeSubscriptionQuotaItem[] {
  const byAccount = new Map<string, RuntimeSubscriptionQuotaItem>()
  for (const { reading } of slots) {
    if (!reading) continue
    const { accountKey, item } = reading
    const existing = byAccount.get(accountKey)
    if (!existing || priority(item) > priority(existing)) byAccount.set(accountKey, item)
  }
  return [...byAccount.values()]
}

/**
 * Bounded, singleflight, TTL-cached aggregator for external runtime subscription quotas.
 * Deduplicates multi-profile probes that map to the same underlying account via one-way
 * server-side fingerprints (never exposed to callers) and degrades gracefully to recent
 * snapshots when an authenticated subscription encounters transient network failures.
 */
export class RuntimeSubscriptionQuotaService {
  private readonly getTargets: RuntimeSubscriptionQuotaServiceOptions['getTargets']
  private readonly ttlMs: number
  private readonly staleMaxAgeMs: number
  private readonly maxConcurrency: number
  private readonly now: () => number

  private cached?: RuntimeSubscriptionQuotasPayload
  private readonly completed = new CompletedQuotaReads()
  private activeRun?: QuotaProbeRun
  private readonly lastSuccessByKey = new Map<string, RuntimeSubscriptionQuotaItem>()
  private readonly lastBySlot = new Map<string, Reading>()
  private versions = new Map<string, string>()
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
    const { progress, signal } = options
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('Subscription quota query aborted')
    }
    if (this.disposed) return this.empty(Boolean(progress))

    const slots = this.ensureTargets()
    const versions = this.versions
    const result = await this.readCurrent(options, slots)
    // A running query or a long poll can outlive an external login/profile change.
    if (!this.targetsCurrent(versions)) return this.empty(true)
    if (!result.invalidated && result.items.length) options.onValidityCheck?.(this.deliveryCheck(versions))
    return result
  }

  private targetsCurrent(versions: ReadonlyMap<string, string>, refreshDiscovery = false): boolean {
    if (this.disposed || versions !== this.versions) return false
    this.ensureTargets(refreshDiscovery)
    return versions === this.versions
  }

  // A delayed receipt must not keep a retired registry or its old targets alive.
  private deliveryCheck(versions: ReadonlyMap<string, string>): () => boolean {
    const service = new WeakRef(this)
    const generation = new WeakRef(versions)
    return () => {
      const current = generation.deref()
      return !!current && service.deref()?.targetsCurrent(current, true) === true
    }
  }

  private async readCurrent(
    options: RuntimeSubscriptionQuotaQueryOptions,
    slots: ProbeSlot[],
  ): Promise<RuntimeSubscriptionQuotasPayload> {
    const { progress } = options

    if (progress !== undefined && progress !== 'start') {
      if (this.activeRun?.hasCursor(progress)) return this.activeRun.read(options)
      return this.completed.lookup(progress, this.now()) ?? this.empty(true)
    }

    const cached = this.cached
    if (!options.refresh && cached && this.now() < cached.generatedAtMs + this.ttlMs) {
      return progress === 'start' ? { ...cached, cached: true } : cached
    }
    const run = this.activeRun ?? this.startRun(slots)
    return run.read(options)
  }

  private empty(invalidated: boolean): RuntimeSubscriptionQuotasPayload {
    return {
      generatedAtMs: this.now(), ttlMs: this.ttlMs, items: [],
      ...(invalidated ? { invalidated } : {}),
    }
  }

  invalidate(): void {
    this.versions = new Map()
    this.lastBySlot.clear()
    this.lastSuccessByKey.clear()
    this.resetQueries()
  }

  private resetQueries(): void {
    this.cached = undefined
    this.completed.clear()
    this.activeRun?.cancel(this.empty(true))
    this.activeRun = undefined
  }

  dispose(): void {
    this.disposed = true
    this.invalidate()
  }

  /** Keep only the current catalog, keyed by slot. Never retain credentials or launch parameters. */
  private ensureTargets(refreshDiscovery = false): ProbeSlot[] {
    const slots: ProbeSlot[] = []
    const versions = new Map<string, string>()
    for (const target of this.getTargets(refreshDiscovery)) {
      const { runtime, profile } = target
      if (!runtime.probeSubscriptionQuota) continue
      const version = runtime.subscriptionQuotaVersion
        ? runtime.subscriptionQuotaVersion(profile)
        : createHash('sha256').update(JSON.stringify(profile ?? null)).digest('hex')
      if (version === undefined) continue
      const key = profile ? `${runtime.id}:${profile.id}` : runtime.id
      versions.set(key, version)
      slots.push({ key, target })
    }
    const changed = (key: string) => this.versions.get(key) !== versions.get(key)
    if (versions.size !== this.versions.size || slots.some(slot => changed(slot.key))) {
      for (const key of this.lastBySlot.keys()) {
        if (changed(key)) this.lastBySlot.delete(key)
      }
      for (const [account, item] of this.lastSuccessByKey) {
        if (changed(item.key)) this.lastSuccessByKey.delete(account)
      }
      this.versions = versions
      this.resetQueries()
    }
    return slots
  }

  private startRun(slots: ProbeSlot[]): QuotaProbeRun {
    for (const slot of slots) {
      const previous = this.lastBySlot.get(slot.key)
      if (previous && this.now() - previous.item.fetchedAtMs <= this.staleMaxAgeMs) {
        slot.reading = { ...previous, item: { ...previous.item, refreshing: true } }
      }
    }

    const snapshot = (): RuntimeSubscriptionQuotasPayload => ({
      generatedAtMs: this.now(),
      ttlMs: this.ttlMs,
      items: collectItems(slots),
    })
    const run = new QuotaProbeRun(snapshot, this.now)
    this.activeRun = run
    run.signal.addEventListener('abort', () => {
      if (this.activeRun === run) this.activeRun = undefined
    }, { once: true })

    void this.executeProbe(run, slots).then(
      () => {
        if (this.activeRun !== run) return
        const payload = snapshot()
        this.cached = payload
        this.completed.save(run, payload)
        this.activeRun = undefined
        run.finish(payload)
      },
      (error) => {
        if (this.activeRun === run) this.activeRun = undefined
        run.fail(error)
      },
    )
    return run
  }

  private async executeProbe(run: QuotaProbeRun, slots: readonly ProbeSlot[]): Promise<void> {
    // Probe defaults first: a runtime with many slow profiles must not starve other defaults.
    const queue = [
      ...slots.filter(slot => !slot.target.profile),
      ...slots.filter(slot => slot.target.profile),
    ]
    let next = 0
    let remaining = queue.length
    const worker = async () => {
      while (!run.signal.aborted && next < queue.length) {
        const slot = queue[next++]!
        const changed = await this.probeSlot(run, slot)
        if (--remaining > 0 && changed) run.changed()
      }
    }
    await Promise.all(Array.from({ length: Math.min(this.maxConcurrency, slots.length) }, worker))
  }

  private async probeSlot(run: QuotaProbeRun, slot: ProbeSlot): Promise<boolean> {
    const { runtime, profile } = slot.target
    let published: RuntimeQuotaProbeOutcome | undefined
    const record = (outcome: RuntimeQuotaProbeOutcome) => {
      slot.reading = this.resolveReading(slot, outcome)
      remember(this.lastBySlot, slot.key, slot.reading)
    }
    const onReading = (outcome: RuntimeQuotaProbeOutcome) => {
      if (this.activeRun !== run || published) return
      published = outcome
      record(outcome)
      run.changed()
    }
    let outcome: RuntimeQuotaProbeOutcome | undefined
    try {
      outcome = await runtime.probeSubscriptionQuota!(profile, { signal: run.signal, onReading })
    } catch {
      // Only a provider can confirm a subscription and supply a sanitized error tile.
      // Isolate unexpected exceptions like an unconfirmed account.
      outcome = undefined
    }
    if (this.activeRun !== run || published) return false
    if (outcome) {
      record(outcome)
      return true
    }
    this.lastBySlot.delete(slot.key)
    if (!slot.reading) return false
    slot.reading = undefined
    return true
  }

  private resolveReading(slot: ProbeSlot, outcome: RuntimeQuotaProbeOutcome): Reading {
    const { runtime, profile } = slot.target
    const fallback = `${runtime.id}::slot:${profile?.id ?? ''}`
    const accountKey = outcome.accountFingerprint
      ? `${runtime.id}::fp:${outcome.accountFingerprint}`
      : outcome.status === 'error'
        ? this.lastBySlot.get(slot.key)?.accountKey ?? fallback
        : fallback
    const publicRuntimeName = BUILTIN_RUNTIMES.find(spec => spec.id === runtime.id)?.displayName
    const identity = {
      key: slot.key,
      runtimeId: runtime.id,
      runtimeName: runtime.displayName,
      ...(publicRuntimeName ? { publicRuntimeName } : {}),
      ...(profile ? { profileId: profile.id, profileName: profile.name } : {}),
    }
    if (outcome.status === 'ok') {
      const item: RuntimeSubscriptionQuotaItem = {
        ...identity,
        status: 'ok',
        ...(outcome.planName ? { planName: outcome.planName } : {}),
        ...(outcome.credits ? { credits: outcome.credits } : {}),
        groups: outcome.groups,
        fetchedAtMs: outcome.fetchedAtMs,
      }
      if (outcome.accountFingerprint) remember(this.lastSuccessByKey, accountKey, item)
      return { accountKey, item }
    }

    // Without a fingerprint only the slot's uninterrupted reading is safe to reuse.
    const last = accountKey === fallback
      ? this.lastBySlot.get(slot.key)?.item
      : this.lastSuccessByKey.get(accountKey)
    if (last?.status === 'ok' && this.now() - last.fetchedAtMs <= this.staleMaxAgeMs) {
      return {
        accountKey,
        item: {
          ...identity,
          status: 'ok',
          stale: true,
          error: outcome.error,
          groups: last.groups,
          fetchedAtMs: last.fetchedAtMs,
          ...(last.credits ? { credits: last.credits } : {}),
          ...(last.planName ? { planName: last.planName } : {}),
        },
      }
    }
    return {
      accountKey,
      item: { ...identity, status: 'error', error: outcome.error, groups: [], fetchedAtMs: outcome.fetchedAtMs },
    }
  }
}
