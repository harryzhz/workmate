import { useMemo, useState } from 'react'
import {
  Button,
  IconChevronRightOutlineRegular,
  IconUsersOutlineRegular,
  Menu,
  Switch,
  Tag,
  type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import {
  Avatar,
  FilterTabs,
  ListFilterBar,
  OverflowMenu,
  resolveEffectiveBotId,
  type SelectOption,
} from '../components/fields.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from '../components/options.js'
import { choiceLabel, REPLY_MODES, TRIGGER_MODES } from '../presets.js'
import type {
  BotRecord,
  CollabTeamConfig,
  CollabTeamGroupBinding,
  GroupView,
  ModelGroup,
  RuntimeOption,
} from '../types.js'
import {
  buildGroupedChats,
  countGroupedChatsByTab,
  filterGroupedChats,
  type GroupedChatItem,
  type GroupFilterTab,
} from './groups-grouping-model.js'

export interface GroupActions {
  edit: (group: GroupView) => void
  setEnabled: (group: GroupView, enabled: boolean) => void
  reset: (group: GroupView) => void
  remove: (group: GroupView) => void
  openTeamGroup?: (teamId: string, chatId: string) => void
  bindTeamToChat?: (teamId: string, chatId: string, forceReplace?: boolean) => void
  unbindTeamFromChat?: (teamId: string, chatId: string) => void
  batchSetChatEnabled?: (groups: readonly GroupView[], enabled: boolean) => void
}

/**
 * Build overflow menu entries for a group row.
 * When the bot is still in the chat, deleting the override resets it to defaults;
 * when the bot is no longer in the chat, deleting the override removes the stale record.
 */
export function buildGroupMenuItems(
  group: Pick<GroupView, 'configured' | 'inChat'>,
  handlers: {
    readonly copyChatId: () => void
    readonly reset: () => void
    readonly remove: () => void
  },
): (MenuEntry & { onSelect?: () => void })[] {
  const items: (MenuEntry & { onSelect?: () => void })[] = [
    { id: 'copy', label: '复制 Chat ID', onSelect: handlers.copyChatId },
  ]
  if (group.configured) {
    items.push(
      { type: 'separator', id: 'sep' },
      group.inChat
        ? { id: 'reset', label: '恢复默认配置', danger: true, onSelect: handlers.reset }
        : { id: 'delete', label: '删除记录', danger: true, onSelect: handlers.remove },
    )
  }
  return items
}

export interface GroupChatFilterOption {
  readonly chatId: string
  readonly chatName: string
  readonly configured: boolean
}

/**
 * Deduplicate groups by `chatId` into sorted filter options matching the list order
 * (configured groups first, then alphabetical by display name).
 * When `botId` is non-empty, only groups joined by that bot are included.
 */
export function collectGroupChatOptions(
  groups: readonly GroupView[],
  botId = '',
): GroupChatFilterOption[] {
  const knownNames = new Map<string, string>()
  for (const g of groups) {
    const trimmed = g.chatName.trim()
    if (g.chatId && trimmed && trimmed !== g.chatId && !knownNames.has(g.chatId)) {
      knownNames.set(g.chatId, trimmed)
    }
  }

  const byChatId = new Map<string, GroupChatFilterOption>()
  for (const g of groups) {
    if (botId && g.botId !== botId) continue
    if (!g.chatId) continue
    const trimmedName = g.chatName.trim()
    const displayName =
      (trimmedName && trimmedName !== g.chatId ? trimmedName : knownNames.get(g.chatId)) ||
      trimmedName ||
      g.chatId
    const existing = byChatId.get(g.chatId)
    if (!existing) {
      byChatId.set(g.chatId, {
        chatId: g.chatId,
        chatName: displayName,
        configured: g.configured,
      })
      continue
    }
    if (!existing.configured && g.configured) {
      byChatId.set(g.chatId, {
        ...existing,
        configured: true,
      })
    }
  }
  return [...byChatId.values()].sort((a, b) => {
    if (a.configured !== b.configured) return a.configured ? -1 : 1
    return a.chatName.localeCompare(b.chatName, 'zh-CN')
  })
}

/**
 * Clamp a selected chat filter ID against the currently available chat options.
 * Falls back to `''` ("全部群聊") when the selected group is absent.
 */
export function resolveEffectiveChatId(
  chatId: string,
  chats: readonly { readonly chatId: string }[],
): string {
  if (!chatId) return ''
  return chats.some((c) => c.chatId === chatId) ? chatId : ''
}

/**
 * Build `<SelectMenu>` options for the group filter.
 * Only attaches `desc` (`chatId`) when multiple distinct groups share the same display name.
 */
export function buildGroupChatSelectOptions(
  chats: readonly GroupChatFilterOption[],
): SelectOption<string>[] {
  const nameCounts = new Map<string, number>()
  for (const c of chats) {
    nameCounts.set(c.chatName, (nameCounts.get(c.chatName) ?? 0) + 1)
  }
  return [
    { value: '', label: '全部群聊' },
    ...chats.map((c) => ({
      value: c.chatId,
      label: c.chatName,
      searchText: c.chatId,
      ...((nameCounts.get(c.chatName) ?? 0) > 1 ? { desc: c.chatId } : {}),
    })),
  ]
}

export function filterGroups(
  groups: readonly GroupView[],
  botId: string,
  chatId: string,
  query: string,
): GroupView[] {
  const q = query.trim().toLowerCase()
  return groups.filter((g) => {
    if (botId && g.botId !== botId) return false
    if (chatId && g.chatId !== chatId) return false
    if (!q) return true
    return (
      g.chatName.toLowerCase().includes(q) ||
      g.chatId.toLowerCase().includes(q) ||
      g.botName.toLowerCase().includes(q)
    )
  })
}

function QuickBindTeamTrigger({
  teams,
  onSelectTeam,
}: {
  teams: readonly CollabTeamConfig[]
  onSelectTeam: (teamId: string) => void
}) {
  const [open, setOpen] = useState(false)
  if (teams.length === 0) return null
  if (teams.length === 1) {
    const only = teams[0]!
    return (
      <Button size="sm" variant="ghost" onClick={() => onSelectTeam(only.id)}>
        绑定小队
      </Button>
    )
  }
  const items: MenuEntry[] = teams.map((t) => ({
    id: t.id,
    label: `${t.name}（${t.members.length} 人）`,
  }))
  return (
    <Menu
      open={open}
      onClose={() => setOpen(false)}
      items={items}
      onSelect={(id) => {
        setOpen(false)
        onSelectTeam(id)
      }}
      align="end"
      portal
      anchor={
        <Button size="sm" variant="ghost" onClick={() => setOpen((v) => !v)}>
          绑定小队
        </Button>
      }
    />
  )
}

function buildChatHeaderMenuItems(
  chat: GroupedChatItem,
  teams: readonly CollabTeamConfig[],
  actions: GroupActions,
): (MenuEntry & { onSelect?: () => void })[] {
  const items: (MenuEntry & { onSelect?: () => void })[] = [
    {
      id: 'copy-chat-id',
      label: '复制 Chat ID',
      onSelect: () => void navigator.clipboard?.writeText(chat.chatId),
    },
  ]

  const inChatGroups = chat.rows
    .filter((r) => r.kind === 'present' && r.group.inChat)
    .map((r) => (r.kind === 'present' ? r.group : null))
    .filter((g): g is GroupView => Boolean(g))

  if (actions.batchSetChatEnabled && inChatGroups.length > 0) {
    const hasDisabled = inChatGroups.some((g) => !g.config.enabled)
    const hasEnabled = inChatGroups.some((g) => g.config.enabled)
    if (hasDisabled || hasEnabled) {
      items.push({ type: 'separator', id: 'sep-batch' })
      if (hasDisabled) {
        items.push({
          id: 'enable-all',
          label: '全部启用本群响应',
          onSelect: () => actions.batchSetChatEnabled?.(inChatGroups, true),
        })
      }
      if (hasEnabled) {
        items.push({
          id: 'disable-all',
          label: '全部停用本群响应',
          onSelect: () => actions.batchSetChatEnabled?.(inChatGroups, false),
        })
      }
    }
  }

  if (actions.bindTeamToChat && teams.length > 0) {
    const eligibleTeams = teams.filter((t) => t.members.length >= 2 && t.id !== chat.team?.id)
    if (eligibleTeams.length > 0 || (chat.team && actions.unbindTeamFromChat)) {
      items.push({ type: 'separator', id: 'sep-team' })
    }
    for (const t of eligibleTeams) {
      items.push({
        id: `bind-${t.id}`,
        label: chat.team ? `切换小队为「${t.name}」` : `绑定到「${t.name}」`,
        onSelect: () => actions.bindTeamToChat?.(t.id, chat.chatId, Boolean(chat.team)),
      })
    }
    if (chat.team && actions.unbindTeamFromChat) {
      const boundTeamId = chat.team.id
      items.push({
        id: 'unbind-team',
        label: `解绑「${chat.team.name}」`,
        danger: true,
        onSelect: () => actions.unbindTeamFromChat?.(boundTeamId, chat.chatId),
      })
    }
  }

  return items
}

export function GroupsView({
  groups,
  bots,
  collabTeams = [],
  collabTeamBindings = [],
  runtimes,
  models,
  actions,
}: {
  groups: readonly GroupView[]
  bots: readonly BotRecord[]
  collabTeams?: readonly CollabTeamConfig[]
  collabTeamBindings?: readonly CollabTeamGroupBinding[]
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  actions: GroupActions
}) {
  const [filterTab, setFilterTab] = useState<GroupFilterTab>('all')
  const [query, setQuery] = useState('')
  const [botId, setBotId] = useState('')
  const [expandedChats, setExpandedChats] = useState<ReadonlySet<string>>(() => new Set())
  const effectiveBotId = resolveEffectiveBotId(botId, bots)

  const groupedChats = useMemo(
    () =>
      buildGroupedChats({
        groups,
        bots,
        collabTeams,
        collabTeamBindings,
      }),
    [groups, bots, collabTeams, collabTeamBindings],
  )
  const counts = useMemo(() => countGroupedChatsByTab(groupedChats), [groupedChats])
  const visibleChats = useMemo(
    () => filterGroupedChats(groupedChats, { filterTab, botId: effectiveBotId, query }),
    [groupedChats, filterTab, effectiveBotId, query],
  )

  const eligibleTeams = useMemo(
    () => collabTeams.filter((t) => t.members.length >= 2),
    [collabTeams],
  )

  const autoExpand = Boolean(query.trim() || effectiveBotId)
  const allExpanded =
    visibleChats.length > 0 &&
    visibleChats.every((c) => autoExpand || expandedChats.has(c.chatId))

  const toggleChat = (chatId: string) => {
    setExpandedChats((prev) => {
      const next = new Set(prev)
      if (next.has(chatId)) next.delete(chatId)
      else next.add(chatId)
      return next
    })
  }

  const toggleExpandAll = () => {
    if (allExpanded) {
      setExpandedChats(new Set())
      return
    }
    setExpandedChats(new Set(visibleChats.map((c) => c.chatId)))
  }

  return (
    <>
      <div className="fb-view-bar">
        <FilterTabs<GroupFilterTab>
          label="协作空间筛选"
          value={filterTab}
          options={[
            { value: 'all', label: '全部', count: counts.all },
            { value: 'team', label: '已绑小队', count: counts.team },
            { value: 'enabled', label: '响应中', count: counts.enabled },
          ]}
          onChange={setFilterTab}
        />
        {visibleChats.length > 0 && !autoExpand && (
          <div className="fb-view-bar-right">
            <Button size="sm" variant="ghost" onClick={toggleExpandAll}>
              {allExpanded ? '全部折叠' : '全部展开'}
            </Button>
          </div>
        )}
      </div>

      <ListFilterBar
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder={
          bots.length > 1
            ? '搜索群名称、协作小队、数字伙伴、角色或 Chat ID'
            : '搜索群名称、协作小队或 Chat ID'
        }
        bots={bots}
        botId={effectiveBotId}
        onBotIdChange={setBotId}
      />

      <div className="fb-card fb-list">
        {visibleChats.length === 0 && (
          <div className="fb-empty">
            {groups.length === 0
              ? '把数字伙伴拉进飞书群后，点击「同步协作群」即可在这里配置'
              : '没有匹配的协作群'}
          </div>
        )}
        {visibleChats.map((chat) => {
          const isOpen = autoExpand || expandedChats.has(chat.chatId)
          const metaParts = [
            `${chat.enabledCount}/${chat.totalPresentCount} 响应中`,
            chat.effectiveWorkspaceSummary ? `工作区 ${chat.effectiveWorkspaceSummary}` : null,
            chat.maxHops ? `上限 ${chat.maxHops} 轮` : null,
            chat.activeSessionCount > 0 ? `${chat.activeSessionCount} 个活跃会话` : null,
          ].filter(Boolean)

          return (
            <div key={chat.chatId} className="fb-grp-block">
              <div
                className="fb-grp-header"
                onClick={() => toggleChat(chat.chatId)}
              >
                <button
                  type="button"
                  className="fb-grp-chevron"
                  data-open={isOpen ? 'true' : 'false'}
                  aria-label={isOpen ? `折叠 ${chat.chatName}` : `展开 ${chat.chatName}`}
                  aria-expanded={isOpen}
                  onClick={(e) => {
                    e.stopPropagation()
                    toggleChat(chat.chatId)
                  }}
                >
                  <IconChevronRightOutlineRegular size={14} />
                </button>
                <Avatar src={chat.avatar} name={chat.chatName} kind="group" />
                <div className="fb-item-main">
                  <div className="fb-item-title">
                    <span title={chat.chatName}>{chat.chatName}</span>
                    {chat.team && chat.binding ? (
                      <button
                        type="button"
                        className="fb-tag-btn"
                        title="点击查看或调整小队在本群的设定"
                        onClick={(e) => {
                          e.stopPropagation()
                          actions.openTeamGroup?.(chat.team!.id, chat.chatId)
                        }}
                      >
                        <IconUsersOutlineRegular size={12} />
                        <span>{chat.team.name}</span>
                      </button>
                    ) : chat.collabMode === 'auto_local' ? (
                      <Tag tone="neutral">自动协作</Tag>
                    ) : chat.collabMode === 'manual' ? (
                      <Tag tone="neutral">手动协作</Tag>
                    ) : null}
                    {chat.team && chat.binding && !chat.binding.enabled && (
                      <Tag tone="neutral">小队已暂停</Tag>
                    )}
                    {chat.missingMemberCount > 0 && (
                      <Tag tone="warning">{chat.missingMemberCount} 位成员未入群</Tag>
                    )}
                  </div>
                  <div className="fb-item-meta">{metaParts.join(' · ')}</div>
                </div>
                <div className="fb-item-side" onClick={(e) => e.stopPropagation()}>
                  {!isOpen && chat.stackBots.length > 0 && (
                    <div
                      className="fb-avatar-stack"
                      title={chat.stackBots.map((b) => b.name).join('、')}
                    >
                      {chat.stackBots.map((b) => (
                        <Avatar
                          key={b.id}
                          src={b.avatarUrl}
                          name={b.name}
                          kind="bot"
                          size="chip"
                        />
                      ))}
                      {chat.totalPresentCount > 4 && (
                        <span className="fb-avatar-stack-more">
                          +{chat.totalPresentCount - 4}
                        </span>
                      )}
                    </div>
                  )}
                  {chat.team && chat.binding ? (
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => actions.openTeamGroup?.(chat.team!.id, chat.chatId)}
                    >
                      小队群设定
                    </Button>
                  ) : (
                    chat.totalPresentCount >= 2 &&
                    eligibleTeams.length > 0 &&
                    actions.bindTeamToChat && (
                      <QuickBindTeamTrigger
                        teams={eligibleTeams}
                        onSelectTeam={(teamId) => {
                          setExpandedChats((prev) => new Set([...prev, chat.chatId]))
                          actions.bindTeamToChat?.(teamId, chat.chatId, false)
                        }}
                      />
                    )
                  )}
                  <OverflowMenu
                    label={`${chat.chatName} 群级操作`}
                    items={buildChatHeaderMenuItems(chat, collabTeams, actions)}
                  />
                </div>
              </div>

              {isOpen && (
                <div className="fb-grp-children">
                  {chat.rows.map((row) => {
                    if (row.kind === 'missing') {
                      return (
                        <div
                          key={`missing:${chat.chatId}:${row.botId}`}
                          className="fb-grp-bot-row"
                          data-missing="true"
                        >
                          <Avatar src={row.avatarUrl} name={row.botName} kind="bot" size="sm" />
                          <div className="fb-item-main">
                            <div className="fb-grp-bot-title">
                              <span>{row.botName}</span>
                              {row.shortRoleName && <Tag tone="neutral">{row.shortRoleName}</Tag>}
                              <Tag tone="warning">尚未拉入本群</Tag>
                            </div>
                            <div className="fb-grp-bot-meta">
                              {`已编入「${chat.team?.name ?? '协作小队'}」本群名单；拉入飞书群并同步后自动加入协作`}
                            </div>
                          </div>
                          {chat.team && actions.openTeamGroup && (
                            <div className="fb-item-side">
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => actions.openTeamGroup?.(chat.team!.id, chat.chatId)}
                              >
                                在群设定中调整
                              </Button>
                            </div>
                          )}
                        </div>
                      )
                    }

                    const g = row.group
                    const cfg = g.config
                    const bot = row.bot
                    const effectivePreset = g.effectiveAgentPreset || cfg.agentPreset || bot?.agentPreset || ''
                    const effectiveProfileId =
                      g.effectiveRuntimeProfileId ??
                      (g.runtimeSource === 'group' ? cfg.runtimeProfileId || undefined : bot?.runtimeProfileId)
                    const effectiveModel =
                      g.effectiveModel ?? (g.runtimeSource === 'group' ? cfg.model || undefined : bot?.model)
                    const runtimeLabel = effectivePreset
                      ? resolveRuntimeDisplayName(effectivePreset, runtimes, effectiveProfileId)
                      : ''
                    const modelLabel = effectivePreset
                      ? resolveModelDisplayName(
                          effectivePreset,
                          effectiveModel,
                          runtimes,
                          models,
                          effectiveProfileId,
                        )
                      : ''
                    const reply =
                      !g.configured || cfg.replyMode === 'inherit' ? null : choiceLabel(REPLY_MODES, cfg.replyMode)
                    const trigger =
                      !g.configured || !cfg.mentionTriggerMode || cfg.mentionTriggerMode === 'inherit'
                        ? null
                        : choiceLabel(TRIGGER_MODES, cfg.mentionTriggerMode)
                    const cardOverride =
                      !g.configured || !cfg.replyFormat || cfg.replyFormat === 'inherit'
                        ? null
                        : cfg.replyFormat === 'card'
                          ? '消息卡片'
                          : '纯文本'
                    const hasIndependentBotGroupRuntime = cfg.runtimeMode === 'override'
                    const hasTeamRoleRuntime =
                      !hasIndependentBotGroupRuntime &&
                      (g.teamMeta?.runtimeSource === 'team' ||
                        g.teamMeta?.runtimeSource === 'team_group')
                    const hasRoleOverrideEscapeHatch = Boolean(
                      row.memberActiveInTeam && g.teamMeta?.roleOverriddenByBotGroup,
                    )

                    return (
                      <div key={g.key} className="fb-grp-bot-row">
                        <Avatar src={row.avatarUrl} name={row.botName} kind="bot" size="sm" />
                        <div className="fb-item-main">
                          <div className="fb-grp-bot-title">
                            <span>{row.botName}</span>
                            {row.isCoordinator && (
                              <Tag tone="info">
                                {row.shortRoleName ? `主控 · ${row.shortRoleName}` : '本群主控'}
                              </Tag>
                            )}
                            {!row.isCoordinator && row.memberActiveInTeam && row.shortRoleName && (
                              <Tag tone="neutral">{row.shortRoleName}</Tag>
                            )}
                            {row.memberDisabledByGroup && (
                              <Tag tone="neutral">本群未启用小队角色</Tag>
                            )}
                            {chat.team && chat.binding?.enabled && !row.teamMember && (
                              <Tag tone="neutral">非小队成员</Tag>
                            )}
                            {cfg.listener.enabled && <Tag tone="info">监听中</Tag>}
                            {hasIndependentBotGroupRuntime && <Tag tone="neutral">独立运行时</Tag>}
                            {hasTeamRoleRuntime && <Tag tone="neutral">角色运行时</Tag>}
                            {cfg.router?.mode === 'override' && <Tag tone="neutral">独立分流</Tag>}
                            {cfg.router?.mode === 'off' && bot?.router?.enabled && (
                              <Tag tone="neutral">已关分流</Tag>
                            )}
                            {!chat.team && chat.totalPresentCount >= 2 && cfg.collab?.enabled === false && (
                              <Tag tone="neutral">已关协作</Tag>
                            )}
                            {hasRoleOverrideEscapeHatch && <Tag tone="warning">独立角色覆盖</Tag>}
                            {!g.inChat && <Tag tone="warning">数字伙伴不在群内</Tag>}
                          </div>
                          <div className="fb-grp-bot-meta">
                            {[
                              runtimeLabel ? `${runtimeLabel}${modelLabel ? ` · ${modelLabel}` : ''}` : null,
                              `工作区 ${g.effectiveWorkspaceName}`,
                              reply,
                              trigger,
                              cardOverride,
                              g.activeSessionCount > 0 ? `${g.activeSessionCount} 个活跃会话` : null,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        </div>
                        <div className="fb-item-side">
                          {g.inChat && (
                            <Switch
                              label={`在 ${chat.chatName} 响应`}
                              checked={cfg.enabled}
                              onChange={(on) => actions.setEnabled(g, on)}
                            />
                          )}
                          <Button size="sm" variant="outline" onClick={() => actions.edit(g)}>
                            配置
                          </Button>
                          <OverflowMenu
                            label={`${row.botName} 在 ${chat.chatName} 更多操作`}
                            items={buildGroupMenuItems(g, {
                              copyChatId: () => void navigator.clipboard?.writeText(g.chatId),
                              reset: () => actions.reset(g),
                              remove: () => actions.remove(g),
                            })}
                          />
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </>
  )
}
