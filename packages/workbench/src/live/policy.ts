import { isGroupEnabled, resolveEffectiveLiveEnabled, type InboundLarkMessage, type LarkBotConfig } from '@workmate/channel-lark'
import type { LarkBridgeStore } from '../store.js'

export type LiveStore = Pick<LarkBridgeStore, 'getBot' | 'getEffectiveGroup'>
export type LiveOrigin = Pick<InboundLarkMessage, 'botId' | 'chatId' | 'chatType'> & { larkAppId?: string }

// Admission and the feature switch are separate. A group override never opens a closed route.
export function liveEnabled(bot: LarkBotConfig | undefined, origin?: LiveOrigin, store?: LiveStore) {
  if (!bot?.enabled) return false
  if (!origin) return resolveEffectiveLiveEnabled(bot)
  if (origin.botId !== bot.id || !origin.chatId || (origin.larkAppId && origin.larkAppId !== bot.larkAppId)) return false
  if (origin.chatType === 'p2p') return bot.p2pEnabled !== false && resolveEffectiveLiveEnabled(bot)
  if (origin.chatType !== 'group') return false
  const group = store?.getEffectiveGroup?.(bot.id, origin.chatId)
  if ((group?.botId && group.botId !== bot.id) || (group?.chatId && group.chatId !== origin.chatId)) return false
  return isGroupEnabled(bot, group) && resolveEffectiveLiveEnabled(bot, group)
}

export function currentLiveBot(bot: LarkBotConfig, store?: LiveStore) {
  return store?.getBot ? store.getBot(bot.id) : bot
}
