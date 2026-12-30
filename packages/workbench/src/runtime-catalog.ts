import { MAX_APPS_BYTES } from '@workmate/apps'
import type { Context } from '@deepseek-ai/cordis'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ReasoningEffortId, TokenUsage } from '@deepseek-ai/dsh-llm'
import { appendPluginRecord, type Session } from '@deepseek-ai/dsh-session'
import { resolveHostAgentPresets } from './hot-reload-handoff.js'
import { buildRuntimeConcurrencyKey } from './runtime-concurrency.js'

/**
 * Session plugin record consumed by `workmate-runtimes` to bind a session
 * to a specific launch profile (env/configFile/cliProfile/args/authMethodId).
 */
export const EXTERNAL_LAUNCH_RECORD_TYPE = 'plugin:external-agent/launch' as const
export const EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE = 'plugin:external-agent/connect-options' as const

export interface ExternalLaunchRecord {
  readonly runtimeId: string
  readonly profileId: string
}

export interface ExternalConnectOptionsRecord {
  readonly allowRetiringBorrow?: boolean
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:external-agent/launch': {
      runtimeId: string
      profileId: string
    }
    'plugin:external-agent/connect-options': {
      allowRetiringBorrow?: boolean
    }
  }
}

/**
 * Consumer-side contract of the optional `externalRuntimes` service published by
 * `workmate-runtimes`. Declared here (not imported) so the bridge
 * depends only on the shape it reads, never on any external runtime implementation.
 */
export interface RuntimeTierTargetRecommendation {
  readonly weight: number
  readonly model: string
  readonly reasoningEffort: string
}

export interface RuntimeNewBotPreference {
  readonly priority: number
  readonly defaultModel?: string
  readonly reasoningEffort?: string
}

/** Declarative strategy used by a runtime to activate Swarm / Agent Team collaboration. */
export type SwarmActivationStrategy =
  | 'dsh-agent-team'
  | 'native-slash'
  | 'acp-session-meta'
  | 'app-server-config'

/** Runtime-advertised Swarm capability metadata (consumed across workbench/UI without engine hard-coding). */
export interface RuntimeSwarmCapability {
  readonly supported: boolean
  readonly strategy?: SwarmActivationStrategy
  readonly requiresLeadingSlashPrompt?: boolean
  readonly injectsOrchestrationGuidance?: boolean
}

export interface ExternalRuntimeSummary {
  readonly supportsApps?: boolean
  readonly id: string
  readonly displayName: string
  readonly description: string
  readonly providerId: string
  readonly defaultModel: string
  readonly defaultReasoningEffort?: string
  readonly fallbackEffortsByModel?: Readonly<Record<string, readonly string[]>>
  readonly cliCommandAliases?: readonly string[]
  readonly ambientSessionEnvKeys?: readonly string[]
  readonly autoAuthMethodByEnv?: Readonly<Record<string, string>>
  readonly preferredForNewBot?: RuntimeNewBotPreference
  readonly recommendedTierRouting?: Readonly<
    Record<'lite' | 'standard' | 'heavy', RuntimeTierTargetRecommendation>
  >
  readonly skillDirs?: readonly string[]
  readonly swarmCapability?: RuntimeSwarmCapability
}

export interface ExternalModelMeta {
  readonly id: string
  readonly name: string
  readonly reasoningEfforts?: readonly string[]
  readonly defaultEffort?: string
  readonly isDefault?: boolean
}

export interface ExternalRuntimeAuthMethod {
  readonly id: string
  readonly name?: string
  readonly description?: string
}

export interface RuntimeProfileCapabilities {
  readonly supportsCliProfile: boolean
  readonly supportsConfigFile: boolean
  readonly configFileHint?: string
  readonly supportsEnv: boolean
  readonly envHints?: readonly string[]
  readonly supportsArgs: boolean
  readonly supportsAuthMethod: boolean
  readonly authMethods?: readonly ExternalRuntimeAuthMethod[]
  readonly supportsExposeAsPreset: boolean
}

export interface RuntimeProfileSummary {
  readonly id: string
  readonly runtimeId: string
  readonly name: string
  readonly description?: string
  readonly source: 'discovered' | 'config' | 'user'
  readonly cliProfile?: string
  readonly configFile?: string
  readonly env?: Readonly<Record<string, string>>
  readonly secretEnvKeys?: readonly string[]
  readonly args?: readonly string[]
  readonly argsMode?: 'append' | 'prepend' | 'replace'
  readonly authMethodId?: string
  readonly defaultModel?: string
  readonly defaultReasoningEffort?: string
  readonly exposeAsPreset?: boolean
  readonly presetId?: string
  readonly providerId?: string
}

export interface RuntimeProfileInput {
  readonly id?: string
  readonly runtimeId: string
  readonly name: string
  readonly description?: string
  readonly cliProfile?: string
  readonly configFile?: string
  readonly env?: Readonly<Record<string, string>>
  readonly removeEnvKeys?: readonly string[]
  readonly args?: readonly string[]
  readonly argsMode?: 'append' | 'prepend' | 'replace'
  readonly authMethodId?: string
  readonly defaultModel?: string
  readonly defaultReasoningEffort?: string
  readonly exposeAsPreset?: boolean
}

export interface ExposedExternalPresetSummary {
  readonly presetId: string
  readonly runtimeId: string
  readonly profileId: string
  readonly displayName: string
  readonly description: string
  readonly providerId: string
  readonly defaultModel: string
  readonly defaultReasoningEffort?: string
  readonly swarmCapability?: RuntimeSwarmCapability
}

interface RawExposedPresetRow {
  readonly id?: string
  readonly presetId?: string
  readonly parentRuntimeId?: string
  readonly runtimeId?: string
  readonly profileId: string
  readonly displayName: string
  readonly description: string
  readonly providerId: string
  readonly defaultModel: string
  readonly defaultReasoningEffort?: string
  readonly swarmCapability?: RuntimeSwarmCapability
}

export interface ExternalUsageLedgerEntry {
  readonly timestampMs: number
  readonly usage: TokenUsage
  readonly isSubagent?: boolean
  readonly model?: string
}

export interface ExternalUsageLedgerSnapshot {
  readonly externalId: string
  readonly totalUsage: TokenUsage
  readonly entries: readonly ExternalUsageLedgerEntry[]
}

export type RuntimeQuotaWindowKind = 'five_hour' | 'weekly' | 'daily' | 'monthly' | 'other'

export interface RuntimeQuotaWindow {
  readonly id: string
  readonly kind: RuntimeQuotaWindowKind
  readonly label: string
  readonly remainingPct?: number
  readonly resetsAtMs?: number
  readonly remainingAmount?: number
  readonly limitAmount?: number
  readonly disabled?: boolean
}

export interface RuntimeQuotaGroup {
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly windows: readonly RuntimeQuotaWindow[]
}

export interface RuntimeSubscriptionQuotaItem {
  readonly key: string
  readonly runtimeId: string
  readonly runtimeName: string
  /** Built-in product name, independent of local naming overrides. */
  readonly publicRuntimeName?: string
  readonly profileId?: string
  readonly profileName?: string
  readonly planName?: string
  readonly credits?: {
    readonly balance?: string
    readonly unlimited?: boolean
  }
  readonly status: 'ok' | 'error'
  readonly stale?: boolean
  /** Previous reading while this account is still being probed. */
  readonly refreshing?: boolean
  readonly error?: string
  readonly groups: readonly RuntimeQuotaGroup[]
  readonly fetchedAtMs: number
}

export interface RuntimeSubscriptionQuotasPayload {
  /** The directory returned a completed snapshot within its TTL. */
  readonly cached?: boolean
  /** Present only while a progressive refresh is still running. */
  readonly nextCursor?: string
  readonly invalidated?: boolean
  readonly generatedAtMs: number
  readonly ttlMs: number
  readonly items: readonly RuntimeSubscriptionQuotaItem[]
}

export interface RuntimeSubscriptionQuotaQueryOptions {
  /** In-process recipients can revalidate a queued result without querying quotas again. */
  readonly onValidityCheck?: (check: () => boolean) => void
  readonly refresh?: boolean
  readonly progress?: string
  readonly signal?: AbortSignal
}

const DEFAULT_SUBSCRIPTION_QUOTA_TTL_MS = 5 * 60_000

export class AppsUnsupportedError extends Error {
  readonly code = 'apps_unsupported'
  constructor() {
    super('Apps generation unavailable')
    this.name = 'AppsUnsupportedError'
  }
}

function unsupportedAppsCode(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('code' in error)) return false
  return error.code === 'apps_unsupported' || error.code === 'MODEL_UNSUPPORTED' ||
    error.code === 'UNKNOWN_MODEL' || error.code === 'NO_ADAPTER'
}

export interface AppsGenerationInput {
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly model?: string
  readonly provider?: string
  readonly prompt: string
  readonly signal: AbortSignal
  readonly onDelta: (delta: string) => void
}

interface ExternalRuntimeDirectory {
  generateApps?(input: AppsGenerationInput): Promise<string>
  list(): readonly ExternalRuntimeSummary[]
  get(id: string): ExternalRuntimeSummary | undefined
  listSkillDirs?(): readonly string[]
  listModelsForProvider?(providerId: string): Promise<readonly ExternalModelMeta[] | undefined>
  listExposedPresets?(): readonly RawExposedPresetRow[]
  getProfileCapabilities?(runtimeId: string): RuntimeProfileCapabilities | undefined
  listProfiles?(runtimeId?: string): readonly RuntimeProfileSummary[]
  upsertProfile?(
    input: RuntimeProfileInput,
  ): Promise<RuntimeProfileSummary> | RuntimeProfileSummary
  deleteProfile?(runtimeId: string, profileId: string): Promise<boolean> | boolean
  listModelsForRuntime?(
    runtimeId: string,
    profileId?: string,
    options?: { readonly force?: boolean },
  ): Promise<readonly ExternalModelMeta[] | undefined>
  probeProfileModels?(
    runtimeId: string,
    profileId?: string,
  ): Promise<readonly ExternalModelMeta[]>
  resolveSessionIdByExternalId?(externalId: string): string | undefined
  readExternalUsageLedger?(
    runtimeId: string,
    externalId: string,
    options?: { readonly sinceMs?: number; readonly untilMs?: number },
  ): ExternalUsageLedgerSnapshot | undefined
  listSubscriptionQuotas?(options?: RuntimeSubscriptionQuotaQueryOptions): Promise<RuntimeSubscriptionQuotasPayload>
}

interface AgentPresetRow {
  readonly id: string
  readonly name?: string
  readonly description?: string
  readonly isDefault: boolean
  readonly broken?: string
}

interface AgentPresetRosterSource {
  remoteExportList(): Promise<{ readonly presets: readonly AgentPresetRow[] }>
  mount?(agentCtx: Context, presetId?: string): Promise<unknown>
}

interface AgentDefaultModelSource {
  currentSelection?(): {
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
  }
}

export interface AgentLaunchInput {
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly explicitProvider?: string
  readonly explicitModel?: string
  readonly explicitReasoningEffort?: string
  readonly requireNativeModel?: boolean
}

export interface ResolvedAgentLaunch {
  readonly isExternal: boolean
  readonly runtimeProfileId?: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: ReasoningEffortId
  mountPreset(
    agentCtx: Context | undefined,
    agent?: { readonly session?: Session },
  ): Promise<void>
}

/** One selectable agent runtime as the configuration UI presents it. */
export interface RuntimeOption {
  readonly id: string
  readonly name: string
  readonly description: string
  readonly kind: 'external' | 'native'
  readonly group: 'builtin' | 'custom'
  readonly providerId?: string
  readonly defaultModel?: string
  readonly supportsReasoningEffort: boolean
  readonly fallbackEffortsByModel?: Readonly<Record<string, readonly string[]>>
  readonly supportsProfiles?: boolean
  readonly profileCapabilities?: RuntimeProfileCapabilities
  readonly profiles?: readonly RuntimeProfileSummary[]
  readonly cliCommandAliases?: readonly string[]
  readonly ambientSessionEnvKeys?: readonly string[]
  readonly autoAuthMethodByEnv?: Readonly<Record<string, string>>
  readonly preferredForNewBot?: RuntimeNewBotPreference
  readonly recommendedTierRouting?: Readonly<
    Record<'lite' | 'standard' | 'heavy', RuntimeTierTargetRecommendation>
  >
  readonly skillDirs?: readonly string[]
  readonly swarmCapability?: RuntimeSwarmCapability
  readonly isDefault: boolean
  readonly broken?: string
}

const DSH_NATIVE_SWARM_CAPABILITY: RuntimeSwarmCapability = {
  supported: true,
  strategy: 'dsh-agent-team',
  injectsOrchestrationGuidance: true,
}

const UNSUPPORTED_SWARM_CAPABILITY: RuntimeSwarmCapability = {
  supported: false,
}

/**
 * Mirrors `@deepseek-ai/dsh-client-ui-agent-preset` Simplified Chinese copy
 * so shipped DSH presets present identical names and descriptions everywhere.
 */
const BUILTIN_DSH_PRESETS: Readonly<
  Record<
    string,
    {
      readonly name: string
      readonly description: string
      readonly swarmCapability: RuntimeSwarmCapability
    }
  >
> = {
  standard: {
    name: '标准模式',
    description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
    swarmCapability: DSH_NATIVE_SWARM_CAPABILITY,
  },
  ptc: {
    name: 'PTC 模式',
    description: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
    swarmCapability: DSH_NATIVE_SWARM_CAPABILITY,
  },
  minimal: {
    name: '极简模式',
    description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    swarmCapability: UNSUPPORTED_SWARM_CAPABILITY,
  },
  cordis: {
    name: '创造模式',
    description: '用对话定制 DSH：让 Agent 编写插件，添加新功能或界面；也能组合工具和提示词，创建自己的模式。',
    swarmCapability: DSH_NATIVE_SWARM_CAPABILITY,
  },
}

const BUILTIN_ORDER: Readonly<Record<string, number>> = {
  standard: 0,
  ptc: 1,
  minimal: 2,
  cordis: 3,
}

/**
 * Read-only + profile-delegating view joining DSH's agent preset roster with the
 * external runtime directory, so the bridge never hard-codes which engines exist.
 */
export class RuntimeCatalog {
  constructor(private readonly ctx: Context) {}

  /** One tool-free request. Never mount a preset, attach a session, or fall back to a different provider. */
  async generateApps(input: AppsGenerationInput): Promise<string> {
    try {
      const directory = this.directory()
      if (input.signal.aborted) throw new Error()
      if (!input.agentPreset.trim()) throw new AppsUnsupportedError()
      const external = directory?.get(input.agentPreset)
      if (external) {
        if (!directory?.generateApps || external.supportsApps === false) throw new AppsUnsupportedError()
        const source = await directory.generateApps(input)
        if (input.signal.aborted || !source.trim() || Buffer.byteLength(source) > MAX_APPS_BYTES) throw new Error()
        return source
      }
      if (input.runtimeProfileId || !Object.hasOwn(BUILTIN_DSH_PRESETS, input.agentPreset) ||
          typeof this.ctx.llm?.stream !== 'function') throw new AppsUnsupportedError()
      const current = input.provider && input.model ? undefined : this.readAgentDefaultSelection()
      const provider = input.provider || current?.provider
      const model = input.model || current?.model
      if (!provider || !model || this.isExternalProvider(provider) ||
          (!input.provider && model !== current?.model) || (!input.model && provider !== current?.provider)) {
        throw new AppsUnsupportedError()
      }
      return await this.nativeApps(input, provider, model)
    } catch (error) {
      if (!input.signal.aborted && unsupportedAppsCode(error)) throw new AppsUnsupportedError()
      // Providers and process launchers can include request bodies, credentials or paths in errors.
      throw new Error(input.signal.aborted ? 'Apps generation cancelled' : 'Apps generation failed')
    }
  }

  private async nativeApps(input: AppsGenerationInput, provider: string, model: string): Promise<string> {
    const stream = this.ctx.llm.stream({
      provider, model, tools: [], maxTokens: 16_384, signal: input.signal,
      messages: [{ role: 'user', content: [{ type: 'text', text: input.prompt }] }],
    })
    let source = ''
    let bytes = 0
    let finished = false
    const streamed = new Set<number>()
    for await (const chunk of stream) {
      if (input.signal.aborted || finished || chunk.type === 'tool-call-delta' ||
          (chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
          (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) throw new Error()
      if (chunk.type === 'finish') {
        if (chunk.reason.kind === 'error' && unsupportedAppsCode(chunk.reason.failure)) throw new AppsUnsupportedError()
        if (chunk.reason.kind !== 'stop') throw new Error()
        finished = true
      }
      const text = chunk.type === 'text-delta' ? chunk.text
        : chunk.type === 'block-end' && chunk.block.type === 'text' && !streamed.has(chunk.index) ? chunk.block.text : ''
      if (!text) continue
      if (chunk.type === 'text-delta') streamed.add(chunk.index) // One entry per non-empty delta at most.
      bytes += Buffer.byteLength(text)
      if (bytes > MAX_APPS_BYTES) throw new Error()
      source += text
      input.onDelta(text)
    }
    if (!finished || input.signal.aborted || !source.trim()) throw new Error()
    return source
  }

  /** Provider id that owns a preset's model catalog; undefined for native presets. */
  providerFor(presetId: string): string | undefined {
    return this.directory()?.get(presetId)?.providerId
  }

  /** Provider id for `(runtimeId, profileId)`, preferring the profile's dedicated LLM catalog provider. */
  providerForProfile(runtimeId: string, profileId?: string): string | undefined {
    const cleanRuntime = runtimeId.trim()
    const cleanProfile = profileId?.trim() || undefined
    if (cleanRuntime && cleanProfile) {
      const profileMeta = this.getProfile(cleanRuntime, cleanProfile)
      if (profileMeta?.providerId) return profileMeta.providerId
    }
    return cleanRuntime ? this.providerFor(cleanRuntime) : undefined
  }

  /**
   * Resolve the canonical concurrency pool key for `(agentPreset, runtimeProfileId)`.
   * Exposed external presets (e.g. a profile synced as a standalone DSH preset) map
   * back to `<runtimeId>::<profileId>` so both selection paths share one pool and limit.
   */
  resolveConcurrencyKey(agentPreset?: string, runtimeProfileId?: string): string {
    const cleanPreset = agentPreset?.trim() ?? ''
    const cleanProfile = runtimeProfileId?.trim() ?? ''
    if (cleanProfile) {
      return buildRuntimeConcurrencyKey(cleanPreset, cleanProfile)
    }
    if (cleanPreset) {
      const exposed = this.listExposedPresets().find((p) => p.presetId === cleanPreset)
      if (exposed) {
        return buildRuntimeConcurrencyKey(exposed.runtimeId, exposed.profileId)
      }
    }
    return buildRuntimeConcurrencyKey(cleanPreset)
  }

  private listExternalProviderIds(): ReadonlySet<string> {
    return new Set([
      ...(this.directory()?.list() ?? []).map((r) => r.providerId),
      ...this.listExposedPresets().map((p) => p.providerId),
      ...this.listProfiles().flatMap((p) => (p.providerId ? [p.providerId] : [])),
    ])
  }

  /** Whether a provider id belongs to an external CLI runtime rather than a native DSH LLM adapter. */
  isExternalProvider(providerId: string | undefined): boolean {
    if (!providerId) return true
    const externalProviders = this.listExternalProviderIds()
    if (externalProviders.has(providerId)) return true
    const configurableProviders = this.listConfigurableProviderIds()
    if (configurableProviders.has(providerId)) return false
    return providerId.endsWith('-cli')
  }

  /**
   * Resolve a native DSH LLM `(provider, model)` pair suitable for direct stateless `ctx.llm.stream()` calls
   * (such as fast Router triage). Never returns external CLI providers.
   */
  async resolveNativeLlmTarget(input: {
    readonly provider?: string
    readonly model?: string
  } = {}): Promise<{ readonly provider: string; readonly model: string } | undefined> {
    if (!this.ctx.llm) return undefined
    const externalProviders = this.listExternalProviderIds()
    const isExt = (id: string | undefined): boolean => this.isExternalProvider(id)

    const explicitProvider = input.provider?.trim() || undefined
    const explicitModel = input.model?.trim() || undefined
    const defaultSel = this.readAgentDefaultSelection()
    const nativeDefault =
      defaultSel?.provider && defaultSel?.model && !isExt(defaultSel.provider)
        ? { provider: defaultSel.provider, model: defaultSel.model }
        : undefined

    if (explicitProvider && explicitModel && !isExt(explicitProvider)) {
      const nativeIds = this.listNativeProviderIds(externalProviders)
      if (nativeIds.length === 0 || nativeIds.includes(explicitProvider)) {
        return { provider: explicitProvider, model: explicitModel }
      }
    }

    if (explicitModel) {
      const resolvedProvider = await this.findNativeProviderForModel(
        explicitModel,
        explicitProvider && !isExt(explicitProvider) ? explicitProvider : nativeDefault?.provider,
        externalProviders,
      )
      if (resolvedProvider && !isExt(resolvedProvider)) {
        return { provider: resolvedProvider, model: explicitModel }
      }
    }

    if (explicitProvider && !isExt(explicitProvider)) {
      const models = await this.listProviderModelsSafe(explicitProvider)
      if (models[0]?.id) {
        return { provider: explicitProvider, model: models[0].id }
      }
    }

    if (nativeDefault) return nativeDefault
    return await this.findFirstNativeModel(externalProviders)
  }

  /** Exposed profile presets dynamically registered by `workmate-runtimes`. */
  listExposedPresets(): readonly ExposedExternalPresetSummary[] {
    const raw = this.directory()?.listExposedPresets?.() ?? []
    const out: ExposedExternalPresetSummary[] = []
    for (const item of raw) {
      const presetId = (item.presetId ?? item.id ?? '').trim()
      const runtimeId = (item.runtimeId ?? item.parentRuntimeId ?? '').trim()
      if (!presetId || !runtimeId) continue
      out.push({
        presetId,
        runtimeId,
        profileId: item.profileId,
        displayName: item.displayName,
        description: item.description,
        providerId: item.providerId,
        defaultModel: item.defaultModel,
        ...(item.defaultReasoningEffort ? { defaultReasoningEffort: item.defaultReasoningEffort } : {}),
        ...(item.swarmCapability ? { swarmCapability: { ...item.swarmCapability } } : {}),
      })
    }
    return out
  }

  /**
   * Returns the Swarm / Agent Team capability declared by a runtime preset
   * (external runtime, exposed profile preset, or built-in DSH native preset).
   */
  getSwarmCapability(presetId: string): RuntimeSwarmCapability | undefined {
    const clean = presetId.trim()
    if (!clean) return undefined
    const dir = this.directory()
    const ext = dir?.get(clean)
    if (ext) {
      return ext.swarmCapability ? { ...ext.swarmCapability } : { supported: false }
    }
    const exposed = this.listExposedPresets().find((p) => p.presetId === clean)
    if (exposed) {
      if (exposed.swarmCapability) return { ...exposed.swarmCapability }
      const parentExt = dir?.get(exposed.runtimeId)
      if (parentExt) {
        return parentExt.swarmCapability ? { ...parentExt.swarmCapability } : { supported: false }
      }
    }
    const builtin = BUILTIN_DSH_PRESETS[clean]?.swarmCapability
    return builtin ? { ...builtin } : undefined
  }

  /** Whether the installed `externalRuntimes` service supports runtime launch profiles. */
  supportsProfiles(): boolean {
    const dir = this.directory()
    return typeof dir?.listProfiles === 'function' && typeof dir?.upsertProfile === 'function'
  }

  listProfiles(runtimeId?: string): readonly RuntimeProfileSummary[] {
    return this.directory()?.listProfiles?.(runtimeId) ?? []
  }

  getProfile(runtimeId: string, profileId: string): RuntimeProfileSummary | undefined {
    const dir = this.directory()
    if (!dir) return undefined
    // Always read from `listProfiles` so secret environment values stay masked.
    return dir.listProfiles?.(runtimeId).find((p) => p.id === profileId)
  }

  async upsertProfile(input: RuntimeProfileInput): Promise<RuntimeProfileSummary> {
    const dir = this.directory()
    if (typeof dir?.upsertProfile !== 'function') {
      throw new Error('当前宿主未启用外部 Agent 启动配置管理能力，请升级 WorkMate')
    }
    return await dir.upsertProfile(input)
  }

  async deleteProfile(runtimeId: string, profileId: string): Promise<boolean> {
    const dir = this.directory()
    if (typeof dir?.deleteProfile !== 'function') {
      throw new Error('当前宿主未启用外部 Agent 启动配置管理能力，请升级 WorkMate')
    }
    return await dir.deleteProfile(runtimeId, profileId)
  }

  async probeProfileModels(
    runtimeId: string,
    profileId?: string,
  ): Promise<readonly ExternalModelMeta[]> {
    const dir = this.directory()
    if (typeof dir?.probeProfileModels === 'function') {
      return await dir.probeProfileModels(runtimeId, profileId)
    }
    if (typeof dir?.listModelsForRuntime === 'function') {
      return (await dir.listModelsForRuntime(runtimeId, profileId, { force: true })) ?? []
    }
    const summary = dir?.get(runtimeId)
    if (summary && typeof dir?.listModelsForProvider === 'function') {
      return (await dir.listModelsForProvider(summary.providerId)) ?? []
    }
    throw new Error('当前宿主未启用外部 Agent 模型探测能力')
  }

  async modelsForRuntime(
    runtimeId: string,
    profileId?: string,
    options?: { readonly force?: boolean },
  ): Promise<readonly ExternalModelMeta[] | undefined> {
    const dir = this.directory()
    if (!dir) return undefined
    if (typeof dir.listModelsForRuntime === 'function') {
      return await dir.listModelsForRuntime(runtimeId, profileId, options)
    }
    const summary = dir.get(runtimeId)
    if (!summary) return undefined
    return await dir.listModelsForProvider?.(summary.providerId)
  }

  /**
   * Queries the ordered `reasoningEfforts` array declared for `(agentPreset, runtimeProfileId, model)`
   * strictly from the cached runtime/provider capability catalog (never forcing slow network probes).
   */
  async getModelReasoningEfforts(input: {
    readonly agentPreset: string
    readonly runtimeProfileId?: string
    readonly provider?: string
    readonly model?: string
  }): Promise<readonly string[] | undefined> {
    const cleanPreset = input.agentPreset.trim()
    const cleanProfile = input.runtimeProfileId?.trim() || undefined
    const explicitProvider = input.provider?.trim() || undefined
    const explicitModel = input.model?.trim() || undefined
    if (!cleanPreset) return undefined

    const ext = this.directory()?.get(cleanPreset)
    if (ext) {
      const profileMeta = cleanProfile ? this.getProfile(cleanPreset, cleanProfile) : undefined
      const targetModel =
        explicitModel || profileMeta?.defaultModel?.trim() || ext.defaultModel?.trim() || ''
      const models = await this.modelsForRuntime(cleanPreset, cleanProfile).catch(() => undefined)
      if (!models || models.length === 0) return undefined
      const matched =
        (targetModel ? models.find((m) => m.id === targetModel) : undefined) ??
        models.find((m) => m.isDefault) ??
        models[0]
      const efforts = matched?.reasoningEfforts?.map((e) => e.trim()).filter(Boolean)
      return efforts && efforts.length > 0 ? efforts : undefined
    }

    const exposed = this.listExposedPresets().find((p) => p.presetId === cleanPreset)
    if (exposed) {
      const targetModel = explicitModel || exposed.defaultModel?.trim() || ''
      const models = await this.modelsForRuntime(exposed.runtimeId, exposed.profileId).catch(
        () => undefined,
      )
      if (!models || models.length === 0) return undefined
      const matched =
        (targetModel ? models.find((m) => m.id === targetModel) : undefined) ??
        models.find((m) => m.isDefault) ??
        models[0]
      const efforts = matched?.reasoningEfforts?.map((e) => e.trim()).filter(Boolean)
      return efforts && efforts.length > 0 ? efforts : undefined
    }

    if (typeof this.ctx.llm?.resolveModelInfo !== 'function') return undefined
    const defaultSel = this.readAgentDefaultSelection()
    const model = explicitModel || defaultSel?.model
    if (!model) return undefined
    const externalProviders = this.listExternalProviderIds()
    let provider =
      explicitProvider && !this.isExternalProvider(explicitProvider)
        ? explicitProvider
        : defaultSel?.provider && !this.isExternalProvider(defaultSel.provider)
          ? defaultSel.provider
          : undefined
    if (!provider) {
      provider = await this.findNativeProviderForModel(model, undefined, externalProviders)
    }
    if (!provider) return undefined
    const detail = await this.ctx.llm.resolveModelInfo(provider, model).catch(() => undefined)
    const efforts = detail?.reasoning?.efforts?.map((e) => String(e.id).trim()).filter(Boolean)
    return efforts && efforts.length > 0 ? efforts : undefined
  }

  /**
   * Resolve the live available model list for any `(agentPreset, runtimeProfileId)` —
   * supporting both external CLI runtimes (including custom launch profiles such as proxies)
   * and native DSH presets.
   */
  async listAvailableModelsForPreset(
    presetId: string,
    runtimeProfileId?: string,
    options?: { readonly force?: boolean },
  ): Promise<{
    readonly isExternal: boolean
    readonly provider?: string
    readonly models: readonly (ExternalModelMeta & { readonly provider?: string })[]
  }> {
    const cleanPreset = presetId.trim()
    const cleanProfile = runtimeProfileId?.trim() || undefined
    const ext = this.directory()?.get(cleanPreset)
    if (ext) {
      const live = await this.modelsForRuntime(cleanPreset, cleanProfile, options).catch(
        () => undefined,
      )
      const list = live ?? []
      const effectiveProvider =
        (cleanProfile ? this.providerForProfile(cleanPreset, cleanProfile) : undefined) ??
        ext.providerId
      return {
        isExternal: true,
        provider: effectiveProvider,
        models: list.map((m) => ({ ...m, provider: effectiveProvider })),
      }
    }

    const externalProviders = this.listExternalProviderIds()
    const nativeProviders = this.listNativeProviderIds(externalProviders)
    const collected: Array<ExternalModelMeta & { readonly provider?: string }> = []
    for (const providerId of nativeProviders) {
      const rawModels = await this.listProviderModelsSafe(providerId)
      for (const raw of rawModels) {
        const modelId = raw.id
        if (!modelId) continue
        let name = (raw as { readonly name?: string }).name || modelId
        let reasoningEfforts: readonly string[] | undefined
        let defaultEffort: string | undefined
        if (typeof this.ctx.llm?.resolveModelInfo === 'function') {
          const detail = await this.ctx.llm.resolveModelInfo(providerId, modelId).catch(() => undefined)
          if (detail?.name) name = detail.name
          if (detail?.reasoning) {
            reasoningEfforts = detail.reasoning.efforts.map((e) => String(e.id)).filter(Boolean)
            if (detail.reasoning.defaultEffort) {
              defaultEffort = String(detail.reasoning.defaultEffort)
            }
          }
        }
        collected.push({
          id: modelId,
          name,
          provider: providerId,
          ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
        })
      }
    }
    return {
      isExternal: false,
      ...(nativeProviders[0] ? { provider: nativeProviders[0] } : {}),
      models: collected,
    }
  }

  /**
   * Resolve `provider`, `model`, `reasoningEffort`, `runtimeProfileId`, and preset-plugin mounting for
   * both external runtimes (`workmate-runtimes`) and built-in DSH native presets
   * (`standard`, `ptc`, `minimal`, `cordis`). Mirrors `@deepseek-ai/dsh-api-session-controller`
   * so native `AgentLoop` always receives valid `AgentOptions` and preset tools.
   */
  async resolveAgentLaunch(input: AgentLaunchInput): Promise<ResolvedAgentLaunch> {
    const presetId = input.agentPreset.trim()
    const runtimeProfileId = input.runtimeProfileId?.trim() || undefined
    const explicitProvider = input.explicitProvider?.trim() || undefined
    const explicitModel = input.explicitModel?.trim() || undefined
    const explicitEffort = input.explicitReasoningEffort?.trim() || undefined

    const ext = this.directory()?.get(presetId)
    const isExternal = Boolean(ext)

    const mountPreset = async (
      agentCtx: Context | undefined,
      agent?: { readonly session?: Session },
    ): Promise<void> => {
      if (isExternal && runtimeProfileId && agent?.session) {
        appendPluginRecord(agent.session, EXTERNAL_LAUNCH_RECORD_TYPE, {
          runtimeId: presetId,
          profileId: runtimeProfileId,
        })
      }
      if (!agentCtx) return
      if (typeof (agentCtx as { on?: unknown }).on === 'function') {
        installModelSelection(agentCtx)
      }
      if (!presetId) return
      const presets = resolveHostAgentPresets<AgentPresetRosterSource>(this.ctx)
      if (typeof presets?.mount !== 'function') return
      if (isExternal) {
        try {
          await presets.mount(agentCtx, presetId)
        } catch {
          // External runtimes supply their own tools; ignore missing preset-registry rows.
        }
        return
      }
      await presets.mount(agentCtx, presetId)
    }

    if (ext) {
      const profileMeta = runtimeProfileId ? this.getProfile(presetId, runtimeProfileId) : undefined
      const effectiveModel = explicitModel || profileMeta?.defaultModel
      const effectiveEffort = explicitEffort || profileMeta?.defaultReasoningEffort
      const effectiveProvider = profileMeta?.providerId || ext.providerId
      return {
        isExternal: true,
        ...(runtimeProfileId ? { runtimeProfileId } : {}),
        provider: effectiveProvider,
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(effectiveEffort ? { reasoningEffort: brandString<ReasoningEffortId>(effectiveEffort) } : {}),
        mountPreset,
      }
    }

    const externalProviders = this.listExternalProviderIds()
    const isExternalProvider = (id: string | undefined): boolean =>
      !id || externalProviders.has(id) || id.endsWith('-cli')

    const defaultSel = this.readAgentDefaultSelection()
    const nativeDefault =
      defaultSel?.provider && defaultSel?.model && !isExternalProvider(defaultSel.provider)
        ? {
            provider: defaultSel.provider,
            model: defaultSel.model,
            ...(defaultSel.reasoningEffort ? { reasoningEffort: defaultSel.reasoningEffort } : {}),
          }
        : undefined

    let provider: string | undefined
    let model: string | undefined

    if (explicitModel) {
      model = explicitModel
      if (explicitProvider && !isExternalProvider(explicitProvider)) {
        provider = explicitProvider
      } else {
        provider = await this.findNativeProviderForModel(
          explicitModel,
          nativeDefault?.provider,
          externalProviders,
        )
      }
    } else if (nativeDefault) {
      provider =
        explicitProvider && !isExternalProvider(explicitProvider)
          ? explicitProvider
          : nativeDefault.provider
      model = nativeDefault.model
    } else {
      const firstNative = await this.findFirstNativeModel(externalProviders, explicitProvider)
      provider =
        firstNative?.provider ??
        (explicitProvider && !isExternalProvider(explicitProvider) ? explicitProvider : undefined)
      model = firstNative?.model
    }

    if (input.requireNativeModel && this.ctx.llm && (!provider || !model)) {
      throw new Error(
        `内置运行时 "${presetId || 'standard'}" 缺少可用的原生模型配置（provider/model）：请先在 WorkMate「设置 → 模型」中配置原生模型服务商并设置默认模型，或在本数字伙伴配置中指定可用模型。`,
      )
    }

    const effortRaw =
      explicitEffort ||
      (model && nativeDefault?.model === model ? nativeDefault.reasoningEffort : undefined)

    return {
      isExternal: false,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effortRaw ? { reasoningEffort: brandString<ReasoningEffortId>(effortRaw) } : {}),
      mountPreset,
    }
  }

  private readAgentDefaultSelection():
    | { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string }
    | undefined {
    const svc = this.ctx.get('agentDefaultModel' as never) as AgentDefaultModelSource | undefined
    if (typeof svc?.currentSelection !== 'function') return undefined
    try {
      const sel = svc.currentSelection()
      const provider = sel?.provider?.trim() || undefined
      const model = sel?.model?.trim() || undefined
      const reasoningEffort = sel?.reasoningEffort?.trim() || undefined
      return {
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
      }
    } catch {
      return undefined
    }
  }

  private listConfigurableProviderIds(): ReadonlySet<string> {
    if (typeof this.ctx.llm?.listConfigurableProviders !== 'function') return new Set()
    try {
      return new Set(
        this.ctx.llm
          .listConfigurableProviders()
          .map((p) => p.provider)
          .filter(Boolean),
      )
    } catch {
      return new Set()
    }
  }

  private listNativeProviderIds(externalProviders: ReadonlySet<string>): string[] {
    if (typeof this.ctx.llm?.listProviders !== 'function') return []
    const configurableProviders = this.listConfigurableProviderIds()
    try {
      return this.ctx.llm
        .listProviders()
        .map((p) => p.id)
        .filter(
          (id) =>
            Boolean(id) &&
            !externalProviders.has(id) &&
            (configurableProviders.has(id) || !id.endsWith('-cli')),
        )
    } catch {
      return []
    }
  }

  private async listProviderModelsSafe(providerId: string): Promise<readonly { readonly id: string }[]> {
    if (typeof this.ctx.llm?.listModels !== 'function') return []
    try {
      return await this.ctx.llm.listModels(providerId)
    } catch {
      return []
    }
  }

  private async findNativeProviderForModel(
    modelId: string,
    preferredProvider: string | undefined,
    externalProviders: ReadonlySet<string>,
  ): Promise<string | undefined> {
    const nativeProviders = this.listNativeProviderIds(externalProviders)
    const ordered = preferredProvider
      ? [preferredProvider, ...nativeProviders.filter((id) => id !== preferredProvider)]
      : nativeProviders

    for (const candidate of ordered) {
      const models = await this.listProviderModelsSafe(candidate)
      if (models.some((m) => m.id === modelId)) return candidate
    }
    return preferredProvider ?? nativeProviders[0]
  }

  private async findFirstNativeModel(
    externalProviders: ReadonlySet<string>,
    preferredProvider?: string,
  ): Promise<{ readonly provider: string; readonly model: string } | undefined> {
    const nativeProviders = this.listNativeProviderIds(externalProviders)
    const ordered =
      preferredProvider && !externalProviders.has(preferredProvider)
        ? [preferredProvider, ...nativeProviders.filter((id) => id !== preferredProvider)]
        : nativeProviders

    for (const candidate of ordered) {
      const models = await this.listProviderModelsSafe(candidate)
      if (models.length > 0 && models[0]?.id) {
        return { provider: candidate, model: models[0].id }
      }
    }
    return undefined
  }

  /** Rich per-model metadata (including exact per-model `reasoningEfforts` & `defaultEffort`) for an external provider. */
  async modelsForProvider(providerId: string): Promise<readonly ExternalModelMeta[] | undefined> {
    return await this.directory()?.listModelsForProvider?.(providerId)
  }

  /** Effective default model id for a preset (and optional profile), reconciling static config against the live catalog. */
  async resolveDefaultModel(
    presetId: string,
    fallbackDefault?: string,
    runtimeProfileId?: string,
  ): Promise<string> {
    const ext = this.directory()?.get(presetId)
    const profileId = runtimeProfileId?.trim() || undefined
    const profileMeta = profileId ? this.getProfile(presetId, profileId) : undefined
    const explicitProfileDefault = profileMeta?.defaultModel?.trim() || ''
    const baseConfigured = fallbackDefault?.trim() || ext?.defaultModel?.trim() || ''
    const configured = explicitProfileDefault || baseConfigured
    if (!ext) return configured
    const catalog = profileId
      ? await this.modelsForRuntime(presetId, profileId).catch(() => undefined)
      : await this.modelsForProvider(ext.providerId).catch(() => undefined)
    if (!catalog || catalog.length === 0) return configured
    if (profileId) {
      if (explicitProfileDefault && catalog.some((m) => m.id === explicitProfileDefault)) {
        return explicitProfileDefault
      }
      const catalogDefault = catalog.find((m) => m.isDefault)?.id
      if (catalogDefault) return catalogDefault
      if (baseConfigured && catalog.some((m) => m.id === baseConfigured)) return baseConfigured
      return catalog[0]?.id ?? configured
    }
    if (configured && catalog.some((m) => m.id === configured)) return configured
    return catalog.find((m) => m.isDefault)?.id ?? catalog[0]?.id ?? configured
  }

  async list(): Promise<RuntimeOption[]> {
    const dir = this.directory()
    const external = new Map((dir?.list() ?? []).map((r) => [r.id, r]))
    const exposedPresetIds = new Set(this.listExposedPresets().map((p) => p.presetId))
    const profileSupport = this.supportsProfiles()
    const roster = await this.roster()

    const attachExternalMeta = (ext: ExternalRuntimeSummary) => {
      const capabilityMeta = {
        ...(ext.fallbackEffortsByModel ? { fallbackEffortsByModel: ext.fallbackEffortsByModel } : {}),
        ...(ext.cliCommandAliases?.length ? { cliCommandAliases: ext.cliCommandAliases } : {}),
        ...(ext.ambientSessionEnvKeys?.length
          ? { ambientSessionEnvKeys: ext.ambientSessionEnvKeys }
          : {}),
        ...(ext.autoAuthMethodByEnv ? { autoAuthMethodByEnv: ext.autoAuthMethodByEnv } : {}),
        ...(ext.preferredForNewBot ? { preferredForNewBot: ext.preferredForNewBot } : {}),
        ...(ext.recommendedTierRouting
          ? { recommendedTierRouting: ext.recommendedTierRouting }
          : {}),
        ...(ext.skillDirs?.length ? { skillDirs: ext.skillDirs } : {}),
        ...(ext.swarmCapability ? { swarmCapability: { ...ext.swarmCapability } } : {}),
      }
      if (!profileSupport) {
        return {
          providerId: ext.providerId,
          defaultModel: ext.defaultModel,
          supportsProfiles: false,
          ...capabilityMeta,
        }
      }
      const caps = dir?.getProfileCapabilities?.(ext.id)
      const profiles = dir?.listProfiles?.(ext.id) ?? []
      return {
        providerId: ext.providerId,
        defaultModel: ext.defaultModel,
        supportsProfiles: true,
        ...(caps ? { profileCapabilities: caps } : {}),
        profiles,
        ...capabilityMeta,
      }
    }

    const options: RuntimeOption[] = []
    for (const row of roster) {
      // Exposed profile presets (`<runtimeId>:<profileId>`) are surfaced under their
      // parent runtime's profile selector inside Lark Bridge, avoiding duplicate entries.
      if (exposedPresetIds.has(row.id)) continue
      const ext = external.get(row.id)
      const builtinMeta =
        !ext && row.name === undefined ? BUILTIN_DSH_PRESETS[row.id] : undefined
      const nativeSwarmCap = !ext ? BUILTIN_DSH_PRESETS[row.id]?.swarmCapability : undefined
      options.push({
        id: row.id,
        name: row.name ?? ext?.displayName ?? builtinMeta?.name ?? row.id,
        description: row.description ?? ext?.description ?? builtinMeta?.description ?? '',
        kind: ext ? 'external' : 'native',
        group: builtinMeta ? 'builtin' : 'custom',
        ...(ext
          ? attachExternalMeta(ext)
          : nativeSwarmCap
            ? { swarmCapability: { ...nativeSwarmCap } }
            : {}),
        supportsReasoningEffort: true,
        isDefault: row.isDefault,
        ...(row.broken ? { broken: row.broken } : {}),
      })
    }
    for (const ext of external.values()) {
      if (options.some((o) => o.id === ext.id)) continue
      options.push({
        id: ext.id,
        name: ext.displayName,
        description: ext.description,
        kind: 'external',
        group: 'custom',
        ...attachExternalMeta(ext),
        supportsReasoningEffort: true,
        isDefault: false,
      })
    }

    const customItems = options.filter((o) => o.group === 'custom')
    const builtinItems = options
      .filter((o) => o.group === 'builtin')
      .sort((a, b) => (BUILTIN_ORDER[a.id] ?? 99) - (BUILTIN_ORDER[b.id] ?? 99))
    return [...customItems, ...builtinItems]
  }

  listAmbientSessionEnvKeys(): readonly string[] {
    const keys = new Set<string>()
    const dir = this.directory()
    const list = typeof dir?.list === 'function' ? dir.list() : []
    for (const ext of list) {
      for (const k of ext.ambientSessionEnvKeys ?? []) {
        const clean = k.trim()
        if (clean) keys.add(clean)
      }
    }
    return [...keys]
  }

  /**
   * Extra agent-specific global skills root directories advertised by enabled external
   * runtimes that do not discover skills from `$AGENTS_HOME/skills` (e.g. Claude Code).
   */
  listSkillDirs(): readonly string[] {
    const dir = this.directory()
    if (!dir) return []
    const dirs = new Set<string>()
    const add = (raw: string): void => {
      const clean = raw.trim()
      if (clean) dirs.add(clean)
    }
    if (typeof dir.listSkillDirs === 'function') {
      for (const p of dir.listSkillDirs()) add(p)
      return [...dirs]
    }
    const list = typeof dir.list === 'function' ? dir.list() : []
    for (const ext of list) {
      for (const p of ext.skillDirs ?? []) add(p)
    }
    return [...dirs]
  }

  resolveSessionIdByExternalId(externalId: string): string | undefined {
    const clean = externalId.trim()
    if (!clean) return undefined
    return this.directory()?.resolveSessionIdByExternalId?.(clean)
  }

  readExternalUsageLedger(
    runtimeId: string,
    externalId: string,
    options?: { readonly sinceMs?: number; readonly untilMs?: number },
  ): ExternalUsageLedgerSnapshot | undefined {
    const cleanRuntime = runtimeId.trim()
    const cleanExternal = externalId.trim()
    if (!cleanRuntime || !cleanExternal) return undefined
    return this.directory()?.readExternalUsageLedger?.(cleanRuntime, cleanExternal, options)
  }

  /**
   * Delegate subscription-quota probing to `workmate-runtimes` without hard-coding
   * any runtime branches in workbench. Gracefully returns an empty list when unavailable.
   */
  async listSubscriptionQuotas(
    options?: RuntimeSubscriptionQuotaQueryOptions,
  ): Promise<RuntimeSubscriptionQuotasPayload> {
    const dir = this.directory()
    if (typeof dir?.listSubscriptionQuotas === 'function') {
      return await dir.listSubscriptionQuotas(options)
    }
    return {
      generatedAtMs: Date.now(),
      ttlMs: DEFAULT_SUBSCRIPTION_QUOTA_TTL_MS,
      items: [],
      ...(options?.progress && options.progress !== 'start' ? { invalidated: true } : {}),
    }
  }

  private directory(): ExternalRuntimeDirectory | undefined {
    return this.ctx.get('externalRuntimes' as never) as ExternalRuntimeDirectory | undefined
  }

  private async roster(): Promise<readonly AgentPresetRow[]> {
    const presets = this.ctx.get('agentPresets' as never) as AgentPresetRosterSource | undefined
    if (!presets) return []
    try {
      return (await presets.remoteExportList()).presets
    } catch (err) {
      this.ctx.logger.warn(
        `[workmate] agent preset roster unavailable: ${err instanceof Error ? err.message : String(err)}`,
      )
      return []
    }
  }
}
