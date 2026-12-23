import { SegmentedControl } from '@deepseek-ai/dsh-client-ui-primitives'
import { cloneRouterBypass, DEFAULT_ROUTER_BYPASS } from '../presets.js'
import type { RefreshRuntimes } from '../state.js'
import type {
  BotRecord,
  GroupConfig,
  GroupRouterConfig,
  GroupRouterMode,
  ModelGroup,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  TriageDefaultsPayload,
} from '../types.js'
import type { ProfileCatalogState } from './profile-models.js'
import { AgentRuntimeFields } from './AgentRuntimeFields.js'
import { GroupTitle, SettingRow } from './fields.js'
import {
  formatTriageSummary,
  resolveNativeModelLabel,
  TriageConfigFields,
} from './TriageConfigFields.js'

const DEFAULT_GROUP_ROUTER: GroupRouterConfig = {
  mode: 'inherit',
  provider: '',
  model: '',
  scope: 'passive_only',
  bypass: cloneRouterBypass(DEFAULT_ROUTER_BYPASS),
  timeoutMs: 4000,
  maxTriageImages: 5,
  systemPrompt: '',
  recentMessageCount: 6,
  contextTtlMinutes: 30,
  includeLastReply: true,
  coalesceQueuedMessages: true,
}

const GROUP_ROUTER_MODES: ReadonlyArray<{ readonly value: GroupRouterMode; readonly label: string }> = [
  { value: 'inherit', label: '跟随数字伙伴' },
  { value: 'override', label: '独立配置' },
  { value: 'off', label: '关闭' },
]

const RUNTIME_MODES = [
  { value: 'inherit', label: '跟随数字伙伴' },
  { value: 'override', label: '独立配置' },
] as const

export function GroupRuntimeSection({
  draft,
  bot,
  runtimeMode,
  overridePreset,
  inheritedSummary,
  runtimes,
  models,
  triageDefaults,
  runtimeConcurrency,
  concurrencyDraft,
  onConcurrencyChange,
  profileState,
  onProfilesChanged,
  onManageProfiles,
  onSwitchRuntimeMode,
  patch,
}: {
  draft: GroupConfig
  bot: BotRecord | undefined
  runtimeMode: 'inherit' | 'override'
  overridePreset: string
  inheritedSummary: string
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  triageDefaults?: TriageDefaultsPayload
  runtimeConcurrency?: RuntimeConcurrencyConfig
  concurrencyDraft: number | null | undefined
  onConcurrencyChange: (next: number | null | undefined) => void
  profileState: ProfileCatalogState
  onProfilesChanged?: RefreshRuntimes
  onManageProfiles: (rt: RuntimeOption, initialProfileId?: string) => void
  onSwitchRuntimeMode: (nextMode: 'inherit' | 'override') => void
  patch: (p: Partial<GroupConfig>) => void
}) {
  const currentRouter: GroupRouterConfig = {
    ...DEFAULT_GROUP_ROUTER,
    ...(draft.router ?? {}),
    bypass: cloneRouterBypass(draft.router?.bypass),
  }
  const inheritedRouterForSummary =
    bot?.router && runtimeMode === 'override' && bot.router.tierRouting?.enabled
      ? { ...bot.router, tierRouting: { ...bot.router.tierRouting, enabled: false } }
      : bot?.router
  const botRouterModelLabel = bot?.router?.model
    ? resolveNativeModelLabel(bot.router.provider, bot.router.model, models)
    : ''
  const emptyGroupModelLabel = botRouterModelLabel
    ? `跟随数字伙伴（${botRouterModelLabel}）`
    : '跟随数字伙伴 / 默认原生模型'

  return (
    <>
      <GroupTitle>主运行时</GroupTitle>
      <SettingRow
        title="运行时来源"
        desc={runtimeMode === 'inherit' ? `当前继承：${inheritedSummary}` : undefined}
      >
        <SegmentedControl
          id={`fb-runtime-mode-${draft.key}`}
          label="运行时来源"
          value={runtimeMode}
          options={RUNTIME_MODES}
          onChange={onSwitchRuntimeMode}
        />
      </SettingRow>

      {runtimeMode === 'override' && (
        <AgentRuntimeFields
          value={{
            agentPreset: overridePreset,
            runtimeProfileId: draft.runtimeProfileId ?? '',
            model: draft.model,
            reasoningEffort: draft.reasoningEffort,
          }}
          runtimes={runtimes}
          models={models}
          concurrency={runtimeConcurrency}
          concurrencyDraft={concurrencyDraft}
          onConcurrencyChange={onConcurrencyChange}
          profileState={profileState}
          onProfilesChanged={onProfilesChanged}
          onManageProfiles={onManageProfiles}
          onChange={({ agentPreset, runtimeProfileId, model, reasoningEffort }) => {
            const nextProfileId = runtimeProfileId?.trim() ?? ''
            if (
              agentPreset !== overridePreset ||
              nextProfileId !== (draft.runtimeProfileId?.trim() ?? '')
            ) {
              onConcurrencyChange(undefined)
            }
            patch({
              runtimeMode: 'override',
              agentPreset,
              runtimeProfileId: nextProfileId,
              model,
              reasoningEffort,
            })
          }}
        />
      )}

      <GroupTitle>智能分流</GroupTitle>
      <SettingRow
        title="分流策略"
        desc={
          currentRouter.mode === 'inherit'
            ? `当前继承：${formatTriageSummary(inheritedRouterForSummary, models)}`
            : currentRouter.mode === 'off'
              ? '本群关闭智能分流，消息直接交由主运行时处理'
              : '用轻量模型前置判断本群消息意图，闲聊静默或轻回复，正式任务直通主运行时'
        }
      >
        <SegmentedControl
          id={`fb-router-mode-${draft.key}`}
          label="分流策略"
          value={currentRouter.mode}
          options={GROUP_ROUTER_MODES}
          onChange={(nextMode) => {
            if (nextMode === 'override' && currentRouter.mode !== 'override') {
              const base = bot?.router
              const seededTierRouting = base?.tierRouting
                ? runtimeMode === 'override'
                  ? { ...base.tierRouting, enabled: false }
                  : base.tierRouting
                : currentRouter.tierRouting
              patch({
                router: {
                  mode: 'override',
                  provider: currentRouter.provider || base?.provider || '',
                  model: currentRouter.model || base?.model || '',
                  scope: base?.scope ?? currentRouter.scope,
                  bypass: cloneRouterBypass(base?.bypass ?? currentRouter.bypass),
                  timeoutMs: base?.timeoutMs ?? currentRouter.timeoutMs,
                  maxTriageImages: base?.maxTriageImages ?? currentRouter.maxTriageImages ?? 5,
                  systemPrompt: currentRouter.systemPrompt || base?.systemPrompt || '',
                  recentMessageCount: base?.recentMessageCount ?? currentRouter.recentMessageCount,
                  contextTtlMinutes: base?.contextTtlMinutes ?? currentRouter.contextTtlMinutes,
                  includeLastReply: base?.includeLastReply ?? currentRouter.includeLastReply,
                  coalesceQueuedMessages:
                    base?.coalesceQueuedMessages ?? currentRouter.coalesceQueuedMessages,
                  ...(seededTierRouting ? { tierRouting: seededTierRouting } : {}),
                },
              })
              return
            }
            patch({ router: { ...currentRouter, mode: nextMode } })
          }}
        />
      </SettingRow>
      {currentRouter.mode === 'override' && (
        <TriageConfigFields
          profileState={profileState}
          value={currentRouter}
          runtimes={runtimes}
          models={models}
          triageDefaults={triageDefaults}
          emptyModelLabel={emptyGroupModelLabel}
          defaultAgentPreset={
            runtimeMode === 'override' && draft.agentPreset ? draft.agentPreset : bot?.agentPreset
          }
          defaultProfileId={
            runtimeMode === 'override'
              ? draft.runtimeProfileId || undefined
              : bot?.runtimeProfileId
          }
          defaultModel={
            runtimeMode === 'override' && draft.model ? draft.model : bot?.model
          }
          onChange={(next) => patch({ router: { ...currentRouter, mode: 'override', ...next } })}
        />
      )}
    </>
  )
}
