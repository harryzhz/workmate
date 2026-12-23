import { useCallback, useEffect, useState } from 'react'
import { bridgeApi } from './api.js'
import { hasActivePendingSelfReload } from './components/PluginUpdateDialog.js'
import { FALLBACK_LISTENER_TEMPLATES, FALLBACK_TRIAGE_DEFAULTS } from './presets.js'
import { updateSessionFilterRuntimes } from './host-compat/index.js'
import { startVisibilityAwarePolling } from './visibility-poll.js'
import type {
  AuditEvent,
  AuthStatusPayload,
  BotRecord,
  ChatTopicView,
  CockpitPayload,
  CollabTaskSummary,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  CollabTeamTemplate,
  DreamSession,
  GroupView,
  ListenerTemplate,
  ModelGroup,
  PluginUpdatesOverview,
  ReminderItem,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  ScheduleView,
  SessionBinding,
  TriageDefaultsPayload,
  TriageSession,
} from './types.js'

export interface BridgeData {
  cockpit: CockpitPayload | null
  cockpitUpdatedAtMs: number
  bots: BotRecord[]
  groups: GroupView[]
  collabTeams: CollabTeamConfig[]
  collabTeamBindings: CollabTeamGroupBinding[]
  schedules: ScheduleView[]
  scheduleAvailable: boolean
  reminders: ReminderItem[]
  bindings: SessionBinding[]
  topics: ChatTopicView[]
  topicsLoaded: boolean
  collabTasks: CollabTaskSummary[]
  collabTasksLoaded: boolean
  dreamSessions: DreamSession[]
  triageSessions: TriageSession[]
  events: AuditEvent[]
  runtimes: RuntimeOption[]
  runtimeConcurrency: RuntimeConcurrencyConfig
  models: ModelGroup[]
  listenerTemplates: ListenerTemplate[]
  collabTemplates: CollabTeamTemplate[]
  triageDefaults: TriageDefaultsPayload
  auth: AuthStatusPayload | null
  pluginUpdates: PluginUpdatesOverview | null
}

export type BridgeDataScope = 'cockpit' | 'workbench' | 'automation' | 'memory' | 'all'
export type WorkbenchTabScope = 'bots' | 'groups' | 'sessions'
export type RuntimeModelSnapshot = Pick<BridgeData, 'runtimes' | 'models'>
export type RefreshRuntimes = () => Promise<RuntimeModelSnapshot | void>

export interface UseBridgeDataOptions {
  readonly scope?: BridgeDataScope
  readonly workbenchTab?: WorkbenchTabScope
}

const EMPTY: BridgeData = {
  cockpit: null,
  cockpitUpdatedAtMs: 0,
  bots: [],
  groups: [],
  collabTeams: [],
  collabTeamBindings: [],
  schedules: [],
  scheduleAvailable: true,
  reminders: [],
  bindings: [],
  topics: [],
  topicsLoaded: false,
  collabTasks: [],
  collabTasksLoaded: false,
  dreamSessions: [],
  triageSessions: [],
  events: [],
  runtimes: [],
  runtimeConcurrency: { defaultLimit: 3, maxLimit: 32, limits: {} },
  models: [],
  listenerTemplates: [...FALLBACK_LISTENER_TEMPLATES],
  collabTemplates: [],
  triageDefaults: FALLBACK_TRIAGE_DEFAULTS,
  auth: null,
  pluginUpdates: null,
}

const POLL_MS = 6000
const MEMORY_POLL_MS = 12_000
const MOUNT_STALE_MS = 2500
const AUTH_TTL_MS = 60_000
const RUNTIMES_TTL_MS = 60_000
const LISTENER_TEMPLATES_TTL_MS = 300_000
const PLUGIN_UPDATES_TTL_MS = 30_000
const PLUGIN_UPDATES_REMOTE_CHECK_TTL_MS = 10 * 60_000
const CONSECUTIVE_REFRESH_ERRORS_FOR_BANNER = 2

interface SharedBridgeStore {
  data: BridgeData
  error: string
  consecutiveRefreshFailures: number
  networkSuccessSeq: number
  readonly listeners: Set<() => void>
  readonly inFlight: Map<string, Promise<unknown>>
  readonly fetchedAt: Map<string, number>
  readonly requestEpoch: Map<string, number>
}

const sharedStore: SharedBridgeStore = {
  data: EMPTY,
  error: '',
  consecutiveRefreshFailures: 0,
  networkSuccessSeq: 0,
  listeners: new Set(),
  inFlight: new Map(),
  fetchedAt: new Map(),
  requestEpoch: new Map(),
}

function emitStoreChange(): void {
  for (const listener of sharedStore.listeners) {
    listener()
  }
}

function patchStore(updater: (prev: BridgeData) => BridgeData): void {
  sharedStore.data = updater(sharedStore.data)
  emitStoreChange()
}

function setStoreError(nextError: string): void {
  if (sharedStore.error === nextError) return
  sharedStore.error = nextError
  emitStoreChange()
}

function markConnectivitySuccess(notify = true): void {
  sharedStore.networkSuccessSeq += 1
  sharedStore.consecutiveRefreshFailures = 0
  if (sharedStore.error !== '') {
    sharedStore.error = ''
    if (notify) emitStoreChange()
  }
}

function isFresh(key: string, ttlMs: number): boolean {
  const ts = sharedStore.fetchedAt.get(key)
  return ts !== undefined && Date.now() - ts < ttlMs
}

function markFetched(key: string): void {
  sharedStore.fetchedAt.set(key, Date.now())
}

function runDedup<T>(key: string, task: () => Promise<T>): Promise<T> {
  const existing = sharedStore.inFlight.get(key)
  if (existing) return existing as Promise<T>
  const promise = task().finally(() => {
    if (sharedStore.inFlight.get(key) === promise) {
      sharedStore.inFlight.delete(key)
    }
  })
  sharedStore.inFlight.set(key, promise)
  return promise
}

function nextRequestEpoch(resource: string): number {
  const next = (sharedStore.requestEpoch.get(resource) ?? 0) + 1
  sharedStore.requestEpoch.set(resource, next)
  return next
}

function isLatestEpoch(resource: string, epoch: number): boolean {
  return (sharedStore.requestEpoch.get(resource) ?? 0) === epoch
}

/** Read current shared store data snapshot (unit tests only). */
export function getBridgeStoreSnapshotForTests(): BridgeData {
  return sharedStore.data
}

/** Read current shared store connectivity error (unit tests only). */
export function getBridgeStoreErrorForTests(): string {
  return sharedStore.error
}

/** Reset the shared module-level bridge store (unit tests only). */
export function resetBridgeStoreForTests(): void {
  sharedStore.data = EMPTY
  sharedStore.error = ''
  sharedStore.consecutiveRefreshFailures = 0
  sharedStore.networkSuccessSeq = 0
  sharedStore.inFlight.clear()
  sharedStore.fetchedAt.clear()
  sharedStore.requestEpoch.clear()
  emitStoreChange()
}

export async function fetchBridgeCockpit(force = false): Promise<void> {
  if (!force && isFresh('cockpit', MOUNT_STALE_MS) && sharedStore.data.cockpit) return
  await runDedup('cockpit', async () => {
    const cockpit = await bridgeApi.cockpit()
    const now = Date.now()
    markFetched('cockpit')
    markConnectivitySuccess(false)
    patchStore((prev) => ({
      ...prev,
      cockpit,
      cockpitUpdatedAtMs: now,
      listenerTemplates: cockpit.listenerTemplates?.length
        ? [...cockpit.listenerTemplates]
        : prev.listenerTemplates,
      triageDefaults: cockpit.triageDefaults ?? prev.triageDefaults,
    }))
  })
}

export async function fetchBridgeBots(force = false): Promise<BotRecord[]> {
  if (!force && isFresh('bots', MOUNT_STALE_MS) && sharedStore.data.bots.length > 0) {
    return sharedStore.data.bots
  }
  return runDedup('bots', async () => {
    const bots = await bridgeApi.bots()
    markFetched('bots')
    markConnectivitySuccess(false)
    patchStore((prev) => ({ ...prev, bots }))
    return bots
  })
}

export async function fetchBridgeGroups(force = false): Promise<GroupView[]> {
  if (!force && isFresh('groups', MOUNT_STALE_MS) && sharedStore.fetchedAt.has('groups')) {
    return sharedStore.data.groups
  }
  return runDedup('groups', async () => {
    const groups = await bridgeApi.groups()
    markFetched('groups')
    markConnectivitySuccess(false)
    patchStore((prev) => ({ ...prev, groups }))
    return groups
  })
}

export async function fetchBridgeCollabTeams(
  force = false,
): Promise<{ teams: CollabTeamConfig[]; bindings: CollabTeamGroupBinding[] }> {
  if (!force && isFresh('collabTeams', MOUNT_STALE_MS) && sharedStore.fetchedAt.has('collabTeams')) {
    return {
      teams: sharedStore.data.collabTeams,
      bindings: sharedStore.data.collabTeamBindings,
    }
  }
  return runDedup('collabTeams', async () => {
    const res = await bridgeApi.listCollabTeams()
    markFetched('collabTeams')
    markConnectivitySuccess(false)
    patchStore((prev) => ({
      ...prev,
      collabTeams: res.teams,
      collabTeamBindings: res.bindings,
    }))
    return res
  })
}

export async function fetchBridgeSchedulesAndReminders(force = false): Promise<void> {
  if (!force && isFresh('schedules', MOUNT_STALE_MS)) return
  await runDedup('schedules', async () => {
    const [schedulePayload, reminders] = await Promise.all([
      bridgeApi.schedules(),
      bridgeApi.reminders('all'),
    ])
    markFetched('schedules')
    markConnectivitySuccess(false)
    patchStore((prev) => ({
      ...prev,
      schedules: schedulePayload.schedules,
      scheduleAvailable: schedulePayload.available,
      reminders,
    }))
  })
}

export async function fetchBridgeDreamSessions(force = false): Promise<DreamSession[]> {
  if (!force && isFresh('dreamSessions', MOUNT_STALE_MS) && sharedStore.fetchedAt.has('dreamSessions')) {
    return sharedStore.data.dreamSessions
  }
  return runDedup('dreamSessions', async () => {
    const dreamSessions = await bridgeApi.dreamSessions()
    markFetched('dreamSessions')
    markConnectivitySuccess(false)
    patchStore((prev) => ({ ...prev, dreamSessions }))
    return dreamSessions
  })
}

export async function fetchBridgeCollabTasks(force = false): Promise<CollabTaskSummary[]> {
  if (!force && isFresh('collabTasks', MOUNT_STALE_MS) && sharedStore.fetchedAt.has('collabTasks')) {
    return sharedStore.data.collabTasks
  }
  return runDedup('collabTasks', async () => {
    const res = await bridgeApi.collabTasks({ status: 'all', limit: 60 })
    markFetched('collabTasks')
    markConnectivitySuccess(false)
    patchStore((prev) => ({
      ...prev,
      collabTasks: res.tasks,
      collabTasksLoaded: true,
    }))
    return res.tasks
  })
}

export async function fetchBridgeTopics(force = false): Promise<ChatTopicView[]> {
  if (!force && isFresh('topics', MOUNT_STALE_MS) && sharedStore.fetchedAt.has('topics')) {
    return sharedStore.data.topics
  }
  return runDedup('topics', async () => {
    const res = await bridgeApi.topics({ limit: 100 })
    markFetched('topics')
    markConnectivitySuccess(false)
    patchStore((prev) => ({
      ...prev,
      topics: res.topics,
      topicsLoaded: true,
    }))
    return res.topics
  })
}

async function fetchBridgeSessionsAndEvents(force = false): Promise<void> {
  if (!force && isFresh('sessions', MOUNT_STALE_MS)) return
  await runDedup('sessions', async () => {
    const [sessionOverview, events, collabTaskResult, topicsResult] = await Promise.all([
      bridgeApi.sessionsOverview(),
      bridgeApi.events(),
      bridgeApi.collabTasks({ status: 'all', limit: 60 }).catch(() => null),
      bridgeApi.topics({ limit: 100 }).catch(() => null),
    ])
    markFetched('sessions')
    markFetched('dreamSessions')
    if (collabTaskResult) markFetched('collabTasks')
    if (topicsResult) markFetched('topics')
    markConnectivitySuccess(false)
    patchStore((prev) => ({
      ...prev,
      bindings: sessionOverview.bindings,
      ...(collabTaskResult
        ? { collabTasks: collabTaskResult.tasks, collabTasksLoaded: true }
        : {}),
      ...(topicsResult
        ? { topics: topicsResult.topics, topicsLoaded: true }
        : {}),
      dreamSessions: sessionOverview.dreamSessions,
      triageSessions: sessionOverview.triageSessions,
      events,
    }))
  })
}

export async function fetchBridgeAuth(force = false): Promise<void> {
  if (!force && isFresh('auth', AUTH_TTL_MS) && sharedStore.data.auth) return
  try {
    await runDedup(force ? 'auth:force' : 'auth', async () => {
      const epoch = nextRequestEpoch('auth')
      const auth = await bridgeApi.authStatus(force)
      if (!isLatestEpoch('auth', epoch)) return
      markFetched('auth')
      patchStore((prev) => ({ ...prev, auth }))
    })
  } catch {
    // Non-fatal.
  }
}

function currentRuntimeModels(): RuntimeModelSnapshot {
  const { runtimes, models } = sharedStore.data
  return { runtimes, models }
}

export async function fetchBridgeRuntimes(force = false): Promise<RuntimeModelSnapshot> {
  if (!force && isFresh('runtimes', RUNTIMES_TTL_MS) && sharedStore.data.runtimes.length > 0) {
    return currentRuntimeModels()
  }
  try {
    await runDedup(force ? 'runtimes:force' : 'runtimes', async () => {
      const epoch = nextRequestEpoch('runtimes')
      const [catalog, models] = await Promise.all([
        bridgeApi.runtimeCatalog(),
        bridgeApi.models(),
      ])
      if (!isLatestEpoch('runtimes', epoch)) return
      updateSessionFilterRuntimes(catalog.runtimes, catalog.exposedPresets)
      markFetched('runtimes')
      patchStore((prev) => ({
        ...prev,
        runtimes: catalog.runtimes,
        ...(catalog.concurrency ? { runtimeConcurrency: catalog.concurrency } : {}),
        models,
      }))
    })
  } catch {
    // A partial refresh cannot replace the last accepted pair.
  }
  // A superseded request must also return the accepted pair, never its own response.
  return currentRuntimeModels()
}

async function fetchBridgeListenerTemplates(force = false): Promise<void> {
  if (!force && isFresh('listenerTemplates', LISTENER_TEMPLATES_TTL_MS)) return
  try {
    await runDedup('listenerTemplates', async () => {
      const listenerTemplates = await bridgeApi.listenerTemplates()
      markFetched('listenerTemplates')
      if (listenerTemplates.length) {
        patchStore((prev) => ({ ...prev, listenerTemplates }))
      }
    })
  } catch {
    // Non-fatal.
  }
}

async function fetchBridgeCollabTemplates(force = false): Promise<void> {
  if (!force && isFresh('collabTemplates', LISTENER_TEMPLATES_TTL_MS)) return
  try {
    await runDedup('collabTemplates', async () => {
      const collabTemplates = await bridgeApi.collabTemplates()
      markFetched('collabTemplates')
      if (collabTemplates.length) {
        patchStore((prev) => ({ ...prev, collabTemplates }))
      }
    })
  } catch {
    // Non-fatal.
  }
}

export async function fetchBridgePluginUpdates(
  options: { check?: boolean; force?: boolean } = {},
): Promise<PluginUpdatesOverview | null> {
  const force = Boolean(options.force)
  const check = Boolean(options.check)
  if (!force) {
    const ttl = check ? PLUGIN_UPDATES_REMOTE_CHECK_TTL_MS : PLUGIN_UPDATES_TTL_MS
    const key = check ? 'pluginUpdates:check' : 'pluginUpdates'
    if (isFresh(key, ttl) && sharedStore.data.pluginUpdates) {
      return sharedStore.data.pluginUpdates
    }
  }
  try {
    const dedupKey = force ? 'pluginUpdates:force' : check ? 'pluginUpdates:check' : 'pluginUpdates'
    return await runDedup(dedupKey, async () => {
      const epoch = nextRequestEpoch('pluginUpdates')
      const pluginUpdates = force
        ? await bridgeApi.checkPluginUpdates(true)
        : await bridgeApi.pluginUpdates(options)
      if (!isLatestEpoch('pluginUpdates', epoch)) {
        return sharedStore.data.pluginUpdates ?? pluginUpdates
      }
      markFetched('pluginUpdates')
      if (check || force) {
        markFetched('pluginUpdates:check')
      }
      patchStore((prev) => ({ ...prev, pluginUpdates }))
      return pluginUpdates
    })
  } catch {
    return null
  }
}

function buildScopeRefreshTasks(
  scope: BridgeDataScope,
  workbenchTab: WorkbenchTabScope,
  force: boolean,
): Promise<unknown>[] {
  if (scope === 'cockpit') {
    return [fetchBridgeCockpit(force), fetchBridgeBots(force)]
  }
  if (scope === 'memory') {
    return [
      fetchBridgeBots(force),
      fetchBridgeGroups(force),
      fetchBridgeDreamSessions(force),
    ]
  }
  if (scope === 'automation') {
    return [
      fetchBridgeBots(force),
      fetchBridgeGroups(force),
      fetchBridgeSchedulesAndReminders(force),
    ]
  }
  if (scope === 'workbench') {
    const tasks: Promise<unknown>[] = [
      fetchBridgeBots(force),
      fetchBridgeGroups(force),
      fetchBridgeCollabTeams(force),
    ]
    if (workbenchTab === 'sessions') {
      tasks.push(fetchBridgeSessionsAndEvents(force))
    }
    return tasks
  }
  return [
    fetchBridgeCockpit(force),
    fetchBridgeBots(force),
    fetchBridgeGroups(force),
    fetchBridgeCollabTeams(force),
    fetchBridgeSchedulesAndReminders(force),
    fetchBridgeSessionsAndEvents(force),
  ]
}

async function refreshScope(
  scope: BridgeDataScope,
  workbenchTab: WorkbenchTabScope,
  force: boolean,
): Promise<void> {
  const successSeqBefore = sharedStore.networkSuccessSeq
  const results = await Promise.allSettled(buildScopeRefreshTasks(scope, workbenchTab, force))
  const firstRejection = results.find(
    (entry): entry is PromiseRejectedResult => entry.status === 'rejected',
  )
  if (!firstRejection) return
  // If any peer request in this refresh cycle reached the service, keep the UI
  // steady instead of flashing a transient connectivity banner before clearing it.
  if (sharedStore.networkSuccessSeq > successSeqBefore) return
  if (hasActivePendingSelfReload()) return

  sharedStore.consecutiveRefreshFailures += 1
  const hasCachedData = sharedStore.fetchedAt.size > 0
  if (
    hasCachedData &&
    sharedStore.consecutiveRefreshFailures < CONSECUTIVE_REFRESH_ERRORS_FOR_BANNER
  ) {
    return
  }

  const err = firstRejection.reason
  setStoreError(err instanceof Error ? err.message : String(err))
}

/** Trigger one scoped refresh cycle (unit tests only). */
export function refreshBridgeScopeForTests(
  scope: BridgeDataScope,
  workbenchTab: WorkbenchTabScope = 'bots',
  force = true,
): Promise<void> {
  return refreshScope(scope, workbenchTab, force)
}

export function prefetchScopeDependencies(
  scope: BridgeDataScope,
  workbenchTab: WorkbenchTabScope = 'bots',
): void {
  if (scope === 'cockpit' || scope === 'memory') {
    void fetchBridgeRuntimes(false)
    return
  }
  if (scope === 'workbench' || scope === 'all') {
    void fetchBridgeRuntimes(false)
    void fetchBridgeAuth(false)
    // Load cached local status first (<1ms); only trigger remote GitHub check when stale (>10m).
    void fetchBridgePluginUpdates({ check: false }).then(() => {
      if (!isFresh('pluginUpdates:check', PLUGIN_UPDATES_REMOTE_CHECK_TTL_MS)) {
        void fetchBridgePluginUpdates({ check: true })
      }
    })
    if (scope === 'workbench' && workbenchTab === 'groups') {
      void fetchBridgeListenerTemplates(false)
    }
    void fetchBridgeCollabTemplates(false)
  }
}

/**
 * Shared SWR bridge state across Cockpit, Console, and Memory views.
 * Switching top-level panels renders cached data immediately on frame 0 without loading flicker,
 * while scoping active polling strictly to what the visible panel displays.
 */
export function useBridgeData(options: UseBridgeDataOptions = {}): BridgeData & {
  refresh: () => Promise<void>
  refreshAuth: (force?: boolean) => Promise<void>
  refreshRuntimes: () => Promise<RuntimeModelSnapshot>
  refreshPluginUpdates: (options?: { check?: boolean; force?: boolean }) => Promise<PluginUpdatesOverview | null>
  error: string
} {
  const scope = options.scope ?? 'all'
  const workbenchTab = options.workbenchTab ?? 'bots'
  const [, setVersion] = useState(0)

  useEffect(() => {
    const onChange = () => setVersion((v) => v + 1)
    sharedStore.listeners.add(onChange)
    return () => {
      sharedStore.listeners.delete(onChange)
    }
  }, [])

  const refresh = useCallback(
    () => refreshScope(scope, workbenchTab, true),
    [scope, workbenchTab],
  )

  const refreshAuth = useCallback((force = false) => fetchBridgeAuth(force), [])
  const refreshRuntimes = useCallback(() => fetchBridgeRuntimes(true), [])
  const refreshPluginUpdates = useCallback(
    (opts: { check?: boolean; force?: boolean } = {}) => fetchBridgePluginUpdates(opts),
    [],
  )

  useEffect(() => {
    void refreshScope(scope, workbenchTab, false)
    prefetchScopeDependencies(scope, workbenchTab)

    const pollInterval = scope === 'memory' ? MEMORY_POLL_MS : POLL_MS
    return startVisibilityAwarePolling({
      intervalMs: pollInterval,
      onTick: () => {
        void refreshScope(scope, workbenchTab, true)
      },
    })
  }, [scope, workbenchTab])

  return {
    ...sharedStore.data,
    refresh,
    refreshAuth,
    refreshRuntimes,
    refreshPluginUpdates,
    error: sharedStore.error,
  }
}

export function formatDuration(ms: number): string {
  if (!ms) return '—'
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const totalSec = Math.round(ms / 1000)
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
}

export function formatTime(ms?: number): string {
  if (!ms) return '—'
  const d = new Date(ms)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })
}

export function formatIsoTime(iso?: string): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return '—'
  const d = new Date(ms)
  const sameDay = d.toDateString() === new Date().toDateString()
  return sameDay
    ? d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })
    : `${d.getMonth() + 1}/${d.getDate()} ${d.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}`
}
