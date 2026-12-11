import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  IconNewChatOutlineRegular,
  IconPersonalizationOutlineRegular,
  IconPlusOutlineRegular,
  IconSettingsOutlineRegular,
  SegmentedControl,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  CollabTeamMember,
  CollabTeamRoleInheritanceMode,
  GroupView,
  ModelGroup,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  UpsertCollabTeamPayload,
} from '../types.js'
import { collectGroupChatOptions } from '../views/GroupsView.js'
import { extractShortRoleName } from '../views/groups-grouping-model.js'
import { AgentRuntimeFields } from './AgentRuntimeFields.js'
import {
  buildDefaultRuntimeOverride,
  createClientMemberId,
  formatMemberRuntimeOverride,
  getTeamsForBot,
  hasRuntimeOverrideValue,
  TEAM_MAX_HOPS_OPTIONS,
} from './collab-team-helpers.js'
import { ConfigDialog, type ConfigDialogSubview, type ConfigSection } from './ConfigDialog.js'
import { DirectoryField, DirectoryPickerPanel } from './DirectoryPickerModal.js'
import {
  Avatar,
  GroupTitle,
  NumberField,
  SelectMenu,
  SettingRow,
  TextArea,
  TextField,
} from './fields.js'
import { formatRuntimeSummary, leafDirectoryLabel } from './options.js'
import { RuntimeProfilePanel } from './RuntimeProfileDialog.js'
import { TeamGroupBindingSubview } from './TeamGroupBindingSubview.js'

export type TeamConfigSection = 'basic' | 'members' | 'groups'

export interface TeamConfigDialogTarget {
  readonly team: CollabTeamConfig | 'new'
  readonly initialSection?: TeamConfigSection
  readonly initialChatId?: string
  readonly cloneFrom?: CollabTeamConfig
}

const SECTIONS: readonly ConfigSection<TeamConfigSection>[] = [
  { key: 'basic', label: '基本信息与规范', icon: <IconSettingsOutlineRegular size={16} /> },
  { key: 'members', label: '成员与角色编排', icon: <IconPersonalizationOutlineRegular size={16} /> },
  { key: 'groups', label: '已绑定群', icon: <IconNewChatOutlineRegular size={16} /> },
]

const ROLE_INHERITANCE_OPTIONS: ReadonlyArray<{
  readonly value: CollabTeamRoleInheritanceMode
  readonly label: string
}> = [
  { value: 'append', label: '追加到伙伴基础人设（推荐）' },
  { value: 'override', label: '完全覆盖伙伴基础人设' },
]

const RUNTIME_OVERRIDE_MODES = [
  { value: 'inherit', label: '跟随数字伙伴' },
  { value: 'override', label: '角色指定' },
] as const

function buildNewTeamDraft(
  bots: readonly BotRecord[],
  cloneFrom?: CollabTeamConfig,
): CollabTeamConfig {
  if (cloneFrom) {
    const remapped = cloneFrom.members.map((m) => ({
      ...structuredClone(m),
      memberId: createClientMemberId(),
    }))
    const origCoordIdx = cloneFrom.members.findIndex(
      (m) => m.memberId === cloneFrom.coordinatorMemberId,
    )
    return {
      ...structuredClone(cloneFrom),
      id: '',
      name: `${cloneFrom.name}（副本）`,
      members: remapped,
      coordinatorMemberId:
        (origCoordIdx >= 0 ? remapped[origCoordIdx]?.memberId : remapped[0]?.memberId) ?? '',
      createdAtMs: 0,
      updatedAtMs: 0,
    }
  }
  const initialBots = bots.slice(0, 2)
  const members: CollabTeamMember[] = initialBots.map((b, idx) => ({
    memberId: createClientMemberId(),
    botId: b.id,
    roleName: idx === 0 ? 'Leader · 主控' : 'Builder · 执行',
    roleSummary: idx === 0 ? '负责任务拆解、调度与最终收口' : '负责方案落地与交付验证',
    roleInheritanceMode: 'append',
    rolePrompt: '',
    runtimeOverride: null,
    allowHandoff: true,
    allowAsk: true,
  }))
  return {
    id: '',
    name: '',
    description: '',
    defaultWorkingDir: '',
    defaultWorkspaceName: '',
    sharedPrompt: '',
    coordinatorMemberId: members[0]?.memberId ?? '',
    maxHops: 4,
    multiMentionWaitSec: 8,
    members,
    createdAtMs: 0,
    updatedAtMs: 0,
  }
}

function toTeamPayload(team: CollabTeamConfig): UpsertCollabTeamPayload {
  return {
    name: team.name.trim(),
    description: team.description.trim(),
    defaultWorkingDir: team.defaultWorkingDir.trim(),
    defaultWorkspaceName: team.defaultWorkspaceName.trim(),
    sharedPrompt: team.sharedPrompt,
    coordinatorMemberId: team.coordinatorMemberId,
    maxHops: team.maxHops,
    multiMentionWaitSec: team.multiMentionWaitSec,
    members: team.members.map((m) => ({
      memberId: m.memberId,
      botId: m.botId,
      roleName: m.roleName.trim(),
      roleSummary: m.roleSummary.trim(),
      roleInheritanceMode: m.roleInheritanceMode,
      rolePrompt: m.rolePrompt,
      runtimeOverride: hasRuntimeOverrideValue(m.runtimeOverride) ? m.runtimeOverride : null,
      allowHandoff: m.allowHandoff,
      allowAsk: m.allowAsk,
    })),
  }
}

function TeamMemberEditorSubview({
  member,
  isCoordinator,
  team,
  bots,
  runtimes,
  runtimeConcurrency,
  models,
  profileRevision,
  onProfilesChanged,
  onManageProfiles,
  onBack,
  onClose,
  onChange,
  onToggleCoordinator,
  onRemove,
  canRemove,
}: {
  member: CollabTeamMember
  isCoordinator: boolean
  team: CollabTeamConfig
  bots: readonly BotRecord[]
  runtimes: readonly RuntimeOption[]
  runtimeConcurrency?: RuntimeConcurrencyConfig
  models: readonly ModelGroup[]
  profileRevision: number
  onProfilesChanged?: () => Promise<void>
  onManageProfiles: (rt: RuntimeOption, initialProfileId?: string) => void
  onBack: () => void
  onClose: () => void
  onChange: (next: CollabTeamMember) => void
  onToggleCoordinator: (checked: boolean) => void
  onRemove: () => void
  canRemove: boolean
}) {
  const bot = bots.find((b) => b.id === member.botId)
  const usedByOthers = new Set(
    team.members.filter((m) => m.memberId !== member.memberId).map((m) => m.botId),
  )
  const botOptions = bots
    .filter((b) => b.id === member.botId || !usedByOthers.has(b.id))
    .map((b) => ({
      value: b.id,
      label: b.name,
      desc: formatRuntimeSummary(b.agentPreset, b.model, b.reasoningEffort, runtimes, models, b.runtimeProfileId),
    }))
  const runtimeEnabled = hasRuntimeOverrideValue(member.runtimeOverride)
  const inheritedRuntimeSummary = bot
    ? formatRuntimeSummary(
        bot.agentPreset,
        bot.model,
        bot.reasoningEffort,
        runtimes,
        models,
        bot.runtimeProfileId,
      )
    : '跟随数字伙伴默认'

  const patch = (p: Partial<CollabTeamMember>) => onChange({ ...member, ...p })

  return (
    <div className="fb-dialog-subview-single">
      <div className="fb-subview-header">
        <div className="fb-dialog-header-main">
          <button type="button" className="fb-dialog-back" onClick={onBack}>
            <IconChevronLeftOutlineRegular size={14} />
            <span>成员与角色编排</span>
          </button>
          <span className="fb-dialog-header-sep">/</span>
          <span className="fb-dialog-title">编辑角色 · {bot?.name || member.botId}</span>
        </div>
        <button type="button" className="fb-icon-btn" aria-label="关闭" onClick={onClose}>
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>

      <div className="fb-subview-body">
        <GroupTitle>身份绑定</GroupTitle>
        <SettingRow
          title="关联数字伙伴"
          desc="仅在此小队复用该伙伴，绝不修改其飞书名称与全局基础人设"
        >
          <SelectMenu
            value={member.botId}
            options={botOptions}
            onChange={(botId) => patch({ botId })}
          />
        </SettingRow>
        <SettingRow
          title="小队内角色名称"
          desc='写入 <role name="..."> 及协作空间标签，不影响飞书应用名'
        >
          <TextField
            value={member.roleName}
            onChange={(roleName) => patch({ roleName })}
            placeholder="例如 Leader · 主控 / Builder · 执行"
          />
        </SettingRow>
        <SettingRow
          title="设为小队默认主控"
          desc="人类同时 @ 多位伙伴时优先由此成员统筹分工（可在各群单独覆盖）"
        >
          <Switch
            label="设为小队默认主控"
            checked={isCoordinator}
            onChange={onToggleCoordinator}
          />
        </SettingRow>

        <GroupTitle>角色提示词与继承策略</GroupTitle>
        <SettingRow
          title="与伙伴基础人设关系"
          desc={
            member.roleInheritanceMode === 'append'
              ? `保留「${bot?.name || '该伙伴'}」全局基础人设，并在其后追加下方小队职责`
              : `忽略「${bot?.name || '该伙伴'}」全局基础人设，仅使用本小队角色设定`
          }
        >
          <SelectMenu<CollabTeamRoleInheritanceMode>
            value={member.roleInheritanceMode}
            options={ROLE_INHERITANCE_OPTIONS}
            onChange={(roleInheritanceMode) => patch({ roleInheritanceMode })}
          />
        </SettingRow>
        <SettingRow
          title="协作分工简述"
          desc="注入队友的 <collab_peers> 名录，帮助其他成员判断何时向其交棒"
          stack
        >
          <TextArea
            value={member.roleSummary}
            onChange={(roleSummary) => patch({ roleSummary })}
            rows={2}
            placeholder="例如：负责架构评审、编码实现与单测闭环"
          />
        </SettingRow>
        <SettingRow title="小队角色提示词" stack>
          <TextArea
            value={member.rolePrompt}
            onChange={(rolePrompt) => patch({ rolePrompt })}
            rows={5}
            placeholder="填写该伙伴在本小队内的专属职责、交付标准与交棒纪律"
          />
        </SettingRow>

        <GroupTitle>运行时覆盖（可选）</GroupTitle>
        <SettingRow
          title="此角色专用运行时"
          desc={
            runtimeEnabled
              ? '已为该角色指定主运行时，将自动抑制伙伴的分级路由避免静默切模型'
              : `当前继承：${inheritedRuntimeSummary}`
          }
        >
          <SegmentedControl
            id={`fb-team-member-rt-${member.memberId}`}
            label="角色运行时来源"
            value={runtimeEnabled ? 'override' : 'inherit'}
            options={RUNTIME_OVERRIDE_MODES}
            onChange={(nextMode) =>
              patch({
                runtimeOverride:
                  nextMode === 'override'
                    ? buildDefaultRuntimeOverride(bot, runtimes, models)
                    : null,
              })
            }
          />
        </SettingRow>
        {runtimeEnabled && member.runtimeOverride && (
          <AgentRuntimeFields
            runtimeTitle="角色运行时"
            value={{
              agentPreset:
                member.runtimeOverride.agentPreset ||
                bot?.agentPreset ||
                runtimes[0]?.id ||
                'standard',
              runtimeProfileId: member.runtimeOverride.runtimeProfileId ?? '',
              model: member.runtimeOverride.model ?? '',
              reasoningEffort: member.runtimeOverride.reasoningEffort ?? '',
            }}
            runtimes={runtimes}
            models={models}
            concurrency={runtimeConcurrency}
            profileRevision={profileRevision}
            onProfilesChanged={onProfilesChanged}
            onManageProfiles={onManageProfiles}
            onChange={(next) =>
              patch({
                runtimeOverride: {
                  agentPreset: next.agentPreset,
                  runtimeProfileId: next.runtimeProfileId ?? '',
                  model: next.model,
                  reasoningEffort: next.reasoningEffort,
                },
              })
            }
          />
        )}

        <GroupTitle>协作权限</GroupTitle>
        <SettingRow title="允许接收异步交棒 (handoff)" desc="允许队友通过 peer handoff 交棒给该成员">
          <Switch
            label="允许接收异步交棒"
            checked={member.allowHandoff}
            onChange={(allowHandoff) => patch({ allowHandoff })}
          />
        </SettingRow>
        <SettingRow title="允许接收同步快问 (ask)" desc="允许同机队友通过 peer ask 向其快问查核">
          <Switch
            label="允许接收同步快问"
            checked={member.allowAsk}
            onChange={(allowAsk) => patch({ allowAsk })}
          />
        </SettingRow>
      </div>

      <div className="fb-subview-footer">
        {canRemove && (
          <Button
            variant="ghost"
            size="sm"
            style={{ marginRight: 'auto' }}
            onClick={onRemove}
          >
            移出小队
          </Button>
        )}
        <Button variant="primary" onClick={onBack}>
          完成
        </Button>
      </div>
    </div>
  )
}

export function TeamConfigDialog({
  target,
  allTeams,
  allBindings,
  bots,
  groups,
  runtimes,
  runtimeConcurrency,
  models,
  onClose,
  onSaved,
  onBindingsChanged,
  onProfilesChanged,
}: {
  target: TeamConfigDialogTarget | null
  allTeams: readonly CollabTeamConfig[]
  allBindings: readonly CollabTeamGroupBinding[]
  bots: readonly BotRecord[]
  groups: readonly GroupView[]
  runtimes: readonly RuntimeOption[]
  runtimeConcurrency?: RuntimeConcurrencyConfig
  models: readonly ModelGroup[]
  onClose: () => void
  onSaved: (
    team: CollabTeamConfig,
    isNew: boolean,
    options?: { readonly keepOpen?: boolean },
  ) => Promise<void> | void
  onBindingsChanged: (message?: string) => Promise<void> | void
  onProfilesChanged?: () => Promise<void>
}) {
  const [section, setSection] = useState<TeamConfigSection>('basic')
  const [draft, setDraft] = useState<CollabTeamConfig | null>(null)
  const [drillMemberId, setDrillMemberId] = useState<string | null>(null)
  const [drillChatId, setDrillChatId] = useState<string | null>(null)
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [profileView, setProfileView] = useState<{ runtimeId: string; initialProfileId?: string } | null>(null)
  const [profileRevision, setProfileRevision] = useState(0)
  const [pendingConflictChat, setPendingConflictChat] = useState<{
    chatId: string
    chatName: string
    currentTeamName: string
  } | null>(null)
  const [bindingBusy, setBindingBusy] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const groupSubviewBackRef = useRef<(() => boolean) | null>(null)
  const promotedTeamIdRef = useRef<string | null>(null)

  useEffect(() => {
    if (!target) {
      setDraft(null)
      promotedTeamIdRef.current = null
      return
    }
    if (
      target.team !== 'new' &&
      promotedTeamIdRef.current &&
      target.team.id === promotedTeamIdRef.current
    ) {
      promotedTeamIdRef.current = null
      setDraft(structuredClone(target.team))
      return
    }
    const nextDraft =
      target.team === 'new'
        ? buildNewTeamDraft(bots, target.cloneFrom)
        : structuredClone(target.team)
    setDraft(nextDraft)
    setSection(target.initialSection ?? (target.initialChatId ? 'groups' : 'basic'))
    setDrillMemberId(null)
    setDrillChatId(target.initialChatId ?? null)
    setDirPickerOpen(false)
    setProfileView(null)
    setPendingConflictChat(null)
    setError('')
  }, [target])

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots])
  const teamsById = useMemo(() => new Map(allTeams.map((t) => [t.id, t])), [allTeams])
  const bindingsByChatId = useMemo(
    () => new Map(allBindings.map((b) => [b.chatId, b])),
    [allBindings],
  )
  const allChatOptions = useMemo(() => collectGroupChatOptions(groups), [groups])
  const chatNameById = useMemo(
    () => new Map(allChatOptions.map((c) => [c.chatId, c.chatName])),
    [allChatOptions],
  )

  if (!target || !draft) return null

  const isNew = !draft.id
  const teamBindings = draft.id ? allBindings.filter((b) => b.teamId === draft.id) : []
  const patch = (p: Partial<CollabTeamConfig>) =>
    setDraft((prev) => (prev ? { ...prev, ...p } : prev))

  const availableBotsToAdd = bots.filter(
    (b) => !draft.members.some((m) => m.botId === b.id),
  )

  const addMember = (botId: string) => {
    if (!botId) return
    const newMember: CollabTeamMember = {
      memberId: createClientMemberId(),
      botId,
      roleName: '协作伙伴',
      roleSummary: '',
      roleInheritanceMode: 'append',
      rolePrompt: '',
      runtimeOverride: null,
      allowHandoff: true,
      allowAsk: true,
    }
    patch({
      members: [...draft.members, newMember],
      coordinatorMemberId: draft.coordinatorMemberId || newMember.memberId,
    })
    setDrillMemberId(newMember.memberId)
  }

  const updateMember = (next: CollabTeamMember) => {
    patch({
      members: draft.members.map((m) => (m.memberId === next.memberId ? next : m)),
    })
  }

  const removeMember = (memberId: string) => {
    const remaining = draft.members.filter((m) => m.memberId !== memberId)
    patch({
      members: remaining,
      coordinatorMemberId:
        draft.coordinatorMemberId === memberId ? remaining[0]?.memberId ?? '' : draft.coordinatorMemberId,
    })
    if (drillMemberId === memberId) setDrillMemberId(null)
  }

  const handleSaveTeam = async (options: { readonly keepOpen?: boolean } = {}) => {
    if (!draft.name.trim()) {
      setSection('basic')
      setError('请填写协作小队名称')
      return
    }
    if (draft.members.length < 2) {
      setSection('members')
      setError('协作小队至少需要 2 位不同的数字伙伴')
      return
    }
    setSaving(true)
    setError('')
    try {
      const payload = toTeamPayload(draft)
      const saved = isNew
        ? await bridgeApi.createCollabTeamEntity(payload)
        : await bridgeApi.updateCollabTeam(draft.id, payload)
      if (options.keepOpen) {
        promotedTeamIdRef.current = saved.id
        setDraft(structuredClone(saved))
        await onSaved(saved, isNew, { keepOpen: true })
      } else {
        await onSaved(saved, isNew)
        onClose()
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (msg.includes('工作目录')) setSection('basic')
      setError(msg)
    } finally {
      setSaving(false)
    }
  }

  const handleBindChat = async (chatId: string, forceReplace = false) => {
    if (!chatId || !draft.id) return
    const existingBinding = bindingsByChatId.get(chatId)
    if (existingBinding && existingBinding.teamId !== draft.id && !forceReplace) {
      setPendingConflictChat({
        chatId,
        chatName: chatNameById.get(chatId) || chatId,
        currentTeamName: teamsById.get(existingBinding.teamId)?.name || existingBinding.teamId,
      })
      return
    }
    setBindingBusy(true)
    setError('')
    try {
      await bridgeApi.upsertCollabTeamBinding(draft.id, chatId, {
        enabled: true,
        ...(forceReplace ? { forceReplace: true } : {}),
      })
      setPendingConflictChat(null)
      await onBindingsChanged(`已将「${draft.name}」绑定到「${chatNameById.get(chatId) || chatId}」`)
      setDrillChatId(chatId)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBindingBusy(false)
    }
  }

  const handleUnbindChat = async (chatId: string) => {
    if (!draft.id) return
    setBindingBusy(true)
    setError('')
    try {
      await bridgeApi.deleteCollabTeamBinding(draft.id, chatId)
      await onBindingsChanged(`已解除「${chatNameById.get(chatId) || chatId}」的小队绑定（保留原单群配置）`)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBindingBusy(false)
    }
  }

  const drillMember = drillMemberId
    ? draft.members.find((m) => m.memberId === drillMemberId)
    : undefined
  const profileViewRuntime = profileView
    ? runtimes.find((r) => r.id === profileView.runtimeId)
    : undefined

  let subview: ConfigDialogSubview | null = null
  if (profileViewRuntime && drillMember) {
    subview = {
      title: `${profileViewRuntime.name} 启动配置`,
      onBack: () => setProfileView(null),
      content: (
        <RuntimeProfilePanel
          runtime={profileViewRuntime}
          initialProfileId={profileView?.initialProfileId}
          concurrency={runtimeConcurrency}
          backLabel="编辑成员角色"
          onBack={() => setProfileView(null)}
          onClose={onClose}
          onChanged={async (nextProfileId) => {
            setProfileRevision((v) => v + 1)
            await onProfilesChanged?.()
            if (nextProfileId !== undefined) {
              const curRt = drillMember.runtimeOverride
              const changed = nextProfileId !== (curRt?.runtimeProfileId ?? '')
              updateMember({
                ...drillMember,
                runtimeOverride: {
                  agentPreset: curRt?.agentPreset || profileViewRuntime.id,
                  runtimeProfileId: nextProfileId,
                  model: changed ? '' : curRt?.model ?? '',
                  reasoningEffort: changed ? '' : curRt?.reasoningEffort ?? '',
                },
              })
            }
          }}
        />
      ),
    }
  } else if (dirPickerOpen) {
    subview = {
      title: '选择小队默认工作目录',
      onBack: () => setDirPickerOpen(false),
      content: (
        <div className="fb-dialog-subview-single">
          <DirectoryPickerPanel
            initialPath={draft.defaultWorkingDir.trim() || '~'}
            backLabel="基本信息与规范"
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
  } else if (drillMember) {
    subview = {
      title: `编辑角色 · ${botsById.get(drillMember.botId)?.name || drillMember.botId}`,
      onBack: () => setDrillMemberId(null),
      content: (
        <TeamMemberEditorSubview
          member={drillMember}
          isCoordinator={draft.coordinatorMemberId === drillMember.memberId}
          team={draft}
          bots={bots}
          runtimes={runtimes}
          runtimeConcurrency={runtimeConcurrency}
          models={models}
          profileRevision={profileRevision}
          onProfilesChanged={onProfilesChanged}
          onManageProfiles={(rt, pid) =>
            setProfileView({ runtimeId: rt.id, ...(pid ? { initialProfileId: pid } : {}) })
          }
          onBack={() => setDrillMemberId(null)}
          onClose={onClose}
          onChange={updateMember}
          onToggleCoordinator={(checked) =>
            patch({
              coordinatorMemberId: checked
                ? drillMember.memberId
                : draft.coordinatorMemberId === drillMember.memberId
                  ? ''
                  : draft.coordinatorMemberId,
            })
          }
          onRemove={() => removeMember(drillMember.memberId)}
          canRemove={draft.members.length > 2}
        />
      ),
    }
  } else if (drillChatId && draft.id) {
    const currentBinding = allBindings.find(
      (b) => b.teamId === draft.id && b.chatId === drillChatId,
    )
    const chatLabel = chatNameById.get(drillChatId) || drillChatId
    subview = {
      title: `${chatLabel} · ${draft.name}`,
      onBack: () => {
        if (groupSubviewBackRef.current?.()) return
        setDrillChatId(null)
      },
      content: (
        <TeamGroupBindingSubview
          team={draft}
          binding={currentBinding}
          chatId={drillChatId}
          chatName={chatLabel}
          bots={bots}
          groups={groups}
          runtimes={runtimes}
          runtimeConcurrency={runtimeConcurrency}
          models={models}
          profileRevision={profileRevision}
          onProfilesChanged={async () => {
            setProfileRevision((v) => v + 1)
            await onProfilesChanged?.()
          }}
          registerBackHandler={(handler) => {
            groupSubviewBackRef.current = handler
          }}
          onBack={() => setDrillChatId(null)}
          onClose={onClose}
          onSaved={async () => {
            await onBindingsChanged('已保存本群小队设定，全队生效视图已同步')
          }}
        />
      ),
    }
  }

  const bindableChatOptions = allChatOptions
    .filter((c) => !teamBindings.some((b) => b.chatId === c.chatId))
    .map((c) => {
      const boundElsewhere = bindingsByChatId.get(c.chatId)
      const otherTeamName = boundElsewhere
        ? teamsById.get(boundElsewhere.teamId)?.name || boundElsewhere.teamId
        : undefined
      return {
        value: c.chatId,
        label: c.chatName,
        searchText: c.chatId,
        ...(otherTeamName ? { desc: `当前已绑「${otherTeamName}」` } : {}),
      }
    })

  const coordinatorOptions = draft.members.map((m) => {
    const b = botsById.get(m.botId)
    const shortRole = extractShortRoleName(m.roleName)
    return {
      value: m.memberId,
      label: `${b?.name || m.botId}${shortRole ? `（${shortRole}）` : ''}`,
    }
  })

  return (
    <ConfigDialog<TeamConfigSection>
      open
      title={isNew ? '新建协作小队' : draft.name || '协作小队'}
      sections={SECTIONS.map((s) =>
        s.key === 'groups' && !isNew
          ? { ...s, count: teamBindings.length }
          : s,
      )}
      active={section}
      onSectionChange={setSection}
      onClose={onClose}
      onSave={() => void handleSaveTeam()}
      saving={saving}
      saveLabel={isNew ? '创建小队' : '保存小队'}
      error={error}
      subview={subview}
    >
      {section === 'basic' && (
        <>
          <GroupTitle>小队身份</GroupTitle>
          <SettingRow title="小队名称">
            <TextField
              value={draft.name}
              onChange={(name) => patch({ name })}
              placeholder="例如 研发交付小队"
            />
          </SettingRow>
          <SettingRow title="小队简介">
            <TextField
              value={draft.description}
              onChange={(description) => patch({ description })}
              placeholder="例如 需求拆解 → 编码自测 → 独立验收闭环"
            />
          </SettingRow>
          <SettingRow
            title="默认工作目录（可选）"
            desc="通用小队建议留空，在各绑定群的「群级设定」中分别指定代码仓"
          >
            <DirectoryField
              value={draft.defaultWorkingDir}
              onChange={(defaultWorkingDir) => patch({ defaultWorkingDir })}
              placeholder="留空按群或伙伴目录"
              browseSeed={draft.defaultWorkingDir || '~'}
              onBrowse={() => setDirPickerOpen(true)}
            />
          </SettingRow>
          <SettingRow title="默认工作区名称（可选）" desc="留空默认使用工作目录末级名称">
            <TextField
              value={draft.defaultWorkspaceName}
              onChange={(defaultWorkspaceName) => patch({ defaultWorkspaceName })}
              placeholder={
                leafDirectoryLabel(draft.defaultWorkingDir) || '默认使用工作目录名称'
              }
            />
          </SettingRow>

          <GroupTitle>默认协作护栏</GroupTitle>
          {draft.members.length > 0 && (
            <SettingRow
              title="默认主控伙伴"
              desc="人类同时 @ 多位伙伴时优先由此成员主持分工"
            >
              <SelectMenu
                value={draft.coordinatorMemberId || draft.members[0]?.memberId || ''}
                options={coordinatorOptions}
                onChange={(coordinatorMemberId) => patch({ coordinatorMemberId })}
              />
            </SettingRow>
          )}
          <SettingRow
            title="默认连续协作上限"
            desc="各绑定群可按场景单独调整（1–10 轮）"
          >
            <SelectMenu
              value={String(draft.maxHops)}
              options={TEAM_MAX_HOPS_OPTIONS}
              onChange={(val) => patch({ maxHops: Math.min(10, Math.max(1, Number(val) || 4)) })}
            />
          </SettingRow>
          <SettingRow
            title="跨机协同等待"
            desc="跨机伙伴同时被 @ 时非主控等待窗口（3–20 秒）"
          >
            <NumberField
              value={draft.multiMentionWaitSec}
              min={3}
              max={20}
              onChange={(multiMentionWaitSec) =>
                patch({ multiMentionWaitSec: Math.min(20, Math.max(3, Math.floor(multiMentionWaitSec))) })
              }
              suffix="秒"
            />
          </SettingRow>

          <GroupTitle>小队公共协作章程</GroupTitle>
          <SettingRow
            title="共享章程提示词"
            desc="所有成员在所有绑定群共享这份公共约定（无需在每个成员提示词重复粘贴）"
            stack
          >
            <TextArea
              value={draft.sharedPrompt}
              onChange={(sharedPrompt) => patch({ sharedPrompt })}
              rows={4}
              placeholder="例如：结论先行、附源码行号与验证证据；严禁绕过验收直接宣布完成。"
            />
          </SettingRow>
        </>
      )}

      {section === 'members' && (
        <>
          <div className="fb-team-section-head">
            <h3 className="fb-team-section-title">
              小队成员编排（复用已有数字伙伴，按队独立角色）
            </h3>
            {availableBotsToAdd.length > 0 && draft.members.length < 12 && (
              <div className="fb-team-bind-select">
                <SelectMenu
                  value=""
                  options={[
                    { value: '', label: '+ 添加成员…' },
                    ...availableBotsToAdd.map((b) => ({
                      value: b.id,
                      label: b.name,
                    })),
                  ]}
                  onChange={addMember}
                />
              </div>
            )}
          </div>

          {draft.members.length === 0 ? (
            <div className="fb-empty">
              请至少添加 2 位不同的数字伙伴组成协作小队。
            </div>
          ) : (
            <div className="fb-team-sublist">
              {draft.members.map((m) => {
                const bot = botsById.get(m.botId)
                const isCoord =
                  (draft.coordinatorMemberId || draft.members[0]?.memberId) === m.memberId
                const otherTeams = getTeamsForBot(m.botId, allTeams).filter(
                  (x) => x.team.id !== draft.id,
                )
                const rtSummary = formatMemberRuntimeOverride(
                  m.runtimeOverride,
                  runtimes,
                  models,
                )
                const meta = [
                  m.roleSummary.trim() || '未填写分工简述',
                  otherTeams.length > 0
                    ? `同时属于：${otherTeams.map((x) => x.team.name).join('、')}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(' · ')

                return (
                  <div key={m.memberId} className="fb-team-subitem">
                    <Avatar
                      src={bot?.avatarUrl || bot?.status?.avatarUrl}
                      name={bot?.name || m.botId}
                      kind="bot"
                    />
                    <div className="fb-item-main">
                      <div className="fb-item-title">
                        <span>{bot?.name || m.botId}</span>
                        {m.roleName && <Tag tone="neutral">{m.roleName}</Tag>}
                        {isCoord && <Tag tone="info">默认主控</Tag>}
                        <Tag tone="neutral">
                          {m.roleInheritanceMode === 'append' ? '追加人设' : '覆盖人设'}
                        </Tag>
                        {rtSummary && <Tag tone="neutral">{rtSummary}</Tag>}
                      </div>
                      <div className="fb-item-meta" title={meta}>
                        {meta}
                      </div>
                    </div>
                    <div className="fb-item-side">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setDrillMemberId(m.memberId)}
                      >
                        编辑角色
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {draft.members.length < 2 && (
            <div className="fb-preview-warnings" style={{ marginTop: 10 }}>
              <div className="fb-preview-warning-item">
                当前成员不足 2 人，请从右上角补充至少 2 位数字伙伴后再保存。
              </div>
            </div>
          )}
        </>
      )}

      {section === 'groups' && (
        <>
          <div className="fb-team-section-head">
            <h3 className="fb-team-section-title">
              已绑定的飞书群（每群至多绑定一个小队，可独立覆写目录、规范与成员）
            </h3>
            {!isNew && bindableChatOptions.length > 0 && (
              <div className="fb-team-bind-select">
                <SelectMenu
                  value=""
                  disabled={bindingBusy}
                  options={[{ value: '', label: '+ 绑定到新群聊…' }, ...bindableChatOptions]}
                  searchPlaceholder={bindableChatOptions.length > 6 ? '搜索群聊' : undefined}
                  onChange={(cid) => {
                    if (cid) void handleBindChat(cid, false)
                  }}
                />
              </div>
            )}
          </div>

          {pendingConflictChat && (
            <div className="fb-managed-notice">
              <div className="fb-managed-notice-text">
                「<strong>{pendingConflictChat.chatName}</strong>」当前已绑定协作小队「
                <strong>{pendingConflictChat.currentTeamName}</strong>」（每群至多绑定 1
                个小队）。是否改为绑定「<strong>{draft.name}</strong>」？
              </div>
              <div className="fb-item-side">
                <Button
                  size="sm"
                  variant="outline"
                  disabled={bindingBusy}
                  onClick={() => setPendingConflictChat(null)}
                >
                  取消
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  disabled={bindingBusy}
                  onClick={() => void handleBindChat(pendingConflictChat.chatId, true)}
                >
                  确认改绑
                </Button>
              </div>
            </div>
          )}

          {isNew ? (
            <div className="fb-empty">
              <div className="fb-empty-stack">
                <div>请先点击右下角「创建小队」保存小队，保存后即可在此绑定到任意飞书群。</div>
                {draft.members.length >= 2 && (
                  <Button
                    size="sm"
                    variant="outline"
                    icon={<IconPlusOutlineRegular size={14} />}
                    disabled={saving}
                    onClick={() => void handleSaveTeam({ keepOpen: true })}
                  >
                    先创建小队
                  </Button>
                )}
              </div>
            </div>
          ) : teamBindings.length === 0 ? (
            <div className="fb-empty">
              该小队尚未绑定到任何群聊，可在右上角选择一个群快速应用。
            </div>
          ) : (
            <div className="fb-team-sublist">
              {teamBindings.map((b) => {
                const chatLabel = chatNameById.get(b.chatId) || b.chatId
                const inChatSet = new Set(
                  groups.filter((g) => g.chatId === b.chatId && g.inChat).map((g) => g.botId),
                )
                const enabledMembers = draft.members.filter(
                  (m) => b.memberOverrides[m.memberId]?.enabled !== false,
                )
                const inChatCount = enabledMembers.filter((m) => inChatSet.has(m.botId)).length
                const diffTags: string[] = []
                if (b.workingDir) diffTags.push(`目录 ${b.workspaceName || leafDirectoryLabel(b.workingDir) || b.workingDir}`)
                if (b.coordinatorMemberId) {
                  const coordBot = botsById.get(
                    draft.members.find((m) => m.memberId === b.coordinatorMemberId)?.botId ?? '',
                  )
                  if (coordBot) diffTags.push(`主控 ${coordBot.name}`)
                }
                if (b.maxHops && b.maxHops !== draft.maxHops) diffTags.push(`${b.maxHops} 轮`)
                if (enabledMembers.length < draft.members.length) {
                  diffTags.push(`启用 ${enabledMembers.length}/${draft.members.length} 人`)
                }

                return (
                  <div key={b.chatId} className="fb-team-subitem">
                    <Avatar name={chatLabel} kind="group" />
                    <div className="fb-item-main">
                      <div className="fb-item-title">
                        <span title={chatLabel}>{chatLabel}</span>
                        {!b.enabled ? (
                          <Tag tone="neutral">已暂停</Tag>
                        ) : inChatCount === enabledMembers.length ? (
                          <Tag tone="success">
                            {inChatCount}/{enabledMembers.length} 已入群
                          </Tag>
                        ) : (
                          <Tag tone="warning">
                            {inChatCount}/{enabledMembers.length} 已入群
                          </Tag>
                        )}
                        {diffTags.map((tag) => (
                          <Tag key={tag} tone="neutral">
                            {tag}
                          </Tag>
                        ))}
                      </div>
                      <div className="fb-item-meta">
                        {b.sharedPrompt.trim()
                          ? b.sharedPrompt.trim()
                          : '无额外群规范，沿用小队公共章程'}
                      </div>
                    </div>
                    <div className="fb-item-side">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setDrillChatId(b.chatId)}
                      >
                        群级设定
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={bindingBusy}
                        onClick={() => void handleUnbindChat(b.chatId)}
                      >
                        解绑
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </>
      )}
    </ConfigDialog>
  )
}
