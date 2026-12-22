import {
  resolveEffectiveTopicBoardEnabled,
  resolveEffectiveTopicChatTabEnabled,
} from '@workmate/channel-lark'
import type { LarkBridgeStore } from '../store.js'

export interface ChatTopicSurfaceState {
  readonly anyGroupBound: boolean
  readonly anyBoardEnabled: boolean
  readonly boardBotIds: ReadonlySet<string>
  readonly anyChatTabEnabled: boolean
}

/**
 * Computes whether any enabled bot bound to `chatId` (optionally excluding `excludeBotId`,
 * e.g. while deleting that bot) still has effective `topicBoardEnabled` or `topicChatTabEnabled`.
 */
export function inspectChatTopicSurfaceState(
  store: LarkBridgeStore,
  chatId: string,
  excludeBotId?: string,
): ChatTopicSurfaceState {
  const excluded = excludeBotId?.trim() || ''
  let anyGroupBound = false
  const boardBotIds = new Set<string>()
  let anyChatTabEnabled = false
  for (const grp of store.listGroups()) {
    if (grp.chatId !== chatId) continue
    if (excluded && grp.botId === excluded) continue
    anyGroupBound = true
    const bot = store.getBot(grp.botId)
    if (!bot || !bot.enabled) continue
    const effective =
      typeof store.getEffectiveGroup === 'function' ? store.getEffectiveGroup(bot.id, chatId) : grp
    if (!effective || !effective.enabled) continue
    if (resolveEffectiveTopicBoardEnabled(bot, effective) && (store.isBotInChat?.(bot.id, chatId) ?? true)) {
      boardBotIds.add(bot.id)
    }
    if (resolveEffectiveTopicChatTabEnabled(bot, effective)) anyChatTabEnabled = true
  }
  return { anyGroupBound, anyBoardEnabled: boardBotIds.size > 0, boardBotIds, anyChatTabEnabled }
}
