import { appsUnsupported, type AppsGeneration } from '@workmate/runtime-codex'
import {
  ExternalCatalogLlmAdapter,
  normalizeCatalogModels,
  type CatalogModelEntry,
} from '../catalog-adapter.js'
import type {
  ExternalRuntimeOverride,
  ExternalRuntimeProfile,
  ExternalRuntimeProfileCapabilities,
  ExternalRuntimeProfileInput,
  ExternalRuntimeProfilePublicView,
  ExternalUsageLedgerSnapshot,
} from '../types.js'
import { createAcpRuntime } from './acp-runtime.js'
import { createCodexRuntime } from './codex-runtime.js'
import { resolveRuntimeSpecs, type ExternalRuntimeSpec } from './config.js'
import {
  toRuntimeSummary,
  type ExposedProfilePresetSummary,
  type ExternalRuntimeDefinition,
  type ExternalRuntimeSummary,
} from './definition.js'
import {
  profilePresetId,
  profileProviderId,
  RuntimeProfileStore,
} from './profile-store.js'
import { resolveRuntimeModelSelection } from './profile-resolver.js'
import {
  RuntimeSubscriptionQuotaService,
  type RuntimeQuotaTarget,
  type RuntimeSubscriptionQuotaQueryOptions,
  type RuntimeSubscriptionQuotasPayload,
} from './quota/index.js'

export interface ProfilePresetSyncHandler {
  syncProfilePreset(
    derived: ExternalRuntimeDefinition | undefined,
    presetId: string,
    providerId: string,
    catalog?: ExternalCatalogLlmAdapter,
  ): Promise<void>
  /** Optional independent LLM catalog registration hook for every profile (regardless of `exposeAsPreset`). */
  syncProfileCatalog?(
    providerId: string,
    catalog?: ExternalCatalogLlmAdapter,
  ): Promise<void> | void
}

export interface ExternalRuntimeRegistryOptions {
  readonly dataDir?: string
  readonly idleEvictMs?: number
  readonly catalogTtlMs?: number
  readonly enableDiscovery?: boolean
  readonly processEnv?: NodeJS.ProcessEnv
  readonly onWarn?: (message: string) => void
  readonly handoffScopeKey?: string
}

export interface ExternalRuntimeRegistryDisposeOptions {
  readonly preserveForHotReload?: boolean
  readonly handoffScopeKey?: string
}

function profileCacheKey(runtimeId: string, profileId?: string): string {
  return profileId ? `${runtimeId}:${profileId}` : runtimeId
}

const MAX_EXTERNAL_SESSION_INDEX_ENTRIES = 2000

/**
 * Enabled external runtimes keyed by id (= agent preset id), plus managed launch profiles
 * and optional dynamically exposed profile presets (`<runtimeId>:<profileId>`).
 * Exposed as `ctx.externalRuntimes`.
 */
export class ExternalRuntimeRegistry {
  private readonly runtimes = new Map<string, ExternalRuntimeDefinition>()
  private readonly exposedPresets = new Map<string, ExternalRuntimeDefinition>()
  private readonly catalogLoaders = new Map<string, () => Promise<readonly CatalogModelEntry[]>>()
  private readonly profileCatalogs = new Map<string, ExternalCatalogLlmAdapter>()
  private readonly mountedCatalogProviders = new Set<string>()
  private readonly externalSessionIndex = new Map<string, string>()
  private profileStore?: RuntimeProfileStore
  private presetSyncHandler?: ProfilePresetSyncHandler
  private catalogTtlMs = 5 * 60_000
  private onWarn?: (message: string) => void
  private readonly processEnv: NodeJS.ProcessEnv
  private readonly quotaService: RuntimeSubscriptionQuotaService

  constructor(options: { readonly processEnv?: NodeJS.ProcessEnv } = {}) {
    this.processEnv = options.processEnv ?? process.env
    this.quotaService = new RuntimeSubscriptionQuotaService({
      getTargets: refreshDiscovery => this.collectSubscriptionQuotaTargets(refreshDiscovery),
    })
  }

  attachProfileStore(
    store: RuntimeProfileStore,
    options: { readonly catalogTtlMs?: number; readonly onWarn?: (message: string) => void } = {},
  ): void {
    this.profileStore = store
    if (options.catalogTtlMs !== undefined) this.catalogTtlMs = options.catalogTtlMs
    if (options.onWarn) this.onWarn = options.onWarn
    this.rebuildExposedPresetDefinitions()
  }

  attachPresetSyncHandler(handler: ProfilePresetSyncHandler | undefined): void {
    this.presetSyncHandler = handler
  }

  attachCatalog(providerId: string, loader: () => Promise<readonly CatalogModelEntry[]>): void {
    this.catalogLoaders.set(providerId, loader)
  }

  detachCatalog(providerId: string): void {
    this.catalogLoaders.delete(providerId)
  }

  async listModelsForProvider(providerId: string): Promise<readonly CatalogModelEntry[] | undefined> {
    const loader = this.catalogLoaders.get(providerId)
    return loader ? await loader() : undefined
  }

  async listModelsForRuntime(
    runtimeId: string,
    profileId?: string,
    options: { readonly force?: boolean } = {},
  ): Promise<readonly CatalogModelEntry[] | undefined> {
    const cleanProfile = profileId?.trim() || undefined
    const def = this.resolve(runtimeId)
    if (!def) return undefined

    if (!cleanProfile && !def.boundProfile) {
      if (options.force) {
        const fresh = normalizeCatalogModels(await def.probeModels())
        return fresh.length > 0 ? fresh : normalizeCatalogModels(def.fallbackModels)
      }
      return await this.listModelsForProvider(def.providerId)
    }

    const baseId = def.parentRuntimeId ?? def.id
    const baseDef = this.runtimes.get(baseId)
    if (!baseDef) return undefined
    const resolvedProfileId = cleanProfile ?? def.profileId
    const profile =
      (resolvedProfileId ? this.profileStore?.get(baseId, resolvedProfileId) : undefined) ??
      def.boundProfile
    if (!profile) {
      return await this.listModelsForProvider(baseDef.providerId)
    }

    const adapter = this.ensureRegisteredProfileCatalog(baseDef, profile)
    if (options.force) {
      adapter.invalidate()
      const fresh = await adapter.listCatalogEntries()
      return fresh.length > 0 ? fresh : normalizeCatalogModels(baseDef.fallbackModels)
    }
    return await adapter.listCatalogEntries()
  }

  async probeProfileModels(
    runtimeId: string,
    profileId?: string,
  ): Promise<readonly CatalogModelEntry[]> {
    const baseDef = this.runtimes.get(runtimeId)
    if (!baseDef) {
      throw new Error(`未找到外部运行时 "${runtimeId}"`)
    }
    const cleanProfile = profileId?.trim() || undefined
    if (!cleanProfile) {
      const models = normalizeCatalogModels(await baseDef.probeModels())
      return models.length > 0 ? models : normalizeCatalogModels(baseDef.fallbackModels)
    }
    const profile = this.profileStore?.get(runtimeId, cleanProfile)
    if (!profile) {
      throw new Error(`未找到运行时 "${runtimeId}" 的启动配置 "${cleanProfile}"`)
    }
    const adapter = this.ensureRegisteredProfileCatalog(baseDef, profile)
    adapter.invalidate()
    const models = await adapter.listCatalogEntries()
    return models.length > 0 ? models : normalizeCatalogModels(baseDef.fallbackModels)
  }

  async resolveDefaultSelection(
    runtimeId: string,
    profileId?: string,
  ): Promise<{ readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined> {
    const def = this.resolve(runtimeId)
    if (!def) return undefined
    const baseId = def.parentRuntimeId ?? def.id
    const baseDef = this.runtimes.get(baseId) ?? def
    const resolvedProfile =
      (profileId ? this.profileStore?.get(baseId, profileId) : undefined) ?? def.boundProfile
    const entries = await this.listModelsForRuntime(def.id, resolvedProfile?.id).catch(() => undefined)
    const profileDefaults = resolvedProfile
      ? baseDef.resolveProfileDefaults?.(resolvedProfile) ?? {
          ...(resolvedProfile.defaultModel ? { defaultModel: resolvedProfile.defaultModel } : {}),
          ...(resolvedProfile.defaultReasoningEffort
            ? { defaultReasoningEffort: resolvedProfile.defaultReasoningEffort }
            : {}),
        }
      : undefined
    const effectiveProvider =
      resolvedProfile && !def.profileId
        ? profileProviderId(baseId, resolvedProfile.id)
        : def.providerId
    return resolveRuntimeModelSelection({
      provider: effectiveProvider,
      runtimeDefaultModel: baseDef.defaultModel,
      ...(baseDef.defaultReasoningEffort
        ? { runtimeDefaultReasoningEffort: baseDef.defaultReasoningEffort }
        : {}),
      hasProfile: Boolean(resolvedProfile),
      ...(profileDefaults ? { profileDefaults } : {}),
      ...(entries ? { catalog: entries } : {}),
    })
  }

  register(definition: ExternalRuntimeDefinition): void {
    if (this.runtimes.has(definition.id)) {
      throw new Error(`external runtime "${definition.id}" is already registered`)
    }
    const clash = [...this.runtimes.values()].find((r) => r.providerId === definition.providerId)
    if (clash) {
      throw new Error(
        `external runtimes "${clash.id}" and "${definition.id}" share provider id "${definition.providerId}"`,
      )
    }
    this.runtimes.set(definition.id, definition)
  }

  /** Runtime (base or exposed profile preset) that owns sessions of `presetId`; `undefined` routes to native AgentLoop. */
  resolve(presetId: string | undefined): ExternalRuntimeDefinition | undefined {
    if (!presetId) return undefined
    return this.runtimes.get(presetId) ?? this.exposedPresets.get(presetId)
  }

  async generateApps(input: AppsGeneration & { agentPreset: string; runtimeProfileId?: string; provider?: string }): Promise<string> {
    const def = this.resolve(input.agentPreset)
    const base = def?.parentRuntimeId ? this.runtimes.get(def.parentRuntimeId) : def
    const profileId = input.runtimeProfileId || def?.profileId
    const profile = base && profileId ? this.profileStore?.get(base.id, profileId) : undefined
    if (!base?.generateApps || (profileId && !profile) || (def?.profileId && def.profileId !== profileId) ||
        (input.provider && input.provider !== def?.providerId &&
          (!profile || input.provider !== profileProviderId(base.id, profile.id)))) {
      throw appsUnsupported()
    }
    return base.generateApps(input, profile)
  }

  definitions(): readonly ExternalRuntimeDefinition[] {
    return [...this.runtimes.values()]
  }

  exposedPresetDefinitions(): readonly ExternalRuntimeDefinition[] {
    return [...this.exposedPresets.values()]
  }

  private resolveSkillDirsForDefinition(
    runtime: ExternalRuntimeDefinition,
    options?: { readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
  ): readonly string[] {
    const baseId = runtime.parentRuntimeId ?? runtime.id
    const baseDef = this.runtimes.get(baseId) ?? runtime
    if (typeof baseDef.resolveSkillDirs === 'function') {
      const profiles = runtime.boundProfile
        ? [runtime.boundProfile]
        : this.profileStore?.list(baseId) ?? []
      return baseDef.resolveSkillDirs(profiles, {
        env: options?.env ?? this.processEnv,
        ...(options?.homeDir ? { homeDir: options.homeDir } : {}),
      })
    }
    return runtime.skillDirs ?? []
  }

  private summarizeRuntime(runtime: ExternalRuntimeDefinition): ExternalRuntimeSummary {
    const skillDirs = this.resolveSkillDirsForDefinition(runtime)
    return toRuntimeSummary({
      ...runtime,
      ...(skillDirs.length > 0 ? { skillDirs } : {}),
    })
  }

  get(id: string): ExternalRuntimeSummary | undefined {
    const runtime = this.runtimes.get(id) ?? this.exposedPresets.get(id)
    return runtime ? this.summarizeRuntime(runtime) : undefined
  }

  list(): ExternalRuntimeSummary[] {
    return [...this.runtimes.values()].map((runtime) => this.summarizeRuntime(runtime))
  }

  listSkillDirs(options?: {
    readonly homeDir?: string
    readonly env?: NodeJS.ProcessEnv
  }): readonly string[] {
    const dirs = new Set<string>()
    for (const runtime of this.runtimes.values()) {
      for (const dir of this.resolveSkillDirsForDefinition(runtime, options)) {
        const clean = dir.trim()
        if (clean) dirs.add(clean)
      }
    }
    return [...dirs]
  }

  listExposedPresets(): ExposedProfilePresetSummary[] {
    return [...this.exposedPresets.values()].map((def) => ({
      ...this.summarizeRuntime(def),
      parentRuntimeId: def.parentRuntimeId!,
      profileId: def.profileId!,
    }))
  }

  getProfileCapabilities(runtimeId: string): ExternalRuntimeProfileCapabilities | undefined {
    const def = this.runtimes.get(runtimeId)
    return def?.getProfileCapabilities?.()
  }

  getProfile(runtimeId: string, profileId: string): ExternalRuntimeProfile | undefined {
    return this.profileStore?.get(runtimeId, profileId)
  }

  listProfiles(runtimeId?: string): ExternalRuntimeProfilePublicView[] {
    const list = this.profileStore?.listPublic(runtimeId) ?? []
    this.syncDiscoveredProfileCatalogs(runtimeId)
    return list
  }

  registerExternalSession(externalId: string, sessionId: string): void {
    const ext = externalId.trim()
    const sid = sessionId.trim()
    if (!ext || !sid) return
    if (this.externalSessionIndex.has(ext)) {
      this.externalSessionIndex.delete(ext)
    }
    this.externalSessionIndex.set(ext, sid)
    while (this.externalSessionIndex.size > MAX_EXTERNAL_SESSION_INDEX_ENTRIES) {
      const oldest = this.externalSessionIndex.keys().next().value
      if (oldest === undefined) break
      this.externalSessionIndex.delete(oldest)
    }
  }

  resolveSessionIdByExternalId(externalId: string): string | undefined {
    const ext = externalId.trim()
    if (!ext) return undefined
    return this.externalSessionIndex.get(ext)
  }

  readExternalUsageLedger(
    runtimeId: string,
    externalId: string,
    options?: { readonly sinceMs?: number; readonly untilMs?: number },
  ): ExternalUsageLedgerSnapshot | undefined {
    const cleanRuntime = runtimeId.trim()
    const cleanExternalId = externalId.trim()
    if (!cleanRuntime || !cleanExternalId) return undefined
    const def = this.resolve(cleanRuntime)
    if (!def) return undefined
    const baseDef = (def.parentRuntimeId ? this.runtimes.get(def.parentRuntimeId) : undefined) ?? def
    return baseDef.readExternalUsageLedger?.(cleanExternalId, options)
  }

  async listSubscriptionQuotas(
    options: RuntimeSubscriptionQuotaQueryOptions = {},
  ): Promise<RuntimeSubscriptionQuotasPayload> {
    return await this.quotaService.list(options)
  }

  private collectSubscriptionQuotaTargets(refreshDiscovery = false): RuntimeQuotaTarget[] {
    const targets: RuntimeQuotaTarget[] = []
    for (const def of this.runtimes.values()) {
      if (typeof def.probeSubscriptionQuota !== 'function') continue
      targets.push({ runtime: def })
      if (refreshDiscovery) this.profileStore?.invalidateDiscoveryCache(def.id)
      for (const profile of this.profileStore?.list(def.id) ?? []) {
        targets.push({ runtime: def, profile })
      }
    }
    return targets
  }

  async dispose(options: ExternalRuntimeRegistryDisposeOptions = {}): Promise<void> {
    this.quotaService.dispose()
    const preserve = Boolean(options.preserveForHotReload && options.handoffScopeKey)
    if (!preserve) {
      this.externalSessionIndex.clear()
    }
    await Promise.all(
      [...this.runtimes.values()].map(async (def) => {
        if (preserve && def.disposeForHotReload) {
          def.disposeForHotReload(options.handoffScopeKey!)
          return
        }
        await def.dispose?.().catch(() => {})
      }),
    )
  }

  async upsertProfile(input: ExternalRuntimeProfileInput): Promise<ExternalRuntimeProfilePublicView> {
    if (!this.profileStore) {
      throw new Error('当前外部运行时注册表未启用启动配置管理')
    }
    const saved = this.profileStore.upsert(input)
    this.profileCatalogs.delete(profileCacheKey(saved.runtimeId, saved.id))
    this.quotaService.invalidate()
    await this.runtimes.get(saved.runtimeId)?.invalidateProfile?.(saved.id)
    await this.syncExposedProfile(saved.runtimeId, saved.id)
    return this.profileStore.getPublic(saved.runtimeId, saved.id)!
  }

  async deleteProfile(runtimeId: string, profileId: string): Promise<boolean> {
    if (!this.profileStore) return false
    const existed = this.profileStore.delete(runtimeId, profileId)
    if (!existed) return false
    this.profileCatalogs.delete(profileCacheKey(runtimeId, profileId))
    this.quotaService.invalidate()
    await this.runtimes.get(runtimeId)?.invalidateProfile?.(profileId)
    await this.syncExposedProfile(runtimeId, profileId)
    return true
  }

  /** Sync all profile LLM catalogs and dynamically exposed DSH presets into the attached host handler. */
  async syncAllExposedPresets(): Promise<void> {
    if (!this.profileStore) return
    this.rebuildExposedPresetDefinitions()
    const profiles = this.profileStore.list()
    const activeProviders = new Set<string>()
    for (const profile of profiles) {
      const base = this.runtimes.get(profile.runtimeId)
      if (!base) continue
      const providerId = profileProviderId(base.id, profile.id)
      const catalog = this.ensureProfileCatalog(base, profile)
      activeProviders.add(providerId)
      this.catalogLoaders.set(providerId, () => catalog.listCatalogEntries())
      this.mountedCatalogProviders.add(providerId)
      await this.presetSyncHandler?.syncProfileCatalog?.(providerId, catalog)
      if (profile.exposeAsPreset) {
        await this.syncExposedProfile(profile.runtimeId, profile.id)
      }
    }
    for (const staleProviderId of [...this.mountedCatalogProviders]) {
      if (activeProviders.has(staleProviderId)) continue
      this.mountedCatalogProviders.delete(staleProviderId)
      this.catalogLoaders.delete(staleProviderId)
      await this.presetSyncHandler?.syncProfileCatalog?.(staleProviderId, undefined)
    }
  }

  private async syncExposedProfile(runtimeId: string, profileId: string): Promise<void> {
    const presetId = profilePresetId(runtimeId, profileId)
    const providerId = profileProviderId(runtimeId, profileId)
    const base = this.runtimes.get(runtimeId)
    const effective = this.profileStore?.get(runtimeId, profileId)

    if (!base || !effective) {
      this.exposedPresets.delete(presetId)
      this.catalogLoaders.delete(providerId)
      this.mountedCatalogProviders.delete(providerId)
      await this.presetSyncHandler?.syncProfileCatalog?.(providerId, undefined)
      await this.presetSyncHandler?.syncProfilePreset(undefined, presetId, providerId)
      return
    }

    const catalog = this.ensureProfileCatalog(base, effective)
    this.catalogLoaders.set(providerId, () => catalog.listCatalogEntries())
    this.mountedCatalogProviders.add(providerId)
    await this.presetSyncHandler?.syncProfileCatalog?.(providerId, catalog)

    if (!effective.exposeAsPreset) {
      this.exposedPresets.delete(presetId)
      await this.presetSyncHandler?.syncProfilePreset(undefined, presetId, providerId)
      return
    }

    const derived = this.buildDerivedPresetDefinition(base, effective)
    this.exposedPresets.set(presetId, derived)
    await this.presetSyncHandler?.syncProfilePreset(derived, presetId, providerId, catalog)
  }

  private rebuildExposedPresetDefinitions(): void {
    this.exposedPresets.clear()
    if (!this.profileStore) return
    for (const profile of this.profileStore.list()) {
      const base = this.runtimes.get(profile.runtimeId)
      if (!base) continue
      const providerId = profileProviderId(base.id, profile.id)
      const catalog = this.ensureProfileCatalog(base, profile)
      this.catalogLoaders.set(providerId, () => catalog.listCatalogEntries())
      if (!profile.exposeAsPreset) continue
      const derived = this.buildDerivedPresetDefinition(base, profile)
      this.exposedPresets.set(derived.id, derived)
    }
  }

  private ensureRegisteredProfileCatalog(
    base: ExternalRuntimeDefinition,
    profile: ExternalRuntimeProfile,
  ): ExternalCatalogLlmAdapter {
    const providerId = profileProviderId(base.id, profile.id)
    const catalog = this.ensureProfileCatalog(base, profile)
    this.catalogLoaders.set(providerId, () => catalog.listCatalogEntries())
    if (!this.mountedCatalogProviders.has(providerId)) {
      this.mountedCatalogProviders.add(providerId)
      void Promise.resolve(this.presetSyncHandler?.syncProfileCatalog?.(providerId, catalog)).catch(
        () => {},
      )
    }
    return catalog
  }

  private syncDiscoveredProfileCatalogs(runtimeId?: string): void {
    if (!this.profileStore) return
    for (const profile of this.profileStore.list(runtimeId)) {
      const base = this.runtimes.get(profile.runtimeId)
      if (!base) continue
      this.ensureRegisteredProfileCatalog(base, profile)
    }
  }

  private buildDerivedPresetDefinition(
    base: ExternalRuntimeDefinition,
    profile: ExternalRuntimeProfile,
  ): ExternalRuntimeDefinition {
    const id = profilePresetId(base.id, profile.id)
    const providerId = profileProviderId(base.id, profile.id)
    const displayName = `${base.displayName} · ${profile.name}`
    const description =
      profile.description?.trim() ||
      `基于 ${base.displayName} 的启动配置「${profile.name}」`
    const profileDefaults = base.resolveProfileDefaults?.(profile)
    const defaultModel = profile.defaultModel || profileDefaults?.defaultModel || base.defaultModel
    const defaultReasoningEffort =
      profile.defaultReasoningEffort ||
      profileDefaults?.defaultReasoningEffort ||
      (!profile.defaultModel && !profileDefaults?.defaultModel
        ? base.defaultReasoningEffort
        : undefined)
    return {
      id,
      displayName,
      description,
      providerId,
      defaultModel,
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      fallbackModels: base.fallbackModels,
      ...(base.swarmCapability ? { swarmCapability: { ...base.swarmCapability } } : {}),
      parentRuntimeId: base.id,
      profileId: profile.id,
      boundProfile: profile,
      ...(base.upgradedPoolAcrossHotReload ? { upgradedPoolAcrossHotReload: true } : {}),
      ...(base.resolveProfileDefaults
        ? { resolveProfileDefaults: (p) => base.resolveProfileDefaults!(p) }
        : {}),
      ...(base.readExternalUsageLedger
        ? {
            readExternalUsageLedger: (
              externalId: string,
              opts?: { readonly sinceMs?: number; readonly untilMs?: number },
            ) => base.readExternalUsageLedger!(externalId, opts),
          }
        : {}),
      probeModels: () => base.probeModels(profile),
      createDriver: (host) => base.createDriver({ ...host, profile: host.profile ?? profile }),
    }
  }

  private ensureProfileCatalog(
    base: ExternalRuntimeDefinition,
    profile: ExternalRuntimeProfile,
  ): ExternalCatalogLlmAdapter {
    const key = profileCacheKey(base.id, profile.id)
    const existing = this.profileCatalogs.get(key)
    if (existing) return existing
    const adapter = new ExternalCatalogLlmAdapter({
      displayName: `${base.displayName} · ${profile.name}`,
      ttlMs: this.catalogTtlMs,
      fallbackModels: base.fallbackModels,
      fetchModels: () => base.probeModels(profile),
      ...(this.onWarn ? { onWarn: this.onWarn } : {}),
    })
    this.profileCatalogs.set(key, adapter)
    return adapter
  }
}

function createRuntimeDefinition(
  spec: ExternalRuntimeSpec,
  options: ExternalRuntimeRegistryOptions = {},
): ExternalRuntimeDefinition {
  switch (spec.kind) {
    case 'codex-app-server':
      return createCodexRuntime(spec, options.onWarn)
    case 'acp':
      return createAcpRuntime(spec, {
        ...(options.dataDir ? { dataDir: options.dataDir } : {}),
        ...(options.idleEvictMs !== undefined ? { idleEvictMs: options.idleEvictMs } : {}),
        ...(options.onWarn ? { onWarn: options.onWarn } : {}),
        ...(options.handoffScopeKey ? { handoffScopeKey: options.handoffScopeKey } : {}),
      })
  }
}

/** Build the registry from built-in runtimes merged with user entries; disabled ones are skipped. */
export function createExternalRuntimeRegistry(
  overrides: readonly ExternalRuntimeOverride[],
  options: ExternalRuntimeRegistryOptions = {},
): ExternalRuntimeRegistry {
  const specs = resolveRuntimeSpecs(overrides)
  const store = new RuntimeProfileStore({
    specs,
    ...(options.dataDir ? { dataDir: options.dataDir } : {}),
    ...(options.enableDiscovery !== undefined ? { enableDiscovery: options.enableDiscovery } : {}),
    ...(options.processEnv ? { processEnv: options.processEnv } : {}),
  })
  const registry = new ExternalRuntimeRegistry({
    ...(options.processEnv ? { processEnv: options.processEnv } : {}),
  })
  for (const spec of specs) {
    if (!spec.enabled) continue
    registry.register(createRuntimeDefinition(spec, options))
  }
  registry.attachProfileStore(store, {
    ...(options.catalogTtlMs !== undefined ? { catalogTtlMs: options.catalogTtlMs } : {}),
    ...(options.onWarn ? { onWarn: options.onWarn } : {}),
  })
  return registry
}
