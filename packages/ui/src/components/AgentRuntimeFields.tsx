import { useMemo, useState } from 'react'
import { IconSettingsOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type {
  ModelGroup,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  RuntimeProfileSummary,
} from '../types.js'
import { SelectMenu, SettingRow, TextField, type SelectOption } from './fields.js'
import {
  catalogModelsForRuntime,
  effectiveDefaultModel,
  modelOptions,
  normalizeModelAndEffort,
  reasoningEffortOptions,
  runtimeOptions,
} from './options.js'
import {
  buildEffectiveModelsForProfile,
  profileCatalogCacheKey,
  resolveProfileCatalogModels,
  useProfileModelCatalogs,
} from './profile-models.js'
import {
  RuntimeConcurrencyField,
  resolveRuntimeConcurrencyState,
} from './RuntimeConcurrencyField.js'
import { RuntimeProfileDialog } from './RuntimeProfileDialog.js'

export interface AgentRuntimeSelection {
  agentPreset: string
  runtimeProfileId?: string
  model: string
  reasoningEffort: string
}

function buildProfileSelectOptions(
  profiles: readonly RuntimeProfileSummary[],
  currentProfileId: string,
): SelectOption<string>[] {
  const options: SelectOption<string>[] = [{ value: '', label: '默认配置' }]
  const discovered = profiles.filter((p) => p.source === 'discovered')
  const configured = profiles.filter((p) => p.source === 'config')
  const user = profiles.filter((p) => p.source === 'user')

  const pushGroup = (items: readonly RuntimeProfileSummary[], group: string) => {
    for (const p of items) {
      const desc =
        p.description ||
        (p.configFile ? p.configFile : p.cliProfile ? `profile: ${p.cliProfile}` : undefined)
      options.push({
        value: p.id,
        label: p.name,
        group,
        ...(desc ? { desc } : {}),
      })
    }
  }
  pushGroup(discovered, '自动发现')
  pushGroup(configured, '配置')
  pushGroup(user, '自定义')

  if (currentProfileId && !options.some((o) => o.value === currentProfileId)) {
    options.push({ value: currentProfileId, label: currentProfileId, group: '自定义' })
  }
  return options
}

function profileRowDescription(profile: RuntimeProfileSummary | undefined): string | undefined {
  if (!profile) return undefined
  if (profile.description) return profile.description
  if (profile.configFile) return profile.configFile
  if (profile.cliProfile) return `CLI Profile：${profile.cliProfile}`
  const envCount = Object.keys(profile.env ?? {}).length
  if (envCount > 0) return `已配置 ${envCount} 个环境变量`
  return undefined
}

/**
 * Shared Agent runtime configuration fields (`运行时` + `启动配置` + `模型` + `推理强度`),
 * used identically across Bot creation, Bot settings, and Group overrides.
 */
export function AgentRuntimeFields({
  runtimeTitle = '运行时',
  value,
  runtimes,
  models,
  concurrency,
  concurrencyDraft,
  disabled,
  profileRevision = 0,
  onChange,
  onConcurrencyChange,
  onProfilesChanged,
  onManageProfiles,
}: {
  runtimeTitle?: string
  value: AgentRuntimeSelection
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  concurrency?: RuntimeConcurrencyConfig
  /** Pending draft override for the currently selected `(runtime, profile)`; `undefined` = untouched. */
  concurrencyDraft?: number | null | undefined
  disabled?: boolean
  profileRevision?: number
  onChange: (next: AgentRuntimeSelection) => void
  onConcurrencyChange?: (next: number | null) => void
  onProfilesChanged?: () => Promise<void>
  onManageProfiles?: (runtime: RuntimeOption, initialProfileId?: string) => void
}) {
  const runtime = runtimes.find((r) => r.id === value.agentPreset)
  const activeProfileId = value.runtimeProfileId?.trim() ?? ''
  const profiles = runtime?.profiles ?? []
  const activeProfile = activeProfileId
    ? profiles.find((p) => p.id === activeProfileId)
    : undefined
  const showProfileRow = Boolean(runtime?.kind === 'external' && runtime.supportsProfiles)

  const [manageOpen, setManageOpen] = useState(false)
  const [catalogRevision, setCatalogRevision] = useState(0)

  const cacheKey = runtime && activeProfileId ? profileCatalogCacheKey(runtime.id, activeProfileId) : ''
  const effectiveRevision = catalogRevision + profileRevision
  const requestedPairs = useMemo(
    () => (runtime && activeProfileId ? [{ runtimeId: runtime.id, profileId: activeProfileId }] : []),
    [runtime, activeProfileId],
  )
  const {
    catalogs: profileCatalogs,
    loadingKeys,
    invalidateRuntime,
  } = useProfileModelCatalogs(requestedPairs, runtimes, models, effectiveRevision)
  const loadingProfileModels = Boolean(cacheKey && loadingKeys.has(cacheKey))

  const effectiveModels = useMemo<readonly ModelGroup[]>(
    () =>
      buildEffectiveModelsForProfile(runtime, activeProfileId, models, profileCatalogs, {
        loading: loadingProfileModels,
      }),
    [models, runtime, activeProfileId, profileCatalogs, loadingProfileModels],
  )

  const effectiveRuntime = useMemo<RuntimeOption | undefined>(() => {
    if (!runtime) return undefined
    if (!activeProfileId) return runtime
    return { ...runtime, defaultModel: activeProfile?.defaultModel ?? '' }
  }, [runtime, activeProfileId, activeProfile])

  const normalized = normalizeModelAndEffort(
    effectiveRuntime,
    effectiveModels,
    value.model,
    value.reasoningEffort,
  )
  const catalog = catalogModelsForRuntime(effectiveRuntime, effectiveModels)
  const useModelDropdown = runtime?.kind === 'external' || catalog.length > 0
  const effortMeta = reasoningEffortOptions(
    effectiveRuntime,
    effectiveModels,
    normalized.model,
    normalized.reasoningEffort,
  )

  const concurrencyState = useMemo(
    () =>
      concurrency && runtime
        ? resolveRuntimeConcurrencyState(concurrency, runtime.id, activeProfileId || undefined)
        : undefined,
    [concurrency, runtime, activeProfileId],
  )

  return (
    <>
      <SettingRow
        title={runtimeTitle}
        desc={runtime?.broken ?? runtime?.description ?? '选择处理飞书消息的数字伙伴运行时'}
      >
        <SelectMenu
          value={value.agentPreset}
          options={runtimeOptions(runtimes)}
          disabled={disabled}
          onChange={(agentPreset) => {
            const nextRt = runtimes.find((r) => r.id === agentPreset)
            const nextModel = effectiveDefaultModel(nextRt, models)
            const nextNorm = normalizeModelAndEffort(nextRt, models, nextModel, '')
            onChange({
              agentPreset,
              runtimeProfileId: '',
              model: nextNorm.model,
              reasoningEffort: nextNorm.reasoningEffort,
            })
          }}
        />
      </SettingRow>

      {showProfileRow && runtime && (
        <SettingRow title="启动配置" desc={profileRowDescription(activeProfile)}>
          <SelectMenu
            value={activeProfileId}
            options={buildProfileSelectOptions(profiles, activeProfileId)}
            footer={
              !disabled
                ? [
                    {
                      id: '__manage_profiles__',
                      label: '管理启动配置…',
                      icon: <IconSettingsOutlineRegular size={14} />,
                      onSelect: () => {
                        if (onManageProfiles) {
                          onManageProfiles(runtime, activeProfileId || undefined)
                        } else {
                          setManageOpen(true)
                        }
                      },
                    },
                  ]
                : undefined
            }
            disabled={disabled}
            onChange={(nextProfileId) => {
              const nextProfile = nextProfileId
                ? profiles.find((p) => p.id === nextProfileId)
                : undefined
              const cachedList = resolveProfileCatalogModels(
                runtime,
                nextProfileId,
                models,
                profileCatalogs,
              )
              const nextModels = buildEffectiveModelsForProfile(
                runtime,
                nextProfileId,
                models,
                profileCatalogs,
              )
              const nextRt = nextProfileId
                ? { ...runtime, defaultModel: nextProfile?.defaultModel ?? '' }
                : runtime
              const preferredModel = nextProfile?.defaultModel
                ? nextProfile.defaultModel
                : nextProfileId
                  ? cachedList?.find((m) => m.isDefault)?.id ?? ''
                  : effectiveDefaultModel(runtime, models)
              const nextEffort = nextProfile?.defaultReasoningEffort ?? ''
              const nextNorm = normalizeModelAndEffort(
                nextRt,
                nextModels,
                preferredModel,
                nextEffort,
              )
              onChange({
                agentPreset: value.agentPreset,
                runtimeProfileId: nextProfileId,
                model: nextNorm.model,
                reasoningEffort: nextNorm.reasoningEffort,
              })
            }}
          />
        </SettingRow>
      )}

      {useModelDropdown ? (
        <SettingRow title="模型">
          <SelectMenu
            value={normalized.model}
            options={modelOptions(effectiveRuntime, effectiveModels, normalized.model)}
            disabled={disabled}
            onChange={(nextModel) => {
              const nextNorm = normalizeModelAndEffort(
                effectiveRuntime,
                effectiveModels,
                nextModel,
                normalized.reasoningEffort,
              )
              onChange({
                agentPreset: value.agentPreset,
                runtimeProfileId: activeProfileId,
                model: nextNorm.model,
                reasoningEffort: nextNorm.reasoningEffort,
              })
            }}
            placeholder={loadingProfileModels ? '加载模型中…' : '默认模型'}
          />
        </SettingRow>
      ) : (
        <SettingRow title="模型" desc="留空使用默认模型">
          <TextField
            value={normalized.model}
            disabled={disabled}
            onChange={(nextModel) =>
              onChange({
                agentPreset: value.agentPreset,
                runtimeProfileId: activeProfileId,
                model: nextModel,
                reasoningEffort: normalized.reasoningEffort,
              })
            }
            placeholder="默认模型"
            mono
          />
        </SettingRow>
      )}

      <SettingRow
        title="推理强度"
        desc={!effortMeta.supported ? '当前模型不支持手动调节' : undefined}
      >
        <SelectMenu
          value={effortMeta.supported ? normalized.reasoningEffort : ''}
          options={effortMeta.options}
          disabled={disabled || !effortMeta.supported}
          onChange={(reasoningEffort) =>
            onChange({
              agentPreset: value.agentPreset,
              runtimeProfileId: activeProfileId,
              model: normalized.model,
              reasoningEffort,
            })
          }
        />
      </SettingRow>

      {concurrencyState && runtime && onConcurrencyChange && (
        <RuntimeConcurrencyField
          runtimeName={runtime.name}
          profileName={activeProfile?.name || activeProfileId || undefined}
          isProfile={concurrencyState.isProfile}
          inheritedLimit={concurrencyState.inheritedLimit}
          maxLimit={concurrencyState.maxLimit}
          value={concurrencyDraft !== undefined ? concurrencyDraft : concurrencyState.customLimit}
          disabled={disabled}
          onChange={onConcurrencyChange}
        />
      )}

      {showProfileRow && runtime && !onManageProfiles && (
        <RuntimeProfileDialog
          open={manageOpen}
          runtime={runtime}
          initialProfileId={activeProfileId || undefined}
          concurrency={concurrency}
          onClose={() => setManageOpen(false)}
          onChanged={async (nextProfileId) => {
            invalidateRuntime(runtime.id)
            setCatalogRevision((v) => v + 1)
            await onProfilesChanged?.()
            if (nextProfileId !== undefined) {
              onChange({
                agentPreset: value.agentPreset,
                runtimeProfileId: nextProfileId,
                model: '',
                reasoningEffort: '',
              })
            }
          }}
        />
      )}
    </>
  )
}
