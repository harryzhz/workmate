import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button,
  IconAlarmClockOutlineRegular,
  IconClockOutlineRegular,
  IconRefreshOutlineRegular,
  IconUsersOutlineRegular,
  StateDot,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives'
import { bridgeApi } from '../api.js'
import { SCHEDULE_DELIVERY_MODES, SCHEDULE_NOTIFY_ON, type Choice } from '../presets.js'
import { formatIsoTime } from '../state.js'
import type {
  BotRecord,
  GroupView,
  IdentityMemberSummary,
  ScheduleBinding,
  ScheduleHistoryPage,
  ScheduleTarget,
  ScheduleTimingInput,
  ScheduleView,
} from '../types.js'
import {
  formatScheduleOriginHintLabel,
  formatScheduleTargetChipLabel,
  resolveScheduleTargetDisplay,
} from './automation-target-format.js'
import { ConfigDialog, type ConfigSection } from './ConfigDialog.js'
import { DirectoryField, DirectoryPickerPanel } from './DirectoryPickerModal.js'
import { ChipToggles, GroupTitle, SelectMenu, SettingRow } from './fields.js'
import {
  buildTimingFromDraft,
  COMMON_TIME_ZONES,
  createNewScheduleRuleDraft,
  diffScheduleRulePatch,
  draftFromSchedule,
  validateScheduleRuleDraft,
  WEEKDAY_OPTIONS,
  type ScheduleFrequency,
  type ScheduleRuleDraft,
  type ScheduleRulePatchPayload,
} from './schedule-rule-model.js'

export type ScheduleDialogSection = 'rule' | 'notify' | 'history'

export type ScheduleEditorRequest =
  | { readonly mode: 'create' }
  | { readonly mode: 'edit'; readonly schedule: ScheduleView; readonly initialSection?: ScheduleDialogSection }

function encodeTarget(t: ScheduleTarget): string {
  return `${t.botId}\t${t.chatId}`
}

function decodeTarget(token: string): ScheduleTarget | null {
  const idx = token.indexOf('\t')
  if (idx <= 0) return null
  const botId = token.slice(0, idx)
  const chatId = token.slice(idx + 1)
  return botId && chatId ? { botId, chatId } : null
}

const FREQUENCY_CHOICES: readonly Choice<ScheduleFrequency>[] = [
  { value: 'daily', label: '每天' },
  { value: 'weekdays', label: '每个工作日（周一至周五）' },
  { value: 'weekly', label: '每周' },
  { value: 'monthly', label: '每月' },
  { value: 'hourly', label: '每小时' },
  { value: 'minutely', label: '每分钟' },
  { value: 'once', label: '单次定时' },
  { value: 'custom', label: '自定义（Cron / RRULE）' },
]

function intervalUnitLabel(freq: ScheduleFrequency): string {
  switch (freq) {
    case 'minutely':
      return '分钟'
    case 'hourly':
      return '小时'
    case 'daily':
      return '天'
    case 'weekly':
      return '周'
    case 'monthly':
      return '月'
    default:
      return ''
  }
}

function bindingEquals(
  a: Omit<ScheduleBinding, 'scheduleId'>,
  b: Omit<ScheduleBinding, 'scheduleId'>,
): boolean {
  if (
    a.enabled !== b.enabled ||
    a.deliveryMode !== b.deliveryMode ||
    a.notifyOn !== b.notifyOn ||
    Boolean(a.sendIntermediateMessages) !== Boolean(b.sendIntermediateMessages) ||
    Boolean(a.skipNonWorkdays) !== Boolean(b.skipNonWorkdays) ||
    (a.runAsUnionId ?? '') !== (b.runAsUnionId ?? '') ||
    Boolean(a.delegateCreatorIdentity) !== Boolean(b.delegateCreatorIdentity)
  ) {
    return false
  }
  if (a.targets.length !== b.targets.length) return false
  return a.targets.every((t, i) => t.botId === b.targets[i]?.botId && t.chatId === b.targets[i]?.chatId)
}

export function ScheduleEditorDialog({
  request,
  groups,
  bots,
  onClose,
  onCreate,
  onSaveEdit,
  onResetBinding,
  onOpenSession,
}: {
  request: ScheduleEditorRequest | null
  groups: readonly GroupView[]
  bots: readonly BotRecord[]
  onClose: () => void
  onCreate: (input: {
    title: string
    prompt: string
    timing: ScheduleTimingInput
    targetKind: 'new' | 'new_once'
    cwd?: string
    binding?: Omit<ScheduleBinding, 'scheduleId'>
  }) => Promise<void>
  onSaveEdit: (
    scheduleId: string,
    input: {
      rulePatch: ScheduleRulePatchPayload | null
      binding: Omit<ScheduleBinding, 'scheduleId'> | null
    },
  ) => Promise<void>
  onResetBinding?: (schedule: ScheduleView) => Promise<void>
  onOpenSession: (sessionId: string) => void
}) {
  const isEdit = request?.mode === 'edit'
  const editSchedule = request?.mode === 'edit' ? request.schedule : null
  const defaultBotCwd = bots[0]?.defaultWorkingDir ?? ''

  const [section, setSection] = useState<ScheduleDialogSection>('rule')
  const [ruleDraft, setRuleDraft] = useState<ScheduleRuleDraft>(() => createNewScheduleRuleDraft(defaultBotCwd))
  const [bindingDraft, setBindingDraft] = useState<Omit<ScheduleBinding, 'scheduleId'>>({
    enabled: false,
    targets: [],
    deliveryMode: 'chat',
    notifyOn: 'non_empty',
    sendIntermediateMessages: false,
    skipNonWorkdays: false,
    runAsUnionId: '',
    delegateCreatorIdentity: false,
  })
  const [initialBinding, setInitialBinding] = useState<Omit<ScheduleBinding, 'scheduleId'>>(bindingDraft)
  const [identityEnabled, setIdentityEnabled] = useState(false)
  const [identityMembers, setIdentityMembers] = useState<readonly IdentityMemberSummary[]>([])
  const [browsingDir, setBrowsingDir] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const requestKey = request
    ? request.mode === 'create'
      ? 'create'
      : `edit:${request.schedule.id}:${request.schedule.updatedAt ?? ''}:${request.initialSection ?? 'rule'}`
    : ''

  useEffect(() => {
    if (!request) return
    setError('')
    setBrowsingDir(null)
    if (request.mode === 'create') {
      setSection('rule')
      setRuleDraft(createNewScheduleRuleDraft(defaultBotCwd))
      const initial: Omit<ScheduleBinding, 'scheduleId'> = {
        enabled: false,
        targets: [],
        deliveryMode: 'chat',
        notifyOn: 'non_empty',
        sendIntermediateMessages: false,
        skipNonWorkdays: false,
        runAsUnionId: '',
        delegateCreatorIdentity: false,
      }
      setBindingDraft(initial)
      setInitialBinding(initial)
    } else {
      const s = request.schedule
      setSection(request.initialSection ?? 'rule')
      setRuleDraft(draftFromSchedule(s))
      const initial: Omit<ScheduleBinding, 'scheduleId'> = {
        enabled: s.configured ? s.binding.enabled : Boolean(s.inferredOrigin),
        targets: s.binding.targets,
        deliveryMode: s.binding.deliveryMode,
        notifyOn: s.binding.notifyOn,
        sendIntermediateMessages: Boolean(s.binding.sendIntermediateMessages),
        skipNonWorkdays: Boolean(s.binding.skipNonWorkdays),
        runAsUnionId: s.binding.runAsUnionId ?? '',
        delegateCreatorIdentity: Boolean(s.binding.delegateCreatorIdentity),
      }
      setBindingDraft(initial)
      setInitialBinding(initial)
    }
  }, [requestKey, defaultBotCwd])

  useEffect(() => {
    if (!request) return
    let active = true
    void Promise.all([
      bridgeApi.identityConfig().catch(() => null),
      bridgeApi.identityMembers().catch(() => [] as IdentityMemberSummary[]),
    ]).then(([cfgRes, members]) => {
      if (!active) return
      setIdentityEnabled(Boolean(cfgRes?.config?.enabled))
      setIdentityMembers(members.filter((m) => m.status === 'active'))
    })
    return () => {
      active = false
    }
  }, [requestKey])

  const identityChoices = useMemo<Choice<string>[]>(() => {
    const items: Choice<string>[] = [{ value: '', label: '自动（创建人 / 管理员）' }]
    for (const m of identityMembers) {
      items.push({ value: m.unionId, label: m.displayName || m.slug })
    }
    const currentRunAs = bindingDraft.runAsUnionId?.trim() || ''
    if (currentRunAs && !items.some((item) => item.value === currentRunAs)) {
      items.push({ value: currentRunAs, label: currentRunAs })
    }
    return items
  }, [identityMembers, bindingDraft.runAsUnionId])

  const timeZoneChoices = useMemo<Choice<string>[]>(() => {
    const items: Choice<string>[] = COMMON_TIME_ZONES.map((z) => ({ value: z.value, label: z.label }))
    if (ruleDraft.timeZone && !items.some((z) => z.value === ruleDraft.timeZone)) {
      items.unshift({ value: ruleDraft.timeZone, label: ruleDraft.timeZone })
    }
    return items
  }, [ruleDraft.timeZone])

  const targetChoices = useMemo<Choice<'new' | 'new_once' | 'session'>[]>(() => {
    const list: Choice<'new' | 'new_once' | 'session'>[] = []
    if (editSchedule?.target?.kind === 'session') {
      list.push({ value: 'session', label: '当前关联会话', desc: '每次执行继续投递到已有会话' })
    }
    list.push(
      { value: 'new', label: '每次新建会话', desc: '每次执行开启独立会话，互不干扰上下文' },
      { value: 'new_once', label: '创建并复用同一会话', desc: '首次执行创建会话，后续持续复用' },
    )
    return list
  }, [editSchedule?.target?.kind])

  const { groupChoices, targetMetaByToken } = useMemo(() => {
    const multiBot = bots.length > 1
    const botNameById = new Map(bots.map((b) => [b.id, b.name]))
    const known = new Map<string, Choice<string>>()
    const meta = new Map<string, ScheduleTarget>()
    for (const g of groups) {
      const target: ScheduleTarget = {
        botId: g.botId,
        chatId: g.chatId,
        chatType: 'group',
        ...(g.chatName ? { chatName: g.chatName } : {}),
      }
      const val = encodeTarget(target)
      meta.set(val, target)
      known.set(val, { value: val, label: multiBot ? `${g.chatName}（${g.botName}）` : g.chatName })
    }
    if (editSchedule?.inferredOrigin) {
      const origin = editSchedule.inferredOrigin
      const target: ScheduleTarget = {
        botId: origin.botId,
        chatId: origin.chatId,
        ...(origin.chatType ? { chatType: origin.chatType } : {}),
        ...(origin.chatName ? { chatName: origin.chatName } : {}),
        ...(origin.userOpenId ? { userOpenId: origin.userOpenId } : {}),
        ...(origin.userName ? { userName: origin.userName } : {}),
      }
      const val = encodeTarget(target)
      if (!meta.has(val)) meta.set(val, target)
      if (!known.has(val)) {
        const display = resolveScheduleTargetDisplay(target, groups, origin)
        known.set(val, {
          value: val,
          label: formatScheduleTargetChipLabel(
            display,
            origin.botName || botNameById.get(origin.botId),
            multiBot,
          ),
        })
      }
    }
    for (const t of [...(editSchedule?.binding.targets ?? []), ...bindingDraft.targets]) {
      const val = encodeTarget(t)
      if (!meta.has(val)) meta.set(val, t)
      if (!known.has(val)) {
        const display = resolveScheduleTargetDisplay(t, groups, editSchedule?.inferredOrigin)
        known.set(val, {
          value: val,
          label: formatScheduleTargetChipLabel(display, botNameById.get(t.botId), multiBot),
        })
      }
    }
    return { groupChoices: [...known.values()], targetMetaByToken: meta }
  }, [groups, bots, editSchedule, bindingDraft.targets])

  const sections = useMemo<readonly ConfigSection<ScheduleDialogSection>[]>(() => {
    const base: ConfigSection<ScheduleDialogSection>[] = [
      { key: 'rule', label: '任务规则', icon: <IconAlarmClockOutlineRegular size={15} /> },
      { key: 'notify', label: '飞书通知', icon: <IconUsersOutlineRegular size={15} /> },
    ]
    if (isEdit) {
      base.push({ key: 'history', label: '执行记录', icon: <IconClockOutlineRegular size={15} /> })
    }
    return base
  }, [isEdit])

  if (!request) return null

  const originHint = editSchedule?.inferredOrigin
  const selectedTokens = bindingDraft.targets.map(encodeTarget)
  const needsInterval = ['minutely', 'hourly', 'daily', 'weekly', 'monthly'].includes(ruleDraft.frequency)
  const needsClock = ['once', 'daily', 'weekdays', 'weekly', 'monthly'].includes(ruleDraft.frequency)
  const needsTimeZone =
    ruleDraft.frequency !== 'custom' ||
    (Boolean(ruleDraft.customRule.trim()) && !ruleDraft.customRule.trimStart().startsWith('DTSTART'))

  const updateRule = (patch: Partial<ScheduleRuleDraft>) => {
    setRuleDraft((prev) => ({ ...prev, ...patch }))
  }

  const handleSave = async () => {
    const ruleErr = validateScheduleRuleDraft(ruleDraft)
    if (ruleErr) {
      setSection('rule')
      setError(ruleErr)
      return
    }
    if (
      bindingDraft.delegateCreatorIdentity &&
      !bindingDraft.runAsUnionId?.trim() &&
      !editSchedule?.binding.createdByUnionId?.trim()
    ) {
      setSection('rule')
      setError('开启同机协作透传执行身份前，请先在「执行身份」中指定成员（无创建人记录时不会回退到管理员）')
      return
    }
    if (bindingDraft.enabled && bindingDraft.targets.length === 0 && !originHint) {
      setSection('notify')
      setError('请至少选择一个通知对象，或关闭飞书通知')
      return
    }

    setSaving(true)
    setError('')
    try {
      if (request.mode === 'create') {
        const timing = buildTimingFromDraft(ruleDraft)
        const shouldSendBinding =
          bindingDraft.enabled ||
          Boolean(bindingDraft.runAsUnionId?.trim()) ||
          Boolean(bindingDraft.delegateCreatorIdentity)
        await onCreate({
          title: ruleDraft.title.trim(),
          prompt: ruleDraft.prompt.trim(),
          timing,
          targetKind: ruleDraft.targetKind === 'new_once' ? 'new_once' : 'new',
          ...(ruleDraft.cwd.trim() ? { cwd: ruleDraft.cwd.trim() } : {}),
          ...(shouldSendBinding ? { binding: bindingDraft } : {}),
        })
      } else {
        const s = request.schedule
        const rulePatch = diffScheduleRulePatch(ruleDraft, s)
        const bindingChanged = !bindingEquals(bindingDraft, initialBinding)
        if (rulePatch || bindingChanged) {
          await onSaveEdit(s.id, {
            rulePatch,
            binding: bindingChanged
              ? {
                  ...bindingDraft,
                  runAsUnionId: bindingDraft.runAsUnionId ?? '',
                  delegateCreatorIdentity: Boolean(bindingDraft.delegateCreatorIdentity),
                }
              : null,
          })
        }
      }
      onClose()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const dialogTitle = isEdit ? editSchedule?.title || '编辑定时任务' : '新建定时任务'

  return (
    <ConfigDialog
      open
      title={dialogTitle}
      sections={sections}
      active={section}
      onSectionChange={setSection}
      onClose={onClose}
      onSave={() => void handleSave()}
      saving={saving}
      saveLabel={isEdit ? '保存' : '创建'}
      error={error}
      subview={
        browsingDir !== null
          ? {
              title: '选择工作目录',
              onBack: () => setBrowsingDir(null),
              content: (
                <DirectoryPickerPanel
                  initialPath={browsingDir}
                  backLabel={dialogTitle}
                  onBack={() => setBrowsingDir(null)}
                  onClose={onClose}
                  onSelect={(selected) => {
                    updateRule({ cwd: selected })
                    setBrowsingDir(null)
                  }}
                />
              ),
            }
          : null
      }
    >
      {section === 'rule' && (
        <>
          <SettingRow title="任务名称">
            <input
              type="text"
              className="fb-field"
              maxLength={120}
              placeholder="例如：每日服务巡检"
              value={ruleDraft.title}
              onChange={(e) => updateRule({ title: e.target.value })}
            />
          </SettingRow>

          <SettingRow title="执行指令" stack>
            <textarea
              className="fb-textarea fb-textarea-compact"
              rows={3}
              placeholder="描述任务触发后要执行的操作与输出要求"
              value={ruleDraft.prompt}
              onChange={(e) => updateRule({ prompt: e.target.value })}
            />
          </SettingRow>

          <GroupTitle>触发规则</GroupTitle>

          <SettingRow title="重复频次">
            <SelectMenu
              value={ruleDraft.frequency}
              options={FREQUENCY_CHOICES}
              onChange={(nextFreq) => {
                if (nextFreq === 'weekdays') {
                  updateRule({ frequency: 'weekdays', interval: 1, weekdays: [1, 2, 3, 4, 5] })
                } else {
                  updateRule({ frequency: nextFreq })
                }
              }}
            />
          </SettingRow>

          {needsInterval && (
            <SettingRow title="重复间隔">
              <span className="fb-field-suffix">
                <input
                  type="number"
                  min={1}
                  step={1}
                  className="fb-field"
                  value={ruleDraft.interval}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10)
                    updateRule({ interval: Number.isFinite(parsed) && parsed > 0 ? parsed : 1 })
                  }}
                />
                <span>{intervalUnitLabel(ruleDraft.frequency)}</span>
              </span>
            </SettingRow>
          )}

          {ruleDraft.frequency === 'weekly' && (
            <SettingRow title="执行星期">
              <div className="fb-weekday-group" role="group" aria-label="执行星期">
                {WEEKDAY_OPTIONS.map((w) => {
                  const selected = ruleDraft.weekdays.includes(w.value)
                  return (
                    <button
                      key={w.value}
                      type="button"
                      className="fb-weekday-btn"
                      aria-pressed={selected}
                      title={w.label}
                      onClick={() => {
                        const next = selected
                          ? ruleDraft.weekdays.filter((d) => d !== w.value)
                          : [...ruleDraft.weekdays, w.value].sort((a, b) => a - b)
                        updateRule({ weekdays: next })
                      }}
                    >
                      {w.short}
                    </button>
                  )
                })}
              </div>
            </SettingRow>
          )}

          {ruleDraft.frequency === 'monthly' && (
            <SettingRow title="每月日期" desc="当月天数不足时自动在该月最后一天执行">
              <span className="fb-field-suffix">
                <input
                  type="number"
                  min={1}
                  max={31}
                  step={1}
                  className="fb-field"
                  value={ruleDraft.monthDay}
                  onChange={(e) => {
                    const parsed = Number.parseInt(e.target.value, 10)
                    const clamped = Number.isFinite(parsed) ? Math.max(1, Math.min(31, parsed)) : 1
                    updateRule({ monthDay: clamped })
                  }}
                />
                <span>日</span>
              </span>
            </SettingRow>
          )}

          {ruleDraft.frequency === 'once' && (
            <SettingRow title="执行日期">
              <input
                type="date"
                className="fb-field fb-native-picker"
                value={ruleDraft.date}
                onChange={(e) => updateRule({ date: e.target.value })}
              />
            </SettingRow>
          )}

          {needsClock && (
            <SettingRow title="执行时间">
              <input
                type="time"
                className="fb-field fb-native-picker"
                value={ruleDraft.time}
                onChange={(e) => updateRule({ time: e.target.value })}
              />
            </SettingRow>
          )}

          {ruleDraft.frequency === 'custom' && (
            <SettingRow
              title="自定义表达式"
              desc="支持 5 段 Cron（如 30 9 * * 1-5）或 RFC 5545 DTSTART/RRULE"
              stack
            >
              <textarea
                className="fb-textarea fb-textarea-compact fb-mono-textarea"
                rows={3}
                placeholder="30 9 * * 1-5"
                value={ruleDraft.customRule}
                onChange={(e) => updateRule({ customRule: e.target.value })}
              />
            </SettingRow>
          )}

          {needsTimeZone && (
            <SettingRow title="时区">
              <SelectMenu
                value={ruleDraft.timeZone}
                options={timeZoneChoices}
                onChange={(timeZone) => updateRule({ timeZone })}
              />
            </SettingRow>
          )}

          <GroupTitle>执行环境</GroupTitle>

          <SettingRow title="会话策略">
            <SelectMenu
              value={ruleDraft.targetKind}
              options={targetChoices}
              onChange={(targetKind) =>
                updateRule({
                  targetKind,
                  sessionId:
                    targetKind === 'session' && editSchedule?.target?.kind === 'session'
                      ? editSchedule.target.sessionId
                      : ruleDraft.sessionId,
                })
              }
            />
          </SettingRow>

          {ruleDraft.targetKind !== 'session' && (
            <SettingRow title="工作目录" desc="留空则使用默认工作区目录">
              <DirectoryField
                value={ruleDraft.cwd}
                onChange={(cwd) => updateRule({ cwd })}
                placeholder="使用默认工作区"
                browseSeed={ruleDraft.cwd || defaultBotCwd || '~'}
                onBrowse={(initialPath) => setBrowsingDir(initialPath)}
              />
            </SettingRow>
          )}

          {(identityEnabled ||
            Boolean(bindingDraft.runAsUnionId?.trim()) ||
            Boolean(bindingDraft.delegateCreatorIdentity)) && (
            <SettingRow
              title="执行身份"
              desc={
                editSchedule?.binding.createdByName
                  ? `创建人：${editSchedule.binding.createdByName}；自动模式优先使用创建人身份，否则使用智能体管理员`
                  : '自动模式优先使用创建人身份，无创建人时使用智能体管理员'
              }
            >
              <SelectMenu
                value={bindingDraft.runAsUnionId ?? ''}
                options={identityChoices}
                onChange={(runAsUnionId) =>
                  setBindingDraft((prev) => ({ ...prev, runAsUnionId }))
                }
              />
            </SettingRow>
          )}

          {(identityEnabled || Boolean(bindingDraft.delegateCreatorIdentity)) && (
            <SettingRow
              title="同机协作透传执行身份"
              desc="开启后，同机交棒或快问伙伴时将透传显式执行身份（指定成员或任务创建人，不回退管理员），审计标记为定时委派；跨机不透传"
            >
              <Switch
                label="同机协作透传执行身份"
                checked={Boolean(bindingDraft.delegateCreatorIdentity)}
                onChange={(delegateCreatorIdentity) =>
                  setBindingDraft((prev) => {
                    const nextRunAs =
                      delegateCreatorIdentity &&
                      !prev.runAsUnionId?.trim() &&
                      !editSchedule?.binding.createdByUnionId?.trim() &&
                      identityMembers.length === 1
                        ? identityMembers[0]!.unionId
                        : prev.runAsUnionId
                    return { ...prev, delegateCreatorIdentity, runAsUnionId: nextRunAs }
                  })
                }
              />
            </SettingRow>
          )}
        </>
      )}

      {section === 'notify' && (
        <>
          <SettingRow title="启用飞书通知" desc="任务执行完成后将结果自动推送到指定飞书群聊或私聊">
            <Switch
              label="启用飞书通知"
              checked={bindingDraft.enabled}
              onChange={(enabled) => setBindingDraft((prev) => ({ ...prev, enabled }))}
            />
          </SettingRow>

          {bindingDraft.enabled && (
            <>
              <SettingRow
                title="通知对象"
                desc={
                  originHint
                    ? `未勾选时默认回传至「${formatScheduleOriginHintLabel(originHint, groups)}」`
                    : undefined
                }
                stack
              >
                {groupChoices.length === 0 ? (
                  <div className="fb-row-desc">暂无可选通知对象，请先在「控制台 → 协作空间」同步群聊</div>
                ) : (
                  <ChipToggles
                    values={selectedTokens}
                    options={groupChoices}
                    onChange={(next) =>
                      setBindingDraft((prev) => ({
                        ...prev,
                        targets: next
                          .map((token) => targetMetaByToken.get(token) ?? decodeTarget(token))
                          .filter((v): v is ScheduleTarget => Boolean(v)),
                      }))
                    }
                  />
                )}
              </SettingRow>

              <SettingRow title="推送方式">
                <SelectMenu
                  value={bindingDraft.deliveryMode}
                  options={SCHEDULE_DELIVERY_MODES}
                  onChange={(deliveryMode) => setBindingDraft((prev) => ({ ...prev, deliveryMode }))}
                />
              </SettingRow>

              <SettingRow title="推送时机">
                <SelectMenu
                  value={bindingDraft.notifyOn}
                  options={SCHEDULE_NOTIFY_ON}
                  onChange={(notifyOn) => setBindingDraft((prev) => ({ ...prev, notifyOn }))}
                />
              </SettingRow>

              <SettingRow title="发送中间过程消息" desc="执行过程中的阶段说明实时推送">
                <Switch
                  label="发送中间过程消息"
                  checked={Boolean(bindingDraft.sendIntermediateMessages)}
                  onChange={(sendIntermediateMessages) =>
                    setBindingDraft((prev) => ({ ...prev, sendIntermediateMessages }))
                  }
                />
              </SettingRow>

              <SettingRow
                title="非工作日免打扰"
                desc="周末或法定节假日不推送飞书通知（调休补班按工作日处理）"
              >
                <Switch
                  label="非工作日免打扰"
                  checked={Boolean(bindingDraft.skipNonWorkdays)}
                  onChange={(skipNonWorkdays) =>
                    setBindingDraft((prev) => ({ ...prev, skipNonWorkdays }))
                  }
                />
              </SettingRow>
            </>
          )}

          {isEdit && editSchedule?.configured && onResetBinding && (
            <SettingRow title="重置通知设置" desc="清除手动绑定的通知对象与推送策略，恢复默认">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  void onResetBinding(editSchedule).then(() => onClose())
                }}
              >
                恢复默认
              </Button>
            </SettingRow>
          )}
        </>
      )}

      {section === 'history' && isEdit && editSchedule && (
        <ScheduleHistorySection
          scheduleId={editSchedule.id}
          latestMessageId={editSchedule.lastDeliveryMessageId}
          onOpenSession={(sid) => {
            onClose()
            onOpenSession(sid)
          }}
        />
      )}
    </ConfigDialog>
  )
}

function ScheduleHistorySection({
  scheduleId,
  latestMessageId,
  onOpenSession,
}: {
  scheduleId: string
  latestMessageId?: string
  onOpenSession: (sessionId: string) => void
}) {
  const [page, setPage] = useState<ScheduleHistoryPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [expandedIds, setExpandedIds] = useState<ReadonlySet<string>>(() => new Set())

  const load = useCallback(
    async (before?: string) => {
      setLoading(true)
      setError('')
      try {
        const res = await bridgeApi.scheduleHistory(scheduleId, { limit: 20, ...(before ? { before } : {}) })
        setPage((prev) => {
          if (!before || !prev) return res
          const seen = new Set(prev.records.map((r) => r.messageId))
          const merged = [...prev.records]
          for (const rec of res.records) {
            if (!seen.has(rec.messageId)) {
              seen.add(rec.messageId)
              merged.push(rec)
            }
          }
          return { ...res, records: merged }
        })
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setLoading(false)
      }
    },
    [scheduleId],
  )

  useEffect(() => {
    void load()
  }, [load, latestMessageId])

  const toggleExpand = (messageId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev)
      if (next.has(messageId)) next.delete(messageId)
      else next.add(messageId)
      return next
    })
  }

  return (
    <div className="fb-history-section">
      <div className="fb-history-bar">
        <span className="fb-row-desc">
          {page
            ? `保留最近 ${page.retention.days} 天、最多 ${page.retention.records} 条记录`
            : '正在加载执行记录…'}
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon={<IconRefreshOutlineRegular size={14} />}
          disabled={loading}
          onClick={() => void load()}
        >
          刷新
        </Button>
      </div>

      {error && (
        <div className="fb-history-empty">
          <div className="fb-dialog-error">{error}</div>
          <Button size="sm" variant="outline" onClick={() => void load()}>
            重试
          </Button>
        </div>
      )}

      {!error && loading && !page && (
        <div className="fb-history-empty">
          <StateDot state="ongoing" />
          <span>加载中…</span>
        </div>
      )}

      {!error && !loading && page && page.records.length === 0 && (
        <div className="fb-history-empty">暂无执行记录</div>
      )}

      {page && page.records.length > 0 && (
        <div className="fb-history-list">
          {page.records.map((rec) => {
            const expanded = expandedIds.has(rec.messageId)
            const hasLongPrompt = Boolean(rec.prompt && rec.prompt.length > 100)
            return (
              <div key={rec.messageId} className="fb-history-item">
                <div className="fb-history-head">
                  <div className="fb-history-time">
                    <StateDot state="done" />
                    <span>{formatIsoTime(rec.deliveredAt || rec.scheduledAt)}</span>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => onOpenSession(rec.targetSessionId)}
                  >
                    查看会话
                  </Button>
                </div>
                {rec.prompt && (
                  <div className="fb-history-prompt-wrap">
                    <p
                      className="fb-history-prompt"
                      data-expanded={expanded ? 'true' : undefined}
                    >
                      {rec.prompt}
                    </p>
                    {hasLongPrompt && (
                      <button
                        type="button"
                        className="fb-link-btn"
                        onClick={() => toggleExpand(rec.messageId)}
                      >
                        {expanded ? '收起' : '展开'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}

      {page?.nextBefore && !error && (
        <div className="fb-history-more">
          <Button size="sm" variant="outline" disabled={loading} onClick={() => void load(page.nextBefore)}>
            {loading ? '加载中…' : '加载更多'}
          </Button>
        </div>
      )}

      {page?.earlierRecordsPruned && !page.nextBefore && !loading && (
        <div className="fb-history-pruned">更早的执行记录已按留存规则自动清理</div>
      )}
    </div>
  )
}
