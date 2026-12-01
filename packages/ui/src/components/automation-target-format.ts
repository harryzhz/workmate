import type {
  GroupView,
  ReminderItem,
  ScheduleOriginHint,
  ScheduleTarget,
  ScheduleView,
} from '../types.js'

const RAW_FEISHU_ID_RE = /^(?:oc|ou|on|om|cli)_[a-zA-Z0-9_-]+$/

export function isRawFeishuId(value: string | undefined): boolean {
  const clean = value?.trim() ?? ''
  return Boolean(clean && RAW_FEISHU_ID_RE.test(clean))
}

function cleanDisplayText(value: string | undefined, rawId?: string): string | undefined {
  const clean = value?.trim() ?? ''
  if (!clean) return undefined
  if (rawId && clean === rawId.trim()) return undefined
  if (isRawFeishuId(clean)) return undefined
  return clean
}

export function formatCompactFeishuId(id: string): string {
  const clean = id.trim()
  if (clean.length > 14 && isRawFeishuId(clean)) {
    return `${clean.slice(0, 6)}…${clean.slice(-4)}`
  }
  return clean
}

export interface ResolvedScheduleTargetDisplay {
  readonly botId: string
  readonly chatId: string
  readonly chatType: 'group' | 'p2p'
  /** Standalone human-readable label (e.g. "研发协作群", "私聊 · 林晓", "飞书私聊"). */
  readonly label: string
  /** Concise subject text without leading "私聊 · " prefix for single-target badges. */
  readonly subject: string
  /** True when neither group name nor P2P identity could be resolved. */
  readonly unresolved: boolean
  /** All keywords matched by automation list search. */
  readonly searchTerms: readonly string[]
}

export function resolveScheduleTargetDisplay(
  target: ScheduleTarget,
  groups: readonly GroupView[],
  inferredOrigin?: ScheduleOriginHint,
): ResolvedScheduleTargetDisplay {
  const foundGroup = groups.find((g) => g.botId === target.botId && g.chatId === target.chatId)
  const groupNameFromCatalog = cleanDisplayText(foundGroup?.chatName, target.chatId)
  if (groupNameFromCatalog) {
    return {
      botId: target.botId,
      chatId: target.chatId,
      chatType: 'group',
      label: groupNameFromCatalog,
      subject: groupNameFromCatalog,
      unresolved: false,
      searchTerms: [groupNameFromCatalog, target.chatId],
    }
  }

  const matchedOrigin =
    inferredOrigin &&
    inferredOrigin.botId === target.botId &&
    inferredOrigin.chatId === target.chatId
      ? inferredOrigin
      : undefined

  const isP2p = target.chatType === 'p2p' || matchedOrigin?.chatType === 'p2p'
  if (isP2p) {
    const userName =
      cleanDisplayText(target.userName, target.userOpenId) ||
      cleanDisplayText(matchedOrigin?.userName, matchedOrigin?.userOpenId)
    if (userName) {
      const label = `私聊 · ${userName}`
      return {
        botId: target.botId,
        chatId: target.chatId,
        chatType: 'p2p',
        label,
        subject: userName,
        unresolved: false,
        searchTerms: ['私聊', userName, label, target.chatId],
      }
    }
    return {
      botId: target.botId,
      chatId: target.chatId,
      chatType: 'p2p',
      label: '飞书私聊',
      subject: '',
      unresolved: false,
      searchTerms: ['私聊', '飞书私聊', target.chatId],
    }
  }

  const fallbackChatName =
    cleanDisplayText(target.chatName, target.chatId) ||
    cleanDisplayText(matchedOrigin?.chatName, target.chatId)
  if (fallbackChatName) {
    return {
      botId: target.botId,
      chatId: target.chatId,
      chatType: 'group',
      label: fallbackChatName,
      subject: fallbackChatName,
      unresolved: false,
      searchTerms: [fallbackChatName, target.chatId],
    }
  }

  return {
    botId: target.botId,
    chatId: target.chatId,
    chatType: 'group',
    label: '未同步会话',
    subject: '未同步会话',
    unresolved: true,
    searchTerms: ['未同步会话', target.chatId],
  }
}

export function resolveScheduleTargets(
  schedule: ScheduleView,
  groups: readonly GroupView[],
): ResolvedScheduleTargetDisplay[] {
  if (schedule.binding.targets.length > 0) {
    return schedule.binding.targets.map((t) =>
      resolveScheduleTargetDisplay(t, groups, schedule.inferredOrigin),
    )
  }
  if (!schedule.inferredOrigin) return []
  const origin = schedule.inferredOrigin
  return [
    resolveScheduleTargetDisplay(
      {
        botId: origin.botId,
        chatId: origin.chatId,
        ...(origin.chatType ? { chatType: origin.chatType } : {}),
        ...(origin.chatName ? { chatName: origin.chatName } : {}),
        ...(origin.userOpenId ? { userOpenId: origin.userOpenId } : {}),
        ...(origin.userName ? { userName: origin.userName } : {}),
      },
      groups,
    ),
  ]
}

export function formatScheduleTargetBadge(
  schedule: ScheduleView,
  targets: readonly ResolvedScheduleTargetDisplay[],
): string {
  if (targets.length === 0) return ''
  const isExplicit = schedule.binding.targets.length > 0
  if (targets.length === 1) {
    const first = targets[0]!
    if (first.chatType === 'p2p') {
      const prefix = isExplicit ? '私聊通知' : '私聊回传'
      return first.subject ? `${prefix} · ${first.subject}` : prefix
    }
    return isExplicit ? `通知 · ${first.subject}` : `自动回传 · ${first.subject}`
  }

  const allP2p = targets.every((t) => t.chatType === 'p2p')
  if (allP2p) return `私聊通知 · ${targets.length} 位成员`
  const allGroup = targets.every((t) => t.chatType === 'group')
  if (allGroup) return `通知 · ${targets.length} 个群`
  return `通知 · ${targets.length} 个会话`
}

export function formatScheduleTargetChipLabel(
  display: ResolvedScheduleTargetDisplay,
  botName: string | undefined,
  multiBot: boolean,
): string {
  const cleanBot = botName?.trim()
  if (display.unresolved) {
    const compactId = formatCompactFeishuId(display.chatId)
    if (multiBot && cleanBot) {
      return `未同步会话 · ${cleanBot} · ${compactId}`
    }
    return `未同步会话（${compactId}）`
  }
  return multiBot && cleanBot ? `${display.label}（${cleanBot}）` : display.label
}

export function formatScheduleOriginHintLabel(
  origin: ScheduleOriginHint,
  groups: readonly GroupView[],
): string {
  return resolveScheduleTargetDisplay(
    {
      botId: origin.botId,
      chatId: origin.chatId,
      ...(origin.chatType ? { chatType: origin.chatType } : {}),
      ...(origin.chatName ? { chatName: origin.chatName } : {}),
      ...(origin.userOpenId ? { userOpenId: origin.userOpenId } : {}),
      ...(origin.userName ? { userName: origin.userName } : {}),
    },
    groups,
  ).label
}

export function formatReminderOriginLabel(origin: ReminderItem['origin']): string {
  if (origin.chatType === 'p2p') {
    const userName = cleanDisplayText(origin.userName, origin.userOpenId)
    return userName ? `私聊 · ${userName}` : '飞书私聊'
  }
  const chatLabel = cleanDisplayText(origin.chatName, origin.chatId) || '飞书群'
  return origin.deliveryMode === 'thread' ? `群话题 · ${chatLabel}` : `群聊 · ${chatLabel}`
}
