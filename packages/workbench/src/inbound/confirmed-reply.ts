import type { InboundLarkMessage, SendLarkReplyResult } from '@workmate/channel-lark'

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
