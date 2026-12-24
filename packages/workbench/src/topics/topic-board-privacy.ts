import {
  isGroupEnabled, redactSecretsAndPii, resolveEffectiveCardBot, resolveEffectiveGuestReadOnly,
} from '@workmate/channel-lark'
import type { LarkBridgeStore } from '../store.js'
import type { ChatTopicRecord } from '../storage/topic-repo.js'

/** Only display text passes through here. Navigation targets are generated separately. */
export function boardText(value: string): string {
  return redactSecretsAndPii(value)
    .replace(/(?:https?:\/\/|file:\/\/|\/(?:Users|home)\/|[a-z]:\\Users\\)\S+/gi, '[链接已隐藏]')
    .replace(/(?<![a-zA-Z0-9_])(?:ticket|launchToken|session(?:_?Id)?)["']?\s*[=:]\s*["']?\S+|\bsession-[\da-f-]{16,}/gi, '[已隐藏]')
    .replace(/(?<![a-zA-Z0-9_])(?:cli|om|ou|on|oc|omt)_[a-zA-Z0-9_-]+/g, '[标识已隐藏]')
}

export function boardSessionIds(
  store: LarkBridgeStore, chatId: string, topics: readonly ChatTopicRecord[], audience: 'guest' | 'card',
): Set<string> {
  const ids = topics.flatMap(topic => topic.latestSessionId ? [topic.latestSessionId] : [])
  const allowed = new Set<string>()
  if (!ids.length) return allowed
  const policies = new Map<string, boolean>()
  for (const [sid, botId] of store.runtimeRepo.boardSessionOwners(ids, chatId)) {
    if (!policies.has(botId)) {
      const bot = store.getBot(botId)
      const group = store.getEffectiveGroup(botId, chatId)
      policies.set(botId, Boolean(bot?.enabled && store.isBotInChat(botId, chatId) &&
        isGroupEnabled(bot, group) && (audience === 'guest'
          ? resolveEffectiveGuestReadOnly(bot, group)
          : resolveEffectiveCardBot(bot, group).dshSessionLinkInCard)))
    }
    if (policies.get(botId)) allowed.add(sid)
  }
  return allowed
}
