import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import {
  createExternalAgentRouter,
  effectivePresetOfSession,
  mountWrappedAgentLoop,
  syncBlankSessionModelToPreset,
  type ManagedExternalAgentRouter,
} from './agent-loop-bridge.js'
import { ExternalCatalogLlmAdapter } from './catalog-adapter.js'
import { resolveDefaultInstanceScopeKey } from './runtime/acp-pool.js'
import type { ExternalRuntimeDefinition } from './runtime/definition.js'
import { createExternalRuntimeRegistry } from './runtime/registry.js'
import { externalLaunchProjectionDefinition } from './runtime/session-runtime-state.js'
import type {
  ExternalAgentsConfig,
  ExternalRuntimeOverride,
  ExternalRuntimeProfileConfig,
} from './types.js'

export const name = 'workmate-runtimes'

export const inject = [
  'agents',
  'sessions',
  'llm',
  'tools',
  'systemPrompt',
  'sessionProjections',
] as const

interface DynamicAgentPresetsService {
  register?(definition: {
    readonly id: string
    readonly name?: string
    readonly description?: string
    readonly order?: number
    readonly plugins: readonly unknown[]
  }): Promise<() => Promise<void>>
}

const ProfileConfig: z<ExternalRuntimeProfileConfig> = z.object({
  id: z.string().required().description('配置 ID（同运行时内唯一）'),
  name: z.string().description('展示名称'),
  description: z.string(),
  cliProfile: z.string().description('CLI 原生 Profile 名称（如 Codex / TRAE）'),
  configFile: z.string().description('启动配置文件路径（支持 ~ 展开）'),
  env: z.dict(z.string()).description('叠加环境变量'),
  args: z.array(z.string()).description('附加启动参数'),
  argsMode: z.union(['append', 'prepend', 'replace'] as const).description('参数合并策略'),
  authMethodId: z.string().description('ACP 可选认证方式 ID'),
  defaultModel: z.string(),
  defaultReasoningEffort: z.string(),
  exposeAsPreset: z.boolean().description('同步暴露为 DSH 预设'),
}) as z<ExternalRuntimeProfileConfig>

/**
 * Runtime entries carry no schema defaults on purpose: omitted fields inherit
 * the built-in runtime with the same id (see `resolveRuntimeSpecs`).
 */
const RuntimeConfig: z<ExternalRuntimeOverride> = z.object({
  id: z.string().required().description('运行时 id，同时也是路由到该运行时的 Agent preset id'),
  kind: z.union(['codex-app-server', 'acp'] as const).description('协议适配器'),
  enabled: z.boolean(),
  displayName: z.string(),
  description: z.string(),
  providerId: z.string().description('模型目录注册的 LLM provider id'),
  command: z.string(),
  args: z.array(z.string()).description('启动参数；留空沿用内置运行时的参数'),
  env: z.dict(z.string()).description('叠加到宿主进程环境上的变量'),
  stripSshEnv: z.boolean().description('剥离 SSH_CONNECTION / SSH_CLIENT / SSH_TTY（保留 SSH_AUTH_SOCK）'),
  defaultModel: z.string(),
  defaultReasoningEffort: z.string(),
  approvalPolicy: z
    .union(['untrusted', 'on-failure', 'on-request', 'never'] as const)
    .description('仅 codex-app-server'),
  sandbox: z
    .union(['read-only', 'workspace-write', 'danger-full-access'] as const)
    .description('仅 codex-app-server'),
  profiles: z.array(ProfileConfig).description('静态声明的运行时启动配置档案'),
  skillDirs: z
    .array(z.string())
    .description('额外 Agent 专属全局 Skill 根目录（不读取 ~/.agents/skills 的运行时，如 ~/.claude/skills）'),
}) as z<ExternalRuntimeOverride>

export const Config: z<Partial<ExternalAgentsConfig>, ExternalAgentsConfig> = z.object({
  dataDir: z.string().default(''),
  idleEvictMs: z.number().min(0).default(15 * 60_000),
  catalogTtlMs: z.number().min(10_000).default(5 * 60_000),
  maxParallelToolCalls: z.number().min(1).default(8),
  runtimes: z.array(RuntimeConfig).default([]),
}) as z<Partial<ExternalAgentsConfig>, ExternalAgentsConfig>

interface MountedProfilePreset {
  unregisterPreset?: () => Promise<void>
}

const WORKMATE_HANDOFF_SYMBOL = Symbol.for('workmate.hot-reload-handoff')

function isWorkmateHotReloadSwapping(): boolean {
  const g = globalThis as Record<PropertyKey, unknown>
  const state = g[WORKMATE_HANDOFF_SYMBOL] as
    | { readonly activeSwaps?: ReadonlyMap<string, { readonly expiresAtMs: number }> }
    | undefined
  if (!state?.activeSwaps || state.activeSwaps.size === 0) return false
  const now = Date.now()
  for (const marker of state.activeSwaps.values()) {
    if (marker && now < marker.expiresAtMs) return true
  }
  return false
}

export async function apply(ctx: Context, config: ExternalAgentsConfig): Promise<void> {
  const handoffScopeKey = resolveDefaultInstanceScopeKey(config.dataDir)
  const registry = createExternalRuntimeRegistry(config.runtimes, {
    ...(config.dataDir?.trim() ? { dataDir: config.dataDir.trim() } : {}),
    idleEvictMs: config.idleEvictMs,
    catalogTtlMs: config.catalogTtlMs,
    handoffScopeKey,
    onWarn: (msg) => ctx.logger.warn(msg),
  })
  let activeRouter: ManagedExternalAgentRouter | undefined
  let unregisterFactory: (() => void) | undefined
  ctx.effect(
    () => async () => {
      try {
        unregisterFactory?.()
      } catch {
        // Ignore factory unregister errors during unload.
      }
      unregisterFactory = undefined
      const preserveRunning = isWorkmateHotReloadSwapping()
      let deferredCleanups: readonly Promise<void>[] = []
      try {
        const disposeRes = await activeRouter?.dispose({
          preserveRunning,
          ...(preserveRunning ? { handoffScopeKey } : {}),
        })
        deferredCleanups = disposeRes?.deferredCleanups ?? []
      } finally {
        if (preserveRunning) {
          await registry.dispose({ preserveForHotReload: true, handoffScopeKey })
        } else if (deferredCleanups.length > 0) {
          // Keep driver pools alive until preserved in-flight external turns finish, then clean up.
          void Promise.allSettled(deferredCleanups).finally(() => {
            void registry.dispose().catch(() => {})
          })
        } else {
          await registry.dispose()
        }
      }
    },
    'workmate-runtimes.lifecycle',
  )
  const captured = await mountWrappedAgentLoop(ctx, config.maxParallelToolCalls)

  // Expose bound external launch profiles (`plugin:external-agent/launch`) via a lightweight
  // DSH session projection so the web composer scopes models to the session's active profile.
  if (typeof ctx.sessionProjections?.register === 'function') {
    try {
      const launchProjectionHandle = await ctx.sessionProjections.register(
        externalLaunchProjectionDefinition as never,
      )
      ctx.effect(
        () => () => {
          void launchProjectionHandle.dispose().catch(() => {})
        },
        'workmate-runtimes.external-launch-projection',
      )
    } catch (err) {
      ctx.logger.warn(
        `[workmate-runtimes] externalLaunch session projection registration skipped: ${
          err instanceof Error ? err.message : String(err)
        }`,
      )
    }
  }

  for (const runtime of registry.definitions()) {
    const catalog = new ExternalCatalogLlmAdapter({
      displayName: runtime.displayName,
      ttlMs: config.catalogTtlMs,
      fallbackModels: runtime.fallbackModels,
      fetchModels: () => runtime.probeModels(),
      onWarn: (msg) => ctx.logger.warn(msg),
    })
    registry.attachCatalog(runtime.providerId, () => catalog.listCatalogEntries())
    ctx.effect(
      () => ctx.llm.registerAdapter([runtime.providerId], catalog),
      `workmate-runtimes.catalog(${runtime.id})`,
    )
  }

  const mountedProfileCatalogs = new Map<string, () => void>()
  const mountedProfilePresets = new Map<string, MountedProfilePreset>()
  let liveAgentPresets = ctx.get('agentPresets' as never) as DynamicAgentPresetsService | undefined
  let disposed = false
  let orderCounter = 0

  const unmountOneProfileCatalog = (providerId: string): void => {
    const disposeLlm = mountedProfileCatalogs.get(providerId)
    if (!disposeLlm) return
    mountedProfileCatalogs.delete(providerId)
    try {
      disposeLlm()
    } catch {
      // Ignore adapter cleanup errors during unload.
    }
  }

  const syncOneProfileCatalog = (
    providerId: string,
    catalog?: ExternalCatalogLlmAdapter,
  ): void => {
    unmountOneProfileCatalog(providerId)
    if (disposed || !catalog) return
    mountedProfileCatalogs.set(providerId, ctx.llm.registerAdapter([providerId], catalog))
  }

  const unmountOneProfilePreset = async (presetId: string): Promise<void> => {
    const existing = mountedProfilePresets.get(presetId)
    if (!existing) return
    mountedProfilePresets.delete(presetId)
    if (existing.unregisterPreset) {
      await existing.unregisterPreset().catch(() => {})
    }
  }

  const syncOneProfilePreset = async (
    derived: ExternalRuntimeDefinition | undefined,
    presetId: string,
    _providerId: string,
  ): Promise<void> => {
    await unmountOneProfilePreset(presetId)
    if (disposed || !derived) return

    const handle: MountedProfilePreset = {}
    const presetSvc =
      liveAgentPresets ??
      (ctx.get('agentPresets' as never) as DynamicAgentPresetsService | undefined)
    if (typeof presetSvc?.register === 'function') {
      try {
        handle.unregisterPreset = await presetSvc.register({
          id: presetId,
          name: derived.displayName,
          description: derived.description,
          order: 30 + (orderCounter++ % 100),
          plugins: [],
        })
      } catch (err) {
        ctx.logger.warn(
          `[workmate-runtimes] failed to register dynamic preset "${presetId}": ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      }
    }
    mountedProfilePresets.set(presetId, handle)
  }

  registry.attachPresetSyncHandler({
    syncProfileCatalog: syncOneProfileCatalog,
    syncProfilePreset: syncOneProfilePreset,
  })

  ctx.effect(
    () => async () => {
      disposed = true
      registry.attachPresetSyncHandler(undefined)
      const presetIds = [...mountedProfilePresets.keys()]
      for (const id of presetIds) {
        await unmountOneProfilePreset(id)
      }
      const catalogIds = [...mountedProfileCatalogs.keys()]
      for (const providerId of catalogIds) {
        unmountOneProfileCatalog(providerId)
      }
    },
    'workmate-runtimes.dynamic-profile-presets',
  )

  await registry.syncAllExposedPresets()

  if (typeof ctx.inject === 'function') {
    ctx.inject(['agentPresets' as never], (presetCtx) => {
      const svc = (presetCtx as Context).get('agentPresets' as never) as
        | DynamicAgentPresetsService
        | undefined
      if (!svc) return
      liveAgentPresets = svc
      void registry.syncAllExposedPresets().catch((err) => {
        ctx.logger.warn(
          `[workmate-runtimes] dynamic preset sync warning: ${
            err instanceof Error ? err.message : String(err)
          }`,
        )
      })
    })
  }

  const router = createExternalAgentRouter(ctx, {
    registry,
    captured,
    idleEvictMs: config.idleEvictMs,
    handoffScopeKey,
  })
  activeRouter = router
  unregisterFactory = ctx.agents.setFactory(router)
  ctx.on('session/event', (session, event) => {
    const raw = event as { readonly type?: string; readonly data?: { readonly agentPreset?: unknown } }
    if (raw.type !== 'agent-preset/selected') return
    const presetId = typeof raw.data?.agentPreset === 'string' ? raw.data.agentPreset : undefined
    if (!presetId) return
    queueMicrotask(() => {
      void syncBlankSessionModelToPreset(ctx, registry, session.id, presetId).catch(() => {})
    })
  })
  ctx.provide('externalRuntimes', registry)
}

export { ExternalAgent } from './external-agent.js'
export { effectivePresetOfSession } from './agent-loop-bridge.js'
export {
  claimAcpPoolFromHotReload,
  claimExternalAgentsFromHotReload,
  resetGlobalRuntimeHandoffForTest,
  resolveHostRootContext,
  stashAcpPoolForHotReload,
  stashExternalAgentForHotReload,
} from './runtime-handoff.js'
export {
  ExternalCatalogLlmAdapter,
  formatCatalogModelName,
  normalizeCatalogModels,
  type CatalogModelEntry,
} from './catalog-adapter.js'
export {
  EXTERNAL_LAUNCH_PROJECTION_KEY,
  externalLaunchProjectionDefinition,
} from './runtime/session-runtime-state.js'
export { ExternalAgentInbox } from './inbox.js'
export { ExternalStepRecorder } from './step-recorder.js'
export {
  AgyLiveUsageReconciler,
  decodeProtobufFields,
  findAgyDescendantConversationIds,
  locateAgyConversationAppDataDir,
  parseAgyStepMetadataUsage,
  readAgyUsageLedger,
  type AgyLiveUsageReconcilerOptions,
  type AgyUsageLedgerReadOptions,
} from './runtime/agy-usage-ledger.js'
export {
  locateCodexRolloutFile,
  readCodexUsageLedger,
  resolveCodexSessionsDir,
  type CodexUsageLedgerReadOptions,
} from './runtime/codex-usage-ledger.js'
export {
  ZERO_TOKEN_USAGE,
  disjointTokenTotal,
  effectiveTokenTotal,
  hasPositiveTokenUsage,
  maxTokenUsageWatermark,
  mergeTokenUsage,
  normalizeDisjointTokenUsage,
  subtractDisjointTokenUsage,
} from './runtime/usage-math.js'
export {
  composeRuntimeCrashRecoveryPrompt,
  extractAgyFatalLogSummary,
  findAgyPidLogFile,
  readAgyExitLogDiagnostics,
  resolveAgyLogLocation,
  type AgyLogLocation,
  type ReadAgyExitLogDiagnosticsOptions,
} from './runtime/agy-crash-diagnostics.js'
export {
  mapAcpElicitationToQuestions,
  mapAskAnswersToElicitationOutcome,
  type AcpElicitationFieldKind,
  type AcpElicitationFieldMapping,
  type AcpElicitationMappedQuestions,
  type AcpElicitationMappingPlan,
  type AcpMappedAskUserQuestion,
} from './runtime/acp-elicitation.js'
export {
  ACP_POOL_PROTOCOL_VERSION,
  AcpRuntimePool,
  DEFAULT_SOFT_BORROW_MAX_WINDOW_MS,
  buildAgyIsolatedAppDataDirName,
  detectAcpExecutorError,
  hasAgyDataDirFlag,
  migrateLegacyAgySession,
  resolveAgyGeminiDir,
  resolveDefaultInstanceScopeKey,
  syncAgyBaseSettings,
  syncAgyOAuthToken,
  type AcpPoolClientLike,
  type AcpPoolOpenSessionOptions,
  type AcpRuntimePoolOptions,
  type AgyIsolationTarget,
  type EntryRetireMode,
  type OpenedPooledSession,
} from './runtime/acp-pool.js'
export {
  ExternalRuntimeRegistry,
  createExternalRuntimeRegistry,
  type ExternalRuntimeRegistryOptions,
  type ProfilePresetSyncHandler,
} from './runtime/registry.js'
export {
  ClaudeQuotaProbeError,
  DEFAULT_QUOTA_MAX_CONCURRENCY,
  DEFAULT_QUOTA_STALE_MAX_AGE_MS,
  DEFAULT_QUOTA_TTL_MS,
  RuntimeSubscriptionQuotaService,
  clampPct,
  classifyWindowByDurationMins,
  classifyWindowByHint,
  computeAccountFingerprint,
  findRunnableBinary,
  formatCreditBalance,
  isAgyApiOrProxyMode,
  isClaudeApiOrProxyMode,
  isCodexFamilyApiOrProxyMode,
  normalizePlanName,
  parseAgyQuotaJson,
  parseAgyStatusLineJson,
  parseClaudeUsageResponse,
  parseCodexRateLimits,
  parseTimestampMs,
  parseTraeInternalUsage,
  probeAgySubscriptionQuota,
  probeClaudeSubscriptionQuota,
  probeCodexFamilySubscriptionQuota,
  resolveAgyOAuthTokenPath,
  runAgyStatusLineFallback,
  runClaudeStreamQuotaProbe,
  sanitizeQuotaError,
  sortQuotaWindows,
  stripPiiText,
  type AgyCommandResult,
  type AgyCommandRunner,
  type AgyQuotaProbeDeps,
  type AgyStatusLineFallbackOptions,
  type AgyStatusLineFallbackRunner,
  type ClaudeControlProbeResult,
  type ClaudeQuotaProbeDeps,
  type ClaudeStreamProbeFn,
  type CodexQuotaProbeDeps,
  type CodexQuotaProbeFn,
  type RuntimeQuotaGroup,
  type RuntimeQuotaProbeOutcome,
  type RuntimeQuotaTarget,
  type RuntimeQuotaWindow,
  type RuntimeQuotaWindowKind,
  type RuntimeSubscriptionQuotaCredits,
  type RuntimeSubscriptionQuotaItem,
  type RuntimeSubscriptionQuotaQueryOptions,
  type RuntimeSubscriptionQuotaServiceOptions,
  type RuntimeSubscriptionQuotasPayload,
} from './runtime/quota/index.js'
export {
  BUILTIN_RUNTIMES,
  RUNTIME_ENV_GENERATION,
  computeRuntimeEnvFingerprint,
  resolveRuntimeCommand,
  resolveRuntimeSkillDirs,
  resolveRuntimeSpecs,
  type ExternalRuntimeSpec,
  type RuntimeSkillLocation,
} from './runtime/config.js'
export {
  RuntimeProfileStore,
  discoverLocalProfiles,
  expandUserPath,
  isSecretEnvKey,
  normalizeProfileId,
  profilePresetId,
  profileProviderId,
  slugifyProfileId,
  toPublicProfileView,
} from './runtime/profile-store.js'
export {
  parseAgySettingsModel,
  resolveProfileCapabilities,
  resolveProfileDefaults,
  resolveRuntimeLaunchPlan,
  type ResolvedProfileDefaults,
  type ResolvedRuntimeLaunchPlan,
} from './runtime/profile-resolver.js'
export {
  flattenTomlToCodexConfigArgs,
  formatTomlKeySegment,
  formatTomlLiteral,
  parseTomlDocument,
} from './runtime/toml-subset.js'
export type {
  ExposedProfilePresetSummary,
  ExternalRuntimeDefinition,
  ExternalRuntimeHost,
  ExternalRuntimeSummary,
} from './runtime/definition.js'
export {
  AGY_HEADLESS_SWARM_SYSTEM_PROMPT,
  CLAUDE_CODE_SWARM_SESSION_META,
  SWARM_ORCHESTRATION_GUIDANCE,
  SWARM_PROMPT_IDLE_TIMEOUT_MS,
  appendSwarmOrchestrationGuidance,
  injectSwarmGuidanceIntoAcpBlocks,
  prependNativeSlashIfNeeded,
  readSessionTeamMode,
  type ExternalTurnSwarmMode,
  type PendingTurnSwarmHint,
  type RuntimeSwarmCapability,
  type SwarmActivationStrategy,
} from './runtime/swarm-mode.js'
export {
  EXTERNAL_BINDING_RECORD_TYPE,
  EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE,
  EXTERNAL_LAUNCH_RECORD_TYPE,
  type ExternalAgentsConfig,
  type ExternalBindingRecord,
  type ExternalConnectOptionsRecord,
  type ExternalDriverConnectOptions,
  type ExternalDriverKind,
  type ExternalLaunchRecord,
  type ExternalRuntimeAuthMethod,
  type ExternalRuntimeConfig,
  type ExternalRuntimeDriver,
  type ExternalRuntimeKind,
  type ExternalRuntimeOverride,
  type ExternalRuntimeProfile,
  type ExternalRuntimeProfileCapabilities,
  type ExternalRuntimeProfileConfig,
  type ExternalRuntimeProfileInput,
  type ExternalRuntimeProfilePublicView,
  type ExternalTurnEvent,
  type ExternalTurnRequest,
  type ExternalTurnRunResult,
  type ExternalUsageLedgerEntry,
  type ExternalUsageLedgerSnapshot,
  type RuntimeArgsMode,
  type RuntimeProfileSource,
} from './types.js'
