import { randomBytes } from 'node:crypto'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  AcpRuntimeClient,
  isAcpAuthError,
  isAuthRequired,
  type AcpCatalogSnapshot,
  type AcpRuntimeOptions,
  type AcpSessionHandle,
  type AcpStartOptions,
  type AcpUnexpectedExitEvent,
} from '@workmate/runtime-acp'
import type { ExternalRuntimeProfile } from '../types.js'
import { readAgyExitLogDiagnostics } from './agy-crash-diagnostics.js'
import {
  buildAgyIsolatedAppDataDirName,
  hasAgyDataDirFlag,
  migrateLegacyAgySession,
  resolveAgyGeminiDir,
  resolveDefaultInstanceScopeKey,
  shouldSyncAgyOAuthToken,
  syncAgyBaseSettings,
  syncAgyOAuthToken,
  type AgyIsolationTarget,
} from './agy-isolation.js'
import { computeRuntimeEnvFingerprint, type ExternalRuntimeSpec } from './config.js'
import { resolveRuntimeLaunchPlan, type ResolvedRuntimeLaunchPlan } from './profile-resolver.js'

export {
  buildAgyIsolatedAppDataDirName,
  hasAgyDataDirFlag,
  migrateLegacyAgySession,
  resolveAgyGeminiDir,
  resolveDefaultInstanceScopeKey,
  syncAgyBaseSettings,
  syncAgyOAuthToken,
  type AgyIsolationTarget,
}

const DEFAULT_POOL_IDLE_EVICT_MS = 15 * 60_000
const DEFAULT_SOFT_DRAIN_GRACE_MS = 3_000
export const DEFAULT_SOFT_BORROW_MAX_WINDOW_MS = 5 * 60_000
const DEFAULT_HARD_DRAIN_TIMEOUT_MS = 60_000
const DEFAULT_DRAIN_WARN_AFTER_MS = 5_000
const DEFAULT_UNCLAIMED_CRASH_CANCEL_GRACE_MS = 400
const MAX_UNCLAIMED_CRASH_SESSIONS_PER_KEY = 32
const UNCLAIMED_CRASH_SESSION_TTL_MS = 30 * 60_000
const EXECUTOR_ERROR_BANNER_RE = /^⚠\s*agent executor error:\s*([^\r\n]+)$/u
const LICENSE_DENIAL_MESSAGE =
  'You do not have a valid license of this product. Please contact your administrator to request a license.'
const LICENSE_DENIAL_PREFIX =
  `⚠ ${LICENSE_DENIAL_MESSAGE} If you are not an enterprise user and believe you are receiving this message ` +
  'as an error, please try using the latest version and logging in again. '

/**
 * Capability generation of `AcpRuntimePool` / `AcpSessionHandle` handed off across
 * lossless hot-reloads. Bump whenever `AcpRuntimeClient`, `AcpSessionHandle`, or
 * critical child launch environment invariants change (v2 added `steerTurn()` +
 * mutable factory rebind + `retireAllEntries()`; v3 enforces identity-shims PATH,
 * shell PATH hooks, mutable launch-plan rebind, and stale-env entry retirement;
 * v4 mirrors host file-based OAuth credentials into isolated `agy` directories and
 * immediately evicts unauthenticated/failed cold pool entries; v5 isolates
 * predecessor draining per profile key, borrows healthy soft-retiring processes
 * after a bounded grace window so long-running turns never starve new sessions,
 * and enforces abortable drain waits with timeout & diagnostics; v6 retrieves
 * per-PID `agy` server log tails on empty-stderr crashes, evicts crashed entries
 * immediately, and tracks/cancels unclaimed crashed sessions on replacement boot;
 * v7 tracks `pendingOpenCount` across session handshakes, eliminates pre-open
 * microtask windows in `openSession()` so cold/idle entries cannot be prematurely
 * closed or orphaned mid-handshake, and unifies busy checks via `isEntryBusy()`;
 * v8 aligns ACP v1.38.0 client capabilities/error codes/`$/cancel_request`
 * permission cancellation/`session/options` fast catalog probe and drops <=v4
 * predecessor polling shims; v9 adds `_meta` deep merge, `agy-meta-append`
 * systemPrompt negotiation, per-turn idle timeout overrides, `available_commands_update`
 * caching, and `model_usage` subagent token aggregation; v10 advertises ACP
 * `clientCapabilities.elicitation.form` and bridges `elicitation/create` interactive
 * form questions into WorkMate `userQuestions`; v11 retires drivers holding the old
 * permission bridge and clients that synthesized missing option kinds)
 * so older pools drain gracefully instead of pinning stale code or stale PATH.
 */
export const ACP_POOL_PROTOCOL_VERSION = 11

/**
 * Detect fatal Antigravity ACP executor and license errors that upstream emits as plain
 * `agent_message_chunk` text followed by `stopReason: "end_turn"`.
 * Only matches standalone single-line banners so normal explanations quoting the
 * error text are never misclassified.
 */
export function detectAcpExecutorError(text: string): string | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  if (
    trimmed.startsWith(LICENSE_DENIAL_PREFIX) &&
    /^\(#\d{4}\)$/u.test(trimmed.slice(LICENSE_DENIAL_PREFIX.length))
  ) {
    return LICENSE_DENIAL_MESSAGE
  }
  const match = EXECUTOR_ERROR_BANNER_RE.exec(trimmed)
  if (!match?.[1]) return undefined
  return `agent executor error: ${match[1].trim()}`
}

function poolKeyFor(runtimeId: string, profileId?: string): string {
  return profileId ? `${runtimeId}#${profileId}` : runtimeId
}

export type EntryRetireMode = 'soft' | 'hard'

export interface OpenedPooledSession {
  readonly handle: AcpSessionHandle
  readonly appDataDir?: string
  readonly release: () => Promise<void>
  /**
   * True when the session temporarily borrowed a healthy retiring process because a
   * long-running task kept the previous generation busy past `softDrainGraceMs`.
   * Callers should release the handle once the turn settles instead of pinning it
   * for `idleEvictMs`, so the retiring process closes promptly after long work ends.
   */
  readonly borrowedFromRetiring?: boolean
}

export interface AcpPoolClientLike {
  readonly isConnected: boolean
  readonly activeSessionCount: number
  readonly inFlightTurnCount: number
  readonly cachedCatalog: AcpCatalogSnapshot | undefined
  openSession(options?: AcpStartOptions): Promise<AcpSessionHandle>
  cancelBackgroundSession?(sessionId: string, cwd?: string): Promise<void>
  close(): Promise<void>
}

export interface AcpPoolOpenSessionOptions {
  /**
   * When true (e.g. re-entrant same-host `peer ask`), allows borrowing a healthy
   * soft-retiring entry even past `softBorrowMaxWindowMs` and fails fast on a busy
   * hard-draining entry instead of deadlocking in drain wait, while strictly
   * preserving single-process `--app-data-dir` exclusivity.
   */
  readonly allowRetiringBorrow?: boolean
}

export interface AcpRuntimePoolOptions {
  readonly spec: ExternalRuntimeSpec
  readonly instanceScopeKey: string
  readonly idleEvictMs?: number
  /**
   * Grace window (ms) to wait for a soft-retiring process (hot-reload upgrade or env
   * drift) to finish draining before temporarily borrowing it so new sessions are not
   * starved behind a long-running turn. `0` borrows immediately when busy.
   */
  readonly softDrainGraceMs?: number
  /**
   * Hard upper bound (ms) from when a pool entry first entered soft retirement during
   * which new sessions may still soft-borrow it (`borrowedFromRetiring: true`). Once
   * exhausted, new sessions stop soft-borrowing and wait for active work to drain so
   * the retiring process exits cleanly under continuous traffic. Defaults to 5 minutes
   * (`300_000`); `<= 0` disables soft-borrowing immediately.
   */
  readonly softBorrowMaxWindowMs?: number
  /**
   * Upper bound (ms) to wait for a hard-retiring process (e.g. `invalidateProfile` or
   * incompatible legacy predecessor) to drain before failing with an actionable error.
   * `<= 0` disables the timeout (still abortable via `AbortSignal` and `disposeAll`).
   */
  readonly hardDrainTimeoutMs?: number
  /** Delay (ms) before emitting a slow-drain warning log while waiting on a retiring entry. */
  readonly drainWarnAfterMs?: number
  /**
   * Grace window (ms) after a replacement pooled process boots before explicitly
   * cancelling any previously crashed in-flight sessions that were not reclaimed by
   * controlled in-turn recovery. Defaults to 400ms.
   */
  readonly unclaimedCrashCancelGraceMs?: number
  readonly logger?: (message: string) => void
  readonly clientFactory?: (options: AcpRuntimeOptions) => AcpPoolClientLike
  readonly probeCatalogFn?: (options: AcpRuntimeOptions) => Promise<AcpCatalogSnapshot>
  readonly launchPlanResolver?: typeof resolveRuntimeLaunchPlan
  /**
   * Optional older-generation pool reclaimed across a hot-reload protocol upgrade.
   * Drained gracefully (without interrupting active turns) before spawning replacement
   * child processes on the same isolated `--app-data-dir`.
   */
  readonly predecessorPool?: AcpRuntimePool
}

interface PoolEntry {
  readonly key: string
  readonly profile?: ExternalRuntimeProfile
  readonly envFingerprint: string
  client: AcpPoolClientLike
  readonly agyIsolation?: AgyIsolationTarget
  pendingOpenCount: number
  idleTimer?: ReturnType<typeof setTimeout>
  crashCleanupTimer?: ReturnType<typeof setTimeout>
  bootCleanupScheduled?: boolean
  retired: boolean
  retiredAtMs?: number
  retireMode?: EntryRetireMode
  closing?: Promise<void>
  drainPromise?: Promise<void>
  resolveDrain?: () => void
}

interface UnclaimedCrashSession {
  readonly cwd: string
  readonly crashedAtMs: number
}

type DrainWaitOutcome = 'settled' | 'timeout' | 'aborted' | 'disposed'

function createAbortError(signal: AbortSignal, fallbackMessage: string): Error {
  if (signal.reason instanceof Error) return signal.reason
  const err = new Error(
    typeof signal.reason === 'string' && signal.reason.trim() ? signal.reason : fallbackMessage,
  )
  err.name = 'AbortError'
  return err
}

function waitForPromiseOrStop(
  promise: Promise<unknown>,
  opts: {
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
    readonly disposeSignal: AbortSignal
  },
): Promise<DrainWaitOutcome> {
  if (opts.disposeSignal.aborted) return Promise.resolve('disposed')
  if (opts.signal?.aborted) return Promise.resolve('aborted')
  if (opts.timeoutMs !== undefined && opts.timeoutMs <= 0) {
    return Promise.resolve('timeout')
  }

  return new Promise<DrainWaitOutcome>((resolve) => {
    let done = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const finish = (outcome: DrainWaitOutcome) => {
      if (done) return
      done = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      opts.disposeSignal.removeEventListener('abort', onDispose)
      opts.signal?.removeEventListener('abort', onAbort)
      resolve(outcome)
    }

    const onDispose = () => finish('disposed')
    const onAbort = () => finish('aborted')

    opts.disposeSignal.addEventListener('abort', onDispose, { once: true })
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    if (opts.timeoutMs !== undefined) {
      timer = setTimeout(() => finish('timeout'), opts.timeoutMs)
      timer.unref?.()
    }

    promise.then(
      () => finish('settled'),
      () => finish('settled'),
    )
  })
}

function formatEntryActivity(entry?: PoolEntry): string {
  if (!entry) return ''
  const pendingSuffix = entry.pendingOpenCount > 0 ? `, pendingOpens=${entry.pendingOpenCount}` : ''
  return ` (activeSessions=${entry.client.activeSessionCount}, inFlightTurns=${entry.client.inFlightTurnCount}${pendingSuffix})`
}

/**
 * Process pool for ACP runtimes that maintain a stateful on-disk conversation
 * database (e.g. Antigravity `agy acp`). Guarantees at most one live child
 * process per `(instanceScope, runtimeId, profileId)` with an isolated
 * `--app-data-dir`, eliminating cross-process "Resuming interrupted conversation"
 * races while multiplexing concurrent DSH sessions over one stdio server.
 */
export class AcpRuntimePool {
  readonly protocolVersion = ACP_POOL_PROTOCOL_VERSION
  private spec: ExternalRuntimeSpec
  private readonly instanceScopeKey: string
  private idleEvictMs: number
  private readonly softDrainGraceMs: number
  private readonly softBorrowMaxWindowMs: number
  private readonly hardDrainTimeoutMs: number
  private readonly drainWarnAfterMs: number
  private readonly unclaimedCrashCancelGraceMs: number
  private logger: (message: string) => void
  private readonly usesDefaultClientFactory: boolean
  private readonly usesDefaultProbeCatalogFn: boolean
  private readonly usesDefaultLaunchPlanResolver: boolean
  private clientFactory: (options: AcpRuntimeOptions) => AcpPoolClientLike
  private probeCatalogFn: (options: AcpRuntimeOptions) => Promise<AcpCatalogSnapshot>
  private launchPlanResolver: typeof resolveRuntimeLaunchPlan
  private readonly entries = new Map<string, PoolEntry>()
  private readonly retiring = new Map<string, Promise<void>>()
  private readonly unclaimedCrashSessions = new Map<string, Map<string, UnclaimedCrashSession>>()
  private readonly openingSessions = new Set<string>()
  private predecessorPool?: AcpRuntimePool
  private predecessorAttachedAtMs?: number
  private readonly predecessorDrainsByKey = new Map<string, Promise<void>>()
  private readonly predecessorRetiredAtByKey = new Map<string, number>()
  private predecessorFallbackDrain?: Promise<void>
  private readonly disposeAbort = new AbortController()
  private disposed = false

  constructor(options: AcpRuntimePoolOptions) {
    this.spec = options.spec
    this.instanceScopeKey = options.instanceScopeKey
    this.idleEvictMs = options.idleEvictMs ?? DEFAULT_POOL_IDLE_EVICT_MS
    this.softDrainGraceMs = Math.max(0, options.softDrainGraceMs ?? DEFAULT_SOFT_DRAIN_GRACE_MS)
    this.softBorrowMaxWindowMs =
      options.softBorrowMaxWindowMs !== undefined
        ? Math.max(0, options.softBorrowMaxWindowMs)
        : DEFAULT_SOFT_BORROW_MAX_WINDOW_MS
    this.hardDrainTimeoutMs = options.hardDrainTimeoutMs ?? DEFAULT_HARD_DRAIN_TIMEOUT_MS
    this.drainWarnAfterMs = Math.max(0, options.drainWarnAfterMs ?? DEFAULT_DRAIN_WARN_AFTER_MS)
    this.unclaimedCrashCancelGraceMs = Math.max(
      0,
      options.unclaimedCrashCancelGraceMs ?? DEFAULT_UNCLAIMED_CRASH_CANCEL_GRACE_MS,
    )
    this.logger = options.logger ?? (() => {})
    this.usesDefaultClientFactory = !options.clientFactory
    this.usesDefaultProbeCatalogFn = !options.probeCatalogFn
    this.usesDefaultLaunchPlanResolver = !options.launchPlanResolver
    this.clientFactory = options.clientFactory ?? ((opts) => new AcpRuntimeClient(opts))
    this.probeCatalogFn = options.probeCatalogFn ?? ((opts) => AcpRuntimeClient.probeCatalog(opts))
    this.launchPlanResolver = options.launchPlanResolver ?? resolveRuntimeLaunchPlan
    if (options.predecessorPool && !options.predecessorPool.isDisposed) {
      this.attachPredecessorPool(options.predecessorPool)
    }
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  private isEntryBusy(entry: PoolEntry): boolean {
    return (
      entry.pendingOpenCount > 0 ||
      entry.client.activeSessionCount > 0 ||
      entry.client.inFlightTurnCount > 0
    )
  }

  hasActiveWork(): boolean {
    if (this.predecessorDrainsByKey.size > 0 || this.predecessorFallbackDrain) {
      return true
    }
    if (this.predecessorPool && !this.predecessorPool.isDisposed && this.predecessorPool.hasActiveWork()) {
      return true
    }
    for (const entry of this.entries.values()) {
      if (this.isEntryBusy(entry)) {
        return true
      }
    }
    return false
  }

  hasActiveWorkForKey(key: string): boolean {
    if (this.predecessorFallbackDrain || this.predecessorDrainsByKey.has(key) || this.retiring.has(key)) {
      return true
    }
    const entry = this.entries.get(key)
    if (entry && (this.isEntryBusy(entry) || Boolean(entry.closing))) {
      return true
    }
    if (this.predecessorPool && !this.predecessorPool.isDisposed) {
      const predWithKeyCheck = this.predecessorPool as { hasActiveWorkForKey?: (k: string) => boolean }
      if (typeof predWithKeyCheck.hasActiveWorkForKey === 'function') {
        return predWithKeyCheck.hasActiveWorkForKey(key)
      }
      return this.predecessorPool.hasActiveWork()
    }
    return false
  }

  private getPredecessorRetiredAtMs(key: string): number | undefined {
    return (
      this.predecessorRetiredAtByKey.get(key) ??
      (this.predecessorFallbackDrain ? this.predecessorAttachedAtMs : undefined)
    )
  }

  /**
   * Returns the immutable timestamp when `key` first entered retirement (either in this pool
   * or an attached predecessor chain), enabling next-generation pools to honor the original
   * `softBorrowMaxWindowMs` budget across chained hot-reloads.
   */
  getEntryRetiredAtMs(key: string): number | undefined {
    const entry = this.entries.get(key)
    const entryRetiredAt = entry?.retired ? entry.retiredAtMs : undefined
    const predRetiredAt = this.getPredecessorRetiredAtMs(key)
    if (entryRetiredAt !== undefined && predRetiredAt !== undefined) {
      return Math.min(entryRetiredAt, predRetiredAt)
    }
    return entryRetiredAt ?? predRetiredAt
  }

  private isSoftBorrowBudgetExhausted(
    entry: Pick<PoolEntry, 'retiredAtMs'>,
    nowMs = Date.now(),
  ): boolean {
    if (this.softBorrowMaxWindowMs <= 0) return true
    if (entry.retiredAtMs === undefined) return false
    return nowMs - entry.retiredAtMs >= this.softBorrowMaxWindowMs
  }

  private isPredecessorSoftBorrowBudgetExhausted(key: string, nowMs = Date.now()): boolean {
    if (this.softBorrowMaxWindowMs <= 0) return true
    const retiredAtMs = this.getPredecessorRetiredAtMs(key)
    if (retiredAtMs === undefined) return false
    return nowMs - retiredAtMs >= this.softBorrowMaxWindowMs
  }

  /**
   * Rebinds spec/logger/idle timeout (and default client/launch factories) after a
   * compatible pool is reclaimed across a `workmate-runtimes` hot-reload swap without
   * interrupting live child processes. Any existing entry whose WorkMate runtime env
   * fingerprint drifted (e.g. new shims PATH or shell hook) is gracefully retired on idle.
   */
  rebindConfig(options: {
    readonly spec: ExternalRuntimeSpec
    readonly idleEvictMs?: number
    readonly logger?: (message: string) => void
    readonly clientFactory?: (options: AcpRuntimeOptions) => AcpPoolClientLike
    readonly probeCatalogFn?: (options: AcpRuntimeOptions) => Promise<AcpCatalogSnapshot>
    readonly launchPlanResolver?: typeof resolveRuntimeLaunchPlan
  }): void {
    this.spec = options.spec
    if (options.idleEvictMs !== undefined) {
      this.idleEvictMs = options.idleEvictMs
    }
    if (options.logger) {
      this.logger = options.logger
    }
    if (options.clientFactory && this.usesDefaultClientFactory) {
      this.clientFactory = options.clientFactory
    }
    if (options.probeCatalogFn && this.usesDefaultProbeCatalogFn) {
      this.probeCatalogFn = options.probeCatalogFn
    }
    if (options.launchPlanResolver && this.usesDefaultLaunchPlanResolver) {
      this.launchPlanResolver = options.launchPlanResolver
    }
    this.retireStaleEnvEntries()
  }

  /**
   * Retire live pool entries whose launch environment fingerprint no longer matches
   * the current runtime env contract (idle entries close immediately; busy entries
   * soft-retire so long-running turns finish without starving new sessions).
   */
  retireStaleEnvEntries(): number {
    let retiredCount = 0
    for (const entry of [...this.entries.values()]) {
      if (entry.retired || entry.closing) continue
      const currentPlan = this.launchPlanResolver(this.spec, entry.profile, {
        DSH_IN_AGENT_SESSION: '1',
      })
      const expectedFingerprint = computeRuntimeEnvFingerprint(currentPlan.env)
      if (entry.envFingerprint === expectedFingerprint) continue
      this.markEntryRetired(entry, 'soft')
      retiredCount += 1
    }
    return retiredCount
  }

  /**
   * Open or resume a multiplexed session on the shared pool process for
   * `(spec.id, profile?.id)`. Callers should close ONLY the returned handle
   * when the DSH session goes idle; the pool manages child process teardown.
   */
  async openSession(
    profile: ExternalRuntimeProfile | undefined,
    startOptions: AcpStartOptions,
    logger?: (message: string) => void,
    signal?: AbortSignal,
    openOptions?: AcpPoolOpenSessionOptions,
  ): Promise<OpenedPooledSession> {
    const key = poolKeyFor(this.spec.id, profile?.id)
    const effectiveLogger = logger ?? this.logger
    const allowRetiringBorrow = openOptions?.allowRetiringBorrow === true

    while (true) {
      this.assertActiveAndNotAborted(key, signal)

      if (this.predecessorDrainsByKey.has(key) || this.predecessorFallbackDrain) {
        const predStep = await this.waitOrBorrowPredecessor(
          key,
          profile,
          startOptions,
          effectiveLogger,
          signal,
          allowRetiringBorrow,
        )
        if (predStep.outcome === 'borrowed') return predStep.session
        if (predStep.outcome === 'retry') continue
      }

      const retiringTask = this.retiring.get(key)
      if (retiringTask) {
        await this.waitForDrain(retiringTask, {
          key,
          reason: 'closing pool process',
          signal,
          logger: effectiveLogger,
        })
        continue
      }

      const existing = this.entries.get(key)
      if (existing) {
        if (!existing.retired && !existing.closing) {
          return await this.openOnEntry(existing, startOptions, effectiveLogger, false, signal)
        }
        const entryStep = await this.waitOrBorrowExistingEntry(
          existing,
          startOptions,
          effectiveLogger,
          signal,
          allowRetiringBorrow,
        )
        if (entryStep.outcome === 'borrowed') return entryStep.session
        continue
      }

      this.assertActiveAndNotAborted(key, signal)
      const created = this.createEntry(key, profile, effectiveLogger)
      return await this.openOnEntry(created, startOptions, effectiveLogger, false, signal)
    }
  }

  /**
   * Temporarily borrow a healthy, still-connected soft-retiring entry for `profile`
   * during a cross-generation hot-reload drain so new sessions on the same profile
   * are not starved behind a long-running turn. Returns `undefined` when no healthy
   * soft-retiring entry is available (or if it closed mid-open).
   */
  async openSessionOnRetiringEntry(
    profile: ExternalRuntimeProfile | undefined,
    startOptions: AcpStartOptions,
    logger?: (message: string) => void,
    signal?: AbortSignal,
    openOptions?: AcpPoolOpenSessionOptions,
  ): Promise<OpenedPooledSession | undefined> {
    if (this.disposed || signal?.aborted) return undefined
    const key = poolKeyFor(this.spec.id, profile?.id)
    const effectiveLogger = logger ?? this.logger
    const allowRetiringBorrow = openOptions?.allowRetiringBorrow === true
    const entry = this.entries.get(key)
    if (entry && entry.retired && !entry.closing) {
      if (entry.retireMode === 'hard' && this.isEntryBusy(entry) && allowRetiringBorrow) {
        effectiveLogger(
          `[workmate-runtimes] ACP pool "${key}" retiring entry is hard-draining${formatEntryActivity(entry)}; failing fast for re-entrant session instead of waiting for drain`,
        )
        throw new Error(`ACP pool "${key}" entry is hard-draining; retry or use peer handoff`)
      }
      if (entry.retireMode === 'soft' && entry.client.isConnected) {
        const nowMs = Date.now()
        if (!allowRetiringBorrow && this.isSoftBorrowBudgetExhausted(entry, nowMs)) {
          const elapsedMs =
            entry.retiredAtMs !== undefined ? Math.max(0, nowMs - entry.retiredAtMs) : 0
          effectiveLogger(
            `[workmate-runtimes] ACP pool "${key}" soft-borrow window (${this.softBorrowMaxWindowMs}ms) exhausted after ${elapsedMs}ms${formatEntryActivity(entry)}; declining soft-borrow to let retiring process drain`,
          )
          return undefined
        }
        try {
          const borrowed = await this.openOnEntry(entry, startOptions, effectiveLogger, true, signal)
          if (allowRetiringBorrow && this.isSoftBorrowBudgetExhausted(entry, nowMs)) {
            const elapsedMs =
              entry.retiredAtMs !== undefined ? Math.max(0, nowMs - entry.retiredAtMs) : 0
            effectiveLogger(
              `[workmate-runtimes] ACP pool "${key}" re-entrant caller bypassed soft-borrow window (${this.softBorrowMaxWindowMs}ms, elapsed=${elapsedMs}ms)${formatEntryActivity(entry)} on healthy retiring process`,
            )
          }
          return borrowed
        } catch (err) {
          if (!entry.client.isConnected || Boolean(entry.closing)) {
            return undefined
          }
          throw err
        }
      }
    }
    const pred = this.predecessorPool as
      | {
          openSessionOnRetiringEntry?: (
            p: ExternalRuntimeProfile | undefined,
            opts: AcpStartOptions,
            log?: (message: string) => void,
            sig?: AbortSignal,
            openOpts?: AcpPoolOpenSessionOptions,
          ) => Promise<OpenedPooledSession | undefined>
        }
      | undefined
    if (pred && typeof pred.openSessionOnRetiringEntry === 'function') {
      const nowMs = Date.now()
      if (!allowRetiringBorrow && this.isPredecessorSoftBorrowBudgetExhausted(key, nowMs)) {
        const retiredAtMs = this.getPredecessorRetiredAtMs(key)
        const elapsedMs = retiredAtMs !== undefined ? Math.max(0, nowMs - retiredAtMs) : 0
        effectiveLogger(
          `[workmate-runtimes] ACP pool "${key}" predecessor soft-borrow window (${this.softBorrowMaxWindowMs}ms) exhausted after ${elapsedMs}ms; declining soft-borrow to let predecessor drain`,
        )
        return undefined
      }
      return await pred.openSessionOnRetiringEntry(
        profile,
        startOptions,
        effectiveLogger,
        signal,
        openOptions,
      )
    }
    return undefined
  }

  /**
   * Probe available models without ever spawning a second process against a
   * pool's active `appDataDir`. Reuses the live pool's cached catalog when
   * connected, otherwise probes in an ephemeral isolated directory cleaned up
   * immediately on exit.
   */
  async probeCatalog(profile?: ExternalRuntimeProfile): Promise<AcpCatalogSnapshot> {
    const key = poolKeyFor(this.spec.id, profile?.id)
    const existing = this.entries.get(key)
    if (existing && !existing.retired && existing.client.isConnected && existing.client.cachedCatalog) {
      return existing.client.cachedCatalog
    }

    const ephemeralTag = randomBytes(4).toString('hex')
    const { runtimeOptions, cleanupDir } = this.buildRuntimeOptions(profile, {
      ephemeralTag,
      isProbe: true,
    })
    try {
      return await this.probeCatalogFn(runtimeOptions)
    } finally {
      if (cleanupDir) {
        try {
          rmSync(cleanupDir, { recursive: true, force: true })
        } catch {
          // Best-effort cleanup of ephemeral probe directory.
        }
      }
    }
  }

  /**
   * Marks a crashed external session as intentionally abandoned (e.g. recovery cap
   * reached or turn aborted) so the replacement process cancels any server-side
   * background auto-resume instead of letting it run unmanaged.
   */
  markCrashSessionAbandoned(
    profile: ExternalRuntimeProfile | undefined,
    sessionId: string,
    cwd?: string,
  ): void {
    const cleanId = sessionId.trim()
    if (!cleanId || this.disposed) return
    const key = poolKeyFor(this.spec.id, profile?.id)
    this.recordUnclaimedCrashSession(key, cleanId, cwd?.trim() || homedir())
    const liveEntry = this.entries.get(key)
    if (liveEntry && !liveEntry.closing && liveEntry.client.isConnected) {
      if (liveEntry.crashCleanupTimer) return
      void this.flushUnclaimedCrashSessionsOnEntry(liveEntry, this.logger)
    }
  }

  /**
   * Retire the pool entry for a modified or deleted profile. Active turns finish
   * gracefully; once idle, the old process closes before any replacement spawns.
   */
  async invalidateProfile(profileId?: string): Promise<void> {
    const key = poolKeyFor(this.spec.id, profileId)
    const entry = this.entries.get(key)
    if (!entry) return
    const closeTask = this.markEntryRetired(entry, 'hard')
    if (entry.closing) {
      await closeTask
    }
  }

  /**
   * Gracefully retire every live entry independently per pool key without interrupting
   * active turns. Idle entries close immediately; busy entries drain per key so
   * unrelated profiles never wait on each other.
   */
  retireAllEntriesByKey(mode: EntryRetireMode = 'hard'): ReadonlyMap<string, Promise<void>> {
    const drains = new Map<string, Promise<void>>()

    for (const [key, task] of this.predecessorDrainsByKey.entries()) {
      drains.set(key, task)
    }
    for (const [key, task] of this.retiring.entries()) {
      const existing = drains.get(key)
      drains.set(
        key,
        existing ? Promise.allSettled([existing, task]).then(() => {}) : task,
      )
    }
    for (const entry of [...this.entries.values()]) {
      const task = this.markEntryRetired(entry, mode)
      const existing = drains.get(entry.key)
      drains.set(
        entry.key,
        existing ? Promise.allSettled([existing, task]).then(() => {}) : task,
      )
    }
    return drains
  }

  /**
   * Gracefully retire all currently live entries without interrupting active turns.
   * Idle entries close immediately; busy entries close as soon as their last session releases.
   */
  async retireAllEntries(mode: EntryRetireMode = 'hard'): Promise<void> {
    const tasks = [...this.retireAllEntriesByKey(mode).values()]
    if (this.predecessorFallbackDrain) {
      tasks.push(this.predecessorFallbackDrain)
    }
    await Promise.all(tasks)
  }

  async disposeAll(): Promise<void> {
    this.disposed = true
    this.disposeAbort.abort(new Error(`ACP pool for "${this.spec.id}" has been disposed`))
    const predecessor = this.predecessorPool
    this.predecessorPool = undefined
    this.predecessorAttachedAtMs = undefined
    this.predecessorDrainsByKey.clear()
    this.predecessorRetiredAtByKey.clear()
    this.predecessorFallbackDrain = undefined
    this.unclaimedCrashSessions.clear()
    this.openingSessions.clear()
    const current = [...this.entries.values()]
    this.entries.clear()
    await Promise.all([
      ...current.map((entry) => {
        entry.retired = true
        entry.retiredAtMs ??= Date.now()
        entry.retireMode = 'hard'
        this.clearIdleTimer(entry)
        this.clearCrashCleanupTimer(entry)
        return this.closeEntry(entry)
      }),
      ...(predecessor && !predecessor.isDisposed
        ? [predecessor.disposeAll().catch(() => {})]
        : []),
    ])
  }

  private markEntryRetired(entry: PoolEntry, mode: EntryRetireMode): Promise<void> {
    if (!entry.retired) {
      entry.retired = true
      entry.retiredAtMs = Date.now()
    } else if (entry.retiredAtMs === undefined) {
      entry.retiredAtMs = Date.now()
    }
    // Never downgrade an explicit hard retirement (e.g. profile credential edit) to soft,
    // and never reset `retiredAtMs` on repeated soft retirements (prevents livelock).
    entry.retireMode = entry.retireMode === 'hard' || mode === 'hard' ? 'hard' : 'soft'
    this.clearIdleTimer(entry)
    if (entry.closing) {
      return entry.closing
    }
    if (!this.isEntryBusy(entry)) {
      return this.closeEntry(entry)
    }
    return this.ensureDrainPromise(entry)
  }

  private async disposePredecessor(predecessor: AcpRuntimePool): Promise<void> {
    try {
      if (!predecessor.isDisposed) {
        await predecessor.disposeAll().catch(() => {})
      }
    } finally {
      if (this.predecessorPool === predecessor) {
        this.predecessorPool = undefined
        this.predecessorAttachedAtMs = undefined
      }
    }
  }

  private attachPredecessorPool(predecessor: AcpRuntimePool): void {
    const attachedAtMs = Date.now()
    this.predecessorPool = predecessor
    this.predecessorAttachedAtMs = attachedAtMs

    const perKeyCapable = predecessor as {
      retireAllEntriesByKey?: (mode?: EntryRetireMode) => ReadonlyMap<string, Promise<void>>
      retireAllEntries?: (mode?: EntryRetireMode) => Promise<void>
      getEntryRetiredAtMs?: (key: string) => number | undefined
    }
    if (typeof perKeyCapable.retireAllEntriesByKey === 'function') {
      const perKeyDrains = perKeyCapable.retireAllEntriesByKey('soft')
      if (perKeyDrains.size === 0) {
        void this.disposePredecessor(predecessor)
        return
      }
      const trackedTasks: Promise<void>[] = []
      for (const [key, rawDrain] of perKeyDrains.entries()) {
        const inheritedRetiredAt =
          typeof perKeyCapable.getEntryRetiredAtMs === 'function'
            ? perKeyCapable.getEntryRetiredAtMs(key)
            : undefined
        const effectiveRetiredAt =
          inheritedRetiredAt !== undefined
            ? Math.min(attachedAtMs, inheritedRetiredAt)
            : attachedAtMs
        if (!this.predecessorRetiredAtByKey.has(key)) {
          this.predecessorRetiredAtByKey.set(key, effectiveRetiredAt)
        }
        const tracked = rawDrain
          .catch(() => {})
          .finally(() => {
            if (this.predecessorDrainsByKey.get(key) === tracked) {
              this.predecessorDrainsByKey.delete(key)
              this.predecessorRetiredAtByKey.delete(key)
            }
          })
        this.predecessorDrainsByKey.set(key, tracked)
        trackedTasks.push(tracked)
      }
      void Promise.allSettled(trackedTasks).finally(() => {
        void this.disposePredecessor(predecessor)
      })
      return
    }

    // Minimal predecessor stub lacking `retireAllEntriesByKey`: retire or dispose directly.
    const fallbackDrain: Promise<void> = (async () => {
      if (typeof perKeyCapable.retireAllEntries === 'function') {
        await perKeyCapable.retireAllEntries('hard').catch(() => {})
      }
      await this.disposePredecessor(predecessor)
    })().finally(() => {
      if (this.predecessorFallbackDrain === fallbackDrain) {
        this.predecessorFallbackDrain = undefined
      }
    })
    this.predecessorFallbackDrain = fallbackDrain
  }

  private ensureDrainPromise(entry: PoolEntry): Promise<void> {
    if (!entry.drainPromise) {
      entry.drainPromise = new Promise<void>((resolve) => {
        entry.resolveDrain = resolve
      })
    }
    return entry.drainPromise
  }

  private assertActiveAndNotAborted(key: string, signal?: AbortSignal): void {
    if (this.disposed) {
      throw new Error(`ACP pool for "${this.spec.id}" has been disposed`)
    }
    if (signal?.aborted) {
      throw createAbortError(signal, `ACP session open for "${key}" was aborted`)
    }
  }

  private async waitForDrain(
    drainTask: Promise<unknown>,
    opts: {
      readonly key: string
      readonly reason: string
      readonly signal?: AbortSignal
      readonly logger: (message: string) => void
      readonly entry?: PoolEntry
    },
  ): Promise<void> {
    let warnTimer: ReturnType<typeof setTimeout> | undefined
    if (this.drainWarnAfterMs > 0) {
      warnTimer = setTimeout(() => {
        warnTimer = undefined
        opts.logger(
          `[workmate-runtimes] ACP pool "${opts.key}" is still waiting for ${opts.reason} after ${this.drainWarnAfterMs}ms${formatEntryActivity(opts.entry)}`,
        )
      }, this.drainWarnAfterMs)
      warnTimer.unref?.()
    }

    try {
      const outcome = await waitForPromiseOrStop(drainTask, {
        ...(this.hardDrainTimeoutMs > 0 ? { timeoutMs: this.hardDrainTimeoutMs } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
        disposeSignal: this.disposeAbort.signal,
      })
      if (outcome === 'disposed' || this.disposed) {
        throw new Error(`ACP pool for "${this.spec.id}" has been disposed`)
      }
      if (outcome === 'aborted' && opts.signal) {
        throw createAbortError(
          opts.signal,
          `ACP session open for "${opts.key}" was aborted while waiting for ${opts.reason}`,
        )
      }
      if (outcome === 'timeout') {
        throw new Error(
          `Timed out after ${this.hardDrainTimeoutMs}ms waiting for ACP pool "${opts.key}" (${opts.reason}) to drain${formatEntryActivity(opts.entry)}`,
        )
      }
    } finally {
      if (warnTimer) {
        clearTimeout(warnTimer)
        warnTimer = undefined
      }
    }
  }

  private async waitForSoftDrainGrace(
    drainTask: Promise<unknown>,
    key: string,
    reason: string,
    signal?: AbortSignal,
  ): Promise<'settled' | 'expired'> {
    const grace = await waitForPromiseOrStop(drainTask, {
      timeoutMs: this.softDrainGraceMs,
      ...(signal ? { signal } : {}),
      disposeSignal: this.disposeAbort.signal,
    })
    if (grace === 'disposed' || this.disposed) {
      throw new Error(`ACP pool for "${this.spec.id}" has been disposed`)
    }
    if (grace === 'aborted' && signal) {
      throw createAbortError(signal, `ACP session open for "${key}" was aborted while waiting for ${reason}`)
    }
    return grace === 'settled' ? 'settled' : 'expired'
  }

  private async waitOrBorrowPredecessor(
    key: string,
    profile: ExternalRuntimeProfile | undefined,
    startOptions: AcpStartOptions,
    logger: (message: string) => void,
    signal?: AbortSignal,
    allowRetiringBorrow = false,
  ): Promise<
    | { readonly outcome: 'ready' }
    | { readonly outcome: 'retry' }
    | { readonly outcome: 'borrowed'; readonly session: OpenedPooledSession }
  > {
    const keyDrain = this.predecessorDrainsByKey.get(key) ?? this.predecessorFallbackDrain
    if (!keyDrain) return { outcome: 'ready' }

    const pred = this.predecessorPool
    const canSoftBorrow = Boolean(
      pred && !pred.isDisposed && typeof pred.openSessionOnRetiringEntry === 'function',
    )

    if (canSoftBorrow && pred) {
      if (allowRetiringBorrow) {
        const borrowed = await pred.openSessionOnRetiringEntry(
          profile,
          startOptions,
          logger,
          signal,
          { allowRetiringBorrow: true },
        )
        if (borrowed) {
          logger(
            `[workmate-runtimes] ACP pool "${key}" re-entrant caller borrowing healthy retiring predecessor process to prevent drain deadlock`,
          )
          return { outcome: 'borrowed', session: borrowed }
        }
      } else if (this.isPredecessorSoftBorrowBudgetExhausted(key)) {
        const retiredAtMs = this.getPredecessorRetiredAtMs(key)
        const elapsedMs = retiredAtMs !== undefined ? Math.max(0, Date.now() - retiredAtMs) : 0
        logger(
          `[workmate-runtimes] ACP pool "${key}" predecessor soft-borrow window (${this.softBorrowMaxWindowMs}ms) exhausted after ${elapsedMs}ms; waiting for predecessor to drain before launching next generation`,
        )
      } else {
        const grace = await this.waitForSoftDrainGrace(
          keyDrain,
          key,
          'predecessor pool drain',
          signal,
        )
        if (grace === 'settled') return { outcome: 'retry' }
        if (this.isPredecessorSoftBorrowBudgetExhausted(key)) {
          const retiredAtMs = this.getPredecessorRetiredAtMs(key)
          const elapsedMs = retiredAtMs !== undefined ? Math.max(0, Date.now() - retiredAtMs) : 0
          logger(
            `[workmate-runtimes] ACP pool "${key}" predecessor soft-borrow window (${this.softBorrowMaxWindowMs}ms) exhausted after ${elapsedMs}ms; waiting for predecessor to drain before launching next generation`,
          )
        } else {
          const borrowed = await pred.openSessionOnRetiringEntry(
            profile,
            startOptions,
            logger,
            signal,
          )
          if (borrowed) {
            logger(
              `[workmate-runtimes] ACP pool "${key}" predecessor still draining active work after ${this.softDrainGraceMs}ms; temporarily reusing healthy retiring process so new session is not blocked`,
            )
            return { outcome: 'borrowed', session: borrowed }
          }
        }
      }
    }

    await this.waitForDrain(keyDrain, {
      key,
      reason: 'predecessor pool upgrade',
      signal,
      logger,
    })
    return { outcome: 'retry' }
  }

  private async waitOrBorrowExistingEntry(
    entry: PoolEntry,
    startOptions: AcpStartOptions,
    logger: (message: string) => void,
    signal?: AbortSignal,
    allowRetiringBorrow = false,
  ): Promise<
    | { readonly outcome: 'retry' }
    | { readonly outcome: 'borrowed'; readonly session: OpenedPooledSession }
  > {
    if (!entry.retired && !entry.closing) {
      return { outcome: 'retry' }
    }
    if (entry.closing) {
      await this.waitForDrain(entry.closing, {
        key: entry.key,
        reason: 'closing pool process',
        signal,
        logger,
        entry,
      })
      return { outcome: 'retry' }
    }
    if (!this.isEntryBusy(entry)) {
      await this.closeEntry(entry)
      return { outcome: 'retry' }
    }

    if (entry.retireMode === 'hard' && allowRetiringBorrow) {
      logger(
        `[workmate-runtimes] ACP pool "${entry.key}" entry is hard-draining${formatEntryActivity(entry)}; failing fast for re-entrant session instead of waiting for drain`,
      )
      throw new Error(`ACP pool "${entry.key}" entry is hard-draining; retry or use peer handoff`)
    }

    const drainTask = this.ensureDrainPromise(entry)
    if (entry.retireMode === 'soft' && entry.client.isConnected) {
      if (allowRetiringBorrow) {
        try {
          const session = await this.openOnEntry(entry, startOptions, logger, true, signal)
          const elapsedMs =
            entry.retiredAtMs !== undefined ? Math.max(0, Date.now() - entry.retiredAtMs) : 0
          logger(
            `[workmate-runtimes] ACP pool "${entry.key}" re-entrant caller borrowing healthy soft-retiring process (retired ${elapsedMs}ms ago${formatEntryActivity(entry)}) to prevent drain deadlock`,
          )
          return { outcome: 'borrowed', session }
        } catch (err) {
          if (!entry.client.isConnected || Boolean(entry.closing)) {
            return { outcome: 'retry' }
          }
          throw err
        }
      }
      if (this.isSoftBorrowBudgetExhausted(entry)) {
        const elapsedMs =
          entry.retiredAtMs !== undefined ? Math.max(0, Date.now() - entry.retiredAtMs) : 0
        logger(
          `[workmate-runtimes] ACP pool "${entry.key}" soft-borrow window (${this.softBorrowMaxWindowMs}ms) exhausted after ${elapsedMs}ms${formatEntryActivity(entry)}; waiting for retiring process to drain`,
        )
      } else {
        const grace = await this.waitForSoftDrainGrace(
          drainTask,
          entry.key,
          'retiring pool entry',
          signal,
        )
        if (grace === 'settled') return { outcome: 'retry' }
        if (this.isSoftBorrowBudgetExhausted(entry)) {
          const elapsedMs =
            entry.retiredAtMs !== undefined ? Math.max(0, Date.now() - entry.retiredAtMs) : 0
          logger(
            `[workmate-runtimes] ACP pool "${entry.key}" soft-borrow window (${this.softBorrowMaxWindowMs}ms) exhausted after ${elapsedMs}ms${formatEntryActivity(entry)}; waiting for retiring process to drain`,
          )
        } else if (
          entry.retireMode === 'soft' &&
          !entry.closing &&
          entry.client.isConnected &&
          this.entries.get(entry.key) === entry
        ) {
          try {
            const session = await this.openOnEntry(entry, startOptions, logger, true, signal)
            logger(
              `[workmate-runtimes] ACP pool "${entry.key}" still draining active work after ${this.softDrainGraceMs}ms${formatEntryActivity(entry)}; temporarily reusing healthy retiring process so new session is not blocked`,
            )
            return { outcome: 'borrowed', session }
          } catch (err) {
            if (!entry.client.isConnected || Boolean(entry.closing)) {
              return { outcome: 'retry' }
            }
            throw err
          }
        }
      }
    }

    await this.waitForDrain(drainTask, {
      key: entry.key,
      reason: entry.retireMode === 'hard' ? 'profile invalidation drain' : 'retiring pool drain',
      signal,
      logger,
      entry,
    })
    return { outcome: 'retry' }
  }

  private createEntry(
    key: string,
    profile: ExternalRuntimeProfile | undefined,
    logger: (message: string) => void,
  ): PoolEntry {
    let entryRef: PoolEntry | undefined
    const { runtimeOptions, agyIsolation } = this.buildRuntimeOptions(profile, {
      isProbe: false,
      logger,
      onUnexpectedExit: (event) => {
        if (entryRef) {
          this.handleEntryUnexpectedExit(entryRef, event, logger)
        }
      },
    })
    const client = this.clientFactory(runtimeOptions)
    const entry: PoolEntry = {
      key,
      ...(profile ? { profile } : {}),
      envFingerprint: computeRuntimeEnvFingerprint(runtimeOptions.env ?? {}),
      client,
      ...(agyIsolation ? { agyIsolation } : {}),
      pendingOpenCount: 0,
      retired: false,
    }
    entryRef = entry
    this.entries.set(key, entry)
    return entry
  }

  private async openOnEntry(
    entry: PoolEntry,
    startOptions: AcpStartOptions,
    logger: (message: string) => void,
    borrowedFromRetiring: boolean,
    signal?: AbortSignal,
  ): Promise<OpenedPooledSession> {
    this.clearIdleTimer(entry)
    this.claimCrashSession(entry.key, startOptions.sessionId)
    const openingKey = startOptions.sessionId ? `${entry.key}\0${startOptions.sessionId}` : undefined
    if (openingKey) {
      this.openingSessions.add(openingKey)
    }

    if (entry.agyIsolation && startOptions.sessionId) {
      migrateLegacyAgySession(
        entry.agyIsolation.geminiDir,
        entry.agyIsolation.appDataDirName,
        startOptions.sessionId,
        logger,
      )
    }

    const appDataDir = entry.agyIsolation
      ? join(entry.agyIsolation.geminiDir, entry.agyIsolation.appDataDirName)
      : undefined

    entry.pendingOpenCount += 1
    let pendingOpenTracked = true
    const releasePendingOpen = () => {
      if (!pendingOpenTracked) return
      pendingOpenTracked = false
      entry.pendingOpenCount = Math.max(0, entry.pendingOpenCount - 1)
    }

    try {
      const handle = await entry.client.openSession(startOptions)
      this.claimCrashSession(entry.key, handle.sessionId)
      if (this.disposed) {
        await handle.close().catch(() => {})
        throw new Error(`ACP pool for "${this.spec.id}" has been disposed`)
      }
      if (signal?.aborted) {
        await handle.close().catch(() => {})
        throw createAbortError(signal, `ACP session open for "${entry.key}" was aborted`)
      }
      this.scheduleUnclaimedCrashCleanup(entry, logger)
      let released = false
      return {
        handle,
        ...(appDataDir ? { appDataDir } : {}),
        ...(borrowedFromRetiring ? { borrowedFromRetiring: true } : {}),
        release: async () => {
          if (released) return
          released = true
          await handle.close().catch(() => {})
          this.onSessionReleased(entry)
        },
      }
    } catch (err) {
      releasePendingOpen()
      const shouldEvictEntry =
        !this.isEntryBusy(entry) &&
        (!entry.client.isConnected ||
          !entry.client.cachedCatalog ||
          isAcpAuthError(err) ||
          isAuthRequired(err))
      if (shouldEvictEntry) {
        entry.retired = true
        entry.retiredAtMs ??= Date.now()
        entry.retireMode = 'hard'
        await this.closeEntry(entry)
      } else {
        this.onSessionReleased(entry)
      }
      throw err
    } finally {
      releasePendingOpen()
      if (openingKey) {
        this.openingSessions.delete(openingKey)
      }
    }
  }

  private buildRuntimeOptions(
    profile: ExternalRuntimeProfile | undefined,
    opts: {
      readonly ephemeralTag?: string
      readonly isProbe: boolean
      readonly logger?: (message: string) => void
      readonly onUnexpectedExit?: (event: AcpUnexpectedExitEvent) => void
    },
  ): {
    readonly runtimeOptions: AcpRuntimeOptions
    readonly cleanupDir?: string
    readonly agyIsolation?: AgyIsolationTarget
  } {
    const extraEnv: Record<string, string> = opts.isProbe ? {} : { DSH_IN_AGENT_SESSION: '1' }
    const plan: ResolvedRuntimeLaunchPlan = this.launchPlanResolver(this.spec, profile, extraEnv)
    // Never leak a host/parent DSH_SESSION_ID or ANTIGRAVITY_CONVERSATION_ID into a shared
    // multiplexed pool process; each session's own tools receive ANTIGRAVITY_CONVERSATION_ID
    // per conversation from the ACP server and resolve back via externalRuntimes.
    const env: NodeJS.ProcessEnv = { ...plan.env }
    delete env.DSH_SESSION_ID
    delete env.WORKMATE_SESSION_PROOF
    delete env.ANTIGRAVITY_CONVERSATION_ID
    delete env.ANTIGRAVITY_TRAJECTORY_ID
    let args = [...plan.args]
    let cleanupDir: string | undefined
    let agyIsolation: AgyIsolationTarget | undefined

    if (this.spec.id === 'agy' && !hasAgyDataDirFlag(args)) {
      const appDataDirName = buildAgyIsolatedAppDataDirName(
        this.instanceScopeKey,
        profile?.id,
        opts.ephemeralTag,
      )
      const geminiDir = resolveAgyGeminiDir(env)
      syncAgyBaseSettings(geminiDir, appDataDirName)
      if (shouldSyncAgyOAuthToken(plan.authMethodId)) {
        syncAgyOAuthToken(geminiDir, appDataDirName)
      }
      args = [...args, '--app-data-dir', appDataDirName]
      if (opts.ephemeralTag) {
        cleanupDir = join(geminiDir, appDataDirName)
      } else {
        agyIsolation = { geminiDir, appDataDirName }
      }
    }

    const explicitAppDataDir = agyIsolation
      ? join(agyIsolation.geminiDir, agyIsolation.appDataDirName)
      : cleanupDir
    const readExitDiagnostics =
      this.spec.id === 'agy'
        ? (ctx: { readonly pid?: number }) =>
            readAgyExitLogDiagnostics({
              ...(ctx.pid !== undefined ? { pid: ctx.pid } : {}),
              ...(explicitAppDataDir ? { appDataDir: explicitAppDataDir } : {}),
              args,
              env,
            })
        : undefined

    const runtimeOptions: AcpRuntimeOptions = {
      cwd: homedir(),
      command: plan.command,
      args,
      env,
      ...(plan.authMethodId ? { authMethodId: plan.authMethodId } : {}),
      ...(plan.sessionMeta ? { sessionMeta: plan.sessionMeta } : {}),
      logger: opts.logger ?? this.logger,
      ...(readExitDiagnostics ? { readExitDiagnostics } : {}),
      ...(opts.onUnexpectedExit ? { onUnexpectedExit: opts.onUnexpectedExit } : {}),
    }
    return {
      runtimeOptions,
      ...(cleanupDir ? { cleanupDir } : {}),
      ...(agyIsolation ? { agyIsolation } : {}),
    }
  }

  private pruneExpiredCrashSessions(
    key: string,
    nowMs = Date.now(),
  ): Map<string, UnclaimedCrashSession> | undefined {
    const bucket = this.unclaimedCrashSessions.get(key)
    if (!bucket) return undefined
    for (const [sid, info] of bucket.entries()) {
      if (nowMs - info.crashedAtMs > UNCLAIMED_CRASH_SESSION_TTL_MS) {
        bucket.delete(sid)
      }
    }
    if (bucket.size === 0) {
      this.unclaimedCrashSessions.delete(key)
      return undefined
    }
    return bucket
  }

  private recordUnclaimedCrashSession(key: string, sessionId: string, cwd: string): void {
    const nowMs = Date.now()
    let bucket = this.pruneExpiredCrashSessions(key, nowMs)
    if (!bucket) {
      bucket = new Map<string, UnclaimedCrashSession>()
      this.unclaimedCrashSessions.set(key, bucket)
    }
    bucket.delete(sessionId)
    bucket.set(sessionId, { cwd, crashedAtMs: nowMs })
    while (bucket.size > MAX_UNCLAIMED_CRASH_SESSIONS_PER_KEY) {
      const oldest = bucket.keys().next().value
      if (oldest === undefined) break
      bucket.delete(oldest)
    }
  }

  private claimCrashSession(key: string, sessionId: string | undefined): void {
    const cleanId = sessionId?.trim()
    if (!cleanId) return
    const bucket = this.unclaimedCrashSessions.get(key)
    if (!bucket) return
    bucket.delete(cleanId)
    if (bucket.size === 0) {
      this.unclaimedCrashSessions.delete(key)
    }
  }

  private handleEntryUnexpectedExit(
    entry: PoolEntry,
    event: AcpUnexpectedExitEvent,
    logger: (message: string) => void,
  ): void {
    if (this.disposed) return
    const inFlightIds = event.inFlightSessions.map((s) => s.sessionId)
    logger(
      `[workmate-runtimes] ACP pool "${entry.key}" child exited unexpectedly (inFlight=${inFlightIds.length}): ${event.error.message}`,
    )
    for (const ref of event.inFlightSessions) {
      this.recordUnclaimedCrashSession(entry.key, ref.sessionId, ref.cwd)
    }
    if (!entry.closing) {
      entry.retired = true
      entry.retiredAtMs ??= Date.now()
      entry.retireMode = 'hard'
      void this.closeEntry(entry)
    }
  }

  private scheduleUnclaimedCrashCleanup(entry: PoolEntry, logger: (message: string) => void): void {
    if (entry.bootCleanupScheduled || this.disposed || entry.closing) return
    const bucket = this.pruneExpiredCrashSessions(entry.key)
    if (!bucket || bucket.size === 0) return
    entry.bootCleanupScheduled = true
    const runFlush = () => {
      entry.crashCleanupTimer = undefined
      void this.flushUnclaimedCrashSessionsOnEntry(entry, logger)
    }
    if (this.unclaimedCrashCancelGraceMs <= 0) {
      runFlush()
      return
    }
    entry.crashCleanupTimer = setTimeout(runFlush, this.unclaimedCrashCancelGraceMs)
    entry.crashCleanupTimer.unref?.()
  }

  private async flushUnclaimedCrashSessionsOnEntry(
    entry: PoolEntry,
    logger: (message: string) => void,
  ): Promise<void> {
    if (this.disposed || entry.closing || !entry.client.isConnected) return
    if (typeof entry.client.cancelBackgroundSession !== 'function') return
    const bucket = this.pruneExpiredCrashSessions(entry.key)
    if (!bucket || bucket.size === 0) return
    const toCancel = [...bucket.entries()]
    bucket.clear()
    this.unclaimedCrashSessions.delete(entry.key)
    for (const [sessionId, info] of toCancel) {
      if (this.openingSessions.has(`${entry.key}\0${sessionId}`)) {
        continue
      }
      if (this.disposed || entry.closing || !entry.client.isConnected) {
        this.recordUnclaimedCrashSession(entry.key, sessionId, info.cwd)
        continue
      }
      try {
        await entry.client.cancelBackgroundSession(sessionId, info.cwd)
        logger(
          `[workmate-runtimes] ACP pool "${entry.key}" cancelled unclaimed crashed session ${sessionId} on replacement process boot`,
        )
      } catch (err) {
        // Non-fatal: background session may already be gone or idle on the replacement server.
        logger(
          `[workmate-runtimes] ACP pool "${entry.key}" failed to cancel unclaimed crashed session ${sessionId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
  }

  private clearCrashCleanupTimer(entry: PoolEntry): void {
    if (entry.crashCleanupTimer) {
      clearTimeout(entry.crashCleanupTimer)
      entry.crashCleanupTimer = undefined
    }
  }

  private onSessionReleased(entry: PoolEntry): void {
    if (entry.closing) return
    if (entry.retired) {
      if (!this.isEntryBusy(entry)) {
        void this.closeEntry(entry)
      }
      return
    }
    if (!this.isEntryBusy(entry)) {
      this.armIdleTimer(entry)
    }
  }

  private armIdleTimer(entry: PoolEntry): void {
    this.clearIdleTimer(entry)
    if (this.idleEvictMs <= 0 || this.disposed) return
    entry.idleTimer = setTimeout(() => {
      entry.idleTimer = undefined
      if (!this.isEntryBusy(entry)) {
        void this.closeEntry(entry)
      }
    }, this.idleEvictMs)
    entry.idleTimer.unref?.()
  }

  private clearIdleTimer(entry: PoolEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer)
      entry.idleTimer = undefined
    }
  }

  private closeEntry(entry: PoolEntry): Promise<void> {
    if (entry.closing) return entry.closing
    this.clearIdleTimer(entry)
    this.clearCrashCleanupTimer(entry)
    if (this.entries.get(entry.key) === entry) {
      this.entries.delete(entry.key)
    }
    const task = entry.client
      .close()
      .catch(() => {})
      .finally(() => {
        if (this.retiring.get(entry.key) === task) {
          this.retiring.delete(entry.key)
        }
        entry.resolveDrain?.()
        entry.resolveDrain = undefined
      })
    entry.closing = task
    this.retiring.set(entry.key, task)
    return task
  }
}
