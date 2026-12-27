import type { GroupReplyMode, InboundLarkMessage } from '@workmate/channel-lark'
import { previewReceiptKey } from '../storage/preview-receipts.js'
import { pageReplyAnchor } from '../live/audience.js'
import type { PreviewRetirements } from '../live/preview-retirement.js'
import { restoredPreviewReceipt } from '../live/preview-card.js'
import { pageRecallMatches, type PageTurn } from '../live/turn.js'
import type { LarkPendingTurn } from '../types.js'

export type PageRecord = Pick<LarkPendingTurn, 'id' | 'botId' | 'chatId' | 'messageId' | 'inboundMsg' | 'replyMode'> & {
  readonly pageDelivery?: PageTurn
  readonly cancelController?: AbortController
  pageRecalled?: true
}

// While routing, the controller belongs to the input even before it has a turn ID.
export interface RoutingPage {
  readonly turnId?: string
  readonly msg: InboundLarkMessage
  readonly replyMode: GroupReplyMode
  readonly page?: PageTurn
}

export function pageSource(turn: PageRecord): RoutingPage | undefined {
  const msg = turn.inboundMsg
  if (!msg || msg.botId !== turn.botId || msg.chatId !== turn.chatId || msg.messageId !== turn.messageId) return
  const page = turn.pageDelivery ?? msg.pageDelivery
  return { turnId: turn.id, msg, replyMode: turn.replyMode, page }
}

export function pageSourceIds({ turnId, msg, replyMode, page }: RoutingPage, deleting?: PreviewRetirements) {
  const ids = [msg.messageId]
  const target = pageReplyAnchor(msg, replyMode)
  if (target !== msg.messageId) ids.push(target)
  const card = restoredPreviewReceipt(msg, page?.early)
  if (card && !(turnId && deleting?.pending(turnId, previewReceiptKey(msg, replyMode, card)))) ids.push(card.messageId)
  return ids
}

export function matchesPageSource(source: RoutingPage | undefined, bot: string, id: string, chat?: string,
  deleting?: PreviewRetirements) {
  return !!source && pageRecallMatches(source.msg, bot, chat) && pageSourceIds(source, deleting).includes(id)
}
