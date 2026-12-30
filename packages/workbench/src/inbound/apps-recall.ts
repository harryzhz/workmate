import type { GroupReplyMode, InboundLarkMessage } from '@workmate/channel-lark'
import { previewReceiptKey } from '../storage/preview-receipts.js'
import { appsReplyAnchor } from '../apps/audience.js'
import type { PreviewRetirements } from '../apps/preview-retirement.js'
import { restoredPreviewReceipt } from '../apps/preview-card.js'
import { appsRecallMatches, type AppsTurn } from '../apps/turn.js'
import type { LarkPendingTurn } from '../types.js'

export type AppsRecord = Pick<LarkPendingTurn, 'id' | 'botId' | 'chatId' | 'messageId' | 'inboundMsg' | 'replyMode'> & {
  readonly appsDelivery?: AppsTurn
  readonly cancelController?: AbortController
  appsRecalled?: true
}

// While routing, the controller belongs to the input even before it has a turn ID.
export interface RoutingApps {
  readonly turnId?: string
  readonly msg: InboundLarkMessage
  readonly replyMode: GroupReplyMode
  readonly apps?: AppsTurn
}

export function appsSource(turn: AppsRecord): RoutingApps | undefined {
  const msg = turn.inboundMsg
  if (!msg || msg.botId !== turn.botId || msg.chatId !== turn.chatId || msg.messageId !== turn.messageId) return
  const apps = turn.appsDelivery ?? msg.appsDelivery
  return { turnId: turn.id, msg, replyMode: turn.replyMode, apps }
}

export function appsSourceIds({ turnId, msg, replyMode, apps }: RoutingApps, deleting?: PreviewRetirements) {
  const ids = [msg.messageId]
  const target = appsReplyAnchor(msg, replyMode)
  if (target !== msg.messageId) ids.push(target)
  const card = restoredPreviewReceipt(msg, apps?.early)
  if (card && !(turnId && deleting?.pending(turnId, previewReceiptKey(msg, replyMode, card)))) ids.push(card.messageId)
  return ids
}

export function matchesAppsSource(source: RoutingApps | undefined, bot: string, id: string, chat?: string,
  deleting?: PreviewRetirements) {
  return !!source && appsRecallMatches(source.msg, bot, chat) && appsSourceIds(source, deleting).includes(id)
}
