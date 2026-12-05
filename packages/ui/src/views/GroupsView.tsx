import { useMemo, useState } from 'react'
import { Button, Switch, Tag, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  Avatar,
  ListFilterBar,
  OverflowMenu,
  resolveEffectiveBotId,
  SelectMenu,
  type SelectOption,
} from '../components/fields.js'
import { resolveModelDisplayName, resolveRuntimeDisplayName } from '../components/options.js'
import { choiceLabel, REPLY_MODES, TRIGGER_MODES } from '../presets.js'
import type { BotRecord, GroupView, ModelGroup, RuntimeOption } from '../types.js'

export interface GroupActions {
  edit: (group: GroupView) => void
  setEnabled: (group: GroupView, enabled: boolean) => void
  reset: (group: GroupView) => void
  remove: (group: GroupView) => void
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

const GROUP_CHAT_MENU_SEARCH_THRESHOLD = 8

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

export function GroupsView({
  groups,
  bots,
  runtimes,
  models,
  actions,
}: {
  groups: readonly GroupView[]
  bots: readonly BotRecord[]
  runtimes: readonly RuntimeOption[]
  models: readonly ModelGroup[]
  actions: GroupActions
}) {
  const [query, setQuery] = useState('')
  const [botId, setBotId] = useState('')
  const [chatId, setChatId] = useState('')
  const effectiveBotId = resolveEffectiveBotId(botId, bots)

  const allChats = useMemo(() => collectGroupChatOptions(groups), [groups])
  const showChatFilter = allChats.length > 1
  const scopedChats = useMemo(
    () => (effectiveBotId ? collectGroupChatOptions(groups, effectiveBotId) : allChats),
    [groups, effectiveBotId, allChats],
  )
  const effectiveChatId = showChatFilter ? resolveEffectiveChatId(chatId, scopedChats) : ''
  const chatOptions = useMemo(() => buildGroupChatSelectOptions(scopedChats), [scopedChats])

  const handleBotIdChange = (nextBotId: string) => {
    setBotId(nextBotId)
    if (chatId && nextBotId && !groups.some((g) => g.botId === nextBotId && g.chatId === chatId)) {
      setChatId('')
    }
  }

  const visible = useMemo(
    () => filterGroups(groups, effectiveBotId, effectiveChatId, query),
    [groups, effectiveBotId, effectiveChatId, query],
  )

  return (
    <>
      <ListFilterBar
        query={query}
        onQueryChange={setQuery}
        searchPlaceholder={bots.length > 1 ? '搜索群名称、Chat ID 或数字伙伴' : '搜索群名称或 Chat ID'}
        bots={bots}
        botId={effectiveBotId}
        onBotIdChange={handleBotIdChange}
        extra={
          showChatFilter ? (
            <SelectMenu
              value={effectiveChatId}
              options={chatOptions}
              onChange={setChatId}
              disabled={scopedChats.length === 0}
              maxVisibleRows={10}
              searchPlaceholder={
                scopedChats.length > GROUP_CHAT_MENU_SEARCH_THRESHOLD ? '搜索群聊' : undefined
              }
              searchEmptyMessage="没有匹配的群聊"
            />
          ) : undefined
        }
      />

      <div className="fb-card fb-list">
        {visible.length === 0 && (
          <div className="fb-empty">{groups.length === 0 ? '把数字伙伴拉进飞书群后，点击「同步群聊」即可在这里配置' : '没有匹配的群聊'}</div>
        )}
        {visible.map((g) => {
          const cfg = g.config
          const bot = bots.find((b) => b.id === g.botId)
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
          return (
            <div key={g.key} className="fb-item">
              <Avatar src={g.avatar} name={g.chatName} kind="group" />
              <div className="fb-item-main">
                <div className="fb-item-title">
                  <span title={g.chatName}>{g.chatName}</span>
                  {g.runtimeSource === 'group' && <Tag tone="neutral">独立运行时</Tag>}
                  {cfg.router?.mode === 'override' && <Tag tone="neutral">独立分流</Tag>}
                  {cfg.router?.mode === 'off' && bot?.router?.enabled && (
                    <Tag tone="neutral">已关分流</Tag>
                  )}
                  {cfg.listener.enabled && <Tag tone="info">监听中</Tag>}
                  {cfg.collab?.enabled && <Tag tone="neutral">多体协作</Tag>}
                  {!g.inChat && <Tag tone="warning">数字伙伴不在群内</Tag>}
                </div>
                <div className="fb-item-meta">
                  {[
                    bots.length > 1 ? g.botName : null,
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
                  <Switch label={`在 ${g.chatName} 响应`} checked={cfg.enabled} onChange={(on) => actions.setEnabled(g, on)} />
                )}
                <Button size="sm" variant="outline" onClick={() => actions.edit(g)}>
                  配置
                </Button>
                <OverflowMenu
                  label={`${g.chatName} 更多操作`}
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
    </>
  )
}
