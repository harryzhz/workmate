import { useEffect, useState } from 'react'
import {
  Button,
  IconAgentPresetOutlineRegular,
  IconEyeOutlineRegular,
  IconNewChatOutlineRegular,
  IconPersonalizationOutlineRegular,
  IconSettingsOutlineRegular,
  IconSparkleRegular,
  SegmentedControl,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import {
  BINARY_SWITCH_MODES,
  INTERMEDIATE_MESSAGE_MODES,
  LISTENER_MENTION_FILTERS,
  LISTENER_SCOPES,
  MSG_TYPES,
  REPLY_FORMATS,
  REPLY_MODES,
  ROLE_PRESETS,
  SENDER_TYPES,
  SESSION_MODES,
  TRIGGER_MODES,
  withInherit,
} from '../presets.js'
import type {
  BotRecord,
  ChatMemberItem,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  CollabTeamMember,
  CollabTeamPreviewResult,
  CollabTeamTemplate,
  GroupCollabCandidate,
  GroupConfig,
  GroupListenerRule,
  GroupView,
  ListenerTemplate,
  ModelGroup,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  TriageDefaultsPayload,
} from '../types.js'
import { formatRoleLayerSourceTag } from './collab-team-helpers.js'
import { resolveRuntimeConcurrencyState } from './RuntimeConcurrencyField.js'
import { ConfigDialog, type ConfigSection } from './ConfigDialog.js'
import { DirectoryField, DirectoryPickerPanel } from './DirectoryPickerModal.js'
import {
  GroupCollabSection,
  hasSelectedLocalCollabPeer,
  reconcileGroupCollabWithCandidates,
} from './GroupCollabSection.js'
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
import {
  effectiveDefaultModel,
  formatRuntimeSummary,
  leafDirectoryLabel,
  normalizeModelAndEffort,
  reactionOptionsWithInherit,
} from './options.js'
import { GroupRuntimeSection } from './GroupRuntimeSection.js'
import { RuntimeProfilePanel } from './RuntimeProfileDialog.js'
import { PromptGeneratorPanel } from './PromptGeneratorPanel.js'

type Section = 'basic' | 'runtime' | 'conversation' | 'role' | 'listener' | 'experimental'

const SECTIONS: readonly ConfigSection<Section>[] = [
  { key: 'basic', label: '基本信息', icon: <IconSettingsOutlineRegular size={16} /> },
  { key: 'runtime', label: 'Agent 运行时', icon: <IconAgentPresetOutlineRegular size={16} /> },
  { key: 'conversation', label: '会话与消息', icon: <IconNewChatOutlineRegular size={16} /> },
  { key: 'role', label: '角色设定', icon: <IconPersonalizationOutlineRegular size={16} /> },
  { key: 'listener', label: '主动监听', icon: <IconEyeOutlineRegular size={16} /> },
  { key: 'experimental', label: '实验性', icon: <IconSparkleRegular size={16} /> },
]

const ROLE_MODES = [
  { value: 'inherit', label: '跟随数字伙伴' },
  { value: 'append', label: '追加' },
  { value: 'override', label: '覆盖' },
] as const

export function GroupConfigDialog({
  target,
  bots,
  groups = [],
  collabTeams = [],
  collabTeamBindings = [],
  runtimes,
  runtimeConcurrency,
  models,
  listenerTemplates,
  collabTemplates = [],
  triageDefaults,
  onClose,
  onSave,
  onProfilesChanged,
  onOpenCreateTeam,
  onOpenTeamGroup,
  onAdoptGroupAsTeam,
}: {
  target: GroupView | null
  bots: readonly BotRecord[]
  groups?: readonly GroupView[]
  collabTeams?: readonly CollabTeamConfig[]
  collabTeamBindings?: readonly CollabTeamGroupBinding[]
  runtimes: readonly RuntimeOption[]
  runtimeConcurrency?: RuntimeConcurrencyConfig
  models: readonly ModelGroup[]
  listenerTemplates: readonly ListenerTemplate[]
  collabTemplates?: readonly CollabTeamTemplate[]
  triageDefaults?: TriageDefaultsPayload
  onClose: () => void
  onSave: (config: GroupConfig, options?: { syncLocalPeers?: boolean }) => Promise<void>
  onProfilesChanged?: () => Promise<void>
  onOpenCreateTeam?: (chatId: string) => void
  onOpenTeamGroup?: (teamId: string, chatId: string) => void
  onAdoptGroupAsTeam?: (botId: string, chatId: string) => Promise<void>
}) {
  const [section, setSection] = useState<Section>('basic')
  const [draft, setDraft] = useState<GroupConfig | null>(null)
  const [concurrencyDraft, setConcurrencyDraft] = useState<number | null | undefined>(undefined)
  const [members, setMembers] = useState<ChatMemberItem[]>([])
  const [loadingMembers, setLoadingMembers] = useState(false)
  const [collabCandidates, setCollabCandidates] = useState<GroupCollabCandidate[]>([])
  const [loadingCollabCandidates, setLoadingCollabCandidates] = useState(false)
  const [collabReloadTick, setCollabReloadTick] = useState(0)
  const [collabDirty, setCollabDirty] = useState(false)
  const [syncLocalPeers, setSyncLocalPeers] = useState(true)
  const [adoptingTeam, setAdoptingTeam] = useState(false)
  const [rolePreview, setRolePreview] = useState<CollabTeamPreviewResult | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [profileView, setProfileView] = useState<{ runtimeId: string; initialProfileId?: string } | null>(null)
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [profileRevision, setProfileRevision] = useState(0)

  const activeBinding = target
    ? collabTeamBindings.find((b) => b.chatId === target.chatId)
    : undefined
  const activeTeam = activeBinding
    ? collabTeams.find((t) => t.id === activeBinding.teamId)
    : undefined
  const activeTeamMember =
    target && activeTeam
      ? activeTeam.members.find((m) => m.botId === target.botId)
      : undefined
  const isTeamManaged = Boolean(
    activeTeam &&
      activeBinding?.enabled &&
      activeTeam.members.length >= 2 &&
      activeTeamMember &&
      activeBinding.memberOverrides[activeTeamMember.memberId]?.enabled !== false,
  )

  useEffect(() => {
    if (!target) return
    setDraft(structuredClone(target.config))
    setConcurrencyDraft(undefined)
    setSection('basic')
    setProfileView(null)
    setDirPickerOpen(false)
    setMembers([])
    setCollabCandidates([])
    setCollabDirty(false)
    setSyncLocalPeers(true)
    setRolePreview(null)
    setAdoptingTeam(false)
    setError('')
  }, [target])

  useEffect(() => {
    if (!target || section !== 'role' || !isTeamManaged || !activeTeam || !activeTeamMember) {
      setRolePreview(null)
      return
    }
    const controller = new AbortController()
    void bridgeApi
      .previewCollabTeamBinding(
        activeTeam.id,
        target.chatId,
        { memberId: activeTeamMember.memberId },
        controller.signal,
      )
      .then((res) => {
        if (!controller.signal.aborted) setRolePreview(res)
      })
      .catch(() => {
        if (!controller.signal.aborted) setRolePreview(null)
      })
    return () => controller.abort()
  }, [target, section, isTeamManaged, activeTeam, activeTeamMember])

  useEffect(() => {
    if (!target || section !== 'experimental' || isTeamManaged) return
    let cancelled = false
    setLoadingCollabCandidates(true)
    void bridgeApi
      .groupCollabCandidates(target.botId, target.chatId)
      .then((res) => {
        if (!cancelled) setCollabCandidates(res)
      })
      .catch(() => {
        if (!cancelled) setCollabCandidates([])
      })
      .finally(() => {
        if (!cancelled) setLoadingCollabCandidates(false)
      })
    return () => {
      cancelled = true
    }
  }, [target, section, collabReloadTick])

  useEffect(() => {
    if (!target || section !== 'listener') return
    let cancelled = false
    setLoadingMembers(true)
    void bridgeApi
      .groupMembers(target.botId, target.chatId)
      .then((res) => {
        if (!cancelled) setMembers(res)
      })
      .catch(() => {
        if (!cancelled) setMembers([])
      })
      .finally(() => {
        if (!cancelled) setLoadingMembers(false)
      })
    return () => {
      cancelled = true
    }
  }, [target, section])

  if (!target || !draft) return null
  const bot = bots.find((b) => b.id === draft.botId)
  const patch = (p: Partial<GroupConfig>) => setDraft((prev) => (prev ? { ...prev, ...p } : prev))
  const runtimeMode: 'inherit' | 'override' =
    draft.runtimeMode ??
    (draft.agentPreset || draft.runtimeProfileId || draft.model || draft.reasoningEffort
      ? 'override'
      : 'inherit')
  const overridePreset = draft.agentPreset || bot?.agentPreset || runtimes[0]?.id || 'standard'
  const overrideRuntime = runtimes.find((r) => r.id === overridePreset)
  const profileViewRuntime = profileView ? runtimes.find((r) => r.id === profileView.runtimeId) : undefined
  const inheritedSummary = bot
    ? formatRuntimeSummary(
        bot.agentPreset,
        bot.model,
        bot.reasoningEffort,
        runtimes,
        models,
        bot.runtimeProfileId,
      )
    : '跟随数字伙伴默认运行时'

  const switchRuntimeMode = (nextMode: 'inherit' | 'override') => {
    setConcurrencyDraft(undefined)
    if (nextMode === 'inherit') {
      patch({
        runtimeMode: 'inherit',
        agentPreset: '',
        runtimeProfileId: '',
        model: '',
        reasoningEffort: '',
      })
      return
    }
    const basePreset = draft.agentPreset || bot?.agentPreset || runtimes.find((r) => r.isDefault)?.id || runtimes[0]?.id || 'standard'
    const baseRuntime = runtimes.find((r) => r.id === basePreset)
    const baseProfileId =
      draft.runtimeProfileId ||
      (basePreset === bot?.agentPreset ? bot?.runtimeProfileId : undefined) ||
      ''
    const baseModel =
      draft.model ||
      (basePreset === bot?.agentPreset ? bot?.model : undefined) ||
      effectiveDefaultModel(baseRuntime, models)
    const baseEffort =
      draft.reasoningEffort ||
      (basePreset === bot?.agentPreset ? bot?.reasoningEffort : undefined) ||
      ''
    patch({
      runtimeMode: 'override',
      agentPreset: basePreset,
      runtimeProfileId: baseProfileId,
      model: baseModel,
      reasoningEffort: baseEffort,
    })
  }

  const save = async () => {
    if (draft.listener.enabled && !draft.listener.prompt.trim()) {
      setSection('listener')
      setError('开启主动监听时需要填写判断指令')
      return
    }
    setSaving(true)
    setError('')
    try {
      const savedDraft =
        runtimeMode === 'override'
          ? (() => {
              const hasProfile = Boolean(draft.runtimeProfileId?.trim())
              const norm = hasProfile
                ? { model: draft.model.trim(), reasoningEffort: draft.reasoningEffort.trim() }
                : normalizeModelAndEffort(
                    overrideRuntime,
                    models,
                    draft.model,
                    draft.reasoningEffort,
                  )
              return {
                ...draft,
                runtimeMode: 'override' as const,
                agentPreset: overridePreset,
                runtimeProfileId: draft.runtimeProfileId?.trim() ?? '',
                model: norm.model,
                reasoningEffort: norm.reasoningEffort,
              }
            })()
          : {
              ...draft,
              runtimeMode: 'inherit' as const,
              agentPreset: '',
              runtimeProfileId: '',
              model: '',
              reasoningEffort: '',
            }
      if (runtimeMode === 'override' && concurrencyDraft !== undefined && overridePreset.trim()) {
        const trimmedProfileId = draft.runtimeProfileId?.trim() || undefined
        const savedConcurrency = resolveRuntimeConcurrencyState(
          runtimeConcurrency,
          overridePreset,
          trimmedProfileId,
        ).customLimit
        if (concurrencyDraft !== savedConcurrency) {
          await bridgeApi.setRuntimeConcurrency({
            runtimeId: overridePreset.trim(),
            ...(trimmedProfileId ? { profileId: trimmedProfileId } : {}),
            maxConcurrent: concurrencyDraft,
          })
          await onProfilesChanged?.()
        }
      }
      const finalDraft =
        savedDraft.collab && (collabCandidates.length > 0 || bot?.status?.botOpenId)
          ? {
              ...savedDraft,
              collab: reconcileGroupCollabWithCandidates(
                savedDraft.collab,
                collabCandidates,
                bot
                  ? {
                      id: bot.id,
                      ...(bot.status?.botOpenId ? { openId: bot.status.botOpenId } : {}),
                    }
                  : undefined,
              ),
            }
          : savedDraft
      const shouldSyncLocalPeers = Boolean(
        !isTeamManaged &&
          collabDirty &&
          syncLocalPeers &&
          finalDraft.collab?.enabled &&
          hasSelectedLocalCollabPeer(finalDraft.collab, collabCandidates),
      )
      await onSave(finalDraft, shouldSyncLocalPeers ? { syncLocalPeers: true } : undefined)
      onClose()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('工作目录')) setSection('basic')
      setError(msg)
    } finally {
      setSaving(false)
    }
  }

  const inheritedWorkingDir =
    isTeamManaged && activeBinding?.workingDir.trim()
      ? activeBinding.workingDir.trim()
      : isTeamManaged && activeTeam?.defaultWorkingDir.trim()
        ? activeTeam.defaultWorkingDir.trim()
        : bot?.defaultWorkingDir ?? ''
  const workingDirDesc =
    isTeamManaged && activeBinding?.workingDir.trim()
      ? `当前继承自小队群设定：${activeBinding.workingDir.trim()}；留空跟随上层`
      : isTeamManaged && activeTeam?.defaultWorkingDir.trim()
        ? `当前继承自小队默认：${activeTeam.defaultWorkingDir.trim()}；留空跟随上层`
        : '留空继承数字伙伴工作目录'
  const chatGroups = groups.filter((g) => g.chatId === target.chatId)

  return (
    <ConfigDialog
      open
      title={draft.chatName || draft.chatId}
      titleBadge={
        isTeamManaged && activeTeam ? (
          <Tag tone="info">由「{activeTeam.name}」托管</Tag>
        ) : undefined
      }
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
                        runtimeMode: 'override',
                        agentPreset: overridePreset,
                        runtimeProfileId: nextProfileId,
                        ...(changed ? { model: '', reasoningEffort: '' } : {}),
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
                      initialPath={draft.workingDir.trim() || bot?.defaultWorkingDir || '~'}
                      backLabel="基本信息"
                      onBack={() => setDirPickerOpen(false)}
                      onClose={onClose}
                      onSelect={(selected) => {
                        patch({ workingDir: selected })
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
          <SettingRow title="在本群响应" desc={`由数字伙伴「${target.botName}」处理本群消息`}>
            <Switch label="在本群响应" checked={draft.enabled} onChange={(enabled) => patch({ enabled })} />
          </SettingRow>
          <SettingRow title="工作目录" desc={workingDirDesc}>
            <DirectoryField
              value={draft.workingDir}
              onChange={(workingDir) => patch({ workingDir })}
              placeholder={inheritedWorkingDir}
              browseSeed={draft.workingDir || inheritedWorkingDir}
              onBrowse={() => setDirPickerOpen(true)}
            />
          </SettingRow>
          <SettingRow title="工作区" desc="留空默认使用工作目录末级名称">
            <TextField
              value={draft.workspaceName}
              onChange={(workspaceName) => patch({ workspaceName })}
              placeholder={
                (draft.workingDir.trim()
                  ? leafDirectoryLabel(draft.workingDir)
                  : bot?.workspaceName.trim() ||
                    leafDirectoryLabel(bot?.defaultWorkingDir ?? '') ||
                    (!target.config.workspaceName ? target.effectiveWorkspaceName : '')) ||
                '默认使用工作目录名称'
              }
            />
          </SettingRow>
        </>
      )}

      {section === 'runtime' && (
        <GroupRuntimeSection
          draft={draft}
          bot={bot}
          runtimeMode={runtimeMode}
          overridePreset={overridePreset}
          inheritedSummary={inheritedSummary}
          runtimes={runtimes}
          models={models}
          triageDefaults={triageDefaults}
          runtimeConcurrency={runtimeConcurrency}
          concurrencyDraft={concurrencyDraft}
          onConcurrencyChange={setConcurrencyDraft}
          profileRevision={profileRevision}
          onProfilesChanged={onProfilesChanged}
          onManageProfiles={(rt, pid) =>
            setProfileView({ runtimeId: rt.id, ...(pid ? { initialProfileId: pid } : {}) })
          }
          onSwitchRuntimeMode={switchRuntimeMode}
          patch={patch}
        />
      )}

      {section === 'conversation' && bot && (
        <GroupConversationAndMessageSection draft={draft} bot={bot} patch={patch} />
      )}

      {section === 'role' && (
        <GroupRoleSection
          draft={draft}
          bot={bot}
          runtimes={runtimes}
          models={models}
          managedTeam={isTeamManaged ? activeTeam : undefined}
          managedBinding={isTeamManaged ? activeBinding : undefined}
          managedMember={isTeamManaged ? activeTeamMember : undefined}
          rolePreview={rolePreview}
          onOpenTeamGroup={
            isTeamManaged && activeTeam && onOpenTeamGroup
              ? () => {
                  onClose()
                  onOpenTeamGroup(activeTeam.id, draft.chatId)
                }
              : undefined
          }
          patch={patch}
        />
      )}

      {section === 'listener' && (
        <ListenerSection
          draft={draft}
          bot={bot}
          runtimes={runtimes}
          models={models}
          rule={draft.listener}
          templates={listenerTemplates}
          members={members}
          loadingMembers={loadingMembers}
          onChange={(listener) => patch({ listener })}
        />
      )}

      {section === 'experimental' && (
        <GroupCollabSection
          bot={bot}
          value={draft.collab}
          candidates={collabCandidates}
          templates={collabTemplates}
          loadingCandidates={loadingCollabCandidates}
          syncLocalPeers={syncLocalPeers}
          onSyncLocalPeersChange={setSyncLocalPeers}
          onRefreshCandidates={() => setCollabReloadTick((v) => v + 1)}
          managedTeam={isTeamManaged ? activeTeam : undefined}
          managedBinding={isTeamManaged ? activeBinding : undefined}
          managedMember={isTeamManaged ? activeTeamMember : undefined}
          bots={bots}
          chatGroups={chatGroups}
          onOpenTeamGroup={
            isTeamManaged && activeTeam && onOpenTeamGroup
              ? () => {
                  onClose()
                  onOpenTeamGroup(activeTeam.id, draft.chatId)
                }
              : undefined
          }
          onAdoptGroupAsTeam={
            !isTeamManaged && onAdoptGroupAsTeam
              ? () => {
                  setAdoptingTeam(true)
                  setError('')
                  void onAdoptGroupAsTeam(draft.botId, draft.chatId)
                    .then(() => onClose())
                    .catch((err) => {
                      setError(err instanceof Error ? err.message : String(err))
                    })
                    .finally(() => setAdoptingTeam(false))
                }
              : undefined
          }
          adoptingTeam={adoptingTeam}
          onOpenCreateTeam={
            onOpenCreateTeam
              ? () => {
                  onClose()
                  onOpenCreateTeam(draft.chatId)
                }
              : undefined
          }
          onChange={(collab) => {
            setCollabDirty(true)
            patch({ collab })
          }}
        />
      )}
    </ConfigDialog>
  )
}

function isMemberMonitored(rule: GroupListenerRule, member: ChatMemberItem): boolean {
  const overrides = rule.memberOverrides ?? {}
  if (Object.prototype.hasOwnProperty.call(overrides, member.openId)) {
    return Boolean(overrides[member.openId])
  }
  if (rule.senderTypes.length > 0 && !rule.senderTypes.includes(member.memberType)) {
    return false
  }
  if (rule.senderFilterMode === 'include_only') {
    return rule.senderOpenIds.includes(member.openId)
  }
  return !rule.senderOpenIds.includes(member.openId)
}

function resolveGroupGeneratorContext(
  draft: GroupConfig,
  bot: BotRecord | undefined,
): {
  readonly currentRuntime: {
    readonly agentPreset?: string
    readonly runtimeProfileId?: string
    readonly model?: string
    readonly reasoningEffort?: string
  }
  readonly preferredNativeModel?: {
    readonly provider?: string
    readonly model?: string
  }
} {
  const useGroupRuntime = draft.runtimeMode === 'override' && Boolean(draft.agentPreset?.trim())
  const agentPreset = useGroupRuntime ? draft.agentPreset : bot?.agentPreset
  const runtimeProfileId = useGroupRuntime ? draft.runtimeProfileId : bot?.runtimeProfileId
  const model = useGroupRuntime ? draft.model : bot?.model
  const reasoningEffort = useGroupRuntime ? draft.reasoningEffort : bot?.reasoningEffort
  const routerSource = draft.router?.mode === 'override' ? draft.router : bot?.router
  return {
    currentRuntime: {
      ...(agentPreset ? { agentPreset } : {}),
      ...(runtimeProfileId ? { runtimeProfileId } : {}),
      ...(model ? { model } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
    ...(routerSource?.provider || routerSource?.model
      ? { preferredNativeModel: { provider: routerSource.provider, model: routerSource.model } }
      : {}),
  }
}

function ListenerSection({
  draft,
  bot,
  runtimes,
  models,
  rule,
  templates,
  members,
  loadingMembers,
  onChange,
}: {
  draft: GroupConfig
  bot: BotRecord | undefined
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  rule: GroupListenerRule
  templates: readonly ListenerTemplate[]
  members: readonly ChatMemberItem[]
  loadingMembers: boolean
  onChange: (next: GroupListenerRule) => void
}) {
  const patch = (p: Partial<GroupListenerRule>) => onChange({ ...rule, ...p })
  const activeTemplate =
    templates.find((t) => t.key === rule.templateKey) ??
    templates.find((t) => !rule.templateKey && t.name === rule.name && t.prompt === rule.prompt)
  const genCtx = resolveGroupGeneratorContext(draft, bot)

  const toggleMember = (member: ChatMemberItem, enabled: boolean) => {
    patch({
      memberOverrides: {
        ...(rule.memberOverrides ?? {}),
        [member.openId]: enabled,
      },
    })
  }

  const batchSetMembers = (predicate: (m: ChatMemberItem) => boolean) => {
    const nextOverrides: Record<string, boolean> = { ...(rule.memberOverrides ?? {}) }
    for (const m of members) {
      nextOverrides[m.openId] = predicate(m)
    }
    patch({ memberOverrides: nextOverrides })
  }

  return (
    <>
      <SettingRow title="启用主动监听" desc="无需 @，自动判断群消息是否需要回复">
        <Switch label="启用主动监听" checked={rule.enabled} onChange={(enabled) => patch({ enabled })} />
      </SettingRow>
      {rule.enabled && (
        <>
          <SettingRow
            title="场景模板"
            desc={activeTemplate ? '修改下方指令并保存时将同步更新所选模板' : '选择预设模板，或在下方通过智能生成快速创建自定义规则'}
          >
            <SelectMenu
              value={activeTemplate?.key ?? ''}
              options={[{ value: '', label: '自定义' }, ...templates.map((t) => ({ value: t.key, label: t.label }))]}
              onChange={(key) => {
                if (!key) {
                  const isBuiltInName = templates.some((t) => t.name === rule.name)
                  patch({
                    templateKey: '',
                    name: !rule.name || isBuiltInName ? '自定义监听' : rule.name,
                  })
                  return
                }
                const t = templates.find((x) => x.key === key)
                if (!t) return
                patch({
                  templateKey: t.key,
                  name: t.name,
                  scope: t.scope,
                  replyMode: t.replyMode,
                  sessionMode: t.sessionMode,
                  autoCloseAfterCompletion: t.autoCloseAfterCompletion,
                  msgTypes: [...t.msgTypes],
                  senderTypes: [...t.senderTypes],
                  prompt: t.prompt,
                  allowSilentEmptyReply: true,
                })
              }}
            />
          </SettingRow>
          {!activeTemplate && (
            <>
              <PromptGeneratorPanel
                kind="listener"
                botId={draft.botId}
                chatId={draft.chatId}
                runtimes={runtimes}
                models={models}
                currentRuntime={genCtx.currentRuntime}
                preferredNativeModel={genCtx.preferredNativeModel}
                context={{
                  ...(bot?.name ? { botName: bot.name } : {}),
                  ...(draft.chatName ? { chatName: draft.chatName } : {}),
                  currentName: rule.name,
                  currentPrompt: rule.prompt,
                }}
                onApplyListener={(generated) => {
                  const prevRule = structuredClone(rule)
                  patch({
                    templateKey: '',
                    name: generated.name || rule.name || '自定义监听',
                    prompt: generated.prompt,
                    allowSilentEmptyReply: true,
                    ...(generated.scope ? { scope: generated.scope } : {}),
                    ...(generated.mentionFilter ? { mentionFilter: generated.mentionFilter } : {}),
                    ...(generated.replyMode ? { replyMode: generated.replyMode } : {}),
                    ...(generated.sessionMode ? { sessionMode: generated.sessionMode } : {}),
                    ...(generated.autoCloseAfterCompletion !== undefined
                      ? { autoCloseAfterCompletion: generated.autoCloseAfterCompletion }
                      : {}),
                    ...(generated.msgTypes && generated.msgTypes.length > 0
                      ? { msgTypes: [...generated.msgTypes] }
                      : {}),
                    ...(generated.senderTypes && generated.senderTypes.length > 0
                      ? { senderTypes: [...generated.senderTypes] }
                      : {}),
                    ...(generated.includeKeywords !== undefined
                      ? { includeKeywords: [...generated.includeKeywords] }
                      : {}),
                    ...(generated.excludeKeywords !== undefined
                      ? { excludeKeywords: [...generated.excludeKeywords] }
                      : {}),
                  })
                  return () => onChange(prevRule)
                }}
              />
              <SettingRow title="场景名称">
                <TextField
                  value={rule.name}
                  onChange={(name) => patch({ templateKey: '', name })}
                  placeholder="例如 告警排查"
                />
              </SettingRow>
            </>
          )}
          <SettingRow
            title="判断指令"
            desc="无需回复时输出空文本即可保持静默"
            stack
          >
            <TextArea
              value={rule.prompt}
              onChange={(prompt) =>
                patch({
                  prompt,
                  ...(activeTemplate && !rule.templateKey ? { templateKey: activeTemplate.key } : {}),
                })
              }
              rows={8}
            />
          </SettingRow>

          <GroupTitle>监听对象</GroupTitle>
          <SettingRow title="群成员与应用" stack>
            {members.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="fb-row-desc">
                  已开启 {members.filter((m) => isMemberMonitored(rule, m)).length} / {members.length}
                </span>
                <span className="fb-inline-actions">
                  <button type="button" className="fb-link-btn" onClick={() => batchSetMembers(() => true)}>
                    全开
                  </button>
                  <button type="button" className="fb-link-btn" onClick={() => batchSetMembers((m) => m.memberType === 'user')}>
                    仅成员
                  </button>
                  <button type="button" className="fb-link-btn" onClick={() => batchSetMembers(() => false)}>
                    全关
                  </button>
                </span>
              </div>
            )}

            <div className="fb-member-box">
              {loadingMembers && <div className="fb-row-desc" style={{ padding: '12px 0' }}>正在加载本群成员列表…</div>}
              {!loadingMembers && members.length === 0 && (
                <div className="fb-row-desc" style={{ padding: '12px 0' }}>暂无可展示的其他群成员或应用</div>
              )}
              {!loadingMembers &&
                members.map((m) => {
                  const checked = isMemberMonitored(rule, m)
                  return (
                    <div key={m.openId} className="fb-member-item">
                      <div className="fb-member-left">
                        <Avatar src={m.avatarUrl} name={m.name} kind={m.memberType} size="sm" />
                        <span className="fb-member-name" title={m.openId}>
                          {m.name}
                        </span>
                        {m.memberType === 'bot' && <Tag tone="neutral">应用</Tag>}
                      </div>
                      <Switch
                        label={`监听 ${m.name}`}
                        checked={checked}
                        onChange={(on) => toggleMember(m, on)}
                      />
                    </div>
                  )
                })}
            </div>
          </SettingRow>

          <SettingRow title="新入群默认监听" stack>
            <ChipToggles values={rule.senderTypes} options={SENDER_TYPES} onChange={(senderTypes) => patch({ senderTypes })} />
          </SettingRow>

          <GroupTitle>消息过滤</GroupTitle>
          <SettingRow title="消息位置" desc="「仅群内新消息」会忽略已有话题下的楼中楼回复">
            <SelectMenu value={rule.scope} options={LISTENER_SCOPES} onChange={(scope) => patch({ scope })} />
          </SettingRow>
          <SettingRow title="@ 消息过滤" desc="仅对主动监听生效，不拦截直接 @ 或活跃话题续聊">
            <SelectMenu
              value={rule.mentionFilter ?? 'all'}
              options={LISTENER_MENTION_FILTERS}
              onChange={(mentionFilter) => patch({ mentionFilter })}
            />
          </SettingRow>
          <SettingRow title="消息类型" stack>
            <ChipToggles values={rule.msgTypes} options={MSG_TYPES} onChange={(msgTypes) => patch({ msgTypes })} />
          </SettingRow>
          <SettingRow title="包含关键词" desc="命中任一关键词才触发判断，留空不限" stack>
            <TagInput values={rule.includeKeywords} onChange={(includeKeywords) => patch({ includeKeywords })} placeholder="回车添加" />
          </SettingRow>
          <SettingRow title="排除关键词" desc="命中任一排除词直接跳过" stack>
            <TagInput values={rule.excludeKeywords} onChange={(excludeKeywords) => patch({ excludeKeywords })} placeholder="回车添加" />
          </SettingRow>

          <GroupTitle>回复策略</GroupTitle>
          <SettingRow title="回复方式">
            <SelectMenu value={rule.replyMode} options={REPLY_MODES} onChange={(replyMode) => patch({ replyMode })} />
          </SettingRow>
          <SettingRow title="会话策略">
            <SelectMenu value={rule.sessionMode} options={SESSION_MODES} onChange={(sessionMode) => patch({ sessionMode })} />
          </SettingRow>
          <SettingRow title="无需回复时静默" desc="返回空文本时不发消息并自动归档临时会话">
            <Switch label="无需回复时静默" checked={rule.allowSilentEmptyReply} onChange={(allowSilentEmptyReply) => patch({ allowSilentEmptyReply })} />
          </SettingRow>
          <SettingRow title="回复后结束会话" desc="关闭后话题内可免 @ 继续跟进">
            <Switch label="回复后结束会话" checked={rule.autoCloseAfterCompletion} onChange={(autoCloseAfterCompletion) => patch({ autoCloseAfterCompletion })} />
          </SettingRow>
          <SettingRow title="连续消息防抖" desc="合并窗口内同群连续新消息后再统一判断（0 表示关闭）">
            <NumberField
              value={rule.debounceSeconds ?? 5}
              min={0}
              onChange={(secs) =>
                patch({ debounceSeconds: Math.min(30, Math.max(0, Math.round(secs))) })
              }
              suffix="秒"
            />
          </SettingRow>
        </>
      )}
    </>
  )
}

function GroupConversationAndMessageSection({
  draft,
  bot,
  patch,
}: {
  draft: GroupConfig
  bot: BotRecord
  patch: (p: Partial<GroupConfig>) => void
}) {
  const idleMode: 'inherit' | 'custom' | 'off' =
    draft.idleCloseMinutes === undefined || draft.idleCloseMinutes === null
      ? 'inherit'
      : draft.idleCloseMinutes === 0
        ? 'off'
        : 'custom'
  const inheritedIdleLabel =
    bot.idleCloseMinutes > 0
      ? `跟随数字伙伴（${bot.idleCloseMinutes} 分钟）`
      : '跟随数字伙伴（不自动归档）'

  const effectiveSessionLink =
    (draft.dshSessionLinkInCard ?? 'inherit') === 'inherit'
      ? bot.dshSessionLinkInCard
      : draft.dshSessionLinkInCard === 'on'
  const effectiveCotEnabled =
    (draft.cotEnabled ?? 'inherit') === 'inherit'
      ? Boolean(bot.cotEnabled)
      : draft.cotEnabled === 'on'
  const effectiveTopicBoard =
    (draft.topicBoardEnabled ?? 'inherit') === 'inherit'
      ? Boolean(bot.topicBoardEnabled)
      : draft.topicBoardEnabled === 'on'
  const effectiveTopicChatTab =
    (draft.topicChatTabEnabled ?? 'inherit') === 'inherit'
      ? Boolean(bot.topicChatTabEnabled)
      : draft.topicChatTabEnabled === 'on'
  const [boardSync, setBoardSync] = useState<{ busy: boolean; note: string }>({
    busy: false,
    note: '',
  })
  const [tabSync, setTabSync] = useState<{ busy: boolean; note: string }>({
    busy: false,
    note: '',
  })
  useEffect(() => {
    setBoardSync({ busy: false, note: '' })
    setTabSync({ busy: false, note: '' })
  }, [draft.botId, draft.chatId])

  const handleSyncBoard = async () => {
    if (boardSync.busy) return
    setBoardSync({ busy: true, note: '正在同步群顶看板…' })
    try {
      const res = await bridgeApi.syncGroupTopicBoard(draft.botId, draft.chatId, { action: 'sync' })
      if (!res.ok) {
        setBoardSync({ busy: false, note: res.error || '同步失败' })
        return
      }
      const modeText =
        res.pinnedMode === 'top_notice'
          ? '已置顶'
          : res.pinnedMode === 'pin'
            ? '已降级 Pin'
            : '已发送卡片'
      const label = res.action === 'patched' ? '已原位刷新现有看板' : `已同步群顶看板（${modeText}）`
      setBoardSync({ busy: false, note: res.warning ? `${label}：${res.warning}` : label })
    } catch (err) {
      setBoardSync({ busy: false, note: err instanceof Error ? err.message : '同步失败' })
    }
  }

  const handleSyncTab = async () => {
    if (tabSync.busy) return
    setTabSync({ busy: true, note: '正在同步群顶栏标签页…' })
    try {
      const res = await bridgeApi.syncGroupTopicTab(draft.botId, draft.chatId, { action: 'sync' })
      if (!res.ok) {
        setTabSync({ busy: false, note: res.error || '同步失败' })
        return
      }
      const label =
        res.action === 'unchanged'
          ? '标签页已是最新状态'
          : res.action === 'updated'
            ? '已更新群顶栏「任务看板」标签页'
            : '已挂载群顶栏「任务看板」标签页'
      setTabSync({ busy: false, note: label })
    } catch (err) {
      setTabSync({ busy: false, note: err instanceof Error ? err.message : '同步失败' })
    }
  }
  const botSignature =
    bot.replyFooterEnabled && bot.replyFooterSignature ? bot.signature.trim() : ''
  const signatureMode = draft.signatureMode ?? 'inherit'

  return (
    <>
      <GroupTitle>触发与会话</GroupTitle>
      <SettingRow title="触发方式">
        <SelectMenu
          value={draft.mentionTriggerMode ?? 'inherit'}
          options={withInherit(TRIGGER_MODES, bot.mentionTriggerMode)}
          onChange={(mentionTriggerMode) => patch({ mentionTriggerMode })}
        />
      </SettingRow>
      <SettingRow title="会话策略">
        <SelectMenu
          value={draft.sessionMode}
          options={withInherit(SESSION_MODES, bot.groupSessionMode)}
          onChange={(sessionMode) => patch({ sessionMode })}
        />
      </SettingRow>
      <SettingRow
        title="运行中自动补充"
        desc="仅按话题复用模式生效，全群共享会话保持排队合批；随时可用 /steer 手动补充"
      >
        <SelectMenu
          value={draft.autoSteerRunningTurn ?? 'inherit'}
          options={withInherit(BINARY_SWITCH_MODES, bot.autoSteerRunningTurn ? 'on' : 'off')}
          onChange={(autoSteerRunningTurn) => patch({ autoSteerRunningTurn })}
        />
      </SettingRow>
      <SettingRow title="空闲自动归档">
        <SelectMenu
          value={idleMode}
          options={[
            { value: 'inherit', label: inheritedIdleLabel },
            { value: 'custom', label: '自定义时长' },
            { value: 'off', label: '不自动归档' },
          ]}
          onChange={(next) => {
            if (next === 'inherit') patch({ idleCloseMinutes: null })
            else if (next === 'off') patch({ idleCloseMinutes: 0 })
            else patch({ idleCloseMinutes: bot.idleCloseMinutes > 0 ? bot.idleCloseMinutes : 720 })
          }}
        />
      </SettingRow>
      {idleMode === 'custom' && (
        <NestedSettings>
          <SettingRow title="归档时长">
            <NumberField
              value={draft.idleCloseMinutes ?? 720}
              min={1}
              onChange={(mins) => patch({ idleCloseMinutes: Math.max(1, mins) })}
              suffix="分钟"
            />
          </SettingRow>
        </NestedSettings>
      )}

      <GroupTitle>回复与反馈</GroupTitle>
      <SettingRow title="回复方式">
        <SelectMenu
          value={draft.replyMode}
          options={withInherit(REPLY_MODES, bot.groupReplyMode)}
          onChange={(replyMode) => patch({ replyMode })}
        />
      </SettingRow>
      <SettingRow title="回复格式">
        <SelectMenu
          value={draft.replyFormat ?? 'inherit'}
          options={withInherit(REPLY_FORMATS, bot.useInteractiveCard ? 'card' : 'text')}
          onChange={(replyFormat) => patch({ replyFormat })}
        />
      </SettingRow>
      <SettingRow title="收到消息时的表情">
        <SelectMenu
          value={draft.receivedReactionEmoji || 'inherit'}
          options={reactionOptionsWithInherit(bot.receivedReactionEmoji)}
          onChange={(receivedReactionEmoji) => patch({ receivedReactionEmoji })}
        />
      </SettingRow>
      <SettingRow title="话题根消息状态表情">
        <SelectMenu
          value={draft.topicStatusReaction ?? 'inherit'}
          options={withInherit(
            BINARY_SWITCH_MODES,
            bot.topicStatusReaction !== false ? 'on' : 'off',
          )}
          onChange={(topicStatusReaction) => patch({ topicStatusReaction })}
        />
      </SettingRow>
      <SettingRow title="群顶动态任务看板">
        <SelectMenu
          value={draft.topicBoardEnabled ?? 'inherit'}
          options={withInherit(BINARY_SWITCH_MODES, bot.topicBoardEnabled ? 'on' : 'off')}
          onChange={(topicBoardEnabled) => patch({ topicBoardEnabled })}
        />
      </SettingRow>
      {effectiveTopicBoard && (
        <NestedSettings>
          <SettingRow
            title="立即同步群顶看板"
            desc={boardSync.note || '在群顶创建或刷新任务看板卡片（保存后自动随话题变化刷新）'}
          >
            <Button
              size="sm"
              variant="outline"
              disabled={boardSync.busy}
              onClick={() => void handleSyncBoard()}
            >
              {boardSync.busy ? '同步中…' : '同步看板'}
            </Button>
          </SettingRow>
        </NestedSettings>
      )}
      <SettingRow title="群顶栏任务标签页">
        <SelectMenu
          value={draft.topicChatTabEnabled ?? 'inherit'}
          options={withInherit(BINARY_SWITCH_MODES, bot.topicChatTabEnabled ? 'on' : 'off')}
          onChange={(topicChatTabEnabled) => patch({ topicChatTabEnabled })}
        />
      </SettingRow>
      {effectiveTopicChatTab && (
        <NestedSettings>
          <SettingRow
            title="同步群顶栏标签页"
            desc={tabSync.note || '将本群只读任务看板挂载到飞书群顶栏（需非本机公网/内网地址）'}
          >
            <Button
              size="sm"
              variant="outline"
              disabled={tabSync.busy}
              onClick={() => void handleSyncTab()}
            >
              {tabSync.busy ? '同步中…' : '同步标签页'}
            </Button>
          </SettingRow>
        </NestedSettings>
      )}
      <SettingRow title="展示思考过程">
        <SelectMenu
          value={draft.cotEnabled ?? 'inherit'}
          options={withInherit(BINARY_SWITCH_MODES, bot.cotEnabled ? 'on' : 'off')}
          onChange={(cotEnabled) => patch({ cotEnabled })}
        />
      </SettingRow>
      {effectiveCotEnabled && (
        <NestedSettings>
          <SettingRow title="附带工具输出">
            <SelectMenu
              value={draft.cotToolResultEnabled ?? 'inherit'}
              options={withInherit(
                BINARY_SWITCH_MODES,
                bot.cotToolResultEnabled !== false ? 'on' : 'off',
              )}
              onChange={(cotToolResultEnabled) => patch({ cotToolResultEnabled })}
            />
          </SettingRow>
        </NestedSettings>
      )}
      <SettingRow title="发送中间过程消息">
        <SelectMenu
          value={draft.intermediateMessages ?? 'inherit'}
          options={withInherit(
            INTERMEDIATE_MESSAGE_MODES,
            bot.sendIntermediateMessages ? 'on' : 'off',
          )}
          onChange={(intermediateMessages) => patch({ intermediateMessages })}
        />
      </SettingRow>

      <GroupTitle>回复底栏</GroupTitle>
      <SettingRow title="附带会话链接">
        <SelectMenu
          value={draft.dshSessionLinkInCard ?? 'inherit'}
          options={withInherit(BINARY_SWITCH_MODES, bot.dshSessionLinkInCard ? 'on' : 'off')}
          onChange={(dshSessionLinkInCard) => patch({ dshSessionLinkInCard })}
        />
      </SettingRow>
      {effectiveSessionLink && (
        <NestedSettings>
          <SettingRow title="允许群成员只读查看">
            <SelectMenu
              value={draft.sessionLinkGuestReadOnly ?? 'inherit'}
              options={withInherit(
                BINARY_SWITCH_MODES,
                bot.sessionLinkGuestReadOnly ? 'on' : 'off',
              )}
              onChange={(sessionLinkGuestReadOnly) => patch({ sessionLinkGuestReadOnly })}
            />
          </SettingRow>
        </NestedSettings>
      )}
      <SettingRow title="页脚显示话题标题">
        <SelectMenu
          value={draft.replyFooterTopicTitle ?? 'inherit'}
          options={withInherit(
            BINARY_SWITCH_MODES,
            bot.replyFooterTopicTitle !== false ? 'on' : 'off',
          )}
          onChange={(replyFooterTopicTitle) => patch({ replyFooterTopicTitle })}
        />
      </SettingRow>
      <SettingRow title="显示模型信息">
        <SelectMenu
          value={draft.replyFooterModel ?? 'inherit'}
          options={withInherit(
            BINARY_SWITCH_MODES,
            bot.replyFooterEnabled && bot.replyFooterModel ? 'on' : 'off',
          )}
          onChange={(replyFooterModel) => patch({ replyFooterModel })}
        />
      </SettingRow>
      <SettingRow
        title="底部签名"
        desc={signatureMode === 'inherit' && botSignature ? `当前继承：「${botSignature}」` : undefined}
      >
        <SelectMenu
          value={signatureMode}
          options={[
            {
              value: 'inherit',
              label: botSignature ? '跟随数字伙伴（已设签名）' : '跟随数字伙伴（不展示）',
            },
            { value: 'custom', label: '自定义签名' },
            { value: 'off', label: '不展示' },
          ]}
          onChange={(nextMode) =>
            patch({
              signatureMode: nextMode,
              ...(nextMode === 'custom' && !(draft.signature ?? '').trim() && botSignature
                ? { signature: botSignature }
                : {}),
            })
          }
        />
      </SettingRow>
      {signatureMode === 'custom' && (
        <NestedSettings>
          <SettingRow title="签名内容">
            <TextField
              value={draft.signature ?? ''}
              onChange={(signature) => patch({ signature })}
              placeholder={bot.signature.trim() || '例如 AI 回复仅供参考'}
            />
          </SettingRow>
        </NestedSettings>
      )}
    </>
  )
}

function GroupRoleSection({
  draft,
  bot,
  runtimes,
  models,
  managedTeam,
  managedBinding,
  managedMember,
  rolePreview,
  onOpenTeamGroup,
  patch,
}: {
  draft: GroupConfig
  bot: BotRecord | undefined
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  managedTeam?: CollabTeamConfig
  managedBinding?: CollabTeamGroupBinding
  managedMember?: CollabTeamMember
  rolePreview?: CollabTeamPreviewResult | null
  onOpenTeamGroup?: () => void
  patch: (p: Partial<GroupConfig>) => void
}) {
  const genCtx = resolveGroupGeneratorContext(draft, bot)
  const isTeamManaged = Boolean(managedTeam && managedBinding && managedMember)
  const managedRoleName =
    managedBinding?.memberOverrides[managedMember?.memberId ?? '']?.roleName?.trim() ||
    managedMember?.roleName?.trim() ||
    '小队成员'
  const roleModeOptions = isTeamManaged
    ? ([
        { value: 'inherit', label: '跟随小队设定' },
        { value: 'append', label: '追加特例' },
        { value: 'override', label: '强制覆盖' },
      ] as const)
    : ROLE_MODES
  const botRoleActive = Boolean(
    bot?.role.enabled && (bot.role.name.trim() || bot.role.systemPrompt.trim()),
  )
  const botPresetLabel = bot?.role.presetKey
    ? ROLE_PRESETS.find((p) => p.key === bot.role.presetKey)?.label
    : undefined
  const botRolePrompt = bot
    ? bot.role.systemPrompt.trim() ||
      (bot.role.name.trim() ? `你的角色是：${bot.role.name.trim()}` : '')
    : ''
  const presetOptions = [
    { value: '', label: '自定义' },
    ...ROLE_PRESETS.map((p) => ({ value: p.key, label: p.label })),
  ]

  return (
    <>
      {isTeamManaged && managedTeam && (
        <div className="fb-managed-notice">
          <div className="fb-managed-notice-text">
            本群由 <strong>{managedTeam.name}</strong> 统一编排，当前角色为{' '}
            <strong>{managedRoleName}</strong>。常规调整建议直接前往小队群设定，保持全队口径一致。
          </div>
          {onOpenTeamGroup && (
            <Button size="sm" variant="outline" onClick={onOpenTeamGroup}>
              编辑小队群设定
            </Button>
          )}
        </div>
      )}
      <SettingRow
        title={isTeamManaged ? '单伙伴特例角色策略' : '角色来源'}
        desc={
          isTeamManaged
            ? draft.role.mode === 'append'
              ? '在小队与本群设定之后再追加仅属于该伙伴的特例指令'
              : draft.role.mode === 'override'
                ? '强制覆盖：忽略小队与伙伴基础人设，仅使用下方设定'
                : '默认跟随小队与伙伴继承链；仅需对本伙伴单人做特例覆盖时再切换'
            : draft.role.mode === 'append'
              ? '在数字伙伴角色之后追加本群设定'
              : draft.role.mode === 'override'
                ? '忽略数字伙伴角色，仅使用本群设定'
                : undefined
        }
      >
        <SegmentedControl
          id={`fb-role-mode-${draft.key}`}
          label="角色来源"
          value={draft.role.mode}
          options={roleModeOptions}
          onChange={(mode) => patch({ role: { ...draft.role, mode } })}
        />
      </SettingRow>

      {isTeamManaged && draft.role.mode === 'inherit' && (
        <>
          <GroupTitle>当前实际注入的 &lt;role&gt; 分层预览</GroupTitle>
          <div className="fb-preview-panel">
            {rolePreview && rolePreview.inspection.layers.length > 0 ? (
              <div className="fb-prompt-layers">
                {rolePreview.inspection.layers.map((layer, idx) => (
                  <div key={idx} className="fb-prompt-layer" data-src={layer.src}>
                    <div className="fb-prompt-layer-head">
                      <span>{layer.label}</span>
                      <span>{formatRoleLayerSourceTag(layer.src)}</span>
                    </div>
                    <div className="fb-prompt-layer-body">{layer.text}</div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="fb-row-desc">
                {rolePreview ? '当前成员暂无额外 <role> 段落。' : '正在加载当前小队分层预览…'}
              </div>
            )}
          </div>
        </>
      )}

      {!isTeamManaged &&
        draft.role.mode === 'inherit' &&
        (botRoleActive && bot ? (
          <>
            <SettingRow title="模板">
              <SelectMenu
                value={bot.role.presetKey ?? ''}
                options={presetOptions}
                disabled
                onChange={() => {}}
              />
            </SettingRow>
            <SettingRow title="角色名称">
              <TextField value={bot.role.name || '（未命名）'} disabled onChange={() => {}} />
            </SettingRow>
            <SettingRow title="角色提示词" stack>
              <TextArea value={botRolePrompt} rows={8} readOnly onChange={() => {}} />
            </SettingRow>
          </>
        ) : (
          <div className="fb-banner" style={{ marginTop: 12 }}>
            <span className="fb-row-desc">
              {`数字伙伴「${bot?.name ?? draft.botId}」未启用角色设定；如需单独配置可切换为「追加」或「覆盖」。`}
            </span>
          </div>
        ))}

      {draft.role.mode !== 'inherit' && (
        <>
          {draft.role.mode === 'append' &&
            (botRoleActive && bot ? (
              <SettingRow
                title="基础角色预览"
                desc={`来自「${bot.name}」${bot.role.name.trim() ? ` · ${bot.role.name.trim()}` : ''}${botPresetLabel ? `（${botPresetLabel}）` : ''}`}
                stack
              >
                <TextArea value={botRolePrompt} rows={5} readOnly onChange={() => {}} />
              </SettingRow>
            ) : (
              <div className="fb-banner" style={{ marginTop: 12, marginBottom: 4 }}>
                <span className="fb-row-desc">
                  {`数字伙伴「${bot?.name ?? draft.botId}」未启用基础角色，将仅注入下方本群设定。`}
                </span>
              </div>
            ))}
          <SettingRow title="模板">
            <SelectMenu
              value={draft.role.presetKey ?? ''}
              options={presetOptions}
              onChange={(key) => {
                const preset = ROLE_PRESETS.find((p) => p.key === key)
                patch({
                  role: preset
                    ? {
                        ...draft.role,
                        presetKey: preset.key,
                        name: preset.roleName,
                        systemPrompt: preset.systemPrompt,
                      }
                    : { ...draft.role, presetKey: undefined },
                })
              }}
            />
          </SettingRow>
          {!draft.role.presetKey && (
            <PromptGeneratorPanel
              kind="role"
              roleMode={draft.role.mode === 'append' ? 'append' : 'override'}
              botId={draft.botId}
              chatId={draft.chatId}
              runtimes={runtimes}
              models={models}
              currentRuntime={genCtx.currentRuntime}
              preferredNativeModel={genCtx.preferredNativeModel}
              context={{
                ...(bot?.name ? { botName: bot.name } : {}),
                ...(bot?.description ? { botDescription: bot.description } : {}),
                ...(draft.chatName ? { chatName: draft.chatName } : {}),
                ...(draft.role.mode === 'append' && botRoleActive && bot
                  ? { baseRoleName: bot.role.name, baseRolePrompt: botRolePrompt }
                  : {}),
                currentName: draft.role.name,
                currentPrompt: draft.role.systemPrompt,
              }}
              onApplyRole={(generated) => {
                const prevRole = { ...draft.role }
                patch({
                  role: {
                    ...draft.role,
                    presetKey: undefined,
                    ...(generated.name || draft.role.mode === 'override'
                      ? { name: generated.name || draft.role.name }
                      : {}),
                    systemPrompt: generated.systemPrompt,
                  },
                })
                return () => patch({ role: prevRole })
              }}
            />
          )}
          <SettingRow title="角色名称">
            <TextField
              value={draft.role.name}
              onChange={(name) => patch({ role: { ...draft.role, name } })}
              placeholder={
                draft.role.mode === 'append' && botRoleActive && bot?.role.name.trim()
                  ? `留空沿用「${bot.role.name.trim()}」`
                  : '例如 研发协作搭档'
              }
            />
          </SettingRow>
          <SettingRow
            title={draft.role.mode === 'append' ? '追加设定' : '角色提示词'}
            stack
          >
            <TextArea
              value={draft.role.systemPrompt}
              onChange={(systemPrompt) => patch({ role: { ...draft.role, systemPrompt } })}
              rows={8}
              placeholder="补充本群项目范围、回答风格与协作边界"
            />
          </SettingRow>
        </>
      )}
    </>
  )
}
