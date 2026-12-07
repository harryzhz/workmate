import { buildGroupKey, type LarkReminderItem } from '@workmate/channel-lark'
import type { ConfigRepo } from './config-repo.js'
import type { BridgeDatabase } from './database.js'
import { isReadableSenderName } from './observability/sender-identity.js'

const RAW_FEISHU_CHAT_OR_ENTITY_RE = /^(?:oc|ou|on|om|cli)_[a-zA-Z0-9_-]+$/
const INTERNAL_CHAT_ID_RE = /^(?:dream|internal|schedule|system|cron):/i

export interface ChatTargetHints {
  readonly chatType?: 'group' | 'p2p'
  readonly chatName?: string
  readonly userOpenId?: string
  readonly userName?: string
}

export interface ResolvedChatTarget {
  readonly botId: string
  readonly chatId: string
  readonly chatType: 'group' | 'p2p'
  readonly chatName?: string
  readonly userOpenId?: string
  readonly userName?: string
}

export function isInternalChatId(chatId: string | undefined): boolean {
  const clean = chatId?.trim() ?? ''
  if (!clean) return false
  return INTERNAL_CHAT_ID_RE.test(clean)
}

export function isReadableChatName(name: string | undefined, chatId?: string): boolean {
  const clean = name?.trim() ?? ''
  if (!clean) return false
  if (isInternalChatId(clean)) return false
  if (chatId && clean === chatId.trim()) return false
  return !RAW_FEISHU_CHAT_OR_ENTITY_RE.test(clean)
}

export function formatChatDisplayName(
  resolved: Pick<ResolvedChatTarget, 'chatType' | 'chatName' | 'userName'>,
  fallbackGroup = '未命名群聊',
): string {
  if (resolved.chatType === 'p2p') {
    const user = resolved.userName?.trim()
    return user ? `私聊 · ${user}` : '私聊'
  }
  const group = resolved.chatName?.trim()
  return group && isReadableChatName(group) ? group : fallbackGroup
}

export function buildCrossBotGroupNameIndex(
  groups: Iterable<{ readonly chatId: string; readonly chatName?: string }>,
  discovered: Iterable<{ readonly chatId: string; readonly name?: string }>,
): Map<string, string> {
  const index = new Map<string, string>()
  for (const grp of groups) {
    if (isReadableChatName(grp.chatName, grp.chatId) && !index.has(grp.chatId)) {
      index.set(grp.chatId, grp.chatName!.trim())
    }
  }
  for (const disc of discovered) {
    if (isReadableChatName(disc.name, disc.chatId) && !index.has(disc.chatId)) {
      index.set(disc.chatId, disc.name!.trim())
    }
  }
  return index
}

export function resolveCrossBotGroupName(config: ConfigRepo, chatId: string): string | undefined {
  const cleanChat = chatId.trim()
  if (!cleanChat || isInternalChatId(cleanChat)) return undefined
  for (const grp of config.listGroups()) {
    if (grp.chatId === cleanChat && isReadableChatName(grp.chatName, cleanChat)) {
      return grp.chatName.trim()
    }
  }
  for (const disc of config.getDiscoveredChats().values()) {
    if (disc.chatId === cleanChat && isReadableChatName(disc.name, cleanChat)) {
      return disc.name.trim()
    }
  }
  return undefined
}

/**
 * Single source of truth for resolving a Feishu `(botId, chatId)` or sender ID into
 * human-readable display metadata (`group` name vs `p2p` peer user name).
 *
 * All SQL queries use existing covering/prefix indexes (`idx_bindings_bot_chat`,
 * `idx_tel_events_bot_chat_ts`, `idx_tel_sender_profiles_union`, primary keys) with
 * tight `LIMIT` bounds and zero full-table scans.
 */
export class ChatTargetResolver {
  constructor(
    private readonly db: BridgeDatabase,
    private readonly config: ConfigRepo,
  ) {}

  resolveSenderName(botId: string, senderId: string): string | undefined {
    const cleanBot = botId.trim()
    const cleanId = senderId.trim()
    if (!cleanId) return undefined

    let unionId = cleanId.startsWith('on_') ? cleanId : ''
    if (cleanBot && !unionId) {
      const byOpen = this.db
        .prepare(
          `SELECT name, union_id FROM telemetry_sender_profiles
           WHERE bot_id = ? AND open_id = ?`,
        )
        .get(cleanBot, cleanId) as { name?: string; union_id?: string } | undefined
      if (isReadableSenderName(byOpen?.name, cleanId)) {
        return byOpen!.name!.trim()
      }
      if (byOpen?.union_id?.trim()) {
        unionId = byOpen.union_id.trim()
      }
    }

    if (unionId) {
      const byUnion = this.db
        .prepare(
          `SELECT name FROM telemetry_sender_profiles
           WHERE union_id = ? AND trim(name) != ''
           ORDER BY CASE WHEN bot_id = ? THEN 0 ELSE 1 END, updated_at_ms DESC
           LIMIT 1`,
        )
        .get(unionId, cleanBot) as { name?: string } | undefined
      if (isReadableSenderName(byUnion?.name, unionId)) {
        return byUnion!.name!.trim()
      }
    }

    return undefined
  }

  resolveChatTarget(
    botId: string,
    chatId: string,
    hints?: ChatTargetHints,
  ): ResolvedChatTarget {
    const cleanBot = botId.trim()
    const cleanChat = chatId.trim()
    if (!cleanBot || !cleanChat || isInternalChatId(cleanChat)) {
      return {
        botId: cleanBot,
        chatId: cleanChat,
        chatType: hints?.chatType === 'p2p' ? 'p2p' : 'group',
      }
    }

    // 1. Fast O(1) in-memory path for configured/discovered Feishu group chats (including cross-bot).
    const knownGroupName =
      this.config.resolveChatName(cleanBot, cleanChat) ??
      resolveCrossBotGroupName(this.config, cleanChat)
    if (isReadableChatName(knownGroupName, cleanChat)) {
      return {
        botId: cleanBot,
        chatId: cleanChat,
        chatType: 'group',
        chatName: knownGroupName!.trim(),
      }
    }

    let chatType: 'group' | 'p2p' | undefined
    let groupName: string | undefined
    let userOpenId: string | undefined = hints?.userOpenId?.trim() || undefined
    let unionId: string | undefined
    let userName: string | undefined

    // 2. Active session bindings (`idx_bindings_bot_chat`).
    const bindingRows = this.db
      .prepare(
        `SELECT chat_type, chat_name, user_open_id, user_name, trigger
         FROM session_bindings
         WHERE bot_id = ? AND chat_id = ?
         ORDER BY last_activity_ms DESC
         LIMIT 5`,
      )
      .all(cleanBot, cleanChat) as Array<{
      chat_type: string | null
      chat_name: string | null
      user_open_id: string | null
      user_name: string | null
      trigger: string | null
    }>

    for (const row of bindingRows) {
      if (row.chat_type === 'p2p' || row.trigger === 'p2p') {
        chatType = 'p2p'
        if (!userOpenId && row.user_open_id?.trim()) {
          userOpenId = row.user_open_id.trim()
        }
        if (!userName && isReadableSenderName(row.user_name ?? undefined, userOpenId)) {
          userName = row.user_name!.trim()
        }
      } else if (!groupName && isReadableChatName(row.chat_name ?? undefined, cleanChat)) {
        groupName = row.chat_name!.trim()
      }
    }

    // 3. Telemetry P2P usage history (`idx_tel_events_bot_chat_ts`).
    if (!groupName && (!chatType || !userName || !userOpenId)) {
      const p2pRows = this.db
        .prepare(
          `SELECT sender_id, sender_name, sender_type
           FROM telemetry_usage_events
           WHERE bot_id = ? AND chat_id = ?
             AND (chat_type = 'p2p' OR trigger = 'p2p')
           ORDER BY timestamp_ms DESC
           LIMIT 10`,
        )
        .all(cleanBot, cleanChat) as Array<{
        sender_id: string
        sender_name: string
        sender_type: string
      }>

      if (p2pRows.length > 0) {
        chatType = 'p2p'
        for (const row of p2pRows) {
          if (row.sender_type === 'bot') continue
          const sid = row.sender_id.trim()
          if (sid.startsWith('ou_') && !userOpenId) userOpenId = sid
          else if (sid.startsWith('on_') && !unionId) unionId = sid
          if (!userName && isReadableSenderName(row.sender_name, sid)) {
            userName = row.sender_name.trim()
          }
          if (userName && (userOpenId || unionId)) break
        }
      }
    }

    // 4. Managed sessions P2P fallback & hint fallback.
    if (!chatType && !groupName) {
      const managedP2p = this.db
        .prepare(
          `SELECT 1 AS hit FROM managed_sessions
           WHERE bot_id = ? AND chat_id = ? AND trigger = 'p2p'
           LIMIT 1`,
        )
        .get(cleanBot, cleanChat) as { hit?: number } | undefined
      if (managedP2p?.hit === 1) {
        chatType = 'p2p'
      }
    }
    if (!chatType && hints?.chatType === 'p2p') {
      chatType = 'p2p'
    }

    if (chatType === 'p2p') {
      if (!userName && userOpenId) {
        userName = this.resolveSenderName(cleanBot, userOpenId)
      }
      if (!userName && unionId) {
        userName = this.resolveSenderName(cleanBot, unionId)
      }
      if (!userName && isReadableSenderName(hints?.userName, userOpenId)) {
        userName = hints!.userName!.trim()
      }
      return {
        botId: cleanBot,
        chatId: cleanChat,
        chatType: 'p2p',
        ...(userOpenId ? { userOpenId } : {}),
        ...(userName ? { userName } : {}),
      }
    }

    if (!groupName) {
      const trafficRow = this.db
        .prepare('SELECT chat_name FROM group_traffic WHERE key = ?')
        .get(buildGroupKey(cleanBot, cleanChat)) as { chat_name?: string } | undefined
      if (isReadableChatName(trafficRow?.chat_name, cleanChat)) {
        groupName = trafficRow!.chat_name!.trim()
      }
    }

    if (!groupName && isReadableChatName(hints?.chatName, cleanChat)) {
      groupName = hints!.chatName!.trim()
    }

    return {
      botId: cleanBot,
      chatId: cleanChat,
      chatType: 'group',
      ...(groupName ? { chatName: groupName } : {}),
    }
  }

  enrichReminderOrigin(item: LarkReminderItem): LarkReminderItem {
    const { origin } = item
    if (origin.chatType === 'p2p') {
      if (isReadableSenderName(origin.userName, origin.userOpenId)) return item
      let resolvedName = origin.userOpenId
        ? this.resolveSenderName(origin.botId, origin.userOpenId)
        : undefined
      if (!resolvedName && origin.chatId && origin.chatId !== 'dream:internal') {
        resolvedName = this.resolveChatTarget(origin.botId, origin.chatId, {
          chatType: 'p2p',
          ...(origin.userOpenId ? { userOpenId: origin.userOpenId } : {}),
        }).userName
      }
      if (!resolvedName) return item
      return {
        ...item,
        origin: {
          ...origin,
          userName: resolvedName,
        },
      }
    }

    if (origin.chatId && !isReadableChatName(origin.chatName, origin.chatId)) {
      const resolved = this.resolveChatTarget(origin.botId, origin.chatId, {
        chatType: 'group',
      })
      if (resolved.chatName) {
        return {
          ...item,
          origin: {
            ...origin,
            chatName: resolved.chatName,
          },
        }
      }
    }
    return item
  }
}
