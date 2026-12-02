import { bridgeApi } from '../api.js'
import { formatModelSlugFallback } from '../components/options.js'
import type { ExposedRuntimePreset, RuntimeOption } from '../types.js'

export interface DshModelReasoning {
  readonly efforts: ReadonlyArray<{ readonly id: string; readonly name: string }>
  readonly defaultEffort?: string
}

export interface DshModelEntry {
  readonly id: string
  readonly name: string
  readonly reasoning?: DshModelReasoning
}

export interface DshModelProviderGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly DshModelEntry[]
}

export interface DshModelCatalogFailure {
  readonly id: string
  readonly name: string
  readonly message: string
}

export interface DshModelSelection {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}

export interface DshModelDirectoryState {
  readonly current: DshModelSelection | null
  readonly retainedEffort?: string
  readonly routable: boolean | null
  readonly groups: readonly DshModelProviderGroup[]
  readonly failures: readonly DshModelCatalogFailure[]
  readonly status: 'idle' | 'loading' | 'ready' | 'selecting' | 'error'
  readonly pending: DshModelSelection | null
  readonly error: string | null
}

export interface PresetRuntimeTarget {
  readonly kind: 'external' | 'native'
  readonly providerId?: string
  readonly defaultModel?: string
  /** Map of `profileId -> profileProviderId` for all launch profiles belonging to this runtime. */
  readonly profileProviders?: Readonly<Record<string, string>>
  /** Optional profile-specific default model keyed by `profileId`. */
  readonly profileDefaultModels?: Readonly<Record<string, string>>
}

export interface SessionExternalLaunchHint {
  readonly runtimeId?: string
  readonly profileId?: string
}

const BUILTIN_NATIVE_PRESET_TARGETS: Readonly<Record<string, PresetRuntimeTarget>> = {
  standard: { kind: 'native' },
  ptc: { kind: 'native' },
  minimal: { kind: 'native' },
  cordis: { kind: 'native' },
}

let runtimeTargets = new Map<string, PresetRuntimeTarget>(
  Object.entries(BUILTIN_NATIVE_PRESET_TARGETS),
)
let runtimeTargetsRevision = 1
const runtimeTargetsListeners = new Set<() => void>()

export function getRuntimeTargetsSnapshot(): {
  readonly map: ReadonlyMap<string, PresetRuntimeTarget>
  readonly revision: number
} {
  return { map: runtimeTargets, revision: runtimeTargetsRevision }
}

export function updateSessionFilterRuntimes(
  runtimes: readonly RuntimeOption[],
  exposedPresets: readonly ExposedRuntimePreset[] = [],
): void {
  const next = new Map<string, PresetRuntimeTarget>(
    Object.entries(BUILTIN_NATIVE_PRESET_TARGETS),
  )
  for (const rt of runtimes) {
    const profileProviders: Record<string, string> = {}
    const profileDefaultModels: Record<string, string> = {}
    for (const profile of rt.profiles ?? []) {
      const profProviderId = profile.providerId || `${rt.id}--${profile.id}-cli`
      profileProviders[profile.id] = profProviderId
      if (profile.defaultModel) {
        profileDefaultModels[profile.id] = profile.defaultModel
      }
      if (profile.exposeAsPreset && profile.presetId) {
        next.set(profile.presetId, {
          kind: 'external',
          providerId: profProviderId,
          ...(profile.defaultModel || rt.defaultModel
            ? { defaultModel: profile.defaultModel || rt.defaultModel }
            : {}),
        })
      }
    }
    next.set(rt.id, {
      kind: rt.kind,
      ...(rt.providerId ? { providerId: rt.providerId } : {}),
      ...(rt.defaultModel ? { defaultModel: rt.defaultModel } : {}),
      ...(Object.keys(profileProviders).length > 0 ? { profileProviders } : {}),
      ...(Object.keys(profileDefaultModels).length > 0 ? { profileDefaultModels } : {}),
    })
  }
  for (const exposed of exposedPresets) {
    if (!exposed.presetId || !exposed.providerId) continue
    next.set(exposed.presetId, {
      kind: 'external',
      providerId: exposed.providerId,
      ...(exposed.defaultModel ? { defaultModel: exposed.defaultModel } : {}),
    })
  }
  runtimeTargets = next
  runtimeTargetsRevision += 1
  for (const listener of runtimeTargetsListeners) {
    try {
      listener()
    } catch {
      // Isolate subscriber errors.
    }
  }
}

function isChildProfileProvider(
  presetId: string,
  providerId: string,
  target: PresetRuntimeTarget,
): boolean {
  if (target.profileProviders) {
    for (const mapped of Object.values(target.profileProviders)) {
      if (mapped === providerId) return true
    }
  }
  return providerId.startsWith(`${presetId}--`) && providerId.endsWith('-cli')
}

function defaultModelForProfileProvider(
  providerId: string,
  target: PresetRuntimeTarget,
): string | undefined {
  if (target.profileProviders && target.profileDefaultModels) {
    for (const [profileId, mapped] of Object.entries(target.profileProviders)) {
      if (mapped === providerId && target.profileDefaultModels[profileId]) {
        return target.profileDefaultModels[profileId]
      }
    }
  }
  return target.defaultModel
}

function resolveExternalProviderScope(
  presetId: string,
  target: PresetRuntimeTarget,
  raw: DshModelDirectoryState,
  externalLaunch?: SessionExternalLaunchHint | null,
): { readonly providerId?: string; readonly defaultModel?: string } {
  const launchProfileId = externalLaunch?.profileId?.trim() || ''
  const launchRuntimeId = externalLaunch?.runtimeId?.trim() || ''
  if (launchProfileId && (!launchRuntimeId || launchRuntimeId === presetId)) {
    const mapped = target.profileProviders?.[launchProfileId] ?? `${presetId}--${launchProfileId}-cli`
    const hasMappedGroup = raw.groups.some((g) => g.id === mapped)
    const catalogPending = raw.groups.length === 0 && raw.status !== 'ready'
    if (hasMappedGroup || catalogPending || target.profileProviders?.[launchProfileId]) {
      return {
        providerId: mapped,
        defaultModel: target.profileDefaultModels?.[launchProfileId] ?? target.defaultModel,
      }
    }
  }

  if (raw.current?.provider && isChildProfileProvider(presetId, raw.current.provider, target)) {
    return {
      providerId: raw.current.provider,
      defaultModel: defaultModelForProfileProvider(raw.current.provider, target),
    }
  }

  // Legacy sessions created with base providerId + a profile-exclusive model (e.g. `claude-code-cli` + `gemini-4-neon`):
  // locate the matching child profile provider group when the base catalog does not contain `raw.current.model`.
  if (raw.current && raw.current.provider === target.providerId && raw.groups.length > 0) {
    const baseGroup = raw.groups.find((g) => g.id === target.providerId)
    const inBase = baseGroup?.models.some((m) => m.id === raw.current!.model) ?? false
    if (!inBase) {
      const matchedChild = raw.groups.find(
        (g) =>
          isChildProfileProvider(presetId, g.id, target) &&
          g.models.some((m) => m.id === raw.current!.model),
      )
      if (matchedChild) {
        return {
          providerId: matchedChild.id,
          defaultModel: defaultModelForProfileProvider(matchedChild.id, target),
        }
      }
    }
  }

  return {
    ...(target.providerId ? { providerId: target.providerId } : {}),
    ...(target.defaultModel ? { defaultModel: target.defaultModel } : {}),
  }
}

function ensureCurrentModelVisible(
  groups: readonly DshModelProviderGroup[],
  current: DshModelSelection,
  routable: boolean,
): readonly DshModelProviderGroup[] {
  if (routable || !current.model.trim() || groups.length === 0) return groups
  const targetIdx = groups.findIndex((g) => g.id === current.provider)
  if (targetIdx < 0) return groups
  const targetGroup = groups[targetIdx]!
  if (targetGroup.models.some((m) => m.id === current.model)) return groups
  const fallbackEntry: DshModelEntry = {
    id: current.model,
    name: formatModelSlugFallback(current.model),
  }
  return groups.map((g, idx) =>
    idx === targetIdx ? { ...g, models: [...g.models, fallbackEntry] } : g,
  )
}

/**
 * Pure projection filtering a session's `ModelDirectoryState` to ONLY the models
 * belonging to the session's active `agentPreset` (and bound launch profile, if any).
 *
 * - External presets (`codex`, `agy`, `claude-code`, `trae`, or custom external runtimes)
 *   display only their dedicated `providerId` group — or their bound profile's dedicated
 *   `providerId` group (e.g. `claude-code--ark-proxy-cli`) when launched with a profile.
 * - Built-in native presets (`standard`, `ptc`, `minimal`, `cordis`) display only
 *   non-external LLM providers.
 * - If `raw.current` still points at a foreign provider (e.g. before an async preset switch
 *   commits `model/selected`), projects the active runtime's default model so the composer
 *   trigger and effort picker never display another Agent's model.
 */
export function filterModelDirectoryState(
  raw: DshModelDirectoryState,
  presetId: string | null | undefined,
  targets: ReadonlyMap<string, PresetRuntimeTarget> = runtimeTargets,
  externalLaunch?: SessionExternalLaunchHint | null,
): DshModelDirectoryState {
  const trimmedPreset = presetId?.trim() ?? ''
  if (!trimmedPreset) return raw
  const inferredCliProvider = `${trimmedPreset}-cli`
  const target: PresetRuntimeTarget | undefined =
    targets.get(trimmedPreset) ??
    (raw.groups.some((g) => g.id === inferredCliProvider)
      ? { kind: 'external', providerId: inferredCliProvider }
      : undefined)
  if (!target) return raw

  const externalProviderIds = new Set<string>()
  for (const entry of targets.values()) {
    if (entry.kind === 'external' && entry.providerId) {
      externalProviderIds.add(entry.providerId)
    }
    if (entry.profileProviders) {
      for (const profProviderId of Object.values(entry.profileProviders)) {
        externalProviderIds.add(profProviderId)
      }
    }
  }

  const scopedExternal =
    target.kind === 'external'
      ? resolveExternalProviderScope(trimmedPreset, target, raw, externalLaunch)
      : undefined
  const activeProviderId = scopedExternal?.providerId ?? target.providerId
  const activeDefaultModel = scopedExternal?.defaultModel ?? target.defaultModel

  const allowsProvider = (providerId: string): boolean => {
    if (target.kind === 'external' && activeProviderId) {
      return providerId === activeProviderId
    }
    return !externalProviderIds.has(providerId) && !providerId.endsWith('-cli')
  }

  // Remap legacy profile-bound sessions whose persisted `model/selection` still carries the
  // parent runtime's base `providerId` so they resolve cleanly against the profile catalog.
  const effectiveCurrent =
    target.kind === 'external' &&
    activeProviderId &&
    target.providerId &&
    activeProviderId !== target.providerId &&
    raw.current?.provider === target.providerId
      ? { ...raw.current, provider: activeProviderId }
      : raw.current

  const groups = raw.groups.filter((g) => allowsProvider(g.id))
  const failures = raw.failures.filter((f) => allowsProvider(f.id))

  // While catalog hasn't finished its initial load, filter groups/failures and hide foreign current.
  if (raw.groups.length === 0 && raw.status !== 'ready') {
    const keepCurrent = effectiveCurrent !== null && allowsProvider(effectiveCurrent.provider)
    return {
      ...raw,
      current: keepCurrent ? effectiveCurrent : null,
      ...(keepCurrent && raw.retainedEffort !== undefined ? { retainedEffort: raw.retainedEffort } : {}),
      groups,
      failures,
    }
  }

  if (effectiveCurrent !== null && allowsProvider(effectiveCurrent.provider)) {
    const routable = groups.some(
      (g) => g.id === effectiveCurrent.provider && g.models.some((m) => m.id === effectiveCurrent.model),
    )
    const displayGroups =
      raw.status === 'ready'
        ? ensureCurrentModelVisible(groups, effectiveCurrent, routable)
        : groups
    return {
      ...raw,
      current: effectiveCurrent,
      routable,
      groups: displayGroups,
      failures,
    }
  }

  // Foreign or missing `current`: synthesize the active runtime's default selection from `groups`.
  const primaryGroup = groups[0]
  const preferredModel =
    (activeDefaultModel
      ? primaryGroup?.models.find((m) => m.id === activeDefaultModel)
      : undefined) ?? primaryGroup?.models[0]

  if (!primaryGroup || !preferredModel) {
    const base: DshModelDirectoryState = {
      current: null,
      routable: groups.length === 0 ? false : null,
      groups,
      failures,
      status: raw.status,
      pending: raw.pending && allowsProvider(raw.pending.provider) ? raw.pending : null,
      error: raw.error,
    }
    return base
  }

  const defaultEffort = preferredModel.reasoning?.defaultEffort
  const retainedEffort =
    defaultEffort === undefined
      ? undefined
      : (preferredModel.reasoning?.efforts.find((e) => e.id === defaultEffort)?.name ?? defaultEffort)

  return {
    current: {
      provider: primaryGroup.id,
      model: preferredModel.id,
      ...(defaultEffort !== undefined ? { reasoningEffort: defaultEffort } : {}),
    },
    ...(retainedEffort !== undefined ? { retainedEffort } : {}),
    routable: true,
    groups,
    failures,
    status: raw.status,
    pending: raw.pending && allowsProvider(raw.pending.provider) ? raw.pending : null,
    error: raw.error,
  }
}

interface StoreLike<T> {
  getSnapshot(): T
  set?(value: T): void
  subscribe(listener: () => void): () => void
}

interface DirectoryLike {
  readonly sessionId?: string
  readonly store: StoreLike<DshModelDirectoryState>
  load(): Promise<DshModelDirectoryState>
}

interface SessionsServiceLike {
  scope?(sessionId: string): { effect?: (fn: () => () => void, label?: string) => void } | undefined
  binding?(sessionId: string):
    | {
        readonly session?: {
          readonly projections?: {
            faceOf?(key: string): StoreLike<unknown> | undefined
          }
        }
      }
    | undefined
  list?: StoreLike<{
    readonly byId?: Readonly<
      Record<
        string,
        {
          readonly projectionValues?: {
            readonly agentPreset?: unknown
            readonly externalLaunch?: unknown
          }
        }
      >
    >
  }>
}

interface ModelDirectoriesServiceLike {
  readonly live?: {
    readonly directories?: {
      readonly values?: Iterable<DirectoryLike>
    }
  }
  directoryFor(sessionId: string): DirectoryLike
}

const ENHANCED_STORE = Symbol.for('workmate-ui.scoped-model-store')

function readSessionPreset(sessions: SessionsServiceLike, sessionId: string): string | undefined {
  const face = sessions.binding?.(sessionId)?.session?.projections?.faceOf?.('agentPreset')
  const fromFace = face?.getSnapshot()
  if (typeof fromFace === 'string' && fromFace.length > 0) return fromFace
  const listed = sessions.list?.getSnapshot()?.byId?.[sessionId]?.projectionValues?.agentPreset
  return typeof listed === 'string' && listed.length > 0 ? listed : undefined
}

function parseLaunchHint(raw: unknown): SessionExternalLaunchHint | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const runtimeId = typeof rec.runtimeId === 'string' ? rec.runtimeId.trim() : ''
  const profileId = typeof rec.profileId === 'string' ? rec.profileId.trim() : ''
  if (!profileId) return undefined
  return { ...(runtimeId ? { runtimeId } : {}), profileId }
}

function readSessionExternalLaunch(
  sessions: SessionsServiceLike,
  sessionId: string,
): SessionExternalLaunchHint | undefined {
  const face = sessions.binding?.(sessionId)?.session?.projections?.faceOf?.('externalLaunch')
  const fromFace = parseLaunchHint(face?.getSnapshot())
  if (fromFace) return fromFace
  const listed = sessions.list?.getSnapshot()?.byId?.[sessionId]?.projectionValues?.externalLaunch
  return parseLaunchHint(listed)
}

function launchHintKey(hint: SessionExternalLaunchHint | undefined): string {
  return hint?.profileId ? `${hint.runtimeId ?? ''}:${hint.profileId}` : ''
}

export function enhanceDirectory(
  directory: DirectoryLike,
  sessionId: string,
  sessions: SessionsServiceLike,
): () => void {
  const store = directory.store as StoreLike<DshModelDirectoryState> & {
    [ENHANCED_STORE]?: () => void
  }
  if (store[ENHANCED_STORE]) return store[ENHANCED_STORE]

  const origGetSnapshot = store.getSnapshot.bind(store)
  const origSet = store.set?.bind(store)

  let cachedRaw: DshModelDirectoryState | undefined
  let cachedPreset: string | undefined
  let cachedLaunchKey = ''
  let cachedRev = -1
  let cachedFiltered: DshModelDirectoryState | undefined

  const computeFiltered = (): DshModelDirectoryState => {
    const raw = origGetSnapshot()
    const preset = readSessionPreset(sessions, sessionId)
    const launch = readSessionExternalLaunch(sessions, sessionId)
    const nextLaunchKey = launchHintKey(launch)
    const { map, revision } = getRuntimeTargetsSnapshot()
    if (
      cachedFiltered !== undefined &&
      raw === cachedRaw &&
      preset === cachedPreset &&
      nextLaunchKey === cachedLaunchKey &&
      revision === cachedRev
    ) {
      return cachedFiltered
    }
    cachedRaw = raw
    cachedPreset = preset
    cachedLaunchKey = nextLaunchKey
    cachedRev = revision
    cachedFiltered = filterModelDirectoryState(raw, preset, map, launch)
    return cachedFiltered
  }

  store.getSnapshot = computeFiltered

  let lastObservedPreset = readSessionPreset(sessions, sessionId)
  let lastObservedLaunchKey = launchHintKey(readSessionExternalLaunch(sessions, sessionId))
  let lastObservedRev = getRuntimeTargetsSnapshot().revision

  const pulseStore = () => {
    origSet?.({ ...origGetSnapshot() })
  }

  const onExternalInputChanged = () => {
    const nextPreset = readSessionPreset(sessions, sessionId)
    const nextLaunchKey = launchHintKey(readSessionExternalLaunch(sessions, sessionId))
    const nextRev = getRuntimeTargetsSnapshot().revision
    if (
      nextPreset === lastObservedPreset &&
      nextLaunchKey === lastObservedLaunchKey &&
      nextRev === lastObservedRev
    ) {
      return
    }
    lastObservedPreset = nextPreset
    lastObservedLaunchKey = nextLaunchKey
    lastObservedRev = nextRev
    pulseStore()
  }

  const unsubs: Array<() => void> = []
  const projections = sessions.binding?.(sessionId)?.session?.projections
  const presetFace = projections?.faceOf?.('agentPreset')
  if (presetFace) {
    unsubs.push(presetFace.subscribe(onExternalInputChanged))
  }
  const launchFace = projections?.faceOf?.('externalLaunch')
  if (launchFace) {
    unsubs.push(launchFace.subscribe(onExternalInputChanged))
  }
  if (sessions.list) {
    unsubs.push(sessions.list.subscribe(onExternalInputChanged))
  }
  runtimeTargetsListeners.add(onExternalInputChanged)
  unsubs.push(() => {
    runtimeTargetsListeners.delete(onExternalInputChanged)
  })

  let restored = false
  const restore = () => {
    if (restored) return
    restored = true
    for (const unsub of unsubs) unsub()
    unsubs.length = 0
    store.getSnapshot = origGetSnapshot
    delete store[ENHANCED_STORE]
  }
  store[ENHANCED_STORE] = restore

  sessions.scope?.(sessionId)?.effect?.(() => restore, 'workmate-ui.session-model-filter.session')

  // Immediately notify any subscriber that mounted before `enhanceDirectory` ran.
  pulseStore()

  return restore
}

export function installSessionModelFilter(scope: {
  readonly modelDirectories: ModelDirectoriesServiceLike
  readonly sessions: SessionsServiceLike
  effect?: (fn: () => () => void, label?: string) => void
}): void {
  void bridgeApi
    .runtimeCatalog()
    .then(({ runtimes, exposedPresets }) => updateSessionFilterRuntimes(runtimes, exposedPresets))
    .catch(() => {})

  const restorers = new Set<() => void>()
  const modelDirectories = scope.modelDirectories
  const sessions = scope.sessions

  // 1. Enhance any ModelDirectory already created before our plugin initialized.
  for (const existing of modelDirectories.live?.directories?.values ?? []) {
    if (existing.sessionId) {
      restorers.add(enhanceDirectory(existing, existing.sessionId, sessions))
    }
  }

  // 2. Patch `directoryFor` on the service prototype (or object) so future sessions are enhanced too.
  const proto = Object.getPrototypeOf(modelDirectories) as ModelDirectoriesServiceLike | null
  const patchHost: ModelDirectoriesServiceLike =
    proto && typeof proto.directoryFor === 'function' ? proto : modelDirectories
  const origDirectoryFor = patchHost.directoryFor

  patchHost.directoryFor = function patchedDirectoryFor(this: unknown, sessionId: string): DirectoryLike {
    const dir = origDirectoryFor.call(this, sessionId)
    restorers.add(enhanceDirectory(dir, sessionId, sessions))
    return dir
  }

  scope.effect?.(
    () => () => {
      patchHost.directoryFor = origDirectoryFor
      for (const restore of restorers) restore()
      restorers.clear()
    },
    'workmate-ui.session-model-filter',
  )
}
