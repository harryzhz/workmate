import { pluginRecordOf, type Session } from '@deepseek-ai/dsh-session'
import type { CatalogModelEntry } from '../catalog-adapter.js'
import {
  EXTERNAL_BINDING_RECORD_TYPE,
  EXTERNAL_LAUNCH_RECORD_TYPE,
  type ExternalBindingRecord,
  type ExternalDriverKind,
  type ExternalLaunchRecord,
  type ExternalRuntimeProfile,
} from '../types.js'
import type { ExternalRuntimeDefinition } from './definition.js'
import { resolveRuntimeModelSelection } from './profile-resolver.js'

/**
 * Reconstruct the effective `agentPreset` of a session from its persisted event log,
 * honoring blank-session `agent-preset/selected` switches over the creation header.
 */
export function effectivePresetOfSession(
  header: { readonly agentPreset?: string } | undefined,
  events: readonly { readonly type?: string; readonly data?: unknown }[],
): string | undefined {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type !== 'agent-preset/selected') continue
    const preset = (ev.data as { agentPreset?: unknown } | undefined)?.agentPreset
    if (typeof preset === 'string' && preset.length > 0) return preset
  }
  return header?.agentPreset
}

export function readPersistedExternalId(
  session: Session,
  driver: ExternalDriverKind,
): string | undefined {
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = pluginRecordOf(events[i]!)
    if (rec?.type !== EXTERNAL_BINDING_RECORD_TYPE) continue
    const data = rec.data as Partial<ExternalBindingRecord> | undefined
    if (
      data?.driver === driver &&
      typeof data.externalId === 'string' &&
      data.externalId.length > 0
    ) {
      return data.externalId
    }
  }
  return undefined
}

export function readPersistedLaunchProfileId(
  session: Session,
  runtimeId: string,
): string | undefined {
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = pluginRecordOf(events[i]!)
    if (rec?.type !== EXTERNAL_LAUNCH_RECORD_TYPE) continue
    const data = rec.data as Partial<ExternalLaunchRecord> | undefined
    if (
      data?.runtimeId === runtimeId &&
      typeof data.profileId === 'string' &&
      data.profileId.trim().length > 0
    ) {
      return data.profileId.trim()
    }
  }
  return undefined
}

export interface ResolveSessionRuntimeSelectionInput {
  readonly session: Session
  readonly activeRuntime: ExternalRuntimeDefinition
  readonly resolveProfile?: (
    runtimeId: string,
    profileId: string,
  ) => ExternalRuntimeProfile | undefined
  readonly currentModelSelection?: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  } | null
  readonly resolveCatalogModels?: (
    providerId: string,
    runtimeId?: string,
    profileId?: string,
  ) => Promise<readonly CatalogModelEntry[] | undefined>
}

export interface ResolvedSessionRuntimeSelection {
  readonly baseRuntimeId: string
  readonly activeProfile?: ExternalRuntimeProfile
  readonly selection: {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  }
}

/**
 * Single Source of Truth (SSOT) for resolving a session's active profile and
 * effective `(provider, model, reasoningEffort)` across hot turns, `/model` switches,
 * blank-session preset switches, and cold resumes.
 */
export async function resolveSessionRuntimeSelection(
  input: ResolveSessionRuntimeSelectionInput,
): Promise<ResolvedSessionRuntimeSelection> {
  const { session, activeRuntime, resolveProfile, currentModelSelection, resolveCatalogModels } =
    input
  const baseRuntimeId = activeRuntime.parentRuntimeId ?? activeRuntime.id

  let activeProfile: ExternalRuntimeProfile | undefined
  if (activeRuntime.profileId) {
    activeProfile =
      resolveProfile?.(baseRuntimeId, activeRuntime.profileId) ?? activeRuntime.boundProfile
  } else {
    const persistedProfileId = readPersistedLaunchProfileId(session, baseRuntimeId)
    if (persistedProfileId) {
      activeProfile = resolveProfile?.(baseRuntimeId, persistedProfileId)
    }
  }

  const provider = activeRuntime.providerId
  const matched =
    currentModelSelection?.provider === provider ? currentModelSelection : undefined
  const catalog = matched?.model
    ? undefined
    : await resolveCatalogModels
        ?.(provider, baseRuntimeId, activeProfile?.id)
        .catch(() => undefined)
  const profileDefaults = activeProfile
    ? activeRuntime.resolveProfileDefaults?.(activeProfile) ?? {
        ...(activeProfile.defaultModel ? { defaultModel: activeProfile.defaultModel } : {}),
        ...(activeProfile.defaultReasoningEffort
          ? { defaultReasoningEffort: activeProfile.defaultReasoningEffort }
          : {}),
      }
    : undefined

  const selection = resolveRuntimeModelSelection({
    provider,
    runtimeDefaultModel: activeRuntime.defaultModel,
    ...(activeRuntime.defaultReasoningEffort
      ? { runtimeDefaultReasoningEffort: activeRuntime.defaultReasoningEffort }
      : {}),
    hasProfile: Boolean(activeProfile),
    ...(profileDefaults ? { profileDefaults } : {}),
    ...(matched ? { matched } : {}),
    ...(catalog ? { catalog } : {}),
  }) ?? {
    provider,
    model: activeRuntime.defaultModel,
  }

  return {
    baseRuntimeId,
    ...(activeProfile ? { activeProfile } : {}),
    selection,
  }
}
