import { useLayoutEffect, useRef } from 'react'
import { TASK_DIFFICULTY_TIERS } from '../presets.js'
import type { RuntimeModelSnapshot } from '../state.js'
import type {
  BotConfig,
  GroupConfig,
  ModelGroup,
  RuntimeOption,
  TierRoutingConfig,
} from '../types.js'
import { normalizeModelAndEffort } from './options.js'
import {
  buildEffectiveModelsForProfile,
  useProfileModelCatalogs,
  type ProfileCatalogState,
} from './profile-models.js'

type Selection = Pick<BotConfig, 'agentPreset' | 'runtimeProfileId' | 'model' | 'reasoningEffort'>
type Catalogs = ProfileCatalogState['catalogs']

/** Keep the probes alive for the whole draft, including while the runtime tab is unmounted. */
export function useDraftCatalogs(
  primary: Selection | undefined,
  routing: TierRoutingConfig | undefined,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  revision: number,
) {
  const selections: Selection[] = primary ? [primary] : []
  if (routing?.enabled) {
    for (const tier of TASK_DIFFICULTY_TIERS) selections.push(...routing.tiers[tier].targets)
  }
  const pairs = selections.map((s) => ({ runtimeId: s.agentPreset, profileId: s.runtimeProfileId }))
  const { readCatalogs, ...state } = useProfileModelCatalogs(pairs, runtimes, models, revision)
  const latest = useRef({ revision, runtimes, models })
  useLayoutEffect(() => {
    latest.current = { revision, runtimes, models }
  }, [revision, runtimes, models])

  // Keep the clicked draft, but validate it after the concurrency write and runtime refresh.
  function forSave(refreshed?: RuntimeModelSnapshot | void) {
    const current = latest.current
    if (current.revision !== revision) throw new Error('启动配置已变更，请核对后重新保存')
    // The store can accept the refresh before React commits the new props.
    const snapshot = refreshed ?? current
    return [snapshot.runtimes, snapshot.models, readCatalogs()] as const
  }
  return { ...state, forSave }
}

export function resolveDraftModel(
  selection: Selection,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  catalogs: Catalogs,
) {
  const base = runtimes.find((r) => r.id === selection.agentPreset)
  const profileId = selection.runtimeProfileId?.trim()
  const profile = profileId ? base?.profiles?.find((p) => p.id === profileId) : undefined
  const runtime = base && profileId ? { ...base, defaultModel: profile?.defaultModel ?? '' } : base
  const effectiveModels = buildEffectiveModelsForProfile(base, profileId, models, catalogs)
  const normalized = normalizeModelAndEffort(
    runtime, effectiveModels, selection.model, selection.reasoningEffort,
  )
  return { runtime, models: effectiveModels, normalized }
}

function normalizeRouting(
  routing: TierRoutingConfig,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  catalogs: Catalogs,
): TierRoutingConfig {
  const tiers = { ...routing.tiers }
  for (const tier of TASK_DIFFICULTY_TIERS) {
    const targets = tiers[tier].targets.map((target) => ({
      ...target,
      ...resolveDraftModel(target, runtimes, models, catalogs).normalized,
    }))
    tiers[tier] = { ...tiers[tier], targets }
  }
  return { ...routing, tiers }
}

export function prepareBotDraft(
  draft: BotConfig,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  catalogs: Catalogs,
): BotConfig {
  const primary = resolveDraftModel(draft, runtimes, models, catalogs)
  const { model, reasoningEffort } = primary.normalized
  const { router, experimental } = draft
  const { dreaming } = experimental
  const result = {
    ...draft,
    runtimeProfileId: draft.runtimeProfileId?.trim() || undefined,
    model: model || undefined,
    reasoningEffort: reasoningEffort || undefined,
  }
  if (router.enabled && router.tierRouting?.enabled) {
    result.router = { ...router, tierRouting: normalizeRouting(router.tierRouting, runtimes, models, catalogs) }
  }
  if (dreaming.enabled && dreaming.reasoningEffort) {
    const dream = normalizeModelAndEffort(
      primary.runtime, primary.models, dreaming.model?.trim() || model, dreaming.reasoningEffort,
    )
    result.experimental = {
      ...experimental,
      dreaming: { ...dreaming, reasoningEffort: dream.reasoningEffort },
    }
  }
  return result
}

export function prepareGroupDraft(
  draft: GroupConfig,
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
  catalogs: Catalogs,
): GroupConfig {
  const { router } = draft
  // Group updates merge with the stored row, so a cleared effort must be sent explicitly.
  const result = draft.runtimeMode === 'override'
    ? {
        ...draft,
        runtimeProfileId: draft.runtimeProfileId?.trim() ?? '',
        ...resolveDraftModel(draft, runtimes, models, catalogs).normalized,
      }
    : { ...draft, agentPreset: '', runtimeProfileId: '', model: '', reasoningEffort: '' }
  if (router?.mode === 'override' && router.tierRouting?.enabled) {
    result.router = { ...router, tierRouting: normalizeRouting(router.tierRouting, runtimes, models, catalogs) }
  }
  return result
}
