import type { AppsGeneration } from '@workmate/runtime-codex'
import type { Context } from '@deepseek-ai/cordis'
import type { CatalogModelEntry } from '../catalog-adapter.js'
import type { ExternalAgent } from '../external-agent.js'
import type {
  ExternalRuntimeAuthMethod,
  ExternalRuntimeDriver,
  ExternalRuntimeProfile,
  ExternalRuntimeProfileCapabilities,
  ExternalUsageLedgerSnapshot,
} from '../types.js'

import type {
  RuntimeNewBotPreference,
  RuntimeTierTargetRecommendation,
} from './config.js'
import type { RuntimeQuotaProbeOutcome } from './quota/types.js'
import type { RuntimeSwarmCapability } from './swarm-mode.js'

/** Public, serializable description of an external runtime. */
export interface ExternalRuntimeSummary {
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

/** Public summary for a profile dynamically exposed as a top-level DSH preset. */
export interface ExposedProfilePresetSummary extends ExternalRuntimeSummary {
  readonly parentRuntimeId: string
  readonly profileId: string
}

export interface ExternalRuntimeHost {
  readonly ctx: Context
  readonly agent: ExternalAgent
  readonly profile?: ExternalRuntimeProfile
}

/** A runtime the router can hand sessions to: catalog probing plus per-agent drivers. */
export interface ExternalRuntimeDefinition extends ExternalRuntimeSummary {
  readonly fallbackModels: readonly CatalogModelEntry[]
  readonly parentRuntimeId?: string
  readonly profileId?: string
  readonly boundProfile?: ExternalRuntimeProfile
  /**
   * True when this runtime replaced an incompatible legacy ACP pool during hot-reload
   * so any adopted agents on this runtime should recycle once their surviving turn finishes.
   */
  readonly upgradedPoolAcrossHotReload?: boolean
  getProfileCapabilities?(): ExternalRuntimeProfileCapabilities
  getLiveAuthMethods?(): readonly ExternalRuntimeAuthMethod[] | undefined
  resolveProfileDefaults?(
    profile: ExternalRuntimeProfile,
  ): { readonly defaultModel?: string; readonly defaultReasoningEffort?: string }
  resolveSkillDirs?(
    profiles?: readonly ExternalRuntimeProfile[],
    options?: { readonly homeDir?: string; readonly env?: NodeJS.ProcessEnv },
  ): readonly string[]
  probeModels(profile?: ExternalRuntimeProfile): Promise<readonly CatalogModelEntry[]>
  generateApps?(input: AppsGeneration, profile?: ExternalRuntimeProfile): Promise<string>
  createDriver(host: ExternalRuntimeHost): ExternalRuntimeDriver
  /**
   * Optional authoritative local usage ledger reader (e.g. Agy SQLite steps + subagents,
   * Codex rollout JSONL) used to backfill usage gaps without hard-coding engines upstream.
   */
  readExternalUsageLedger?(
    externalId: string,
    options?: { readonly sinceMs?: number; readonly untilMs?: number },
  ): ExternalUsageLedgerSnapshot | undefined
  /** Internal launch/credential version. An unresolved source is ineligible for reuse. */
  subscriptionQuotaVersion?(profile?: ExternalRuntimeProfile): string | undefined
  /**
   * Optional subscription-quota probe for authenticated subscription accounts.
   * API-key / proxy modes and unauthenticated setups MUST return `undefined`.
   */
  probeSubscriptionQuota?(
    profile?: ExternalRuntimeProfile,
    options?: {
      readonly signal?: AbortSignal
      readonly onReading?: (reading: RuntimeQuotaProbeOutcome) => void
    },
  ): Promise<RuntimeQuotaProbeOutcome | undefined>
  invalidateProfile?(profileId?: string): Promise<void>
  /** Park stateful pooled processes for in-place handoff across `workmate-runtimes` hot-reload. */
  disposeForHotReload?(handoffScopeKey: string): void
  dispose?(): Promise<void>
}

/** Copy only the summary fields so callers never receive driver factories. */
export function toRuntimeSummary(source: ExternalRuntimeSummary): ExternalRuntimeSummary {
  return {
    id: source.id,
    displayName: source.displayName,
    description: source.description,
    providerId: source.providerId,
    defaultModel: source.defaultModel,
    ...(source.defaultReasoningEffort ? { defaultReasoningEffort: source.defaultReasoningEffort } : {}),
    ...(source.fallbackEffortsByModel
      ? { fallbackEffortsByModel: structuredClone(source.fallbackEffortsByModel) }
      : {}),
    ...(source.cliCommandAliases?.length
      ? { cliCommandAliases: [...source.cliCommandAliases] }
      : {}),
    ...(source.ambientSessionEnvKeys?.length
      ? { ambientSessionEnvKeys: [...source.ambientSessionEnvKeys] }
      : {}),
    ...(source.autoAuthMethodByEnv
      ? { autoAuthMethodByEnv: { ...source.autoAuthMethodByEnv } }
      : {}),
    ...(source.preferredForNewBot ? { preferredForNewBot: { ...source.preferredForNewBot } } : {}),
    ...(source.recommendedTierRouting
      ? {
          recommendedTierRouting: {
            lite: { ...source.recommendedTierRouting.lite },
            standard: { ...source.recommendedTierRouting.standard },
            heavy: { ...source.recommendedTierRouting.heavy },
          },
        }
      : {}),
    ...(source.skillDirs?.length ? { skillDirs: [...source.skillDirs] } : {}),
    ...(source.swarmCapability ? { swarmCapability: { ...source.swarmCapability } } : {}),
  }
}
