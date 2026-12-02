import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CatalogModelEntry } from './catalog-adapter.js'
import type { ExternalAgent } from './external-agent.js'
import type { AcpRuntimePool } from './runtime/acp-pool.js'
import type { ExternalRuntimeDefinition } from './runtime/definition.js'
import type { ExternalRuntimeProfile } from './types.js'

const RUNTIME_HANDOFF_SYMBOL = Symbol.for('workmate.runtime-handoff')
const CORDIS_ROOT_SYMBOL = Symbol.for('cordis.root')
const DEFAULT_HANDOFF_ORPHAN_TTL_MS = 3 * 60_000

export type ExternalAgentTeardownReason =
  | 'owner-dispose'
  | 'handle-dispose'
  | 'router-dispose'
  | 'setup-error'
  | 'orphan-timeout'
  | 'hot-reload-upgrade'

export interface ExternalAgentHostBridge {
  readonly resolveRuntime: (session: Session) => ExternalRuntimeDefinition | undefined
  readonly resolveProfile: (
    runtimeId: string,
    profileId: string,
  ) => ExternalRuntimeProfile | undefined
  readonly resolveCatalogModels: (
    providerId: string,
    runtimeId?: string,
    profileId?: string,
  ) => Promise<readonly CatalogModelEntry[] | undefined>
  readonly onExternalBinding: (externalId: string, sessionId: string) => void
}

export interface ManagedLiveExternalAgentEntry {
  readonly sessionId: string
  readonly agent: ExternalAgent
  readonly dispose: (reason?: ExternalAgentTeardownReason) => Promise<void>
  rebindRouterHost(bridge: ExternalAgentHostBridge, onUntrack: () => void): void
}

interface StashedPoolEntry {
  readonly scopeKey: string
  readonly runtimeId: string
  readonly pool: AcpRuntimePool
  readonly stashedAtMs: number
  orphanTimer?: ReturnType<typeof setTimeout>
}

interface StashedAgentEntry {
  readonly scopeKey: string
  readonly entry: ManagedLiveExternalAgentEntry
  readonly stashedAtMs: number
  orphanTimer?: ReturnType<typeof setTimeout>
}

interface GlobalRuntimeHandoffState {
  readonly pools: Map<string, StashedPoolEntry>
  readonly liveAgents: Map<string, StashedAgentEntry>
}

function getGlobalRuntimeHandoffState(): GlobalRuntimeHandoffState {
  const g = globalThis as Record<PropertyKey, unknown>
  let state = g[RUNTIME_HANDOFF_SYMBOL] as GlobalRuntimeHandoffState | undefined
  if (!state) {
    state = {
      pools: new Map(),
      liveAgents: new Map(),
    }
    g[RUNTIME_HANDOFF_SYMBOL] = state
  }
  return state
}

function normalizeScopeKey(scopeKey: string): string {
  const trimmed = scopeKey.trim()
  return trimmed ? resolve(trimmed) : '__default__'
}

function poolHandoffKey(scopeKey: string, runtimeId: string): string {
  return `${normalizeScopeKey(scopeKey)}::${runtimeId}`
}

function agentHandoffKey(scopeKey: string, sessionId: string): string {
  return `${normalizeScopeKey(scopeKey)}::${sessionId}`
}

function isUsableContext(candidate: unknown): candidate is Context {
  if (!candidate || typeof candidate !== 'object') return false
  const c = candidate as Record<string, unknown>
  return typeof c.effect === 'function' && typeof c.get === 'function'
}

/**
 * Resolve the Cordis host root `Context` across Cordis >=4.2 (`ctx[Symbol.for('cordis.root')]`)
 * and Cordis <=4.1 (`ctx.root`), falling back to `ctx` when running under minimal unit test
 * stubs. Hosting long-lived `ExternalAgent` scopes on the root fiber ensures unloading
 * `workmate-runtimes` during HMR never tears down in-flight agent scopes, event dispatchers,
 * or `agents`/`sessions` registry entries.
 */
export function resolveHostRootContext(ctx: Context): Context {
  if (!ctx || typeof ctx !== 'object') return ctx
  const symbolRoot = (ctx as unknown as Record<PropertyKey, unknown>)[CORDIS_ROOT_SYMBOL]
  if (isUsableContext(symbolRoot)) {
    return symbolRoot
  }
  if ('root' in (ctx as object)) {
    const legacyRoot = (ctx as unknown as { readonly root?: unknown }).root
    if (isUsableContext(legacyRoot)) {
      return legacyRoot
    }
  }
  return ctx
}

export function resolveHostAgentsService(ctx: Context): Context['agents'] {
  const root = resolveHostRootContext(ctx)
  const rootAgents = root.get('agents') as Context['agents'] | undefined
  if (rootAgents && typeof rootAgents.enter === 'function') {
    return rootAgents
  }
  return ctx.agents
}

export function resolveHostSessionsService(ctx: Context): Context['sessions'] {
  const root = resolveHostRootContext(ctx)
  const rootSessions = root.get('sessions') as Context['sessions'] | undefined
  if (rootSessions && typeof rootSessions.enter === 'function') {
    return rootSessions
  }
  return ctx.sessions
}

/**
 * Park a live `AcpRuntimePool` across a `workmate-runtimes` hot-reload swap so
 * running/pooled ACP child processes (e.g. `agy acp --app-data-dir ...`) are
 * reclaimed in place by the new plugin generation without spawning duplicate
 * processes on the same data directory.
 */
export function stashAcpPoolForHotReload(
  scopeKey: string,
  runtimeId: string,
  pool: AcpRuntimePool,
  orphanTtlMs = DEFAULT_HANDOFF_ORPHAN_TTL_MS,
): void {
  if (pool.isDisposed) return
  const state = getGlobalRuntimeHandoffState()
  const normalizedScope = normalizeScopeKey(scopeKey)
  const key = poolHandoffKey(normalizedScope, runtimeId)
  const existing = state.pools.get(key)
  if (existing && existing.pool !== pool) {
    if (existing.orphanTimer) clearTimeout(existing.orphanTimer)
    state.pools.delete(key)
    void existing.pool.disposeAll().catch(() => {})
  } else if (existing?.orphanTimer) {
    clearTimeout(existing.orphanTimer)
  }

  const record: StashedPoolEntry = {
    scopeKey: normalizedScope,
    runtimeId,
    pool,
    stashedAtMs: Date.now(),
  }

  if (orphanTtlMs > 0) {
    record.orphanTimer = setTimeout(() => {
      if (state.pools.get(key) !== record) return
      state.pools.delete(key)
      void pool.disposeAll().catch(() => {})
    }, orphanTtlMs)
    record.orphanTimer.unref?.()
  }

  state.pools.set(key, record)
}

export function claimAcpPoolFromHotReload(
  scopeKey: string,
  runtimeId: string,
): AcpRuntimePool | undefined {
  const state = getGlobalRuntimeHandoffState()
  const key = poolHandoffKey(scopeKey, runtimeId)
  const record = state.pools.get(key)
  if (!record) return undefined
  state.pools.delete(key)
  if (record.orphanTimer) {
    clearTimeout(record.orphanTimer)
    record.orphanTimer = undefined
  }
  return record.pool.isDisposed ? undefined : record.pool
}

/**
 * Park a running `ExternalAgent` entry across a `workmate-runtimes` hot-reload
 * swap so the reloaded router adopts it seamlessly instead of evicting it after
 * its current turn finishes.
 */
export function stashExternalAgentForHotReload(
  scopeKey: string,
  entry: ManagedLiveExternalAgentEntry,
  orphanTtlMs = DEFAULT_HANDOFF_ORPHAN_TTL_MS,
): void {
  const state = getGlobalRuntimeHandoffState()
  const normalizedScope = normalizeScopeKey(scopeKey)
  const key = agentHandoffKey(normalizedScope, entry.sessionId)
  const existing = state.liveAgents.get(key)
  if (existing?.orphanTimer) {
    clearTimeout(existing.orphanTimer)
  }

  const record: StashedAgentEntry = {
    scopeKey: normalizedScope,
    entry,
    stashedAtMs: Date.now(),
  }

  if (orphanTtlMs > 0) {
    record.orphanTimer = setTimeout(() => {
      if (state.liveAgents.get(key) !== record) return
      state.liveAgents.delete(key)
      void Promise.resolve(entry.agent.whenIdle())
        .catch(() => {})
        .finally(() => {
          void entry.dispose('orphan-timeout').catch(() => {})
        })
    }, orphanTtlMs)
    record.orphanTimer.unref?.()
  }

  state.liveAgents.set(key, record)
}

export function claimExternalAgentsFromHotReload(
  scopeKey: string,
): ManagedLiveExternalAgentEntry[] {
  const state = getGlobalRuntimeHandoffState()
  const normalizedScope = normalizeScopeKey(scopeKey)
  const claimed: ManagedLiveExternalAgentEntry[] = []

  for (const [key, record] of [...state.liveAgents.entries()]) {
    if (record.scopeKey !== normalizedScope) continue
    state.liveAgents.delete(key)
    if (record.orphanTimer) {
      clearTimeout(record.orphanTimer)
      record.orphanTimer = undefined
    }
    claimed.push(record.entry)
  }
  return claimed
}

/** Dispose and clear stashed runtime handoff entries (strictly for unit tests). */
export async function resetGlobalRuntimeHandoffForTest(scopeKey?: string): Promise<void> {
  const state = getGlobalRuntimeHandoffState()
  const targetScope = scopeKey ? normalizeScopeKey(scopeKey) : undefined

  const agentsToDispose: ManagedLiveExternalAgentEntry[] = []
  for (const [key, record] of [...state.liveAgents.entries()]) {
    if (targetScope && record.scopeKey !== targetScope) continue
    state.liveAgents.delete(key)
    if (record.orphanTimer) clearTimeout(record.orphanTimer)
    agentsToDispose.push(record.entry)
  }

  const poolsToDispose: AcpRuntimePool[] = []
  for (const [key, record] of [...state.pools.entries()]) {
    if (targetScope && record.scopeKey !== targetScope) continue
    state.pools.delete(key)
    if (record.orphanTimer) clearTimeout(record.orphanTimer)
    poolsToDispose.push(record.pool)
  }

  await Promise.allSettled([
    ...agentsToDispose.map((e) => e.dispose('router-dispose')),
    ...poolsToDispose.map((p) => p.disposeAll()),
  ])
}
