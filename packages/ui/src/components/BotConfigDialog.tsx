import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconCloseOutlineRegular,
  IconNewChatOutlineRegular,
  IconPersonalizationOutlineRegular,
  IconRefreshOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  IconUsersOutlineRegular,
  Modal,
  SegmentedControl,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { fetchBridgeGroups } from '../state.js'
import {
  ACCESS_MODES,
  buildPresetTierRouting,
  cloneRouterBypass,
  cloneSubstituteMode,
  cloneTierRouting,
  DEFAULT_BOT_SIGNATURE,
  DEFAULT_DREAMING_SCOPES,
  DEFAULT_ROUTER_BYPASS,
  DISCLOSURE_MODES,
  hasRecommendedTierRoutingCandidate,
  P2P_SESSION_MODES,
  REPLY_MODES,
  resolveRuntimeNewBotPreference,
  ROLE_PRESETS,
  SENDER_TYPES,
  SESSION_MODES,
  SUBSTITUTE_CHAT_FILTER_MODES,
  SUBSTITUTE_SENDER_FILTER_MODES,
  TRIGGER_MODES,
} from '../presets.js'
import type {
  AuthStatusPayload,
  BaselineEventSyncResult,
  BotConfig,
  BotDreamingConfig,
  BotProactiveConfig,
  BotRecord,
  BotRouterConfig,
  DreamRunState,
  GroupView,
  ModelGroup,
  OpenPlatformAppItem,
  QrJobView,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  SubstituteTarget,
  TriageDefaultsPayload,
} from '../types.js'
import { AgentRuntimeFields } from './AgentRuntimeFields.js'
import { BotCardCallbackSetting } from './BotCardCallbackSetting.js'
import { ChatSearchPicker } from './ChatSearchPicker.js'
import { resolveRuntimeConcurrencyState } from './RuntimeConcurrencyField.js'
import { ConfigDialog, type ConfigSection } from './ConfigDialog.js'
import { DirectoryField, DirectoryPickerPanel } from './DirectoryPickerModal.js'
import { ExperimentalSection } from './ExperimentalSection.js'
import {
  Avatar,
  ChipToggles,
  GroupTitle,
  NestedSettings,
  NumberField,
  SelectMenu,
  SettingRow,
  TagInput,
  TextArea,
  TextField,
} from './fields.js'
import { OpenPlatformAppPicker } from './OpenPlatformAppPicker.js'
import {
  effectiveDefaultModel,
  leafDirectoryLabel,
  normalizeModelAndEffort,
  reactionOptions,
} from './options.js'
import { RuntimeProfilePanel } from './RuntimeProfileDialog.js'
import { PromptGeneratorPanel } from './PromptGeneratorPanel.js'
import { TriageConfigFields } from './TriageConfigFields.js'
import { UserSearchPicker } from './UserSearchPicker.js'

type Section = 'basic' | 'runtime' | 'conversation' | 'role' | 'access' | 'experimental'

const SECTIONS: readonly ConfigSection<Section>[] = [
  { key: 'basic', label: '基本信息', icon: <IconSettingsOutlineRegular size={16} /> },
  { key: 'runtime', label: 'Agent 运行时', icon: <IconAgentPresetOutlineRegular size={16} /> },
  { key: 'conversation', label: '会话与消息', icon: <IconNewChatOutlineRegular size={16} /> },
  { key: 'role', label: '角色设定', icon: <IconPersonalizationOutlineRegular size={16} /> },
  { key: 'access', label: '权限与代答', icon: <IconUsersOutlineRegular size={16} /> },
  { key: 'experimental', label: '实验性', icon: <IconSparkleRegular size={16} /> },
]

export const DEFAULT_DREAMING_CONFIG: BotDreamingConfig = {
  enabled: false,
  scheduleTime: '03:00',
  minNewSessions: 2,
  maxSessionsPerRun: 0,
  maxCharsPerSession: 5000,
  maxRemindersPerRun: 5,
  maxDurationMinutes: 45,
  deepConsolidation: true,
  memorySoftLimit: 100,
  model: '',
  reasoningEffort: '',
  scopes: [...DEFAULT_DREAMING_SCOPES],
  cleanupAndCorrect: true,
}

export const DEFAULT_PROACTIVE_CONFIG: BotProactiveConfig = {
  remindersEnabled: false,
  reminderCreationMode: 'silent',
  quietHoursEnabled: true,
  quietHoursStart: '00:00',
  quietHoursEnd: '08:00',
  skipNonWorkdays: false,
  autoCodeEnabled: false,
  branchPrefix: 'agent/',
}

export const DEFAULT_ROUTER_CONFIG: BotRouterConfig = {
  enabled: false,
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

export function pickDefaultNewBotRuntime(
  runtimes: readonly RuntimeOption[],
  models: readonly ModelGroup[],
): {
  readonly runtime: RuntimeOption | undefined
  readonly model: string
  readonly reasoningEffort: string
} {
  const healthy = runtimes.filter((r) => !r.broken)
  const hasExplicitMetadata = runtimes.some(
    (r) => Boolean(r.preferredForNewBot) || Boolean(r.recommendedTierRouting),
  )
  const preferredCandidates = healthy
    .map((r) => ({ runtime: r, pref: resolveRuntimeNewBotPreference(r, hasExplicitMetadata) }))
    .filter((entry): entry is { runtime: RuntimeOption; pref: NonNullable<typeof entry.pref> } =>
      Boolean(entry.pref),
    )
    .sort((a, b) => a.pref.priority - b.pref.priority)
  const top = preferredCandidates[0]
  if (top) {
    const { runtime: preferred, pref } = top
    const targetModel = pref.defaultModel?.trim() || ''
    const providerModels = preferred.providerId
      ? models.find((g) => g.provider === preferred.providerId)?.models
      : undefined
    const hasPreferredModel =
      Boolean(targetModel) &&
      (!providerModels?.length || providerModels.some((m) => m.id === targetModel))
    const rawModel = hasPreferredModel
      ? targetModel
      : effectiveDefaultModel(preferred, models)
    const desiredEffort = pref.reasoningEffort ?? ''
    const norm = normalizeModelAndEffort(preferred, models, rawModel, desiredEffort)
    return {
      runtime: preferred,
      model: norm.model || rawModel,
      reasoningEffort: norm.reasoningEffort || desiredEffort,
    }
  }
  const fallback =
    healthy.find((r) => r.isDefault) ??
    healthy[0] ??
    runtimes.find((r) => r.isDefault) ??
    runtimes[0]
  return {
    runtime: fallback,
    model: effectiveDefaultModel(fallback, models),
    reasoningEffort: '',
  }
}

function buildDefaultNewBotTierRoutingConfig(
  runtimes: readonly RuntimeOption[],
  defaultAgentPreset: string,
  defaultProfileId: string,
  defaultModel: string,
) {
  if (runtimes.length > 0 && !hasRecommendedTierRoutingCandidate(runtimes)) {
    return cloneTierRouting()
  }
  return {
    ...buildPresetTierRouting('recommended', {
      runtimes,
      ...(defaultAgentPreset ? { defaultAgentPreset } : {}),
      ...(defaultProfileId ? { defaultProfileId } : {}),
      ...(defaultModel ? { defaultModel } : {}),
    }),
    enabled: false,
  }
}

export function newBotConfig(
  defaultRuntime: RuntimeOption | undefined,
  models: readonly ModelGroup[] = [],
  runtimes: readonly RuntimeOption[] = [],
): BotConfig {
  const picked =
    runtimes.length > 0
      ? pickDefaultNewBotRuntime(runtimes, models)
      : {
          runtime: defaultRuntime,
          model: effectiveDefaultModel(defaultRuntime, models),
          reasoningEffort:
            resolveRuntimeNewBotPreference(defaultRuntime, Boolean(defaultRuntime?.preferredForNewBot))
              ?.reasoningEffort ?? '',
        }
  const agentPreset = picked.runtime?.id ?? defaultRuntime?.id ?? 'standard'
  return {
    id: '',
    name: '',
    enabled: true,
    larkAppId: '',
    larkAppSecret: '',
    avatarUrl: '',
    description: '',
    agentPreset,
    runtimeProfileId: '',
    model: picked.model,
    reasoningEffort: picked.reasoningEffort,
    defaultWorkingDir: '~',
    workspaceName: '',
    groupReplyMode: 'reply',
    groupSessionMode: 'thread',
    mentionTriggerMode: 'mention_and_active_thread',
    autoSteerRunningTurn: false,
    groupAccessMode: 'configured_only',
    autoEnableNewGroup: true,
    newGroupGreetingEnabled: true,
    newGroupGreetingMessage: '',
    p2pEnabled: true,
    p2pSessionMode: 'chat',
    allowedUsers: [],
    allowedUserProfiles: [],
    adminUsers: [],
    adminUserProfiles: [],
    adminCliControlEnabled: true,
    sendIntermediateMessages: false,
    cotEnabled: true,
    cotToolResultEnabled: true,
    useInteractiveCard: true,
    dshSessionLinkInCard: true,
    sessionLinkGuestReadOnly: true,
    replyFooterEnabled: true,
    replyFooterModel: true,
    replyFooterSignature: true,
    replyFooterTopicTitle: true,
    topicStatusReaction: true,
    topicBoardEnabled: false,
    topicChatTabEnabled: false,
    signature: DEFAULT_BOT_SIGNATURE,
    receivedReactionEmoji: 'OnIt',
    idleCloseMinutes: 720,
    role: { enabled: false, name: '', systemPrompt: '' },
    substituteMode: cloneSubstituteMode(undefined, ['user']),
    router: {
      ...DEFAULT_ROUTER_CONFIG,
      enabled: false,
      scope: 'all_group',
      timeoutMs: 15_000,
      bypass: cloneRouterBypass(DEFAULT_ROUTER_BYPASS),
      tierRouting: buildDefaultNewBotTierRoutingConfig(runtimes, agentPreset, '', picked.model),
    },
    experimental: {
      live: false,
      dreaming: {
        ...DEFAULT_DREAMING_CONFIG,
        enabled: true,
        reasoningEffort: 'high',
        scopes: [...DEFAULT_DREAMING_CONFIG.scopes],
      },
      proactive: {
        ...DEFAULT_PROACTIVE_CONFIG,
        remindersEnabled: true,
        autoCodeEnabled: true,
      },
    },
  }
}

/** Strip read-only view fields so the PUT body only carries configuration. */
function toBotConfig(record: BotRecord): BotConfig {
  const {
    hasSecret: _h,
    effectiveWorkspaceName: _e,
    configuredGroupCount: _c,
    activeMemoryCount: _m,
    status: _s,
    dreamState: _d,
    ...config
  } = record
  const cloned = structuredClone(config)
  return {
    ...cloned,
    larkAppSecret: '',
    adminUsers: cloned.adminUsers ?? [],
    adminUserProfiles: cloned.adminUserProfiles ?? [],
    autoSteerRunningTurn: cloned.autoSteerRunningTurn ?? false,
    adminCliControlEnabled: Boolean(cloned.adminCliControlEnabled),
    cotEnabled: cloned.cotEnabled ?? false,
    cotToolResultEnabled: cloned.cotToolResultEnabled ?? true,
    sessionLinkGuestReadOnly: cloned.sessionLinkGuestReadOnly ?? true,
    replyFooterTopicTitle: cloned.replyFooterTopicTitle ?? true,
    topicStatusReaction: cloned.topicStatusReaction ?? true,
    topicBoardEnabled: Boolean(cloned.topicBoardEnabled),
    topicChatTabEnabled: Boolean(cloned.topicChatTabEnabled),
    substituteMode: cloneSubstituteMode(cloned.substituteMode, ['user', 'bot']),
    router: {
      ...DEFAULT_ROUTER_CONFIG,
      ...(cloned.router ?? {}),
      bypass: cloneRouterBypass(cloned.router?.bypass),
      tierRouting: cloneTierRouting(cloned.router?.tierRouting),
    },
    experimental: {
      live: cloned.experimental?.live === true,
      dreaming: {
        ...DEFAULT_DREAMING_CONFIG,
        ...(cloned.experimental?.dreaming ?? {}),
        scopes: cloned.experimental?.dreaming?.scopes?.length
          ? [...cloned.experimental.dreaming.scopes]
          : [...DEFAULT_DREAMING_CONFIG.scopes],
      },
      proactive: {
        ...DEFAULT_PROACTIVE_CONFIG,
        ...(cloned.experimental?.proactive ?? {}),
      },
    },
  }
}

function generateFallbackBotId(name: string, larkAppId: string): string {
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (ascii) return ascii
  const suffix = larkAppId
    .toLowerCase()
    .replace(/^cli_/, '')
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 6)
  return `bot-${suffix || Date.now().toString(36).slice(-6)}`
}

export function BotConfigDialog({
  target,
  bots,
  groups = [],
  runtimes,
  runtimeConcurrency,
  models,
  triageDefaults,
  auth,
  onClose,
  onSave,
  onAutoCreated,
  onExistingImported,
  onRefresh,
  onProfilesChanged,
  onAuthUpdated,
  onOpenAuth,
  onOpenSession,
}: {
  target: BotRecord | 'new' | null
  bots: readonly BotRecord[]
  groups?: readonly GroupView[]
  runtimes: readonly RuntimeOption[]
  runtimeConcurrency?: RuntimeConcurrencyConfig
  models: readonly ModelGroup[]
  triageDefaults?: TriageDefaultsPayload
  auth: AuthStatusPayload | null
  onClose: () => void
  onSave: (config: BotConfig, existingId: string | null) => Promise<void>
  onAutoCreated: () => Promise<void>
  onExistingImported: (botName: string, eventSync?: BaselineEventSyncResult) => Promise<void>
  onRefresh: () => Promise<void>
  onProfilesChanged?: () => Promise<void>
  onAuthUpdated: () => Promise<void>
  onOpenAuth: () => void
  onOpenSession?: (sessionId: string) => void
}) {
  if (!target) return null
  if (target === 'new') {
    return (
      <CreateBotDialog
        bots={bots}
        runtimes={runtimes}
        models={models}
        auth={auth}
        onClose={onClose}
        onSave={onSave}
        onAutoCreated={onAutoCreated}
        onExistingImported={onExistingImported}
        onProfilesChanged={onProfilesChanged}
        onAuthUpdated={onAuthUpdated}
      />
    )
  }
  const liveDreamState = bots.find((b) => b.id === target.id)?.dreamState
  return (
    <EditBotDialog
      target={target}
      liveDreamState={liveDreamState}
      groups={groups}
      runtimes={runtimes}
      runtimeConcurrency={runtimeConcurrency}
      models={models}
      triageDefaults={triageDefaults}
      auth={auth}
      onClose={onClose}
      onSave={onSave}
      onSynced={onRefresh}
      onProfilesChanged={onProfilesChanged}
      onOpenAuth={onOpenAuth}
      onOpenSession={onOpenSession}
    />
  )
}

function useOpenPlatformAppsState(
  isOpAuthenticated: boolean,
  onAuthUpdated: () => Promise<void>,
) {
  const [loginJob, setLoginJob] = useState<QrJobView | null>(null)
  const [startingLogin, setStartingLogin] = useState(false)
  const [apps, setApps] = useState<OpenPlatformAppItem[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [selectedAppId, setSelectedAppId] = useState('')

  const refreshApps = useCallback(async () => {
    setLoading(true)
    setLoadError('')
    try {
      const res = await bridgeApi.openPlatformApps()
      if (!res.authenticated) {
        setApps([])
        setLoaded(false)
        setSelectedAppId('')
        await onAuthUpdated()
        return
      }
      setApps(res.apps)
      setLoaded(true)
      setSelectedAppId((prev) =>
        prev && res.apps.some((a) => a.appId === prev && !a.alreadyConnected) ? prev : '',
      )
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [onAuthUpdated])

  useEffect(() => {
    if (!isOpAuthenticated) {
      setApps([])
      setLoaded(false)
      setSelectedAppId('')
      return
    }
    if (!loaded && !loading) {
      void refreshApps()
    }
  }, [isOpAuthenticated, loaded, loading, refreshApps])

  useEffect(() => {
    if (!loginJob || !['waiting_scan', 'scanned', 'working'].includes(loginJob.status)) return
    const timer = window.setInterval(async () => {
      try {
        const next = await bridgeApi.pollAuthJob(loginJob.jobId)
        setLoginJob(next)
        if (next.status === 'succeeded') {
          await onAuthUpdated()
          setLoginJob(null)
          await refreshApps()
        }
      } catch {
        // Ignore transient polling error.
      }
    }, 1500)
    return () => window.clearInterval(timer)
  }, [loginJob, onAuthUpdated, refreshApps])

  const startLogin = useCallback(async () => {
    setStartingLogin(true)
    try {
      setLoginJob(await bridgeApi.startOpenPlatformLogin())
    } finally {
      setStartingLogin(false)
    }
  }, [])

  return {
    apps,
    loading,
    loadError,
    selectedAppId,
    setSelectedAppId,
    loginJob,
    startingLogin,
    refreshApps,
    startLogin,
  }
}

function CreateBotDialog({
  bots,
  runtimes,
  models,
  auth,
  onClose,
  onSave,
  onAutoCreated,
  onExistingImported,
  onProfilesChanged,
  onAuthUpdated,
}: {
  bots: readonly BotRecord[]
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  auth: AuthStatusPayload | null
  onClose: () => void
  onSave: (config: BotConfig, existingId: string | null) => Promise<void>
  onAutoCreated: () => Promise<void>
  onExistingImported: (botName: string, eventSync?: BaselineEventSyncResult) => Promise<void>
  onProfilesChanged?: () => Promise<void>
  onAuthUpdated: () => Promise<void>
}) {
  const [createMode, setCreateMode] = useState<'auto' | 'existing'>('auto')
  const [autoProtocol, setAutoProtocol] = useState<'open_platform' | 'device_flow'>('open_platform')
  const [existingSource, setExistingSource] = useState<'open_platform' | 'manual'>('open_platform')
  const [syncBaselineEvents, setSyncBaselineEvents] = useState(true)
  const [draft, setDraft] = useState<BotConfig>(() =>
    newBotConfig(runtimes.find((r) => r.isDefault) ?? runtimes[0], models, runtimes),
  )
  const runtimeTouchedRef = useRef(false)
  const [autoJob, setAutoJob] = useState<QrJobView | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [profileView, setProfileView] = useState<{ runtimeId: string; initialProfileId?: string } | null>(null)
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [profileRevision, setProfileRevision] = useState(0)

  const opAuth = auth?.openPlatform
  const isOpAuthenticated = Boolean(opAuth?.authenticated)
  const opState = useOpenPlatformAppsState(isOpAuthenticated, onAuthUpdated)
  const patch = (p: Partial<BotConfig>) => setDraft((prev) => ({ ...prev, ...p }))
  const runtime = runtimes.find((r) => r.id === draft.agentPreset)
  const profileViewRuntime = profileView ? runtimes.find((r) => r.id === profileView.runtimeId) : undefined

  useEffect(() => {
    if (runtimeTouchedRef.current || runtimes.length === 0) return
    const picked = pickDefaultNewBotRuntime(runtimes, models)
    if (!picked.runtime) return
    setDraft((prev) => {
      if (
        prev.agentPreset === picked.runtime!.id &&
        (prev.model ?? '') === (picked.model ?? '') &&
        (prev.reasoningEffort ?? '') === (picked.reasoningEffort ?? '')
      ) {
        return prev
      }
      return {
        ...prev,
        agentPreset: picked.runtime!.id,
        model: picked.model,
        reasoningEffort: picked.reasoningEffort,
        router: {
          ...prev.router,
          tierRouting: buildDefaultNewBotTierRoutingConfig(
            runtimes,
            picked.runtime!.id,
            prev.runtimeProfileId ?? '',
            picked.model,
          ),
        },
      }
    })
  }, [runtimes, models])

  useEffect(() => {
    if (!auth) void onAuthUpdated()
  }, [auth, onAuthUpdated])

  useEffect(() => {
    if (!autoJob || !['waiting_scan', 'scanned', 'working'].includes(autoJob.status)) return
    const timer = window.setInterval(async () => {
      try {
        const next = await bridgeApi.pollAuthJob(autoJob.jobId)
        setAutoJob(next)
        if (next.status === 'succeeded') {
          await onAutoCreated()
          onClose()
        } else if (next.status === 'failed' || next.status === 'expired') {
          setError(next.error || next.stepMessage)
        }
      } catch {
        // Ignore transient polling error.
      }
    }, 1500)
    return () => window.clearInterval(timer)
  }, [autoJob, onAutoCreated, onClose])

  const handleExistingSourceChange = (next: 'open_platform' | 'manual') => {
    setExistingSource(next)
    setError('')
    if (next === 'manual' && opState.selectedAppId && !draft.larkAppId.trim()) {
      const picked = opState.apps.find((a) => a.appId === opState.selectedAppId)
      if (picked) {
        patch({
          name: picked.name,
          description: picked.description,
          larkAppId: picked.appId,
          avatarUrl: picked.avatarUrl ?? '',
        })
      }
    }
  }

  const handlePrimarySubmit = async () => {
    setError('')
    const hasProfile = Boolean(draft.runtimeProfileId?.trim())
    const norm = hasProfile
      ? { model: draft.model?.trim() ?? '', reasoningEffort: draft.reasoningEffort?.trim() ?? '' }
      : normalizeModelAndEffort(runtime, models, draft.model, draft.reasoningEffort)
    if (createMode === 'auto') {
      if (!draft.name.trim() || !draft.defaultWorkingDir.trim()) {
        setError('请填写数字伙伴名称与工作目录')
        return
      }
      setSaving(true)
      try {
        const job = await bridgeApi.autoCreateBot({
          mode: autoProtocol,
          ...(draft.id.trim() ? { id: draft.id.trim() } : {}),
          name: draft.name.trim(),
          description: draft.description.trim(),
          workspaceName: draft.workspaceName.trim(),
          defaultWorkingDir: draft.defaultWorkingDir.trim(),
          agentPreset: draft.agentPreset,
          ...(draft.runtimeProfileId?.trim() ? { runtimeProfileId: draft.runtimeProfileId.trim() } : {}),
          ...(norm.model ? { model: norm.model } : {}),
          ...(norm.reasoningEffort ? { reasoningEffort: norm.reasoningEffort } : {}),
        })
        setAutoJob(job)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setSaving(false)
      }
      return
    }

    if (existingSource === 'open_platform') {
      if (!opState.selectedAppId) {
        setError('请先从开放平台列表中选择一个已有应用')
        return
      }
      if (!draft.defaultWorkingDir.trim()) {
        setError('请填写工作目录')
        return
      }
      setSaving(true)
      try {
        const res = await bridgeApi.importExistingBot({
          larkAppId: opState.selectedAppId,
          workspaceName: draft.workspaceName.trim(),
          defaultWorkingDir: draft.defaultWorkingDir.trim(),
          agentPreset: draft.agentPreset,
          ...(draft.runtimeProfileId?.trim() ? { runtimeProfileId: draft.runtimeProfileId.trim() } : {}),
          ...(norm.model ? { model: norm.model } : {}),
          ...(norm.reasoningEffort ? { reasoningEffort: norm.reasoningEffort } : {}),
          ...(syncBaselineEvents ? { syncBaselineEvents: true } : {}),
        })
        await onExistingImported(res.bot.name, res.eventSync)
        onClose()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setSaving(false)
      }
      return
    }

    const missing =
      !draft.name.trim() ||
      !draft.larkAppId.trim() ||
      !draft.larkAppSecret?.trim() ||
      !draft.defaultWorkingDir.trim()
    if (missing) {
      setError('请补全显示名称、App ID、App Secret 与工作目录')
      return
    }
    setSaving(true)
    try {
      const resolvedId = draft.id.trim() || generateFallbackBotId(draft.name, draft.larkAppId)
      const cleanProfileId = draft.runtimeProfileId?.trim() ?? ''
      await onSave(
        {
          ...draft,
          id: resolvedId,
          runtimeProfileId: cleanProfileId || undefined,
          model: norm.model || undefined,
          reasoningEffort: norm.reasoningEffort || undefined,
          router: {
            ...draft.router,
            tierRouting: buildDefaultNewBotTierRoutingConfig(
              runtimes,
              draft.agentPreset,
              cleanProfileId,
              norm.model || '',
            ),
          },
        },
        null,
      )
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const isJobRunning = Boolean(autoJob && ['waiting_scan', 'scanned', 'working'].includes(autoJob.status))
  const primaryDisabled =
    saving ||
    isJobRunning ||
    (createMode === 'existing' && existingSource === 'open_platform' && (!isOpAuthenticated || !opState.selectedAppId))
  const primaryLabel =
    createMode === 'auto'
      ? isJobRunning
        ? '等待完成…'
        : isOpAuthenticated && autoProtocol === 'open_platform'
          ? '一键创建并接入'
          : '扫码创建并接入'
      : saving
        ? '接入中…'
        : existingSource === 'open_platform'
          ? '接入所选应用'
          : '接入数字伙伴'

  return (
    <Modal
      open
      onClose={onClose}
      title={
        profileViewRuntime
          ? `${profileViewRuntime.name} 启动配置`
          : dirPickerOpen
            ? '选择本地工作目录'
            : '新增数字伙伴'
      }
      headless
      className={profileViewRuntime ? 'fb-dialog' : 'fb-schedule-dialog fb-create-bot-dialog'}
      onKeyDownCapture={
        profileViewRuntime || dirPickerOpen
          ? (event) => {
              if (
                event.key === 'Escape' &&
                !event.shiftKey &&
                !event.defaultPrevented &&
                !(event.target instanceof Element && event.target.closest('[data-fb-escape-local]'))
              ) {
                event.preventDefault()
                event.stopPropagation()
                if (profileViewRuntime) setProfileView(null)
                else setDirPickerOpen(false)
              }
            }
          : undefined
      }
    >
      {profileViewRuntime ? (
        <RuntimeProfilePanel
          runtime={profileViewRuntime}
          initialProfileId={profileView?.initialProfileId}
          backLabel="新增数字伙伴"
          onBack={() => setProfileView(null)}
          onClose={onClose}
          onChanged={async (nextProfileId) => {
            setProfileRevision((v) => v + 1)
            await onProfilesChanged?.()
            if (nextProfileId !== undefined) {
              const changed = nextProfileId !== (draft.runtimeProfileId ?? '')
              patch({
                runtimeProfileId: nextProfileId || undefined,
                ...(changed ? { model: undefined, reasoningEffort: undefined } : {}),
              })
            }
          }}
        />
      ) : dirPickerOpen ? (
        <DirectoryPickerPanel
          initialPath={draft.defaultWorkingDir.trim() || '~'}
          backLabel="新增飞书数字伙伴"
          onBack={() => setDirPickerOpen(false)}
          onClose={onClose}
          onSelect={(selected) => {
            patch({ defaultWorkingDir: selected })
            setDirPickerOpen(false)
          }}
        />
      ) : (
        <>
          <div className="fb-schedule-dialog-head">
        <div style={{ minWidth: 0 }}>
          <div className="fb-schedule-dialog-title">新增飞书数字伙伴</div>
          <div className="fb-schedule-dialog-sub">
            支持一键自动创建飞书应用，或登录开放平台直接选择已有应用接入
          </div>
        </div>
        <button type="button" className="fb-icon-btn" aria-label="关闭" onClick={onClose}>
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>

      <div className="fb-schedule-dialog-body">
        <div style={{ marginBottom: 10 }}>
          <SegmentedControl
            id="fb-bot-create-mode"
            label="创建方式"
            value={createMode}
            options={[
              { value: 'auto', label: '自动创建飞书数字伙伴' },
              { value: 'existing', label: '接入已有应用' },
            ]}
            onChange={(m) => {
              setCreateMode(m)
              setError('')
            }}
          />
        </div>

        {createMode === 'auto' ? (
          <>
            <SettingRow
              title="创建通道"
              desc={
                autoProtocol === 'open_platform'
                  ? isOpAuthenticated && opAuth?.identity
                    ? `已登录开放平台：${opAuth.identity.userName}（${opAuth.identity.tenantName}）`
                    : '扫码自动创建自建应用并开通权限与长连接'
                  : '通过官方 SDK 设备流注册个人数字伙伴凭证'
              }
            >
              <SelectMenu
                value={autoProtocol}
                options={[
                  { value: 'open_platform', label: '开放平台全自动创建（推荐）', desc: '创建企业自建应用并自动开通权限与长连接' },
                  { value: 'device_flow', label: '扫码快速注册（SDK）', desc: '通过官方设备流注册个人应用凭证' },
                ]}
                onChange={setAutoProtocol}
              />
            </SettingRow>
            <SettingRow title="数字伙伴名称">
              <TextField value={draft.name} onChange={(name) => patch({ name })} placeholder="例如 研发协作助手" />
            </SettingRow>
            <SettingRow title="数字伙伴签名">
              <TextField value={draft.description} onChange={(description) => patch({ description })} placeholder="飞书名片简介（选填）" />
            </SettingRow>
          </>
        ) : (
          <>
            <SettingRow
              title="接入方式"
              desc={
                existingSource === 'open_platform'
                  ? isOpAuthenticated && opAuth?.identity
                    ? `已登录开放平台：${opAuth.identity.userName}（${opAuth.identity.tenantName}）`
                    : '登录开放平台后直接从列表选择，免填基本信息与凭证'
                  : '手动输入已有应用的 App ID、App Secret 与基本信息'
              }
            >
              <SelectMenu
                value={existingSource}
                options={[
                  { value: 'open_platform', label: '从开放平台选择（推荐）', desc: '登录后从已有应用列表直接选取并自动读取凭证' },
                  { value: 'manual', label: '手动填写凭证', desc: '手动填写 App ID、App Secret 与基本信息' },
                ]}
                onChange={handleExistingSourceChange}
              />
            </SettingRow>

            {existingSource === 'open_platform' ? (
              <>
                <OpenPlatformAppPicker
                  authenticated={isOpAuthenticated}
                  apps={opState.apps}
                  bots={bots}
                  loading={opState.loading}
                  loadError={opState.loadError}
                  selectedAppId={opState.selectedAppId}
                  loginJob={opState.loginJob}
                  startingLogin={opState.startingLogin}
                  onSelect={(app) => {
                    opState.setSelectedAppId(app.appId)
                    setError('')
                  }}
                  onRefresh={() => void opState.refreshApps()}
                  onStartLogin={() => {
                    setError('')
                    void opState.startLogin().catch((err) => {
                      setError(err instanceof Error ? err.message : String(err))
                    })
                  }}
                />
                {isOpAuthenticated ? (
                  <SettingRow
                    title="补齐基线事件与卡片回调"
                    desc="导入时自动开启长连接消息事件与卡片回传交互（card.action.trigger）并发布版本"
                  >
                    <Switch
                      label="补齐基线事件与卡片回调"
                      checked={syncBaselineEvents}
                      onChange={setSyncBaselineEvents}
                    />
                  </SettingRow>
                ) : null}
              </>
            ) : (
              <>
                <SettingRow title="显示名称">
                  <TextField value={draft.name} onChange={(name) => patch({ name })} placeholder="例如 DSH-Agent" />
                </SettingRow>
                <SettingRow title="数字伙伴签名">
                  <TextField value={draft.description} onChange={(description) => patch({ description })} placeholder="留空保存可从飞书自动同步" />
                </SettingRow>
                <SettingRow title="标识" desc="内部唯一 ID，留空自动生成">
                  <TextField value={draft.id} onChange={(id) => patch({ id })} placeholder="dsh-agent" mono />
                </SettingRow>
                <SettingRow title="App ID">
                  <TextField value={draft.larkAppId} onChange={(larkAppId) => patch({ larkAppId })} placeholder="cli_xxx" mono />
                </SettingRow>
                <SettingRow title="App Secret" desc="仅加密保存在本机">
                  <TextField value={draft.larkAppSecret ?? ''} onChange={(larkAppSecret) => patch({ larkAppSecret })} secret mono />
                </SettingRow>
              </>
            )}
          </>
        )}

        <SettingRow title="工作目录">
          <DirectoryField
            value={draft.defaultWorkingDir}
            onChange={(defaultWorkingDir) => patch({ defaultWorkingDir })}
            placeholder="~ 或 /path/to/workspace"
            onBrowse={() => setDirPickerOpen(true)}
          />
        </SettingRow>
        <SettingRow title="工作区" desc="留空默认使用工作目录末级名称">
          <TextField
            value={draft.workspaceName}
            onChange={(workspaceName) => patch({ workspaceName })}
            placeholder={leafDirectoryLabel(draft.defaultWorkingDir) || '默认使用工作目录名称'}
          />
        </SettingRow>
        <AgentRuntimeFields
          runtimeTitle="默认运行时"
          value={{
            agentPreset: draft.agentPreset,
            runtimeProfileId: draft.runtimeProfileId ?? '',
            model: draft.model ?? '',
            reasoningEffort: draft.reasoningEffort ?? '',
          }}
          runtimes={runtimes}
          models={models}
          profileRevision={profileRevision}
          onProfilesChanged={onProfilesChanged}
          onManageProfiles={(rt, pid) =>
            setProfileView({ runtimeId: rt.id, ...(pid ? { initialProfileId: pid } : {}) })
          }
          onChange={({ agentPreset, runtimeProfileId, model, reasoningEffort }) => {
            runtimeTouchedRef.current = true
            patch({
              agentPreset,
              runtimeProfileId: runtimeProfileId?.trim() || undefined,
              model: model || undefined,
              reasoningEffort: reasoningEffort || undefined,
            })
          }}
        />

        {createMode === 'auto' && autoJob && (
          <div className="fb-qr-panel" style={{ marginTop: 12 }}>
            {autoJob.qrSvgDataUrl && <img className="fb-qr-img" src={autoJob.qrSvgDataUrl} alt="扫码创建数字伙伴" />}
            <div className="fb-qr-info">
              <div style={{ fontWeight: 500 }}>自动创建进度</div>
              <div className="fb-row-desc">{autoJob.stepMessage}</div>
              {autoJob.verificationUrl && (
                <a href={autoJob.verificationUrl} target="_blank" rel="noreferrer" className="fb-row-desc" style={{ textDecoration: 'underline' }}>
                  在浏览器中打开验证链接
                </a>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="fb-schedule-dialog-foot">
        {error ? <span className="fb-dialog-error">{error}</span> : null}
        <Button variant="outline" onClick={onClose}>
          取消
        </Button>
        <Button variant="primary" disabled={primaryDisabled} onClick={() => void handlePrimarySubmit()}>
          {primaryLabel}
        </Button>
      </div>
        </>
      )}
    </Modal>
  )
}

function EditBotDialog({
  target,
  liveDreamState,
  groups,
  runtimes,
  runtimeConcurrency,
  models,
  triageDefaults,
  auth,
  onClose,
  onSave,
  onSynced,
  onProfilesChanged,
  onOpenAuth,
  onOpenSession,
}: {
  target: BotRecord
  liveDreamState?: DreamRunState | undefined
  groups: readonly GroupView[]
  runtimes: readonly RuntimeOption[]
  runtimeConcurrency?: RuntimeConcurrencyConfig
  models: readonly ModelGroup[]
  triageDefaults?: TriageDefaultsPayload
  auth: AuthStatusPayload | null
  onClose: () => void
  onSave: (config: BotConfig, existingId: string | null) => Promise<void>
  onSynced: () => Promise<void>
  onProfilesChanged?: () => Promise<void>
  onOpenAuth: () => void
  onOpenSession?: (sessionId: string) => void
}) {
  const [section, setSection] = useState<Section>('basic')
  const [draft, setDraft] = useState<BotConfig>(() => toBotConfig(target))
  const [concurrencyDraft, setConcurrencyDraft] = useState<number | null | undefined>(undefined)
  const [localDreamState, setLocalDreamState] = useState<DreamRunState | undefined>(target.dreamState)
  const [saving, setSaving] = useState(false)
  const [syncingProfile, setSyncingProfile] = useState(false)
  const [uploadingAvatar, setUploadingAvatar] = useState(false)
  const avatarFileInputRef = useRef<HTMLInputElement | null>(null)
  const [error, setError] = useState('')
  const [profileView, setProfileView] = useState<{ runtimeId: string; initialProfileId?: string } | null>(null)
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [profileRevision, setProfileRevision] = useState(0)
  const existingId = target.id

  useEffect(() => {
    setDraft(toBotConfig(target))
    setConcurrencyDraft(undefined)
    setLocalDreamState(target.dreamState)
    setSection('basic')
    setProfileView(null)
    setDirPickerOpen(false)
    setError('')

    if (!target.avatarUrl?.trim() || !target.description?.trim()) {
      let cancelled = false
      void bridgeApi
        .syncBotProfile(target.id)
        .then((res) => {
          if (cancelled) return
          const nextAvatar = res.profile.avatarUrl?.trim()
          const nextDesc = res.profile.description?.trim()
          if (!nextAvatar && !nextDesc) return
          setDraft((prev) => {
            if (prev.id !== target.id) return prev
            return {
              ...prev,
              ...(nextAvatar && !prev.avatarUrl.trim() ? { avatarUrl: nextAvatar } : {}),
              ...(nextDesc && !prev.description.trim() ? { description: nextDesc } : {}),
            }
          })
        })
        .catch(() => {})
      return () => {
        cancelled = true
      }
    }
    return undefined
  }, [target])

  useEffect(() => {
    if (liveDreamState) {
      setLocalDreamState(liveDreamState)
    } else if (target.dreamState) {
      setLocalDreamState(target.dreamState)
    }
  }, [liveDreamState, target])

  const patch = (p: Partial<BotConfig>) => setDraft((prev) => ({ ...prev, ...p }))
  const runtime = runtimes.find((r) => r.id === draft.agentPreset)
  const profileViewRuntime = profileView ? runtimes.find((r) => r.id === profileView.runtimeId) : undefined

  const save = async () => {
    const missing = !draft.id.trim() || !draft.name.trim() || !draft.larkAppId.trim() || !draft.defaultWorkingDir.trim()
    if (missing) {
      setSection('basic')
      setError('请补全基本信息中的必填项')
      return
    }
    setSaving(true)
    setError('')
    try {
      const hasProfile = Boolean(draft.runtimeProfileId?.trim())
      const norm = hasProfile
        ? { model: draft.model?.trim() ?? '', reasoningEffort: draft.reasoningEffort?.trim() ?? '' }
        : normalizeModelAndEffort(runtime, models, draft.model, draft.reasoningEffort)
      const hasSignature = Boolean(draft.signature.trim())
      const showModel = Boolean(draft.replyFooterEnabled && draft.replyFooterModel)
      const trimmedProfileId = draft.runtimeProfileId?.trim() || undefined
      if (concurrencyDraft !== undefined && draft.agentPreset.trim()) {
        const savedConcurrency = resolveRuntimeConcurrencyState(
          runtimeConcurrency,
          draft.agentPreset,
          trimmedProfileId,
        ).customLimit
        if (concurrencyDraft !== savedConcurrency) {
          await bridgeApi.setRuntimeConcurrency({
            runtimeId: draft.agentPreset.trim(),
            ...(trimmedProfileId ? { profileId: trimmedProfileId } : {}),
            maxConcurrent: concurrencyDraft,
          })
          await onProfilesChanged?.()
        }
      }
      await onSave(
        {
          ...draft,
          runtimeProfileId: trimmedProfileId,
          model: norm.model || undefined,
          reasoningEffort: norm.reasoningEffort || undefined,
          replyFooterSignature: hasSignature,
          replyFooterEnabled: showModel || hasSignature,
        },
        existingId,
      )
      onClose()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('工作目录')) setSection('basic')
      setError(msg)
    } finally {
      setSaving(false)
    }
  }

  const syncAvatarAndProfile = async () => {
    setSyncingProfile(true)
    try {
      const res = await bridgeApi.syncBotProfile(existingId)
      patch({
        ...(res.profile.avatarUrl ? { avatarUrl: res.profile.avatarUrl } : {}),
        ...(res.profile.description ? { description: res.profile.description } : {}),
      })
      await onSynced()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSyncingProfile(false)
    }
  }

  const handleAvatarFileSelected = async (file: File | undefined) => {
    if (!file) return
    if (file.size > 5 * 1024 * 1024) {
      setError('头像图片不能超过 5 MB')
      return
    }
    setUploadingAvatar(true)
    setError('')
    try {
      const dataBase64 = await new Promise<string>((resolveBase64, rejectBase64) => {
        const reader = new FileReader()
        reader.onload = () => {
          const res = typeof reader.result === 'string' ? reader.result : ''
          const commaIdx = res.indexOf(',')
          resolveBase64(commaIdx >= 0 ? res.slice(commaIdx + 1) : res)
        }
        reader.onerror = () => rejectBase64(new Error('读取头像文件失败'))
        reader.readAsDataURL(file)
      })
      const uploaded = await bridgeApi.uploadBotAvatar(existingId, {
        dataBase64,
        fileName: file.name,
      })
      if (uploaded.avatarUrl) {
        patch({ avatarUrl: uploaded.avatarUrl })
      }
      await onSynced()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setUploadingAvatar(false)
      if (avatarFileInputRef.current) {
        avatarFileInputRef.current.value = ''
      }
    }
  }

  return (
    <ConfigDialog
      open
      title={draft.name || existingId}
      sections={SECTIONS}
      active={section}
      onSectionChange={setSection}
      onClose={onClose}
      onSave={() => void save()}
      saving={saving}
      error={error}
      subview={
        profileViewRuntime
          ? {
              title: `${profileViewRuntime.name} 启动配置`,
              onBack: () => setProfileView(null),
              content: (
                <RuntimeProfilePanel
                  runtime={profileViewRuntime}
                  initialProfileId={profileView?.initialProfileId}
                  concurrency={runtimeConcurrency}
                  backLabel="Agent 运行时"
                  onBack={() => setProfileView(null)}
                  onClose={onClose}
                  onChanged={async (nextProfileId) => {
                    setProfileRevision((v) => v + 1)
                    setConcurrencyDraft(undefined)
                    await onProfilesChanged?.()
                    if (nextProfileId !== undefined) {
                      const changed = nextProfileId !== (draft.runtimeProfileId ?? '')
                      patch({
                        runtimeProfileId: nextProfileId || undefined,
                        ...(changed ? { model: undefined, reasoningEffort: undefined } : {}),
                      })
                    }
                  }}
                />
              ),
            }
          : dirPickerOpen
            ? {
                title: '选择本地工作目录',
                onBack: () => setDirPickerOpen(false),
                content: (
                  <div className="fb-dialog-subview-single">
                    <DirectoryPickerPanel
                      initialPath={draft.defaultWorkingDir.trim() || '~'}
                      backLabel="基本信息"
                      onBack={() => setDirPickerOpen(false)}
                      onClose={onClose}
                      onSelect={(selected) => {
                        patch({ defaultWorkingDir: selected })
                        setDirPickerOpen(false)
                      }}
                    />
                  </div>
                ),
              }
            : null
      }
    >
      {section === 'basic' && (
        <>
          <SettingRow
            title="数字伙伴头像"
            desc={auth?.openPlatform.authenticated ? '上传 PNG / JPG / WebP 同步至飞书名片' : undefined}
          >
            <Avatar src={draft.avatarUrl} name={draft.name || existingId} kind="bot" />
            <input
              ref={avatarFileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              style={{ display: 'none' }}
              onChange={(e) => void handleAvatarFileSelected(e.target.files?.[0])}
            />
            <Button
              size="sm"
              variant="outline"
              disabled={uploadingAvatar || syncingProfile || !auth?.openPlatform.authenticated}
              onClick={() => avatarFileInputRef.current?.click()}
            >
              {uploadingAvatar ? '上传中…' : '更换头像'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              icon={<IconRefreshOutlineRegular size={14} />}
              disabled={syncingProfile || uploadingAvatar}
              onClick={() => void syncAvatarAndProfile()}
            >
              {syncingProfile ? '同步中…' : '同步飞书信息'}
            </Button>
          </SettingRow>
          <SettingRow title="显示名称">
            <TextField value={draft.name} onChange={(name) => patch({ name })} placeholder="例如 DSH-Agent" />
          </SettingRow>
          <SettingRow
            title="数字伙伴签名"
            desc={auth?.openPlatform.authenticated ? '修改保存后同步更新至飞书名片' : '留空保存可从飞书自动同步'}
          >
            <TextField value={draft.description} onChange={(description) => patch({ description })} placeholder="飞书名片简介" />
          </SettingRow>
          <SettingRow title="标识" desc="内部唯一 ID，创建后不可修改">
            <TextField value={draft.id} onChange={(id) => patch({ id })} placeholder="dsh-agent" mono disabled />
          </SettingRow>
          <SettingRow title="App ID">
            <TextField value={draft.larkAppId} onChange={(larkAppId) => patch({ larkAppId })} placeholder="cli_xxx" mono />
          </SettingRow>
          <SettingRow title="App Secret" desc="留空保持原密钥不变">
            <TextField value={draft.larkAppSecret ?? ''} onChange={(larkAppSecret) => patch({ larkAppSecret })} placeholder="••••••••" secret mono />
          </SettingRow>
          <BotCardCallbackSetting
            botId={existingId}
            larkAppId={draft.larkAppId}
            status={target.status?.cardCallback}
            openPlatformAuthenticated={Boolean(auth?.openPlatform.authenticated)}
            onSynced={onSynced}
            onError={setError}
          />
          <SettingRow title="工作目录">
            <DirectoryField
              value={draft.defaultWorkingDir}
              onChange={(defaultWorkingDir) => patch({ defaultWorkingDir })}
              placeholder="~ 或 /path/to/workspace"
              onBrowse={() => setDirPickerOpen(true)}
            />
          </SettingRow>
          <SettingRow title="工作区" desc="留空默认使用工作目录末级名称">
            <TextField
              value={draft.workspaceName}
              onChange={(workspaceName) => patch({ workspaceName })}
              placeholder={
                leafDirectoryLabel(draft.defaultWorkingDir) ||
                (!target.workspaceName && draft.defaultWorkingDir === target.defaultWorkingDir
                  ? target.effectiveWorkspaceName
                  : '') ||
                '默认使用工作目录名称'
              }
            />
          </SettingRow>
        </>
      )}

      {section === 'runtime' && (
        <>
          <GroupTitle>主运行时</GroupTitle>
          <AgentRuntimeFields
            value={{
              agentPreset: draft.agentPreset,
              runtimeProfileId: draft.runtimeProfileId ?? '',
              model: draft.model ?? '',
              reasoningEffort: draft.reasoningEffort ?? '',
            }}
            runtimes={runtimes}
            models={models}
            concurrency={runtimeConcurrency}
            concurrencyDraft={concurrencyDraft}
            onConcurrencyChange={setConcurrencyDraft}
            profileRevision={profileRevision}
            onProfilesChanged={onProfilesChanged}
            onManageProfiles={(rt, pid) =>
              setProfileView({ runtimeId: rt.id, ...(pid ? { initialProfileId: pid } : {}) })
            }
            onChange={({ agentPreset, runtimeProfileId, model, reasoningEffort }) => {
              const nextProfileId = runtimeProfileId?.trim() || undefined
              if (
                agentPreset !== draft.agentPreset ||
                nextProfileId !== (draft.runtimeProfileId?.trim() || undefined)
              ) {
                setConcurrencyDraft(undefined)
              }
              patch({
                agentPreset,
                runtimeProfileId: nextProfileId,
                model: model || undefined,
                reasoningEffort: reasoningEffort || undefined,
              })
            }}
          />

          <GroupTitle>智能分流</GroupTitle>
          <SettingRow
            title="启用智能分流"
            desc="用轻量模型前置判断群消息意图，闲聊静默或轻回复，正式任务直通主运行时，各群可单独覆盖"
          >
            <Switch
              label="启用智能分流"
              checked={draft.router.enabled}
              onChange={(enabled) => patch({ router: { ...draft.router, enabled } })}
            />
          </SettingRow>

          {draft.router.enabled && (
            <TriageConfigFields
              value={draft.router}
              runtimes={runtimes}
              models={models}
              triageDefaults={triageDefaults}
              defaultAgentPreset={draft.agentPreset}
              {...(draft.runtimeProfileId ? { defaultProfileId: draft.runtimeProfileId } : {})}
              {...(draft.model ? { defaultModel: draft.model } : {})}
              onChange={(next) => patch({ router: { ...draft.router, ...next } })}
            />
          )}
        </>
      )}

      {section === 'conversation' && <BotConversationAndMessageSection draft={draft} patch={patch} />}

      {section === 'role' && (
        <>
          <SettingRow title="启用角色设定" desc="新会话开始时注入角色设定，群聊可单独追加或覆盖">
            <Switch label="启用角色设定" checked={draft.role.enabled} onChange={(enabled) => patch({ role: { ...draft.role, enabled } })} />
          </SettingRow>
          {draft.role.enabled && (
            <>
              <SettingRow title="模板">
                <SelectMenu
                  value={draft.role.presetKey ?? ''}
                  options={[{ value: '', label: '自定义' }, ...ROLE_PRESETS.map((p) => ({ value: p.key, label: p.label }))]}
                  onChange={(key) => {
                    const preset = ROLE_PRESETS.find((p) => p.key === key)
                    patch({ role: preset ? { enabled: true, presetKey: preset.key, name: preset.roleName, systemPrompt: preset.systemPrompt } : { ...draft.role, presetKey: undefined } })
                  }}
                />
              </SettingRow>
              {!draft.role.presetKey && (
                <PromptGeneratorPanel
                  kind="role"
                  roleMode="bot"
                  botId={existingId}
                  runtimes={runtimes}
                  models={models}
                  currentRuntime={{
                    agentPreset: draft.agentPreset,
                    ...(draft.runtimeProfileId ? { runtimeProfileId: draft.runtimeProfileId } : {}),
                    ...(draft.model ? { model: draft.model } : {}),
                    ...(draft.reasoningEffort ? { reasoningEffort: draft.reasoningEffort } : {}),
                  }}
                  preferredNativeModel={
                    draft.router?.provider || draft.router?.model
                      ? { provider: draft.router.provider, model: draft.router.model }
                      : undefined
                  }
                  context={{
                    botName: draft.name,
                    botDescription: draft.description,
                    currentName: draft.role.name,
                    currentPrompt: draft.role.systemPrompt,
                  }}
                  onApplyRole={(generated) => {
                    const prevRole = { ...draft.role }
                    patch({
                      role: {
                        ...draft.role,
                        enabled: true,
                        presetKey: undefined,
                        ...(generated.name ? { name: generated.name } : {}),
                        systemPrompt: generated.systemPrompt,
                      },
                    })
                    return () => patch({ role: prevRole })
                  }}
                />
              )}
              <SettingRow title="角色名称">
                <TextField value={draft.role.name} onChange={(name) => patch({ role: { ...draft.role, name } })} placeholder="例如 研发协作搭档" />
              </SettingRow>
              <SettingRow title="角色提示词" stack>
                <TextArea value={draft.role.systemPrompt} onChange={(systemPrompt) => patch({ role: { ...draft.role, systemPrompt } })} rows={8} placeholder="定义职责、回答风格与协作边界" />
              </SettingRow>
            </>
          )}
        </>
      )}

      {section === 'access' && (
        <AccessSection
          botId={existingId}
          groups={groups.filter((g) => g.botId === existingId)}
          draft={draft}
          patch={patch}
          auth={auth}
          onOpenAuth={onOpenAuth}
        />
      )}

      {section === 'experimental' && (
        <ExperimentalSection
          botId={existingId}
          experimental={draft.experimental}
          dreamState={localDreamState}
          runtime={runtimes.find((r) => r.id === draft.agentPreset)}
          runtimeProfileId={draft.runtimeProfileId}
          models={models}
          botModel={draft.model}
          onChange={(experimental) => patch({ experimental })}
          onOpenSession={(sid) => {
            onClose()
            onOpenSession?.(sid)
          }}
          onStateUpdated={(next) => {
            setLocalDreamState(next)
            void onSynced()
          }}
        />
      )}
    </ConfigDialog>
  )
}

function BotConversationAndMessageSection({
  draft,
  patch,
}: {
  draft: BotConfig
  patch: (p: Partial<BotConfig>) => void
}) {
  return (
    <>
      <GroupTitle>群聊触发与会话</GroupTitle>
      <SettingRow title="可用范围">
        <SelectMenu value={draft.groupAccessMode} options={ACCESS_MODES} onChange={(groupAccessMode) => patch({ groupAccessMode })} />
      </SettingRow>
      <SettingRow title="入群默认启用" desc="被拉进新群时自动启用该群，无需手动开关">
        <Switch
          label="入群默认启用"
          checked={draft.autoEnableNewGroup !== false}
          onChange={(autoEnableNewGroup) => patch({ autoEnableNewGroup })}
        />
      </SettingRow>
      <SettingRow title="入群自动打招呼" desc="被拉进新群并启用后发送简短自我介绍">
        <Switch
          label="入群自动打招呼"
          checked={draft.newGroupGreetingEnabled !== false}
          onChange={(newGroupGreetingEnabled) => patch({ newGroupGreetingEnabled })}
        />
      </SettingRow>
      {draft.newGroupGreetingEnabled !== false && (
        <NestedSettings>
          <SettingRow
            title="自定义打招呼内容"
            desc="留空使用默认欢迎语，支持 {{bot_name}} 与 {{chat_name}}"
            stack
          >
            <textarea
              className="fb-textarea fb-textarea-compact"
              rows={3}
              value={draft.newGroupGreetingMessage ?? ''}
              onChange={(e) => patch({ newGroupGreetingMessage: e.target.value })}
              placeholder={`大家好，我是 ${draft.name.trim() || '数字伙伴'}，很高兴加入本群！有需要时直接 @我 即可开始协作。`}
            />
          </SettingRow>
        </NestedSettings>
      )}
      <SettingRow title="触发方式" desc="开启活跃话题后，进行中的话题内追问无需再次 @">
        <SelectMenu value={draft.mentionTriggerMode} options={TRIGGER_MODES} onChange={(mentionTriggerMode) => patch({ mentionTriggerMode })} />
      </SettingRow>
      <SettingRow title="会话策略">
        <SelectMenu value={draft.groupSessionMode} options={SESSION_MODES} onChange={(groupSessionMode) => patch({ groupSessionMode })} />
      </SettingRow>
      <SettingRow
        title="运行中自动补充"
        desc="开启后，私聊或活跃话题执行中发来的新消息直接注入当前轮次；关闭时排队等待本轮结束，随时可用 /steer 补充"
      >
        <Switch
          label="运行中自动补充"
          checked={Boolean(draft.autoSteerRunningTurn)}
          onChange={(autoSteerRunningTurn) => patch({ autoSteerRunningTurn })}
        />
      </SettingRow>
      <SettingRow title="空闲自动归档" desc="0 表示不自动归档">
        <NumberField value={draft.idleCloseMinutes} onChange={(idleCloseMinutes) => patch({ idleCloseMinutes })} suffix="分钟" />
      </SettingRow>

      <GroupTitle>回复与反馈</GroupTitle>
      <SettingRow title="回复方式">
        <SelectMenu value={draft.groupReplyMode} options={REPLY_MODES} onChange={(groupReplyMode) => patch({ groupReplyMode })} />
      </SettingRow>
      <SettingRow title="使用消息卡片" desc="关闭后以文本格式发送回复">
        <Switch label="使用消息卡片" checked={draft.useInteractiveCard} onChange={(useInteractiveCard) => patch({ useInteractiveCard })} />
      </SettingRow>
      <SettingRow title="收到消息时的表情" desc="处理期间贴在原消息上，回复完成后自动移除">
        <SelectMenu value={draft.receivedReactionEmoji} options={reactionOptions()} onChange={(receivedReactionEmoji) => patch({ receivedReactionEmoji })} />
      </SettingRow>
      <SettingRow
        title="话题根消息状态表情"
        desc="自动在群话题首条消息标注处理中、待确认或已完成状态"
      >
        <Switch
          label="话题根消息状态表情"
          checked={draft.topicStatusReaction !== false}
          onChange={(topicStatusReaction) => patch({ topicStatusReaction })}
        />
      </SettingRow>
      <SettingRow
        title="群顶动态任务看板"
        desc="在群顶部维护单张自动刷新的任务看板卡片（也可在群内发 /board 开启）"
      >
        <Switch
          label="群顶动态任务看板"
          checked={Boolean(draft.topicBoardEnabled)}
          onChange={(topicBoardEnabled) => patch({ topicBoardEnabled })}
        />
      </SettingRow>
      <SettingRow
        title="群顶栏任务标签页"
        desc="为群聊顶栏挂载只读任务看板标签页（需配置非本机访问地址）"
      >
        <Switch
          label="群顶栏任务标签页"
          checked={Boolean(draft.topicChatTabEnabled)}
          onChange={(topicChatTabEnabled) => patch({ topicChatTabEnabled })}
        />
      </SettingRow>
      <SettingRow
        title="展示思考过程"
        desc="以飞书原生思考气泡实时展示推理与工具调用（需新版飞书客户端）"
      >
        <Switch
          label="展示思考过程"
          checked={Boolean(draft.cotEnabled)}
          onChange={(cotEnabled) => patch({ cotEnabled })}
        />
      </SettingRow>
      {Boolean(draft.cotEnabled) && (
        <NestedSettings>
          <SettingRow
            title="附带工具输出"
            desc="在思考气泡的工具节点内附带截断后的工具执行结果"
          >
            <Switch
              label="附带工具输出"
              checked={draft.cotToolResultEnabled !== false}
              onChange={(cotToolResultEnabled) => patch({ cotToolResultEnabled })}
            />
          </SettingRow>
        </NestedSettings>
      )}
      <SettingRow title="发送中间过程消息" desc="执行过程中的阶段说明实时发出，不与最终回复合并">
        <Switch
          label="发送中间过程消息"
          checked={Boolean(draft.sendIntermediateMessages)}
          onChange={(sendIntermediateMessages) => patch({ sendIntermediateMessages })}
        />
      </SettingRow>

      <GroupTitle>回复底栏</GroupTitle>
      <SettingRow title="附带会话链接" desc="回复底部提供跳转 WorkMate 接管会话的入口">
        <Switch label="附带会话链接" checked={draft.dshSessionLinkInCard} onChange={(dshSessionLinkInCard) => patch({ dshSessionLinkInCard })} />
      </SettingRow>
      {draft.dshSessionLinkInCard && (
        <NestedSettings>
          <SettingRow
            title="允许群成员只读查看"
            desc="未登录 WorkMate 的群成员点击会话链接可只读观看该会话，无权发消息或改配置"
          >
            <Switch
              label="允许群成员只读查看"
              checked={draft.sessionLinkGuestReadOnly}
              onChange={(sessionLinkGuestReadOnly) => patch({ sessionLinkGuestReadOnly })}
            />
          </SettingRow>
        </NestedSettings>
      )}
      <SettingRow title="页脚显示话题标题" desc="在群聊话题回复底部标注当前话题短标题">
        <Switch
          label="页脚显示话题标题"
          checked={draft.replyFooterTopicTitle !== false}
          onChange={(replyFooterTopicTitle) => patch({ replyFooterTopicTitle })}
        />
      </SettingRow>
      <SettingRow title="显示模型信息">
        <Switch
          label="显示模型信息"
          checked={draft.replyFooterEnabled && draft.replyFooterModel}
          onChange={(on) => patch({ replyFooterEnabled: on || Boolean(draft.signature.trim()), replyFooterModel: on })}
        />
      </SettingRow>
      <SettingRow title="底部签名">
        <TextField
          value={draft.signature}
          onChange={(signature) => patch({ signature, replyFooterEnabled: true, replyFooterSignature: true })}
          placeholder="留空不展示，例如 AI 回复仅供参考"
        />
      </SettingRow>
    </>
  )
}

function resolveUsersAsTargets(
  draft: BotConfig,
  userIds: readonly string[],
  primaryProfiles: readonly SubstituteTarget[] | undefined,
): SubstituteTarget[] {
  const byId = new Map<string, SubstituteTarget>()
  for (const p of primaryProfiles ?? []) byId.set(p.openId, p)
  for (const p of [
    ...(draft.allowedUserProfiles ?? []),
    ...(draft.adminUserProfiles ?? []),
    ...draft.substituteMode.targets,
    ...(draft.substituteMode.senderProfiles ?? []),
  ]) {
    if (!byId.has(p.openId)) byId.set(p.openId, p)
  }
  return userIds.map((openId) => byId.get(openId) ?? { openId, name: openId })
}

function AccessSection({
  botId,
  groups,
  draft,
  patch,
  auth,
  onOpenAuth,
}: {
  botId: string | null
  groups: readonly GroupView[]
  draft: BotConfig
  patch: (p: Partial<BotConfig>) => void
  auth: AuthStatusPayload | null
  onOpenAuth: () => void
}) {
  const sub = draft.substituteMode
  const setSub = (p: Partial<BotConfig['substituteMode']>) => patch({ substituteMode: { ...sub, ...p } })
  const [loadingGroups, setLoadingGroups] = useState(false)
  const userAuth = botId ? auth?.userAuth.find((u) => u.botId === botId) : undefined
  const allowedTargets = resolveUsersAsTargets(draft, draft.allowedUsers, draft.allowedUserProfiles)
  const adminTargets = resolveUsersAsTargets(draft, draft.adminUsers ?? [], draft.adminUserProfiles)
  const subSenderTargets = resolveUsersAsTargets(draft, sub.senderOpenIds ?? [], sub.senderProfiles)

  useEffect(() => {
    if (!botId || !sub.enabled) return
    let cancelled = false
    setLoadingGroups(true)
    void fetchBridgeGroups(false)
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingGroups(false)
      })
    return () => {
      cancelled = true
    }
  }, [botId, sub.enabled])

  const renderSearchHint = (prefix: string) =>
    botId ? (
      <span>
        {prefix}
        {!userAuth?.authorized && (
          <>
            {prefix ? ' ' : ''}当前可搜群成员，全企业搜索需先{' '}
            <button
              type="button"
              className="fb-link-btn"
              style={{ textDecoration: 'underline', padding: 0 }}
              onClick={onOpenAuth}
            >
              飞书授权
            </button>
          </>
        )}
      </span>
    ) : (
      `${prefix}${prefix ? ' ' : ''}请先保存数字伙伴后再搜索成员`
    )

  return (
    <>
      <GroupTitle>私聊</GroupTitle>
      <SettingRow title="允许私聊">
        <Switch label="允许私聊" checked={draft.p2pEnabled} onChange={(p2pEnabled) => patch({ p2pEnabled })} />
      </SettingRow>
      {draft.p2pEnabled && (
        <>
          <SettingRow title="私聊会话">
            <SelectMenu value={draft.p2pSessionMode} options={P2P_SESSION_MODES} onChange={(p2pSessionMode) => patch({ p2pSessionMode })} />
          </SettingRow>
          <SettingRow
            title="私聊白名单"
            desc={renderSearchHint('留空允许所有成员私聊。')}
            stack
          >
            <UserSearchPicker
              botId={botId}
              values={allowedTargets}
              onChange={(next) =>
                patch({
                  allowedUsers: next.map((u) => u.openId),
                  allowedUserProfiles: next,
                })
              }
              placeholder="输入姓名、邮箱或 ou_xxx 搜索添加…"
            />
          </SettingRow>
        </>
      )}

      <GroupTitle>管理权限</GroupTitle>
      <SettingRow
        title="数字伙伴管理员"
        desc={renderSearchHint('默认设为应用创建人，拥有私聊免白名单、/admin-cli、/console、群 /agent /model /cot 与提醒审批权限；留空时需在控制台处理。')}
        stack
      >
        <UserSearchPicker
          botId={botId}
          values={adminTargets}
          onChange={(next) =>
            patch({
              adminUsers: next.map((u) => u.openId),
              adminUserProfiles: next,
            })
          }
          placeholder="输入姓名、邮箱或 ou_xxx 搜索添加管理员…"
        />
      </SettingRow>
      <SettingRow
        title="允许管理员通过 CLI 管理控制台"
        desc="新建默认开启；开启后，管理员在直接 @、私聊或活跃话题中可通过自然语言/CLI 管理控制台（改权限、身份插件及删除等高危操作仍需飞书审批卡片确认），也可随时发 /admin-cli 开关"
      >
        <Switch
          label="允许管理员通过 CLI 管理控制台"
          checked={Boolean(draft.adminCliControlEnabled)}
          onChange={(adminCliControlEnabled) => patch({ adminCliControlEnabled })}
        />
      </SettingRow>

      <GroupTitle>代答</GroupTitle>
      <SettingRow title="代答指定成员" desc="群里 @ 这些成员时，由数字伙伴先行检索并协助回复">
        <Switch label="代答指定成员" checked={sub.enabled} onChange={(enabled) => setSub({ enabled })} />
      </SettingRow>
      {sub.enabled && (
        <>
          <SettingRow
            title="身份说明"
            desc={DISCLOSURE_MODES.find((m) => m.value === sub.disclosure)?.desc}
          >
            <SelectMenu value={sub.disclosure} options={DISCLOSURE_MODES} onChange={(disclosure) => setSub({ disclosure })} />
          </SettingRow>
          <SettingRow title="话题内持续跟进" desc="代答开启的话题内后续追问无需再次 @">
            <Switch label="话题内持续跟进" checked={sub.activeThreadFollowup} onChange={(activeThreadFollowup) => setSub({ activeThreadFollowup })} />
          </SettingRow>
          <SettingRow
            title="代答成员"
            desc={!botId || !userAuth?.authorized ? renderSearchHint('') : undefined}
            stack
          >
            <UserSearchPicker
              botId={botId}
              values={sub.targets}
              onChange={(targets) => setSub({ targets })}
              placeholder="输入姓名、邮箱或 ou_xxx 搜索代答成员…"
            />
          </SettingRow>

          <GroupTitle>代答过滤</GroupTitle>
          <SettingRow
            title="消息来源群"
            desc={
              sub.chatFilterMode === 'include_only'
                ? '仅在下方指定的群聊中触发代答'
                : '默认所有已启用群均生效，可在下方排除指定群'
            }
          >
            <SelectMenu
              value={sub.chatFilterMode}
              options={SUBSTITUTE_CHAT_FILTER_MODES}
              onChange={(chatFilterMode) => setSub({ chatFilterMode })}
            />
          </SettingRow>
          <NestedSettings>
            <SettingRow
              title={sub.chatFilterMode === 'include_only' ? '生效群聊' : '排除群聊'}
              desc={sub.chatFilterMode === 'include_only' ? '留空时不会触发代答' : '留空不排除任何群聊'}
              stack
            >
              <ChatSearchPicker
                groups={groups}
                loading={loadingGroups && groups.length === 0}
                values={sub.chatIds}
                onChange={(chatIds) => setSub({ chatIds })}
                placeholder="输入群名称或 oc_xxx 搜索群聊…"
              />
            </SettingRow>
          </NestedSettings>

          <SettingRow title="消息来源类型" desc="仅响应所选类型发来的 @ 消息，全不选则不限">
            <ChipToggles
              values={sub.senderTypes}
              options={SENDER_TYPES}
              onChange={(senderTypes) => setSub({ senderTypes })}
            />
          </SettingRow>

          <SettingRow
            title="消息来源成员"
            desc={
              sub.senderFilterMode === 'include_only'
                ? '仅下方指定成员发来 @ 消息时触发代答'
                : '默认所有成员均可触发，可在下方排除指定成员'
            }
          >
            <SelectMenu
              value={sub.senderFilterMode}
              options={SUBSTITUTE_SENDER_FILTER_MODES}
              onChange={(senderFilterMode) => setSub({ senderFilterMode })}
            />
          </SettingRow>
          <NestedSettings>
            <SettingRow
              title={sub.senderFilterMode === 'include_only' ? '生效成员' : '排除成员'}
              desc={renderSearchHint(
                sub.senderFilterMode === 'include_only'
                  ? '留空时不会触发代答。'
                  : '留空不排除任何成员。',
              )}
              stack
            >
              <UserSearchPicker
                botId={botId}
                values={subSenderTargets}
                onChange={(next) =>
                  setSub({
                    senderOpenIds: next.map((u) => u.openId),
                    senderProfiles: next,
                  })
                }
                placeholder="输入姓名、邮箱或 ou_xxx 搜索成员…"
              />
            </SettingRow>
          </NestedSettings>

          <SettingRow
            title="包含关键词"
            desc="去除 @ 提及后的正文命中任一字符或词才触发，留空不限"
            stack
          >
            <TagInput
              values={sub.includeKeywords}
              onChange={(includeKeywords) => setSub({ includeKeywords })}
              placeholder="回车添加字符或关键词"
            />
          </SettingRow>
          <SettingRow
            title="排除关键词"
            desc="去除 @ 提及后的正文命中任一字符或词直接跳过"
            stack
          >
            <TagInput
              values={sub.excludeKeywords}
              onChange={(excludeKeywords) => setSub({ excludeKeywords })}
              placeholder="回车添加字符或关键词"
            />
          </SettingRow>
        </>
      )}
    </>
  )
}
