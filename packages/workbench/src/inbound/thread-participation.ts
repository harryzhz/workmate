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

// Older snapshots copied the whole batch's @mentions onto its unmentioned tail.
// Keep the accepted input, but never infer a surviving source from the merged text.
export function restoreThreadSupplement(turn: LarkPendingTurn): LarkPendingTurn {
  const msg = turn.inboundMsg
  if (turn.trigger !== 'active-thread' || !msg?.mergedInput || !isHumanGroupMessage(msg) || !msg.botOpenId) return turn
  const mentions = msg.mentions.filter(m => m.openId !== msg.botOpenId)
  if (mentions.length === msg.mentions.length) return turn
  return { ...turn, inboundMsg: { ...msg, mentions, replayMentionIds: msg.replayMentionIds ?? [] } }
}

export function replayMentionIds(lead: LarkPendingTurn, peers: readonly LarkPendingTurn[] = []) {
  const msg = lead.inboundMsg
  if (lead.trigger !== 'active-thread' || !msg?.mergedInput || !isHumanGroupMessage(msg) ||
      (!peers.length && !Array.isArray(msg.replayMentionIds))) return
  const ids = new Set<string>()
  for (const member of [...peers, lead]) {
    const source = member.inboundMsg
    if (!source || !isHumanGroupMessage(source) || source.messageId !== member.messageId ||
        member.sessionId !== lead.sessionId || member.botId !== lead.botId || member.chatId !== lead.chatId ||
        source.botId !== msg.botId || source.larkAppId !== msg.larkAppId || source.chatId !== msg.chatId) continue
    const sameThread = msg.threadId && source.threadId ? msg.threadId === source.threadId :
      (source.rootId ?? source.messageId) === (msg.rootId ?? msg.messageId)
    if (!sameThread) continue
    if (member.trigger === 'mention' && source.botOpenId && source.mentions.some(m => m.openId === source.botOpenId)) {
      ids.add(source.messageId)
    } else if (member.trigger === 'active-thread' && source.mergedInput && Array.isArray(source.replayMentionIds)) {
      for (const id of source.replayMentionIds) if (typeof id === 'string' && id.trim()) ids.add(id)
    }
  }
  ids.delete(msg.messageId)
  return ids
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
  // Only the accepted supplement itself can resume with an empty set of sources.
  // Admission for subsequent messages still depends on a surviving mention or a receipt.
  if (binding && recovering?.some(turn =>
    turn.sessionId === binding.sessionId &&
    turn.botId === bot.id && turn.chatId === msg.chatId && keys.includes(turn.routeKey) &&
    turn.inboundMsg && turn.inboundMsg.messageId === turn.messageId && isHumanGroupMessage(turn.inboundMsg) &&
    (turn.trigger === 'mention' || (turn.trigger === 'active-thread' && turn.messageId === msg.messageId &&
      turn.inboundMsg.mergedInput && Array.isArray(turn.inboundMsg.replayMentionIds))) &&
    turn.inboundMsg.botId === bot.id && turn.inboundMsg.chatId === msg.chatId && turn.inboundMsg.larkAppId === bot.larkAppId &&
    (!turn.inboundMsg.threadId || !msg.threadId || turn.inboundMsg.threadId === msg.threadId) &&
    !registry.isMessageRecalled(bot.id, turn.messageId, Date.now(), msg.chatId))) {
    return { mentionRouteKey: routeKey }
  }
  for (const entry of registry.listInflightCancels()) {
    if (registry.isThreadRetired(entry.controller.signal) || (!entry.humanThreadMention && !entry.replayMentionIds?.size) ||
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
