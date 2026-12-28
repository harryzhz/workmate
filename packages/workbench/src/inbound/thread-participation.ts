import {
  buildRouteKey, isNativeThreadRouteKey,
  type InboundLarkMessage, type LarkBotConfig, type SendLarkReplyResult,
} from '@workmate/channel-lark'
import { isGroupTopicEligible } from '../topics/topic-service.js'
import type { LarkPendingTurn, LarkSessionBinding } from '../types.js'
import type { EphemeralRouterThread } from '../triage-service.js'
import type { TurnStateRegistry } from './turn-state-registry.js'

export function confirmedReplyId(
  target: Pick<InboundLarkMessage, 'chatId' | 'larkAppId' | 'threadId'>,
  sent?: SendLarkReplyResult,
): string | undefined {
  if (!sent?.messageId?.trim() || sent.retrySkipped ||
      (sent.chatId && sent.chatId !== target.chatId) ||
      (sent.larkAppId && sent.larkAppId !== target.larkAppId) ||
      (target.threadId && sent.threadId && target.threadId !== sent.threadId)) return
  return sent.messageId
}

function isHumanGroupMessage(msg: InboundLarkMessage): boolean {
  return msg.chatType === 'group' && msg.senderType === 'user' && !msg.localBusSynthetic
}

export function isHumanThreadMention(msg: InboundLarkMessage, trigger: string): boolean {
  return trigger === 'mention' && isHumanGroupMessage(msg)
}

// A replay merges mentions into the last message. Only the original senders' messages can grant participation.
export function replayMentionIds(msg: InboundLarkMessage, sources?: readonly InboundLarkMessage[]) {
  if (!sources || !isHumanGroupMessage(msg)) return
  return sources.filter(source =>
    isHumanGroupMessage(source) && source.botId === msg.botId && source.messageId !== msg.messageId &&
    source.larkAppId === msg.larkAppId && source.chatId === msg.chatId &&
    (msg.threadId && source.threadId ? msg.threadId === source.threadId :
      (source.rootId ?? source.messageId) === (msg.rootId ?? msg.messageId)) &&
    source.botOpenId && source.mentions.some(m => m.openId === source.botOpenId))
    .map(source => source.messageId)
}

export function threadParticipation(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  routeKey: string,
  binding: LarkSessionBinding | undefined,
  quickReply: EphemeralRouterThread | undefined,
  registry: TurnStateRegistry,
  recovering?: readonly LarkPendingTurn[],
) {
  if (bot.id !== msg.botId || bot.larkAppId !== msg.larkAppId) return
  if (binding && (binding.botId !== bot.id || binding.larkAppId !== bot.larkAppId ||
      binding.chatId !== msg.chatId || binding.chatType === 'p2p')) return

  const prefix = buildRouteKey(bot.larkAppId, msg.chatId, '')
  const primary = binding?.routeKey ?? quickReply?.primaryRouteKey ?? routeKey
  if (!primary.startsWith(prefix) || !isGroupTopicEligible({
    chatType: msg.chatType, routeKey: primary, rootId: msg.rootId, threadId: msg.threadId,
  })) return
  const keys = [primary, ...(binding?.aliasRouteKeys ?? quickReply?.aliasRouteKeys ?? [])]
  const native = keys.filter(isNativeThreadRouteKey)
  // Old bindings can contain multiple unrelated native threads. A root hit
  // must never override a conflicting native thread on the incoming message.
  if (native.length > 1 || (msg.threadId && native.length && !native.includes(prefix + msg.threadId))) return
  if (binding?.threadReplyConfirmed || (!binding && quickReply?.confirmedBotId === bot.id)) {
    return 'confirmed' as const
  }

  if (msg.senderType !== 'user') return
  // On restart the last message of a merged batch can be an unmentioned
  // supplement. Its original mention is not in the live registry yet.
  if (binding && recovering?.some(turn =>
    turn.trigger === 'mention' && turn.sessionId === binding.sessionId &&
    turn.botId === bot.id && turn.chatId === msg.chatId && keys.includes(turn.routeKey) &&
    turn.inboundMsg && isHumanThreadMention(turn.inboundMsg, turn.trigger) &&
    turn.inboundMsg.botId === bot.id && turn.inboundMsg.chatId === msg.chatId && turn.inboundMsg.larkAppId === bot.larkAppId &&
    (!turn.inboundMsg.threadId || !msg.threadId || turn.inboundMsg.threadId === msg.threadId) &&
    !registry.isMessageRecalled(bot.id, turn.messageId, Date.now(), msg.chatId))) {
    return { mentionRouteKey: routeKey }
  }
  for (const entry of registry.listInflightCancels()) {
    if ((!entry.humanThreadMention && !entry.replayMentionIds?.size) ||
        entry.botId !== bot.id || entry.chatId !== msg.chatId ||
        !isGroupTopicEligible(entry) || entry.controller.signal.aborted || !entry.routeKey?.startsWith(prefix) ||
        registry.isMessageRecalled(bot.id, entry.messageId, Date.now(), msg.chatId)) continue
    if (entry.threadId && msg.threadId && entry.threadId !== msg.threadId) continue
    if (entry.sessionId && binding && entry.sessionId !== binding.sessionId) continue
    if (keys.includes(entry.routeKey) || (!binding && entry.threadId && entry.threadId === msg.threadId)) {
      return { mentionRouteKey: entry.routeKey }
    }
  }
}
