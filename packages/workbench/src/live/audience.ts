import type { InboundLarkMessage, SendLarkReplyOptions, SendLarkReplyResult } from '@workmate/channel-lark'
import { resolveCanonicalTopicAnchor } from '../topics/topic-service.js'

type Mode = SendLarkReplyOptions['replyMode']

/** Bind the first confirmed native thread to the original question, never to a quoted ancestor. */
export function confirmedParts(msg: InboundLarkMessage, replyMode: Mode,
  receipts: readonly SendLarkReplyResult[], recalled: (id: string) => boolean) {
  if (!receipts.length || !msg.messageId || !msg.larkAppId || !msg.chatId || recalled(msg.messageId)) return
  const anchor = msg.replyAnchorMessageId || msg.messageId
  if (recalled(anchor)) return
  const native = msg.chatType === 'group' && (replyMode === 'new-topic' || !!msg.threadId)
  const thread = msg.threadId || receipts[0]?.threadId
  const expectedRoot = resolveCanonicalTopicAnchor({ ...msg, replyMode })?.rootMessageId
  if (native && (replyMode === 'chat' || !expectedRoot || !thread || !/^omt_\S+$/.test(thread) || (msg.threadId && !msg.rootId))) return
  const ids = new Set<string>()
  for (const part of receipts) {
    const id = part.messageId?.trim()
    if (!id || id !== part.messageId || id === msg.messageId || id === anchor || ids.has(id) || recalled(id) ||
        part.retrySkipped || part.chatId !== msg.chatId || part.larkAppId !== msg.larkAppId) return
    if (native) {
      if (part.rootId !== expectedRoot || part.threadId !== thread) return
    } else if (part.threadId || (part.rootId && (replyMode === 'chat' || part.rootId !== expectedRoot))) return
    ids.add(id)
  }
  return [...ids]
}
