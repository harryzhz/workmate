import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconChevronLeftOutlineRegular,
  IconCloseOutlineRegular,
  Switch,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { REPLY_MODES, SESSION_MODES } from '../presets.js'
import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  CollabTeamMemberGroupOverride,
  CollabTeamMemberGroupRoleMode,
  CollabTeamPreviewResult,
  CollabTeamReplyModeOverride,
  CollabTeamSessionModeOverride,
  GroupView,
  ModelGroup,
  RuntimeConcurrencyConfig,
  RuntimeOption,
  UpsertCollabTeamBindingPayload,
  UpsertCollabTeamPayload,
} from '../types.js'
import { extractShortRoleName } from '../views/groups-grouping-model.js'
import { AgentRuntimeFields } from './AgentRuntimeFields.js'
import {
  buildDefaultRuntimeOverride,
  formatConfigValueSource,
  formatMemberRuntimeOverride,
  formatRoleLayerSourceTag,
  hasRuntimeOverrideValue,
  TEAM_MAX_HOPS_OPTIONS,
} from './collab-team-helpers.js'
import { DirectoryField, DirectoryPickerPanel } from './DirectoryPickerModal.js'
import {
  Avatar,
  FilterTabs,
  GroupTitle,
  SelectMenu,
  SettingRow,
  TextArea,
  TextField,
} from './fields.js'
import { formatRuntimeSummary, leafDirectoryLabel } from './options.js'
import { RuntimeProfilePanel } from './RuntimeProfileDialog.js'

type BindingTab = 'settings' | 'members' | 'preview'

const MEMBER_GROUP_ROLE_MODES: ReadonlyArray<{
  readonly value: CollabTeamMemberGroupRoleMode
  readonly label: string
}> = [
  { value: 'inherit', label: '沿用小队默认' },
  { value: 'append', label: '本群追加指令' },
  { value: 'override', label: '本群覆盖角色' },
]

function buildEmptyBinding(teamId: string, chatId: string): CollabTeamGroupBinding {
  return {
    chatId,
    teamId,
    enabled: true,
    workingDir: '',
    workspaceName: '',
    sharedPrompt: '',
    coordinatorMemberId: '',
    replyModeOverride: 'inherit',
    sessionModeOverride: 'inherit',
    memberOverrides: {},
    externalPeers: [],
    resolvedPeerOpenIds: {},
    createdAtMs: 0,
    updatedAtMs: 0,
  }
}

function toBindingPayload(b: CollabTeamGroupBinding): UpsertCollabTeamBindingPayload {
  return {
    enabled: b.enabled,
    workingDir: b.workingDir.trim(),
    workspaceName: b.workspaceName.trim(),
    sharedPrompt: b.sharedPrompt,
    coordinatorMemberId: b.coordinatorMemberId,
    maxHops: b.maxHops ?? null,
    multiMentionWaitSec: b.multiMentionWaitSec ?? null,
    replyModeOverride: b.replyModeOverride,
    sessionModeOverride: b.sessionModeOverride,
    memberOverrides: b.memberOverrides,
    externalPeers: b.externalPeers,
  }
}

function toDraftTeamPayload(team: CollabTeamConfig): Partial<UpsertCollabTeamPayload> {
  return {
    name: team.name,
    description: team.description,
    defaultWorkingDir: team.defaultWorkingDir,
    defaultWorkspaceName: team.defaultWorkspaceName,
    sharedPrompt: team.sharedPrompt,
    coordinatorMemberId: team.coordinatorMemberId,
    maxHops: team.maxHops,
    multiMentionWaitSec: team.multiMentionWaitSec,
    members: team.members.map((m) => ({
      memberId: m.memberId,
      botId: m.botId,
      roleName: m.roleName,
      roleSummary: m.roleSummary,
      roleInheritanceMode: m.roleInheritanceMode,
      rolePrompt: m.rolePrompt,
      runtimeOverride: m.runtimeOverride ?? null,
      allowHandoff: m.allowHandoff,
      allowAsk: m.allowAsk,
    })),
  }
}

export function TeamGroupBindingSubview({
  team,
  binding,
  chatId,
  chatName,
  bots,
  groups,
  runtimes,
  runtimeConcurrency,
  models,
  profileRevision = 0,
  onProfilesChanged,
  registerBackHandler,
  backLabel = '已绑定群',
  onBack,
  onClose,
  onSaved,
}: {
  team: CollabTeamConfig
  binding?: CollabTeamGroupBinding
  chatId: string
  chatName: string
  bots: readonly BotRecord[]
  groups: readonly GroupView[]
  runtimes: readonly RuntimeOption[]
  runtimeConcurrency?: RuntimeConcurrencyConfig
  models: readonly ModelGroup[]
  profileRevision?: number
  onProfilesChanged?: () => Promise<void>
  registerBackHandler?: (handler: (() => boolean) | null) => void
  backLabel?: string
  onBack: () => void
  onClose: () => void
  onSaved: (saved: CollabTeamGroupBinding) => Promise<void> | void
}) {
  const [draft, setDraft] = useState<CollabTeamGroupBinding>(() =>
    binding ? structuredClone(binding) : buildEmptyBinding(team.id, chatId),
  )
  const [tab, setTab] = useState<BindingTab>('settings')
  const [previewMemberId, setPreviewMemberId] = useState<string>(
    () => team.members[0]?.memberId ?? '',
  )
  const [preview, setPreview] = useState<CollabTeamPreviewResult | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [profileView, setProfileView] = useState<{
    memberId: string
    runtimeId: string
    initialProfileId?: string
  } | null>(null)
  const [localProfileRevision, setLocalProfileRevision] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const latestBindingRef = useRef(binding)
  latestBindingRef.current = binding

  useEffect(() => {
    const initial = latestBindingRef.current
    setDraft(initial ? structuredClone(initial) : buildEmptyBinding(team.id, chatId))
    setError('')
    setDirPickerOpen(false)
    setProfileView(null)
  }, [team.id, chatId])

  useEffect(() => {
    if (!registerBackHandler) return
    registerBackHandler(() => {
      if (profileView) {
        setProfileView(null)
        return true
      }
      if (dirPickerOpen) {
        setDirPickerOpen(false)
        return true
      }
      return false
    })
    return () => registerBackHandler(null)
  }, [registerBackHandler, profileView, dirPickerOpen])

  useEffect(() => {
    if (!team.members.some((m) => m.memberId === previewMemberId)) {
      setPreviewMemberId(team.members[0]?.memberId ?? '')
    }
  }, [team.members, previewMemberId])

  const botsById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots])
  const inChatBotIds = useMemo(
    () => new Set(groups.filter((g) => g.chatId === chatId && g.inChat).map((g) => g.botId)),
    [groups, chatId],
  )

  useEffect(() => {
    if (tab !== 'preview' || !previewMemberId || !team.id) return
    const controller = new AbortController()
    setPreviewLoading(true)
    setPreviewError('')
    const timer = window.setTimeout(() => {
      void bridgeApi
        .previewCollabTeamBinding(
          team.id,
          chatId,
          {
            memberId: previewMemberId,
            draftTeam: toDraftTeamPayload(team),
            draftBinding: toBindingPayload(draft),
          },
          controller.signal,
        )
        .then((res) => {
          if (!controller.signal.aborted) setPreview(res)
        })
        .catch((err) => {
          if (controller.signal.aborted) return
          setPreview(null)
          setPreviewError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          if (!controller.signal.aborted) setPreviewLoading(false)
        })
    }, 120)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [tab, previewMemberId, team, chatId, draft])

  const patch = (p: Partial<CollabTeamGroupBinding>) =>
    setDraft((prev) => ({ ...prev, ...p }))

  const getOverride = (memberId: string): CollabTeamMemberGroupOverride =>
    draft.memberOverrides[memberId] ?? {
      enabled: true,
      roleMode: 'inherit',
      rolePrompt: '',
    }

  const updateMemberOverride = (
    memberId: string,
    updater: (cur: CollabTeamMemberGroupOverride) => CollabTeamMemberGroupOverride,
  ) => {
    setDraft((prev) => {
      const cur = prev.memberOverrides[memberId] ?? {
        enabled: true,
        roleMode: 'inherit' as const,
        rolePrompt: '',
      }
      return {
        ...prev,
        memberOverrides: {
          ...prev.memberOverrides,
          [memberId]: updater(cur),
        },
      }
    })
  }

  const defaultCoordBot = botsById.get(
    team.members.find((m) => m.memberId === team.coordinatorMemberId)?.botId ??
      team.members[0]?.botId ??
      '',
  )

  const coordinatorOptions = useMemo(
    () => [
      {
        value: '',
        label: `跟随小队默认${defaultCoordBot ? `（${defaultCoordBot.name}）` : ''}`,
      },
      ...team.members.map((m) => {
        const b = botsById.get(m.botId)
        const shortRole = extractShortRoleName(m.roleName)
        return {
          value: m.memberId,
          label: `${b?.name || m.botId}${shortRole ? `（${shortRole}）` : ''}`,
        }
      }),
    ],
    [team.members, botsById, defaultCoordBot],
  )

  const maxHopsOptions = useMemo(
    () => [
      { value: '0', label: `跟随小队默认（${team.maxHops} 轮）` },
      ...TEAM_MAX_HOPS_OPTIONS,
    ],
    [team.maxHops],
  )

  const replyModeOptions = useMemo(
    () => [
      { value: 'inherit' as const, label: '跟随各自数字伙伴' },
      ...REPLY_MODES.map((m) => ({ value: m.value, label: m.label })),
    ],
    [],
  )

  const sessionModeOptions = useMemo(
    () => [
      { value: 'inherit' as const, label: '跟随各自数字伙伴' },
      ...SESSION_MODES.map((m) => ({ value: m.value, label: m.label })),
    ],
    [],
  )

  const handleSave = async () => {
    setSaving(true)
    setError('')
    try {
      const saved = await bridgeApi.upsertCollabTeamBinding(
        team.id,
        chatId,
        toBindingPayload(draft),
      )
      await onSaved(saved)
      onBack()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const profileViewRuntime = profileView
    ? runtimes.find((r) => r.id === profileView.runtimeId)
    : undefined

  if (profileViewRuntime && profileView) {
    const targetMemberId = profileView.memberId
    return (
      <RuntimeProfilePanel
        runtime={profileViewRuntime}
        initialProfileId={profileView.initialProfileId}
        concurrency={runtimeConcurrency}
        backLabel={`${chatName} · 成员微调`}
        onBack={() => setProfileView(null)}
        onClose={onClose}
        onChanged={async (nextProfileId) => {
          setLocalProfileRevision((v) => v + 1)
          await onProfilesChanged?.()
          if (nextProfileId !== undefined) {
            updateMemberOverride(targetMemberId, (cur) => {
              const curRt = cur.runtimeOverride
              const changed = nextProfileId !== (curRt?.runtimeProfileId ?? '')
              return {
                ...cur,
                runtimeOverride: {
                  agentPreset: curRt?.agentPreset || profileViewRuntime.id,
                  runtimeProfileId: nextProfileId,
                  model: changed ? '' : curRt?.model ?? '',
                  reasoningEffort: changed ? '' : curRt?.reasoningEffort ?? '',
                },
              }
            })
          }
        }}
      />
    )
  }

  if (dirPickerOpen) {
    return (
      <div className="fb-dialog-subview-single">
        <DirectoryPickerPanel
          initialPath={draft.workingDir.trim() || team.defaultWorkingDir.trim() || '~'}
          backLabel={chatName}
          onBack={() => setDirPickerOpen(false)}
          onClose={onClose}
          onSelect={(selected) => {
            patch({ workingDir: selected })
            setDirPickerOpen(false)
          }}
        />
      </div>
    )
  }

  const inspection = preview?.inspection
  const previewRuntimeLabel = inspection
    ? formatRuntimeSummary(
        inspection.effectiveRuntime.agentPreset,
        inspection.effectiveRuntime.model,
        inspection.effectiveRuntime.reasoningEffort,
        runtimes,
        models,
        inspection.effectiveRuntime.runtimeProfileId,
      )
    : '—'

  return (
    <div className="fb-dialog-subview-single">
      <div className="fb-subview-header">
        <div className="fb-dialog-header-main">
          <button type="button" className="fb-dialog-back" onClick={onBack}>
            <IconChevronLeftOutlineRegular size={14} />
            <span>{backLabel}</span>
          </button>
          <span className="fb-dialog-header-sep">/</span>
          <span className="fb-dialog-title" title={chatName}>
            {chatName}
          </span>
          <Tag tone="info">{team.name}</Tag>
        </div>
        <div className="fb-subview-tabs">
          <FilterTabs<BindingTab>
            label="群级设定分区"
            value={tab}
            options={[
              { value: 'settings', label: '群级设定' },
              { value: 'members', label: '成员微调' },
              { value: 'preview', label: '生效预览' },
            ]}
            onChange={setTab}
          />
        </div>
        <button type="button" className="fb-icon-btn" aria-label="关闭" onClick={onClose}>
          <IconCloseOutlineRegular size={14} />
        </button>
      </div>

      <div className="fb-subview-body">
        {tab === 'settings' && (
          <>
            <GroupTitle>本群共享上下文</GroupTitle>
            <SettingRow
              title="启用本群小队协作"
              desc="暂停后保留绑定与设定，本群暂不触发小队协作与角色注入"
            >
              <Switch
                label="启用本群小队协作"
                checked={draft.enabled}
                onChange={(enabled) => patch({ enabled })}
              />
            </SettingRow>
            <SettingRow
              title="本群共享工作目录"
              desc="不同群可指向不同代码仓；留空沿用小队默认或各伙伴默认目录"
            >
              <DirectoryField
                value={draft.workingDir}
                onChange={(workingDir) => patch({ workingDir })}
                placeholder={team.defaultWorkingDir || '留空沿用上层目录'}
                browseSeed={draft.workingDir || team.defaultWorkingDir || '~'}
                onBrowse={() => setDirPickerOpen(true)}
              />
            </SettingRow>
            <SettingRow
              title="本群工作区名称"
              desc="留空默认使用本群有效工作目录末级名称"
            >
              <TextField
                value={draft.workspaceName}
                onChange={(workspaceName) => patch({ workspaceName })}
                placeholder={
                  (draft.workingDir.trim()
                    ? leafDirectoryLabel(draft.workingDir)
                    : team.defaultWorkspaceName.trim() ||
                      leafDirectoryLabel(team.defaultWorkingDir)) || '默认使用目录名称'
                }
              />
            </SettingRow>
            <SettingRow
              title="本群公共约定与项目规范"
              desc="自动注入本群所有参与成员的 <role>，无需逐个伙伴重复填写"
              stack
            >
              <TextArea
                value={draft.sharedPrompt}
                onChange={(sharedPrompt) => patch({ sharedPrompt })}
                rows={4}
                placeholder="例如：本群对应支付网关仓，严禁直接执行生产 DDL，交付前必须完成回归验证…"
              />
            </SettingRow>

            <GroupTitle>本群协作护栏与会话覆盖</GroupTitle>
            <SettingRow
              title="本群主控伙伴"
              desc="可为不同群指定不同主控（例如审查群改由 Verifier 主持）"
            >
              <SelectMenu
                value={draft.coordinatorMemberId}
                options={coordinatorOptions}
                onChange={(coordinatorMemberId) => patch({ coordinatorMemberId })}
              />
            </SettingRow>
            <SettingRow
              title="连续协作上限"
              desc="同一话题无人插话时的最大连续接力轮次（1–10 轮）"
            >
              <SelectMenu
                value={String(draft.maxHops ?? 0)}
                options={maxHopsOptions}
                onChange={(val) => {
                  const num = Number(val)
                  patch({ maxHops: num > 0 ? num : undefined })
                }}
              />
            </SettingRow>
            <SettingRow
              title="回复方式统一覆盖"
              desc="默认跟随各自数字伙伴；需要整群统一拉话题时可一键覆盖"
            >
              <SelectMenu<CollabTeamReplyModeOverride>
                value={draft.replyModeOverride}
                options={replyModeOptions}
                onChange={(replyModeOverride) => patch({ replyModeOverride })}
              />
            </SettingRow>
            <SettingRow
              title="会话模式统一覆盖"
              desc="默认跟随各自数字伙伴；可统一为按话题或按群复用"
            >
              <SelectMenu<CollabTeamSessionModeOverride>
                value={draft.sessionModeOverride}
                options={sessionModeOptions}
                onChange={(sessionModeOverride) => patch({ sessionModeOverride })}
              />
            </SettingRow>
          </>
        )}

        {tab === 'members' && (
          <>
            <GroupTitle>本群成员参与与角色微调</GroupTitle>
            <div className="fb-team-sublist">
              {team.members.map((m) => {
                const bot = botsById.get(m.botId)
                const inChat = inChatBotIds.has(m.botId)
                const ov = getOverride(m.memberId)
                const effectiveCoord = draft.coordinatorMemberId || team.coordinatorMemberId
                const isCoord = effectiveCoord === m.memberId
                const hasCustomRuntime = hasRuntimeOverrideValue(ov.runtimeOverride)
                const runtimeSummary = formatMemberRuntimeOverride(
                  ov.runtimeOverride,
                  runtimes,
                  models,
                )

                return (
                  <div
                    key={m.memberId}
                    className={`fb-team-subitem-stack${ov.enabled === false ? ' fb-team-subitem-inactive' : ''}`}
                  >
                    <div className="fb-team-subitem-row">
                      <Avatar
                        src={bot?.avatarUrl || bot?.status?.avatarUrl}
                        name={bot?.name || m.botId}
                        kind="bot"
                        size="sm"
                      />
                      <div className="fb-item-main">
                        <div className="fb-grp-bot-title">
                          <span>{bot?.name || m.botId}</span>
                          {m.roleName && <Tag tone="neutral">{m.roleName}</Tag>}
                          {isCoord && <Tag tone="info">本群主控</Tag>}
                          {!inChat && <Tag tone="warning">尚未拉入本群</Tag>}
                          {ov.roleMode !== 'inherit' && ov.rolePrompt.trim() && (
                            <Tag tone="success">
                              {ov.roleMode === 'override' ? '本群覆盖角色' : '有本群微调'}
                            </Tag>
                          )}
                          {hasCustomRuntime && <Tag tone="neutral">本群指定运行时</Tag>}
                        </div>
                      </div>
                      <div className="fb-item-side">
                        <Switch
                          label={`让 ${bot?.name || m.botId} 参与本群协作`}
                          checked={ov.enabled !== false}
                          onChange={(enabled) =>
                            updateMemberOverride(m.memberId, (cur) => ({ ...cur, enabled }))
                          }
                        />
                      </div>
                    </div>

                    {ov.enabled !== false && (
                      <div className="fb-team-member-indent">
                        <div className="fb-team-member-override-bar">
                          <SelectMenu<CollabTeamMemberGroupRoleMode>
                            value={ov.roleMode}
                            options={MEMBER_GROUP_ROLE_MODES}
                            onChange={(roleMode) =>
                              updateMemberOverride(m.memberId, (cur) => ({ ...cur, roleMode }))
                            }
                          />
                          <SelectMenu<'inherit' | 'override'>
                            value={hasCustomRuntime ? 'override' : 'inherit'}
                            options={[
                              { value: 'inherit', label: '运行时：跟随小队/伙伴' },
                              {
                                value: 'override',
                                label: runtimeSummary
                                  ? `本群运行时：${runtimeSummary}`
                                  : '本群指定运行时',
                              },
                            ]}
                            onChange={(nextMode) =>
                              updateMemberOverride(m.memberId, (cur) => ({
                                ...cur,
                                runtimeOverride:
                                  nextMode === 'override'
                                    ? cur.runtimeOverride ??
                                      m.runtimeOverride ??
                                      buildDefaultRuntimeOverride(bot, runtimes, models)
                                    : null,
                              }))
                            }
                          />
                        </div>

                        {ov.roleMode !== 'inherit' && (
                          <TextArea
                            value={ov.rolePrompt}
                            rows={2}
                            onChange={(rolePrompt) =>
                              updateMemberOverride(m.memberId, (cur) => ({ ...cur, rolePrompt }))
                            }
                            placeholder={
                              ov.roleMode === 'override'
                                ? `仅在本群替换 ${bot?.name || m.botId} 的小队角色提示词`
                                : `仅在本群追加给 ${bot?.name || m.botId} 的特别指令`
                            }
                          />
                        )}

                        {hasCustomRuntime && ov.runtimeOverride && (
                          <div className="fb-nested">
                            <AgentRuntimeFields
                              runtimeTitle="本群专用运行时"
                              value={{
                                agentPreset:
                                  ov.runtimeOverride.agentPreset ||
                                  bot?.agentPreset ||
                                  runtimes[0]?.id ||
                                  'standard',
                                runtimeProfileId: ov.runtimeOverride.runtimeProfileId ?? '',
                                model: ov.runtimeOverride.model ?? '',
                                reasoningEffort: ov.runtimeOverride.reasoningEffort ?? '',
                              }}
                              runtimes={runtimes}
                              models={models}
                              concurrency={runtimeConcurrency}
                              profileRevision={profileRevision + localProfileRevision}
                              onProfilesChanged={onProfilesChanged}
                              onManageProfiles={(rt, pid) =>
                                setProfileView({
                                  memberId: m.memberId,
                                  runtimeId: rt.id,
                                  ...(pid ? { initialProfileId: pid } : {}),
                                })
                              }
                              onChange={(next) =>
                                updateMemberOverride(m.memberId, (cur) => ({
                                  ...cur,
                                  runtimeOverride: {
                                    agentPreset: next.agentPreset,
                                    runtimeProfileId: next.runtimeProfileId ?? '',
                                    model: next.model,
                                    reasoningEffort: next.reasoningEffort,
                                  },
                                }))
                              }
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </>
        )}

        {tab === 'preview' && (
          <>
            <GroupTitle>按成员查看最终生效配置与继承来源</GroupTitle>
            <div style={{ margin: '6px 0 4px' }}>
              <FilterTabs<string>
                label="选择预览成员"
                value={previewMemberId}
                options={team.members.map((m) => {
                  const bot = botsById.get(m.botId)
                  const ov = draft.memberOverrides[m.memberId]
                  const suffix =
                    ov?.enabled === false
                      ? '停用'
                      : extractShortRoleName(ov?.roleName || m.roleName) || '成员'
                  return {
                    value: m.memberId,
                    label: `${bot?.name || m.botId} · ${suffix}`,
                  }
                })}
                onChange={setPreviewMemberId}
              />
            </div>

            {previewError && <div className="fb-dialog-error">{previewError}</div>}

            {previewLoading && !inspection ? (
              <div className="fb-empty">正在计算生效配置…</div>
            ) : inspection ? (
              <div className="fb-preview-panel">
                <div className="fb-preview-meta-grid">
                  <div className="fb-preview-kv">
                    <span className="fb-preview-k">生效工作目录</span>
                    <span className="fb-preview-v fb-mono" title={inspection.workingDir}>
                      {inspection.workingDir || '（默认）'}
                    </span>
                    <span className="fb-preview-source">
                      {formatConfigValueSource(inspection.workingDirSource)}
                    </span>
                  </div>
                  <div className="fb-preview-kv">
                    <span className="fb-preview-k">生效运行时与模型</span>
                    <span className="fb-preview-v" title={previewRuntimeLabel}>
                      {previewRuntimeLabel}
                    </span>
                    <span className="fb-preview-source">
                      {formatConfigValueSource(inspection.runtimeSource)}
                      {inspection.tierRoutingSuppressed ? ' · 已抑制分级路由' : ''}
                    </span>
                  </div>
                  <div className="fb-preview-kv">
                    <span className="fb-preview-k">协作身份与上限</span>
                    <span className="fb-preview-v">
                      {!inspection.managed
                        ? '未托管'
                        : `${inspection.isCoordinator ? '本群主控' : '协作伙伴'} · ${inspection.maxHops} 轮`}
                    </span>
                    <span className="fb-preview-source">
                      {inspection.managed
                        ? `可协同 ${inspection.activePeerBotIds.length} 位已入群队友`
                        : '当前退化为单群原配置'}
                    </span>
                  </div>
                </div>

                {inspection.warnings.length > 0 && (
                  <div className="fb-preview-warnings">
                    {inspection.warnings.map((w, idx) => (
                      <div key={idx} className="fb-preview-warning-item">
                        {w}
                      </div>
                    ))}
                  </div>
                )}

                <div className="fb-prompt-layers">
                  {inspection.layers.length === 0 ? (
                    <div className="fb-row-desc">当前成员未产生 &lt;role&gt; 注入内容。</div>
                  ) : (
                    inspection.layers.map((layer, idx) => (
                      <div key={idx} className="fb-prompt-layer" data-src={layer.src}>
                        <div className="fb-prompt-layer-head">
                          <span>{layer.label}</span>
                          <span>{formatRoleLayerSourceTag(layer.src)}</span>
                        </div>
                        <div className="fb-prompt-layer-body">{layer.text}</div>
                      </div>
                    ))
                  )}
                </div>
              </div>
            ) : null}
          </>
        )}
      </div>

      <div className="fb-subview-footer">
        {error ? (
          <span className="fb-dialog-error">{error}</span>
        ) : (
          <span className="fb-subview-hint">修改对新会话立即生效，不打断进行中的对话</span>
        )}
        <Button variant="outline" disabled={saving} onClick={onBack}>
          返回
        </Button>
        <Button variant="primary" disabled={saving} onClick={() => void handleSave()}>
          {saving ? '保存中…' : '保存本群设定'}
        </Button>
      </div>
    </div>
  )
}
