import {
  isGroupEnabled, resolveEffectiveLiveEnabled, resolveEffectiveUseCard,
  type InboundLarkMessage, type LarkBotConfig,
} from '@workmate/channel-lark'
import type { LarkBridgeStore } from '../store.js'

export type LiveStore = Pick<LarkBridgeStore, 'getBot' | 'getEffectiveGroup'>
export type LiveOrigin = Pick<InboundLarkMessage, 'botId' | 'chatId' | 'chatType'> & { larkAppId?: string }

// Resolve both switches against the same admitted route and group snapshot.
function liveSettings(bot: LarkBotConfig | undefined, origin?: LiveOrigin, store?: LiveStore) {
  if (!bot?.enabled) return
  if (origin) {
    if (origin.botId !== bot.id || !origin.chatId || (origin.larkAppId && origin.larkAppId !== bot.larkAppId)) return
    if (origin.chatType === 'p2p' ? bot.p2pEnabled === false : origin.chatType !== 'group') return
  }
  const group = origin?.chatType === 'group' ? store?.getEffectiveGroup?.(bot.id, origin.chatId) : undefined
  if (origin?.chatType === 'group' && !isGroupEnabled(bot, group)) return
  if ((group?.botId && group.botId !== bot.id) || (group?.chatId && group.chatId !== origin?.chatId)) return
  if (resolveEffectiveLiveEnabled(bot, group)) return { bot, group }
}

export function liveEnabled(bot: LarkBotConfig | undefined, origin?: LiveOrigin, store?: LiveStore) {
  return !!liveSettings(bot, origin, store)
}

export function livePreviewEnabled(bot: LarkBotConfig | undefined, origin: LiveOrigin, store: LiveStore) {
  if (!bot || !origin?.larkAppId || origin.larkAppId !== bot.larkAppId || !store?.getBot) return false
  if (origin.chatType === 'group' && !store.getEffectiveGroup) return false
  const settings = liveSettings(store.getBot(bot.id), origin, store)
  if (!settings || !resolveEffectiveUseCard(settings.bot, settings.group)) return false
  const mode = settings.group?.livePreviewEnabled ?? 'inherit'
  return mode === 'inherit' ? settings.bot.experimental?.livePreview === true : mode === 'on'
}

export function currentLiveBot(bot: LarkBotConfig, store?: LiveStore) {
  return store?.getBot ? store.getBot(bot.id) : bot
}
