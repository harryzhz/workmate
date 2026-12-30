import {
  isGroupEnabled, resolveEffectiveAppsEnabled, resolveEffectiveUseCard,
  type InboundLarkMessage, type LarkBotConfig,
} from '@workmate/channel-lark'
import type { LarkBridgeStore } from '../store.js'

export type AppsStore = Pick<LarkBridgeStore, 'getBot' | 'getEffectiveGroup'>
export type AppsOrigin = Pick<InboundLarkMessage, 'botId' | 'chatId' | 'chatType'> & { larkAppId?: string }

// Resolve both switches against the same admitted route and group snapshot.
function appsSettings(bot: LarkBotConfig | undefined, origin?: AppsOrigin, store?: AppsStore) {
  if (!bot?.enabled) return
  if (origin) {
    if (origin.botId !== bot.id || !origin.chatId || (origin.larkAppId && origin.larkAppId !== bot.larkAppId)) return
    if (origin.chatType === 'p2p' ? bot.p2pEnabled === false : origin.chatType !== 'group') return
  }
  const group = origin?.chatType === 'group' ? store?.getEffectiveGroup?.(bot.id, origin.chatId) : undefined
  if (origin?.chatType === 'group' && !isGroupEnabled(bot, group)) return
  if ((group?.botId && group.botId !== bot.id) || (group?.chatId && group.chatId !== origin?.chatId)) return
  if (resolveEffectiveAppsEnabled(bot, group)) return { bot, group }
}

export function appsEnabled(bot: LarkBotConfig | undefined, origin?: AppsOrigin, store?: AppsStore) {
  return !!appsSettings(bot, origin, store)
}

export function appsPreviewEnabled(bot: LarkBotConfig | undefined, origin: AppsOrigin, store: AppsStore) {
  if (!bot || !origin?.larkAppId || origin.larkAppId !== bot.larkAppId || !store?.getBot) return false
  if (origin.chatType === 'group' && !store.getEffectiveGroup) return false
  const settings = appsSettings(store.getBot(bot.id), origin, store)
  if (!settings || !resolveEffectiveUseCard(settings.bot, settings.group)) return false
  const mode = settings.group?.appsPreviewEnabled ?? 'inherit'
  return mode === 'inherit' ? settings.bot.experimental?.appsPreview === true : mode === 'on'
}

export function currentAppsBot(bot: LarkBotConfig, store?: AppsStore) {
  return store?.getBot ? store.getBot(bot.id) : bot
}
