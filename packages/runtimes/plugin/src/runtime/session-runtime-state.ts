import { pluginRecordOf, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { CatalogModelEntry } from '../catalog-adapter.js'
import {
  EXTERNAL_BINDING_RECORD_TYPE,
  EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE,
  EXTERNAL_LAUNCH_RECORD_TYPE,
  type ExternalBindingRecord,
  type ExternalConnectOptionsRecord,
  type ExternalDriverKind,
  type ExternalLaunchRecord,
  type ExternalRuntimeProfile,
} from '../types.js'
import { isCodexGptModel } from './config.js'
import type { ExternalRuntimeDefinition } from './definition.js'
import { resolveRuntimeModelSelection } from './profile-resolver.js'
import { profileProviderId } from './profile-store.js'

export const EXTERNAL_LAUNCH_PROJECTION_KEY = 'externalLaunch' as const

function parseExternalLaunchState(value: unknown): ExternalLaunchRecord | null {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('externalLaunch projection expects { runtimeId, profileId } or null')
  }
  const rec = value as Record<string, unknown>
  const runtimeId = typeof rec.runtimeId === 'string' ? rec.runtimeId.trim() : ''
  const profileId = typeof rec.profileId === 'string' ? rec.profileId.trim() : ''
  if (!runtimeId || !profileId) {
    throw new TypeError('externalLaunch projection requires non-empty runtimeId and profileId')
  }
  return { runtimeId, profileId }
}

const externalLaunchSchema = { parse: parseExternalLaunchState }

/**
 * Lightweight DSH session projection exposing a session's bound external launch profile
 * (`plugin:external-agent/launch`) to both live session views and summary lists so the web
 * composer scopes its model picker to the active profile's provider catalog.
 */
export const externalLaunchProjectionDefinition = {
  key: EXTERNAL_LAUNCH_PROJECTION_KEY,
  stateSchema: externalLaunchSchema,
  init: (): ExternalLaunchRecord | null => null,
  apply: (
    state: ExternalLaunchRecord | null,
    event: SessionEvent,
  ): ExternalLaunchRecord | null => {
    const rec = pluginRecordOf(event)
    if (rec?.type !== EXTERNAL_LAUNCH_RECORD_TYPE) return state
    const data = rec.data as Partial<ExternalLaunchRecord> | undefined
    const runtimeId = typeof data?.runtimeId === 'string' ? data.runtimeId.trim() : ''
    const profileId = typeof data?.profileId === 'string' ? data.profileId.trim() : ''
    if (!runtimeId || !profileId) return state
    if (state?.runtimeId === runtimeId && state.profileId === profileId) return state
    return { runtimeId, profileId }
  },
  wire: {
    viewSchema: externalLaunchSchema,
    view: (state: ExternalLaunchRecord | null): ExternalLaunchRecord | null => state,
    summary: true,
  },
  stateVersion: 1,
} as const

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

export function readPersistedConnectOptions(
  session: Session,
): ExternalConnectOptionsRecord | undefined {
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const rec = pluginRecordOf(events[i]!)
    if (rec?.type !== EXTERNAL_CONNECT_OPTIONS_RECORD_TYPE) continue
    const data = rec.data as Partial<ExternalConnectOptionsRecord> | undefined
    if (data && typeof data === 'object') {
      return {
        ...(data.allowRetiringBorrow === true ? { allowRetiringBorrow: true } : {}),
      }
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
    readonly reasoningEffortDisabled?: true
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

  const baseProvider = activeRuntime.providerId
  const provider =
    activeProfile && !activeRuntime.profileId
      ? profileProviderId(baseRuntimeId, activeProfile.id)
      : baseProvider
  const matched =
    currentModelSelection?.provider === provider ||
    currentModelSelection?.provider === baseProvider
      ? currentModelSelection
      : undefined
  // A persisted GPT selection can outlive a change to its profile's allowed efforts.
  const catalog = matched?.model && !isCodexGptModel(baseRuntimeId, matched.model)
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

  const disabled =
    isCodexGptModel(baseRuntimeId, selection.model) &&
    catalog?.find((m) => m.id === selection.model)?.reasoningEfforts?.length === 0
  return {
    baseRuntimeId,
    ...(activeProfile ? { activeProfile } : {}),
    selection: disabled ? { ...selection, reasoningEffortDisabled: true } : selection,
  }
}
