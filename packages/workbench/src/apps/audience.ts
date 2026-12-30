import type { InboundLarkMessage, SendLarkReplyOptions, SendLarkReplyResult } from '@workmate/channel-lark'
import { resolveCanonicalTopicAnchor } from '../topics/topic-service.js'

type Mode = SendLarkReplyOptions['replyMode']

// The first part replies to the original target. Subsequent native-topic
// parts use the root confirmed by the platform, which can be a different message.
export function appsReplyAnchor(msg: InboundLarkMessage, mode: Mode, first?: SendLarkReplyResult) {
  if (mode === 'chat') return msg.messageId
  if (mode === 'new-topic' && first?.rootId) return first.rootId
  return msg.replyAnchorMessageId || msg.messageId
}

/** A normal quote keeps its ancestor root. A new native topic starts at the question. */
export function confirmedParts(msg: InboundLarkMessage, replyMode: Mode,
  receipts: readonly SendLarkReplyResult[]) {
  if (!receipts.length || !msg.messageId || !msg.larkAppId || !msg.chatId) return
  const anchor = msg.replyAnchorMessageId || msg.messageId
  const native = msg.chatType === 'group' && (replyMode === 'new-topic' || !!msg.threadId)
  const thread = msg.threadId || receipts[0]?.threadId
  const expectedRoot = resolveCanonicalTopicAnchor({ ...msg, replyMode })?.rootMessageId
  const requireRoot = native || (replyMode !== 'chat' && !!msg.rootId)
  if (requireRoot && !expectedRoot) return
  if (native && (replyMode === 'chat' || !thread || !/^omt_\S+$/.test(thread) || (msg.threadId && !msg.rootId))) return
  const ids = new Set<string>()
  for (const part of receipts) {
    const id = part.messageId
    if (!id || typeof id !== 'string' || /\s/.test(id) || id === msg.messageId || id === anchor ||
        id === expectedRoot || id === msg.rootId || id === thread || ids.has(id)) return
    if (part.retrySkipped || part.chatId !== msg.chatId || part.larkAppId !== msg.larkAppId) return
    if (native ? part.threadId !== thread : !!part.threadId) return
    if ((requireRoot || part.rootId) && (replyMode === 'chat' || part.rootId !== expectedRoot)) return
    ids.add(id)
  }
  return [...ids]
}
