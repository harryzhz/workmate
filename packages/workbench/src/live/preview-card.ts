import { buildPagePreviewCard, isLarkApiRejection, isLarkMessageRecalledError, previewCardHash,
  type InboundLarkMessage, type LarkBotTransport, type PageEntry, type PreviewCardReceipt,
  type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import { confirmedParts, pageReplyAnchor } from './audience.js'

export type { PreviewCardReceipt }
type Mode = SendLarkReplyOptions['replyMode']
export type PageTransport = Pick<LarkBotTransport, 'sendReply'> &
  Partial<Pick<LarkBotTransport, 'pageCardReceipt' | 'patchMessageCard'>>
type Budget = { signal: AbortSignal; deadlineMs: number }

export class PreviewCardError extends Error {
  constructor(readonly outcome: 'unknown' | 'rejected' | 'cancelled') {
    super(outcome === 'unknown' ? '预览卡回执未确认' : outcome === 'rejected' ? '预览卡被拒绝' : '预览卡已取消')
  }
}

export const PART_TIMEOUT_MS = 5000
const VERIFY_MS = 3000

// The HTTP adapter enforces the same deadline. Also bound SDK implementations
// that never settle their promise after aborting a request.
export async function pageRequest<T>(parent: AbortSignal, deadlineMs: number, run: (budget: Budget) => Promise<T>) {
  const remaining = deadlineMs - Date.now()
  if (remaining <= 0) throw Error('交互页投递超时')
  const timeout = new AbortController()
  const signal = AbortSignal.any([parent, timeout.signal])
  signal.throwIfAborted()
  const timer = setTimeout(() => timeout.abort(), remaining)
  timer.unref?.()
  let interrupt: () => void
  const aborted = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason)
    signal.addEventListener('abort', interrupt, { once: true })
  })
  try {
    const result = await Promise.race([run({ signal, deadlineMs }), aborted])
    signal.throwIfAborted()
    if (Date.now() >= deadlineMs) throw Error('交互页投递超时')
    return result
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', interrupt!)
  }
}

interface PreviewSend {
  msg: InboundLarkMessage
  replyMode: Mode
  entry: PageEntry
  transport: PageTransport
  signal: AbortSignal
  cancelled(): boolean
}

function privateScope(msg: InboundLarkMessage) {
  return { privateBotId: msg.chatType === 'p2p' ? msg.botId : undefined }
}

// Older receipts do not carry a private scope. Always derive it from the original inbound message.
export function restoredPreviewReceipt(msg: InboundLarkMessage | undefined, receipt?: PreviewCardReceipt | 'claimed') {
  if (!msg || !receipt || receipt === 'claimed' || receipt.chatId !== msg.chatId || receipt.larkAppId !== msg.larkAppId) return
  return { ...receipt, ...privateScope(msg) }
}

export async function sendPreviewCard(input: PreviewSend): Promise<PreviewCardReceipt> {
  const { msg, transport, replyMode, entry, signal, cancelled } = input
  if (signal.aborted || cancelled()) throw new PreviewCardError('cancelled')
  if (!msg.chatId || !msg.larkAppId || !msg.messageId || !msg.senderOpenId || msg.senderType !== 'user' ||
      (msg.threadId && (replyMode === 'chat' || !msg.rootId))) throw new PreviewCardError('rejected')
  const anchor = pageReplyAnchor(msg, replyMode)
  let rejected = false
  try {
    const card = buildPagePreviewCard(entry)
    const sent = await pageRequest(signal, Date.now() + PART_TIMEOUT_MS, budget => transport.sendReply({
      card, pageAppId: msg.larkAppId, chatId: msg.chatId, replyMode, replyToMessageId: anchor,
      signal: budget.signal, httpDeadlineMs: budget.deadlineMs, resolveRetryTarget: () => undefined,
      onAttemptState: state => { rejected = state === 'rejected' },
    }))
    if (!sent.messageId || !confirmedParts(msg, replyMode, [sent])) throw new PreviewCardError('unknown')
    // Never persist the raw card or the preview grant alongside the message ID.
    return { ...privateScope(msg), messageId: sent.messageId, chatId: sent.chatId, larkAppId: sent.larkAppId,
      rootId: sent.rootId, threadId: sent.threadId, parentId: replyMode === 'chat' ? undefined : anchor,
      previewHash: previewCardHash(entry) }
  } catch {
    if (signal.aborted || cancelled()) throw new PreviewCardError('cancelled')
    throw new PreviewCardError(rejected ? 'rejected' : 'unknown')
  }
}

export type MarkPreview = (early: PreviewCardReceipt | 'claimed') => void

export async function retirePreviewCard(transport: PageTransport, receipt: PreviewCardReceipt,
  signal: AbortSignal = new AbortController().signal, mark?: MarkPreview) {
  const read = transport.pageCardReceipt?.bind(transport)
  if (!read) throw new PreviewCardError('unknown')
  // The platform can echo our DELETE before it acknowledges the request.
  // Detach only this early card, never the question or its reply target.
  mark?.('claimed')
  try {
    const removed = await pageRequest(signal, Date.now() + VERIFY_MS, budget => read({ ...budget, action: 'retire', receipt }))
    if (!removed) throw new PreviewCardError('unknown')
  } catch (error) {
    mark?.(receipt)
    throw error
  }
}

export interface CardDelivery {
  msg: InboundLarkMessage
  replyMode: Mode
  transport: PageTransport
  signal: AbortSignal
}

function verify(input: CardDelivery, receipt: PreviewCardReceipt, overall: number, card?: Record<string, unknown>) {
  const read = input.transport.pageCardReceipt?.bind(input.transport)
  if (!read) return
  return pageRequest(input.signal, Math.min(overall, Date.now() + VERIFY_MS), budget =>
    read(card ? { ...budget, action: 'patch', receipt, card } : { ...budget, action: 'verify', receipt }))
}

export async function replacePreview(input: CardDelivery, receipt: PreviewCardReceipt,
  card: Record<string, unknown>, stopped: () => boolean, overall: number) {
  const { transport, msg, replyMode, signal } = input
  const patch = transport.patchMessageCard?.bind(transport)
  if (!patch) return
  let original: SendLarkReplyResult | undefined
  try {
    original = await verify(input, receipt, overall)
  } catch (error) {
    if (stopped() || isLarkMessageRecalledError(error)) throw error
    // No mutation was attempted. Revoke this grant and use normal delivery.
    return
  }
  if (!original || original.messageId !== receipt.messageId || !confirmedParts(msg, replyMode, [original])) return
  if (stopped()) throw new PreviewCardError('cancelled')
  try {
    await pageRequest(signal, Math.min(overall, Date.now() + PART_TIMEOUT_MS), budget =>
      patch(receipt.messageId, card, { throwOnError: true, pageReceipt: receipt,
        signal: budget.signal, httpDeadlineMs: budget.deadlineMs }))
    return original
  } catch (error) {
    if (stopped() || isLarkMessageRecalledError(error)) throw error
    if (isLarkApiRejection(error)) return
    // An uncertain PATCH may already have replaced the card. Only an exact
    // read of this version can confirm it. Never retry or delete it on doubt.
    const verified = await verify(input, receipt, overall, card)
    if (verified?.messageId !== receipt.messageId) throw new PreviewCardError('unknown')
    return verified
  }
}

export async function reconcilePageSend(input: CardDelivery, anchor: string, card: Record<string, unknown>,
  overall: number, first?: SendLarkReplyResult) {
  const read = input.transport.pageCardReceipt?.bind(input.transport)
  if (!read) return
  const { msg, replyMode } = input
  return pageRequest(input.signal, Math.min(overall, Date.now() + VERIFY_MS), budget => read({
    ...budget, action: 'send', card, receipt: { ...privateScope(msg), chatId: msg.chatId, larkAppId: msg.larkAppId,
      parentId: replyMode === 'chat' ? undefined : anchor, threadId: first?.threadId ?? msg.threadId },
  }))
}
