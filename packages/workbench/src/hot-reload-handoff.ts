import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { getGlobalUpdateState } from './updater/types.js'

const GLOBAL_HANDOFF_KEY = Symbol.for('workmate.hot-reload-handoff')
const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')
const DEFAULT_SWAP_TTL_MS = 3 * 60_000
const DEFAULT_ORPHAN_HANDLE_TTL_MS = 3 * 60_000

interface HostRootContextLike {
  readonly get?: (name: string) => unknown
}

/**
 * Resolve the Cordis root context across both Cordis >=4.2 (`ctx[Context.root]`,
 * keyed by `Symbol.for('cordis.root')`) and Cordis <=4.1 (`ctx.root`).
 *
 * Reading the symbol key first avoids triggering Cordis 4.2's strict inject proxy
 * (`cannot get property "root" without inject`), while guarding the legacy fallback
 * with `'root' in ctx` keeps it safe even when a strict proxy omits the symbol.
 */
function resolveHostRootContext(ctx: Context): HostRootContextLike | undefined {
  if (!ctx || typeof ctx !== 'object') return undefined
  const symbolRoot = (ctx as unknown as Record<PropertyKey, unknown>)[CORDIS_ROOT_SYMBOL]
  if (symbolRoot && typeof (symbolRoot as HostRootContextLike).get === 'function') {
    return symbolRoot as HostRootContextLike
  }
  if ('root' in (ctx as object)) {
    const legacyRoot = (ctx as unknown as { readonly root?: unknown }).root
    if (legacyRoot && typeof (legacyRoot as HostRootContextLike).get === 'function') {
      return legacyRoot as HostRootContextLike
    }
  }
  return undefined
}

export interface BridgeSwapMarker {
  readonly dataDirKey: string
  readonly operationId: string
  readonly startedAtMs: number
  readonly expiresAtMs: number
}

interface DetachedHandleEntry {
  readonly dataDirKey: string
  readonly sessionId: string
  readonly handle: AgentHandle
  readonly detachedAtMs: number
  orphanTimer?: ReturnType<typeof setTimeout>
}

export interface HotReloadRecoveryReport {
  readonly recordedAtMs: number
  /** Turns seamlessly reattached to a surviving live host agent with zero replay. */
  readonly reattachedCount: number
  /** Turns that completed during the reload gap and had replies delivered without replay. */
  readonly completedDuringSwapCount: number
  /** Turns that fell back to cold resume on the SAME original sessionId. */
  readonly resumedSameSessionCount: number
  /** Turns that had to fall back to creating a brand-new sessionId. */
  readonly fallbackNewSessionCount: number
  /** Turns that could not be recovered (expired or non-recoverable failure). */
  readonly failedCount: number
  /** Queued follow-up turns preserved and re-enqueued behind primary turns. */
  readonly queuedFollowupCount: number
  /** Optional concise reasons when any turn fell back to a new session or failed. */
  readonly details?: readonly string[]
}

export interface HotReloadRecoveryDelta {
  readonly reattachedCount?: number
  readonly completedDuringSwapCount?: number
  readonly resumedSameSessionCount?: number
  readonly fallbackNewSessionCount?: number
  readonly failedCount?: number
  readonly queuedFollowupCount?: number
  readonly detail?: string
}

interface GlobalHotReloadHandoffState {
  readonly activeSwaps: Map<string, BridgeSwapMarker>
  readonly detachedHandles: Map<string, DetachedHandleEntry>
  readonly recoveryReports: Map<string, HotReloadRecoveryReport>
}

const MAX_RECOVERY_DETAILS = 12

function getGlobalHandoffState(): GlobalHotReloadHandoffState {
  const g = globalThis as Record<PropertyKey, unknown>
  let state = g[GLOBAL_HANDOFF_KEY] as GlobalHotReloadHandoffState | undefined
  if (!state) {
    state = {
      activeSwaps: new Map(),
      detachedHandles: new Map(),
      recoveryReports: new Map(),
    }
    g[GLOBAL_HANDOFF_KEY] = state
  } else if (!state.recoveryReports) {
    ;(state as { recoveryReports: Map<string, HotReloadRecoveryReport> }).recoveryReports =
      new Map()
  }
  return state
}

function normalizeDataDirKey(dataDir: string): string {
  const trimmed = dataDir.trim()
  return trimmed ? resolve(trimmed) : '__default__'
}

function handleEntryKey(dataDir: string, sessionId: string): string {
  return `${normalizeDataDirKey(dataDir)}::${sessionId}`
}

/**
 * Resolve the DSH host root `agents` service so agents created or resumed by
 * `workmate` are owned by the host root fiber rather than this plugin's
 * HMR-disposable fiber. When `workmate` hot-reloads, live agents keep
 * running uninterrupted in the host process; when the host process shuts down,
 * the host root context still disposes them cleanly.
 */
export function resolveHostAgents(ctx: Context): Context['agents'] {
  const root = resolveHostRootContext(ctx)
  if (root && typeof root.get === 'function') {
    const rootAgents = root.get('agents') as Context['agents'] | undefined
    if (rootAgents && typeof rootAgents.create === 'function') {
      return rootAgents
    }
  }
  return ctx.agents
}

/**
 * Resolve the host `agentPresets` service through the Cordis root context when
 * available so preset mounting does not bind its service tracer to this plugin's
 * short-lived fiber.
 */
export function resolveHostAgentPresets<T>(ctx: Context): T | undefined {
  const root = resolveHostRootContext(ctx)
  if (root && typeof root.get === 'function') {
    const rootPresets = root.get('agentPresets') as T | undefined
    if (rootPresets) return rootPresets
  }
  return ctx.get('agentPresets' as never) as T | undefined
}

/**
 * Mark that `workmate` for `dataDir` is undergoing an in-place HMR self-swap.
 * While active, `LarkBridgeManager.stop()` preserves live in-flight agents instead of
 * cancelling/disposing them so the reloaded instance can reattach seamlessly.
 */
export function markBridgeHotReloadSwap(
  dataDir: string,
  operationId: string,
  ttlMs = DEFAULT_SWAP_TTL_MS,
): void {
  registerSwap(dataDir, operationId, ttlMs)
}

function registerSwap(dataDir: string, operationId: string, ttlMs: number): BridgeSwapMarker {
  const now = Date.now()
  const marker = {
    dataDirKey: normalizeDataDirKey(dataDir),
    operationId,
    startedAtMs: now,
    expiresAtMs: now + Math.max(10_000, ttlMs),
  }
  getGlobalHandoffState().activeSwaps.set(marker.dataDirKey, marker)
  return marker
}

function isActiveUpdate(marker?: BridgeSwapMarker): boolean {
  if (!marker?.operationId) return false
  const { active, bridgeSwap } = getGlobalUpdateState()
  return active?.operationId === marker.operationId && (!bridgeSwap || bridgeSwap === marker)
}

function activeBridgeSwap(key: string): BridgeSwapMarker | undefined {
  const owned = getGlobalUpdateState().bridgeSwap
  return owned?.dataDirKey === key && isActiveUpdate(owned) ? owned : undefined
}

function getBridgeHotReloadSwap(dataDir: string, nowMs = Date.now()): BridgeSwapMarker | undefined {
  const key = normalizeDataDirKey(dataDir)
  const state = getGlobalHandoffState()
  const marker = state.activeSwaps.get(key)
  // The TTL only discards orphan markers. A slow install can still roll back.
  if (marker && (nowMs < marker.expiresAtMs || isActiveUpdate(marker))) return marker
  if (marker) state.activeSwaps.delete(key)

  // An older bundle can consume the handoff before the host loads the rollback instance.
  return activeBridgeSwap(key)
}

export function isBridgeHotReloadSwapping(dataDir: string, nowMs = Date.now()): boolean {
  return getBridgeHotReloadSwap(dataDir, nowMs) !== undefined
}

/** Each instance may consume only the handoff it received at construction. */
export function createBridgeSwapGuard(dataDir: string) {
  const key = normalizeDataDirKey(dataDir)
  // A rollback belongs to the active update, even if a later handoff replaced its marker.
  const incoming = activeBridgeSwap(key) ?? getBridgeHotReloadSwap(dataDir)
  return {
    isSwapping: () => isBridgeHotReloadSwapping(dataDir) || isActiveUpdate(incoming),
    beginUpdate(operationId: string): void {
      getGlobalUpdateState().bridgeSwap = registerSwap(dataDir, operationId, DEFAULT_SWAP_TTL_MS)
    },
    finishUpdate(operationId: string): boolean {
      const owned = activeBridgeSwap(key)
      if (!owned || owned.operationId !== operationId || getBridgeHotReloadSwap(dataDir) !== owned) return false
      clearBridgeHotReloadSwap(dataDir, operationId)
      return true
    },
    async finishStartup(): Promise<void> {
      // A later swap owns both the marker and any handles awaiting reattachment.
      if (!incoming || getBridgeHotReloadSwap(dataDir) !== incoming) return
      // A candidate finishing startup does not settle the host's entire bundle update.
      if (incoming !== activeBridgeSwap(key)) clearBridgeHotReloadSwap(dataDir, incoming.operationId)
      await sweepUnclaimedDetachedHandles(dataDir)
    },
  }
}

export function clearBridgeHotReloadSwap(dataDir: string, operationId?: string): void {
  const key = normalizeDataDirKey(dataDir)
  const state = getGlobalHandoffState()
  const marker = state.activeSwaps.get(key)
  if (!marker) return
  if (operationId && marker.operationId !== operationId) return
  state.activeSwaps.delete(key)
}

/**
 * Park an active `AgentHandle` across a `workmate` hot-reload swap without
 * disposing it. Installs an unref'd orphan guard so that if no reloaded bridge
 * claims the handle (e.g. failed install or permanent plugin removal), it disposes
 * itself once the agent finishes its current work.
 */
export function stashDetachedAgentHandle(
  dataDir: string,
  sessionId: string,
  handle: AgentHandle,
  orphanTtlMs = DEFAULT_ORPHAN_HANDLE_TTL_MS,
): void {
  const state = getGlobalHandoffState()
  const dataDirKey = normalizeDataDirKey(dataDir)
  const key = handleEntryKey(dataDir, sessionId)
  const existing = state.detachedHandles.get(key)
  if (existing) {
    if (existing.orphanTimer) clearTimeout(existing.orphanTimer)
    state.detachedHandles.delete(key)
  }

  const entry: DetachedHandleEntry = {
    dataDirKey,
    sessionId,
    handle,
    detachedAtMs: Date.now(),
  }

  if (orphanTtlMs > 0) {
    entry.orphanTimer = setTimeout(() => {
      if (state.detachedHandles.get(key) !== entry) return
      state.detachedHandles.delete(key)
      const waitIdle =
        typeof handle.agent?.whenIdle === 'function'
          ? handle.agent.whenIdle().catch(() => {})
          : Promise.resolve()
      void waitIdle.finally(() => {
        void handle.dispose().catch(() => {})
      })
    }, orphanTtlMs)
    entry.orphanTimer.unref?.()
  }

  state.detachedHandles.set(key, entry)
}

/**
 * Reclaim a previously stashed `AgentHandle` after `workmate` finishes hot-reloading.
 */
export function claimDetachedAgentHandle(dataDir: string, sessionId: string): AgentHandle | undefined {
  const state = getGlobalHandoffState()
  const key = handleEntryKey(dataDir, sessionId)
  const entry = state.detachedHandles.get(key)
  if (!entry) return undefined
  state.detachedHandles.delete(key)
  if (entry.orphanTimer) {
    clearTimeout(entry.orphanTimer)
    entry.orphanTimer = undefined
  }
  return entry.handle
}

export function listDetachedSessionIds(dataDir: string): string[] {
  const dataDirKey = normalizeDataDirKey(dataDir)
  const out: string[] = []
  for (const entry of getGlobalHandoffState().detachedHandles.values()) {
    if (entry.dataDirKey === dataDirKey) {
      out.push(entry.sessionId)
    }
  }
  return out
}

/**
 * Dispose any unclaimed detached handles for `dataDir` that are no longer running.
 * Called after startup recovery has claimed every live reattached turn.
 */
export async function sweepUnclaimedDetachedHandles(
  dataDir: string,
  options: { readonly forceAll?: boolean } = {},
): Promise<number> {
  const state = getGlobalHandoffState()
  const dataDirKey = normalizeDataDirKey(dataDir)
  const toDispose: DetachedHandleEntry[] = []

  for (const [key, entry] of state.detachedHandles.entries()) {
    if (entry.dataDirKey !== dataDirKey) continue
    const stillRunning = entry.handle.agent?.status === 'running'
    if (!options.forceAll && stillRunning) continue
    state.detachedHandles.delete(key)
    if (entry.orphanTimer) {
      clearTimeout(entry.orphanTimer)
      entry.orphanTimer = undefined
    }
    toDispose.push(entry)
  }

  if (toDispose.length > 0) {
    await Promise.allSettled(toDispose.map((entry) => entry.handle.dispose()))
  }
  return toDispose.length
}

export function recordHotReloadRecoveryReport(
  dataDir: string,
  report: HotReloadRecoveryReport,
): HotReloadRecoveryReport {
  const key = normalizeDataDirKey(dataDir)
  const bounded: HotReloadRecoveryReport = {
    ...report,
    ...(report.details?.length
      ? { details: report.details.slice(0, MAX_RECOVERY_DETAILS) }
      : {}),
  }
  getGlobalHandoffState().recoveryReports.set(key, bounded)
  return bounded
}

export function updateHotReloadRecoveryReport(
  dataDir: string,
  delta: HotReloadRecoveryDelta,
  nowMs = Date.now(),
): HotReloadRecoveryReport {
  const key = normalizeDataDirKey(dataDir)
  const state = getGlobalHandoffState()
  const prev = state.recoveryReports.get(key)
  const nextDetails = [
    ...(prev?.details ?? []),
    ...(delta.detail ? [delta.detail] : []),
  ].slice(0, MAX_RECOVERY_DETAILS)
  const next: HotReloadRecoveryReport = {
    recordedAtMs: nowMs,
    reattachedCount: (prev?.reattachedCount ?? 0) + (delta.reattachedCount ?? 0),
    completedDuringSwapCount:
      (prev?.completedDuringSwapCount ?? 0) + (delta.completedDuringSwapCount ?? 0),
    resumedSameSessionCount:
      (prev?.resumedSameSessionCount ?? 0) + (delta.resumedSameSessionCount ?? 0),
    fallbackNewSessionCount:
      (prev?.fallbackNewSessionCount ?? 0) + (delta.fallbackNewSessionCount ?? 0),
    failedCount: (prev?.failedCount ?? 0) + (delta.failedCount ?? 0),
    queuedFollowupCount: (prev?.queuedFollowupCount ?? 0) + (delta.queuedFollowupCount ?? 0),
    ...(nextDetails.length > 0 ? { details: nextDetails } : {}),
  }
  state.recoveryReports.set(key, next)
  return next
}

export function clearHotReloadRecoveryReport(dataDir: string): void {
  const key = normalizeDataDirKey(dataDir)
  getGlobalHandoffState().recoveryReports.delete(key)
}

export function getHotReloadRecoveryReport(
  dataDir: string,
  sinceMs?: number,
): HotReloadRecoveryReport | undefined {
  const key = normalizeDataDirKey(dataDir)
  const report = getGlobalHandoffState().recoveryReports.get(key)
  if (!report) return undefined
  if (sinceMs !== undefined && report.recordedAtMs < sinceMs) return undefined
  return report
}

/**
 * Format a truthful user-facing summary for a completed WorkMate hot-reload update,
 * distinguishing seamless live reattach from same-session cold resume and fallbacks.
 */
export function formatHotReloadSuccessMessage(
  summary: string,
  preservedTurns: number,
  report?: HotReloadRecoveryReport,
): string {
  if (!report) {
    return preservedTurns > 0
      ? `已无损热更新至 ${summary}（已自动续接 ${preservedTurns} 个后台运行中的会话）`
      : `已免重启热更新至 ${summary}`
  }

  const seamless = Math.max(0, report.reattachedCount) + Math.max(0, report.completedDuringSwapCount)
  const resumedSame = Math.max(0, report.resumedSameSessionCount)
  const fallbackNew = Math.max(0, report.fallbackNewSessionCount)
  const failed = Math.max(0, report.failedCount)
  const queued = Math.max(0, report.queuedFollowupCount)

  const parts: string[] = []
  if (seamless > 0) parts.push(`原位无损续接 ${seamless} 个会话`)
  if (resumedSame > 0) parts.push(`同会话冷恢复 ${resumedSame} 个`)
  if (fallbackNew > 0) parts.push(`降级新建 ${fallbackNew} 个`)
  if (failed > 0) parts.push(`未恢复中断 ${failed} 个`)
  if (queued > 0) parts.push(`顺序承接 ${queued} 条排队追问`)

  if (parts.length === 0) {
    return preservedTurns > 0
      ? `已无损热更新至 ${summary}（已自动续接 ${preservedTurns} 个后台运行中的会话）`
      : `已免重启热更新至 ${summary}`
  }

  const fullySeamless = resumedSame === 0 && fallbackNew === 0 && failed === 0
  return fullySeamless
    ? `已无损热更新至 ${summary}（${parts.join('，')}）`
    : `已热更新至 ${summary}（${parts.join('，')}）`
}

/** Reset global handoff state (intended strictly for unit tests). */
export async function resetGlobalHotReloadHandoffForTest(dataDir?: string): Promise<void> {
  const state = getGlobalHandoffState()
  if (dataDir) {
    clearBridgeHotReloadSwap(dataDir)
    clearHotReloadRecoveryReport(dataDir)
    await sweepUnclaimedDetachedHandles(dataDir, { forceAll: true })
    return
  }
  state.activeSwaps.clear()
  state.recoveryReports.clear()
  const entries = [...state.detachedHandles.values()]
  state.detachedHandles.clear()
  for (const entry of entries) {
    if (entry.orphanTimer) clearTimeout(entry.orphanTimer)
  }
  await Promise.allSettled(entries.map((entry) => entry.handle.dispose()))
}
