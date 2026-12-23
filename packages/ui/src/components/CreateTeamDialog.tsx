import { useEffect, useMemo, useRef, useState } from 'react'
import {
  Button,
  IconCloseOutlineRegular,
  Modal,
  StateDot,
  Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import type { RefreshRuntimes } from '../state.js'
import type {
  AuthStatusPayload,
  BotRecord,
  CollabTeamJobView,
  CollabTeamTemplate,
  GroupView,
  ModelGroup,
  RuntimeOption,
} from '../types.js'
import { collectGroupChatOptions } from '../views/GroupsView.js'
import { AgentRuntimeFields } from './AgentRuntimeFields.js'
import {
  applyTeamPrefixToDraftMembers,
  buildCreateCollabTeamPayload,
  buildInitialTeamDraftMembers,
  switchMemberDraftSource,
  type TeamMemberDraft,
} from './collab-team-model.js'
import { DirectoryField, DirectoryPickerPanel } from './DirectoryPickerModal.js'
import { GroupTitle, SelectMenu, SettingRow, TextField, type SelectOption } from './fields.js'
import { effectiveDefaultModel } from './options.js'
import { TeamHopLimitRow } from './TeamHopLimitRow.js'
import { RuntimeProfilePanel } from './RuntimeProfileDialog.js'

const AUTO_CREATE_VALUE = '__auto_create__'

export function CreateTeamDialog({
  open,
  templates,
  bots,
  groups,
  runtimes,
  models,
  auth,
  initialBindChatId,
  onClose,
  onOpenAuth,
  onCreated,
  onOpenTeam,
  onProfilesChanged,
}: {
  open: boolean
  templates: readonly CollabTeamTemplate[]
  bots: readonly BotRecord[]
  groups: readonly GroupView[]
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  auth: AuthStatusPayload | null
  initialBindChatId?: string
  onClose: () => void
  onOpenAuth: () => void
  onCreated: (message: string) => Promise<void>
  onOpenTeam?: (teamId: string) => void
  onProfilesChanged?: RefreshRuntimes
}) {
  const [templateId, setTemplateId] = useState('')
  const [maxHops, setMaxHops] = useState<number>()
  const [teamPrefix, setTeamPrefix] = useState('')
  const [defaultWorkingDir, setDefaultWorkingDir] = useState('~')
  const [agentPreset, setAgentPreset] = useState('')
  const [runtimeProfileId, setRuntimeProfileId] = useState('')
  const [model, setModel] = useState('')
  const [reasoningEffort, setReasoningEffort] = useState('')
  const [bindChatId, setBindChatId] = useState('')
  const [members, setMembers] = useState<TeamMemberDraft[]>([])
  const [job, setJob] = useState<CollabTeamJobView | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [dirPickerOpen, setDirPickerOpen] = useState(false)
  const [profileView, setProfileView] = useState<{ runtimeId: string; initialProfileId?: string } | null>(null)
  const [profileRevision, setProfileRevision] = useState(0)
  const doneNotifiedRef = useRef(false)

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === templateId) ?? templates[0],
    [templates, templateId],
  )

  useEffect(() => {
    if (!open) return
    const firstTemplate = templates[0]
    const fallbackRuntime = runtimes.find((r) => r.isDefault) ?? runtimes[0]
    const fallbackPreset = fallbackRuntime?.id ?? 'standard'
    setTemplateId(firstTemplate?.id ?? '')
    setTeamPrefix('')
    setMaxHops(undefined)
    setDefaultWorkingDir('~')
    setAgentPreset(fallbackPreset)
    setRuntimeProfileId('')
    setModel(effectiveDefaultModel(fallbackRuntime, models))
    setReasoningEffort('')
    setBindChatId(initialBindChatId ?? '')
    setMembers(firstTemplate ? buildInitialTeamDraftMembers(firstTemplate, '') : [])
    setJob(null)
    setSubmitting(false)
    setError('')
    setDirPickerOpen(false)
    setProfileView(null)
    doneNotifiedRef.current = false
  }, [open, templates, runtimes, models, initialBindChatId])

  useEffect(() => {
    if (!open || !job || job.status !== 'running') return
    const timer = window.setInterval(async () => {
      try {
        const next = await bridgeApi.collabTeamJob(job.jobId)
        setJob(next)
        if (next.status !== 'running' && !doneNotifiedRef.current) {
          doneNotifiedRef.current = true
          if (next.status === 'succeeded' || next.status === 'partial_failed') {
            await onCreated(next.stepMessage)
          }
        }
      } catch {
        // Ignore transient polling failures; next interval retries.
      }
    }, 1000)
    return () => window.clearInterval(timer)
  }, [open, job, onCreated])

  const templateOptions = useMemo<SelectOption<string>[]>(
    () =>
      templates.map((t) => ({
        value: t.id,
        label: t.name,
        desc: t.summary,
      })),
    [templates],
  )

  const chatOptions = useMemo<SelectOption<string>[]>(() => {
    const chats = collectGroupChatOptions(groups)
    return [
      { value: '', label: '暂不绑定（创建后手动拉入目标群）' },
      ...chats.map((c) => ({
        value: c.chatId,
        label: c.chatName,
        searchText: c.chatId,
      })),
    ]
  }, [groups])

  if (!open) return null

  const isOpAuthenticated = Boolean(auth?.openPlatform.authenticated)
  const needsAutoCreate = members.some((m) => m.mode === 'auto_create')
  const profileViewRuntime = profileView
    ? runtimes.find((r) => r.id === profileView.runtimeId)
    : undefined

  const handleTemplateChange = (nextId: string) => {
    setTemplateId(nextId)
    const nextTpl = templates.find((t) => t.id === nextId)
    if (nextTpl) {
      setMembers(buildInitialTeamDraftMembers(nextTpl, teamPrefix))
    }
    setError('')
  }

  const handlePrefixChange = (nextPrefix: string) => {
    setTeamPrefix(nextPrefix)
    setMembers((prev) => applyTeamPrefixToDraftMembers(prev, nextPrefix))
  }

  const buildSourceOptions = (currentIndex: number): SelectOption<string>[] => {
    const usedIds = new Set(
      members
        .filter((m, idx) => idx !== currentIndex && m.mode === 'existing' && m.existingBotId)
        .map((m) => m.existingBotId),
    )
    return [
      { value: AUTO_CREATE_VALUE, label: '自动新建飞书应用' },
      ...bots
        .filter((b) => !usedIds.has(b.id))
        .map((b) => ({
          value: b.id,
          label: `复用 · ${b.name}`,
        })),
    ]
  }

  const handleStartCreate = async () => {
    if (!selectedTemplate) return
    if (needsAutoCreate && !isOpAuthenticated) {
      setError('包含「自动新建飞书应用」的成员，请先完成「渠道认证（开放平台登录）」')
      return
    }
    if (members.some((m) => !m.name.trim())) {
      setError('请为每位小队成员填写显示名称')
      return
    }
    setSubmitting(true)
    setError('')
    try {
      const payload = buildCreateCollabTeamPayload({
        template: selectedTemplate,
        maxHops,
        teamPrefix,
        defaultWorkingDir,
        agentPreset,
        runtimeProfileId,
        model,
        reasoningEffort,
        bindChatId,
        members,
      })
      const started = await bridgeApi.createCollabTeam(payload)
      setJob(started)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSubmitting(false)
    }
  }

  const canClose = !submitting && job?.status !== 'running'
  const handleClose = () => {
    if (canClose) onClose()
  }

  return (
    <Modal
      open
      onClose={handleClose}
      title={
        profileViewRuntime
          ? `${profileViewRuntime.name} 启动配置`
          : dirPickerOpen
            ? '选择小队共享工作目录'
            : job
              ? `创建协作小队 · ${job.teamName}`
              : '创建协作小队'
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
          backLabel="创建协作小队"
          onBack={() => setProfileView(null)}
          onClose={handleClose}
          onChanged={async (nextProfileId) => {
            setProfileRevision((v) => v + 1)
            await onProfilesChanged?.()
            if (nextProfileId !== undefined) {
              const changed = nextProfileId !== runtimeProfileId
              setRuntimeProfileId(nextProfileId)
              if (changed) {
                setModel('')
                setReasoningEffort('')
              }
            }
          }}
        />
      ) : dirPickerOpen ? (
        <DirectoryPickerPanel
          initialPath={defaultWorkingDir.trim() || '~'}
          backLabel="创建协作小队"
          onBack={() => setDirPickerOpen(false)}
          onClose={handleClose}
          onSelect={(selected) => {
            setDefaultWorkingDir(selected)
            setDirPickerOpen(false)
          }}
        />
      ) : (
        <>
          <div className="fb-schedule-dialog-head">
            <div style={{ minWidth: 0 }}>
              <div className="fb-schedule-dialog-title">
                {job ? `创建协作小队 · ${job.teamName}` : '创建协作小队'}
              </div>
              <div className="fb-schedule-dialog-sub">
                {job
                  ? '正在按模板自动创建并初始化小队成员，请勿关闭本窗口'
                  : '选择预置分工模板，批量新建飞书数字伙伴或复用已有伙伴（不修改复用伙伴的全局基础人设），自动落盘为持久化协作小队'}
              </div>
            </div>
            <button
              type="button"
              className="fb-icon-btn"
              aria-label="关闭"
              disabled={!canClose}
              onClick={handleClose}
            >
              <IconCloseOutlineRegular size={14} />
            </button>
          </div>

          {job ? (
            <>
              <div className="fb-schedule-dialog-body">
                <div className="fb-banner" style={{ margin: '0 0 8px' }}>
                  <div className="fb-row-desc" style={{ minWidth: 0, flex: 1 }}>
                    {job.stepMessage}
                  </div>
                </div>

                <div className="fb-team-progress-list">
                  {job.members.map((m) => (
                    <div key={m.roleKey} className="fb-team-progress-row">
                      <div className="fb-team-progress-main">
                        <StateDot
                          state={
                            m.status === 'ready'
                              ? 'done'
                              : m.status === 'failed'
                                ? 'error'
                                : m.status === 'creating'
                                  ? 'ongoing'
                                  : 'idle'
                          }
                        />
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div className="fb-collab-peer-row" style={{ justifyContent: 'flex-start', gap: 6 }}>
                            <span className="fb-collab-peer-name">{m.name}</span>
                            {m.isCoordinator && <Tag tone="info">主控</Tag>}
                            <Tag tone="neutral">{m.mode === 'existing' ? '复用' : '新建'}</Tag>
                          </div>
                          <div className={`fb-team-progress-sub${m.error ? ' fb-team-progress-err' : ''}`}>
                            {m.error || m.stepMessage}
                          </div>
                        </div>
                      </div>
                      {m.larkAppId && <span className="fb-mono fb-team-progress-sub">{m.larkAppId}</span>}
                    </div>
                  ))}
                </div>
              </div>

              <div className="fb-schedule-dialog-foot">
                {job.error ? <span className="fb-dialog-error">{job.error}</span> : null}
                {job.status === 'failed' && (
                  <Button variant="outline" onClick={() => setJob(null)}>
                    返回修改
                  </Button>
                )}
                {(job.status === 'succeeded' || job.status === 'partial_failed') &&
                  job.teamId &&
                  onOpenTeam && (
                    <Button
                      variant="outline"
                      onClick={() => {
                        const createdTeamId = job.teamId!
                        handleClose()
                        onOpenTeam(createdTeamId)
                      }}
                    >
                      配置协作小队
                    </Button>
                  )}
                <Button variant="primary" disabled={job.status === 'running'} onClick={handleClose}>
                  {job.status === 'running' ? '正在创建…' : '完成'}
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="fb-schedule-dialog-body">
                <SettingRow
                  title="协作模板"
                  desc={selectedTemplate?.summary || '选择预置小队分工模板，可按需微调成员名称与职责'}
                >
                  <SelectMenu
                    value={selectedTemplate?.id ?? ''}
                    options={templateOptions}
                    onChange={handleTemplateChange}
                  />
                </SettingRow>

                <SettingRow title="小队前缀" desc="自动拼入成员显示名称，例如「TL」→「TL · Leader」">
                  <TextField
                    value={teamPrefix}
                    onChange={handlePrefixChange}
                    placeholder="例如 TL、核心研发（留空使用角色名）"
                  />
                </SettingRow>

                {selectedTemplate && (
                  <TeamHopLimitRow
                    value={maxHops ?? selectedTemplate.defaultMaxHops}
                    onChange={setMaxHops}
                  />
                )}

                <SettingRow title="共享工作目录">
                  <DirectoryField
                    value={defaultWorkingDir}
                    onChange={setDefaultWorkingDir}
                    onBrowse={() => setDirPickerOpen(true)}
                  />
                </SettingRow>

                <AgentRuntimeFields
                  runtimeTitle="默认运行时"
                  value={{
                    agentPreset,
                    runtimeProfileId,
                    model,
                    reasoningEffort,
                  }}
                  runtimes={runtimes}
                  models={models}
                  profileRevision={profileRevision}
                  onProfilesChanged={onProfilesChanged}
                  onManageProfiles={(rt, pid) =>
                    setProfileView({ runtimeId: rt.id, ...(pid ? { initialProfileId: pid } : {}) })
                  }
                  onChange={(next) => {
                    setAgentPreset(next.agentPreset)
                    setRuntimeProfileId(next.runtimeProfileId ?? '')
                    setModel(next.model ?? '')
                    setReasoningEffort(next.reasoningEffort ?? '')
                  }}
                />

                <SettingRow title="绑定协作群" desc="可选；选定后自动为全队写入对等互信白名单与协作上限">
                  <SelectMenu value={bindChatId} options={chatOptions} onChange={setBindChatId} />
                </SettingRow>

                <GroupTitle>小队成员编排</GroupTitle>
                <div className="fb-collab-peer-list">
                  {members.map((m, idx) => (
                    <div key={m.roleKey} className="fb-collab-peer-item">
                      <div className="fb-collab-peer-row">
                        <div className="fb-collab-peer-info">
                          <span className="fb-collab-peer-name">{m.roleName}</span>
                          {m.isCoordinator && <Tag tone="info">主控</Tag>}
                        </div>
                        <div className="fb-team-member-source">
                          <SelectMenu
                            value={m.mode === 'existing' ? m.existingBotId : AUTO_CREATE_VALUE}
                            options={buildSourceOptions(idx)}
                            onChange={(val) =>
                              setMembers((prev) =>
                                switchMemberDraftSource(prev, idx, val, teamPrefix, bots),
                              )
                            }
                          />
                        </div>
                      </div>
                      <div className="fb-team-member-fields">
                        <input
                          type="text"
                          className="fb-field fb-collab-role-input"
                          value={m.name}
                          disabled={m.mode === 'existing'}
                          autoComplete="off"
                          spellCheck={false}
                          onChange={(e) => {
                            const nextName = e.target.value
                            setMembers((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, name: nextName, nameEdited: true } : item,
                              ),
                            )
                          }}
                          placeholder="伙伴显示名称"
                        />
                        <input
                          type="text"
                          className="fb-field fb-collab-role-input"
                          value={m.roleSummary}
                          maxLength={120}
                          autoComplete="off"
                          spellCheck={false}
                          onChange={(e) => {
                            const nextSummary = e.target.value
                            setMembers((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, roleSummary: nextSummary } : item,
                              ),
                            )
                          }}
                          placeholder="协作分工简述（写入群白名单）"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="fb-schedule-dialog-foot">
                {error ? (
                  <span className="fb-dialog-error">{error}</span>
                ) : needsAutoCreate && !isOpAuthenticated ? (
                  <button
                    type="button"
                    className="fb-inline-link"
                    style={{ marginRight: 'auto' }}
                    onClick={() => {
                      onClose()
                      onOpenAuth()
                    }}
                  >
                    批量新建需先完成渠道认证
                  </button>
                ) : null}
                <Button variant="outline" disabled={submitting} onClick={handleClose}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  disabled={submitting || !selectedTemplate || members.length < 2}
                  onClick={() => void handleStartCreate()}
                >
                  {submitting ? '启动中…' : `一键创建小队（${members.length} 人）`}
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </Modal>
  )
}
