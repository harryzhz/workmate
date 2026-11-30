import type { InboundLarkMessage } from '@workmate/channel-lark'

function isDirectBotMention(msg: Pick<InboundLarkMessage, 'botOpenId' | 'mentions'>): boolean {
  return Boolean(msg.botOpenId && msg.mentions.some((m) => m.openId === msg.botOpenId))
}

/**
 * Whether an ignored inbound message should still be captured into group triage
 * history (excluded for disabled bots/groups and self-authored messages).
 */
export function shouldRecordIgnoredGroupContext(
  msg: Pick<InboundLarkMessage, 'chatType'>,
  reason: string,
): boolean {
  return (
    msg.chatType === 'group' &&
    reason !== 'bot_disabled' &&
    reason !== 'self_message' &&
    reason !== 'group_disabled'
  )
}

/**
 * Whether an ignored inbound message should write an `audit_events` entry and
 * increment `ignored` telemetry counters.
 *
 * Unmentioned chatter in disabled groups (`group_disabled`) or on disabled bots
 * (`bot_disabled`) is suppressed to prevent runtime-log spam and inflated metrics;
 * explicit `@bot` mentions in those states are still recorded so operators can see
 * why a direct mention received no reply.
 */
export function shouldAuditIgnoredDecision(
  msg: Pick<InboundLarkMessage, 'botOpenId' | 'mentions'>,
  reason: string,
): boolean {
  if (reason === 'no_matching_rule' || reason === 'self_message') {
    return false
  }
  if (reason === 'group_disabled' || reason === 'bot_disabled') {
    return isDirectBotMention(msg)
  }
  return true
}
