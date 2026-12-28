import { PAGE_DELIVERY_MS, type PageFormatIssue } from '@workmate/live'
import { isLarkCardFallbackError, isLarkMessageRecalledError, isLarkRateLimitError, liveReplyParts, liveReplyText,
  type ReplyFooterOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import { previewReceiptKey } from '../storage/preview-receipts.js'
import type { LiveProposal } from '../turn-stream-collector.js'
import { confirmedParts, pageReplyAnchor } from './audience.js'
import type { LiveService, PagePreparationIssue } from './service.js'
import { pageRequest, PART_TIMEOUT_MS, reconcilePageSend, replacePreview, retirePreviewCard,
  type CardDelivery, type PreviewCardReceipt } from './preview-card.js'

export { PreviewCardError, retirePreviewCard, sendPreviewCard, type PreviewCardReceipt } from './preview-card.js'

export class LiveDeliveryError extends Error {
  constructor(message: string, readonly retired = false) { super(message) }
}

interface Delivery extends CardDelivery {
  service?: LiveService
  proposal?: LiveProposal
  session: string
  text: string
  empty: boolean
  recoveredText?: boolean
  useCard: boolean
  footer: ReplyFooterOptions
  earlyCard?: PreviewCardReceipt
  previewAttempt?: boolean
  turnId?: string
  onRetired?(key: string): void
  onPreviewRevoked?(): void
  onPublished?(): void
  cancelled(): boolean
  warn(message: string): void
  record(message: string): void
}

type PageFailure = PageFormatIssue | PagePreparationIssue | 'missing' | 'unavailable' | 'interrupted'
const notices: Record<Exclude<PageFailure, 'cancelled' | 'recalled'>, string> = {
  missing: '本次回答没有生成交互页。',
  interrupted: '交互页生成中断，未发布草稿。',
  'no-body': '回答缺少正文，交互页未发布。',
  incomplete: '交互页生成不完整，未发布。',
  multiple: '回答包含多个页面，无法确定要发布哪一个。',
  format: '交互页格式不正确，未发布。',
  oversize: '交互页或回答超过大小限制，未发布页面。',
  privacy: '页面可能包含敏感信息，已停止分享。',
  unsafe: '交互页使用了不支持的功能，未通过安全检查。',
  syntax: '交互页代码有误，未发布。',
  empty: '交互页没有可显示的内容，未发布。',
  inactive: '交互页缺少有效操作，未发布。',
  disabled: '当前对话未启用交互页。',
  access: '当前对话无法发布交互页。',
  address: '交互页发布地址不可用，请管理员检查服务地址。',
  unavailable: '交互页服务暂时不可用。',
}

type ReadyPage = NonNullable<Awaited<ReturnType<LiveService['prepare']>>>

async function prepare(input: Delivery): Promise<ReadyPage | PageFailure> {
  const { service, proposal, msg, session, signal } = input
  if (!proposal) return 'missing'
  if (proposal.program === undefined) return proposal.issue ?? 'interrupted'
  if (!service) return 'unavailable'
  let failure: PageFailure = 'unavailable'
  try {
    const ready = await service.prepare(msg, session, proposal.seq, proposal.program, input.replyMode, signal,
      issue => { failure = issue })
    return ready ?? failure
  } catch {
    // The caller reports a fixed category, never the storage or parser exception.
    return 'unavailable'
  }
}

const retired = (reason: 'cancelled' | 'recalled' | 'access' | 'duplicate' = 'recalled') => {
  const reasons = { cancelled: '投递已取消', recalled: '关联消息已撤回', access: '发布权限已失效', duplicate: '已在投递，忽略重复请求' }
  return new LiveDeliveryError('交互页' + reasons[reason], true)
}

function stoppedError(input: Delivery, associated: Set<string>) {
  if (input.signal.aborted || input.cancelled()) return retired('cancelled')
  return retired(input.service?.hasRecalled(input.msg, [...associated]) ? 'recalled' : 'access')
}

type Part = ReturnType<typeof liveReplyParts>[number]

export async function withPageReceipt<T extends SendLarkReplyResult | null>(
  service: LiveService | undefined, msg: CardDelivery['msg'], send: () => Promise<T>, associated?: ReadonlySet<string>,
): Promise<T> {
  const watch = service?.publications?.watchReceipt(msg)
  try {
    const sent = await send()
    if (sent?.messageId && watch?.recalled(sent.messageId)) throw retired()
    if (watch && associated) {
      for (const id of associated) if (watch.recalled(id)) throw retired()
    }
    return sent
  } finally {
    watch?.off()
  }
}

async function sendPart(input: Delivery, part: Part, anchor: string, stopped: () => boolean,
  overall: number, canReplace: boolean, confirmed: readonly SendLarkReplyResult[]) {
  const deadline = Math.min(overall, Date.now() + PART_TIMEOUT_MS)
  let rejected = false
  try {
    const result = await pageRequest(input.signal, deadline, ({ signal }) => input.transport.sendReply({
      card: part.card, post: part.post, pageAppId: input.msg.larkAppId,
      chatId: input.msg.chatId, replyToMessageId: anchor, replyMode: input.replyMode,
      signal, httpDeadlineMs: deadline, resolveRetryTarget: () => stopped() ? undefined : anchor,
      onAttemptState: state => { rejected = state === 'rejected' },
    }))
    if (!result.messageId) throw Error('缺少消息回执')
    return result
  } catch (error) {
    if (stopped() || isLarkMessageRecalledError(error)) throw error
    if (rejected) {
      if (canReplace && !isLarkRateLimitError(error) && (!part.card || isLarkCardFallbackError(error))) return null
      throw new LiveDeliveryError(`渠道已拒绝交互页回复，已送达 ${confirmed.length} 段，已停止投递`)
    }
    if (isLarkRateLimitError(error)) throw error
    if ((input.earlyCard || input.previewAttempt) && part.card) {
      const verified = await reconcilePageSend(input, anchor, part.card, overall, confirmed[0])
      if (verified) return verified
    }
    throw error
  }
}

// A matching recall while DELETE awaits its ACK may be our own echo.
// Keep watching it and retain the verified card until the result is known.
export async function retireForFallback(
  input: Pick<Delivery, 'transport' | 'service' | 'signal' | 'msg' | 'replyMode' | 'turnId' | 'onRetired' | 'warn'>,
  receipt: PreviewCardReceipt, associated?: Set<string>,
) {
  const { service, msg, turnId } = input
  const key = previewReceiptKey(msg, input.replyMode, receipt)
  const watch = service?.publications?.watchReceipt(msg)
  const recalled = () => !!(watch?.recalled(receipt.messageId) || service?.hasRecalled(msg, [receipt.messageId]))
  let release: (() => void) | undefined
  const submit = (signal: AbortSignal) => {
    if (recalled()) throw retired()
    if (turnId) release = service?.retirements?.begin(turnId, key, receipt, signal, recalled)
    // The request watch retains the ID while the publication still tracks
    // the question, its reply target and any previously delivered segments.
    associated?.delete(receipt.messageId)
  }
  try {
    if (recalled()) throw retired()
    await retirePreviewCard(input.transport, receipt, input.signal, submit)
  } catch (error) {
    associated?.add(receipt.messageId)
    if (isLarkMessageRecalledError(error) || recalled() || error instanceof LiveDeliveryError) {
      if (turnId) service?.retirements?.settle(turnId, key, 'withdrawn')
      throw retired()
    }
    // The preview grant is gone. Never delete an unverified card.
    input.warn('[workmate] 预览卡无法核实或撤销，单独发送终稿')
    return
  } finally {
    release?.()
    watch?.off()
  }
  associated?.delete(receipt.messageId)
  input.onRetired?.(key)
  if (turnId) service?.retirements?.settle(turnId, key, 'removed')
}

// Only a preflight refusal or an explicit business rejection reaches this
// fallback. An uncertain mutation is never deleted, retried, or sent anew.
async function updateFirst(input: Delivery, part: Part, associated: Set<string>, stopped: () => boolean, overall: number) {
  const receipt = input.earlyCard!
  const updated = part.card && await replacePreview(input, receipt, part.card, stopped, overall)
  if (updated) return updated
  if (stopped()) throw stoppedError(input, associated)
  input.onPreviewRevoked?.()
  await retireForFallback(input, receipt, associated)
  if (stopped()) throw stoppedError(input, associated)
}

// Never replay an acknowledged prefix. An explicit card rejection can switch
// the unsent suffix to post. An uncertain response stops delivery entirely.
export async function deliverLive(input: Delivery) {
  const { msg, proposal, service, session } = input
  const associated = new Set([msg.messageId, pageReplyAnchor(msg, input.replyMode)])
  const early = input.earlyCard
  if (early && (!confirmedParts(msg, input.replyMode, [early]) ||
      early.parentId !== (input.replyMode === 'chat' ? undefined : pageReplyAnchor(msg, input.replyMode)))) {
    input.onPreviewRevoked?.()
    input = { ...input, earlyCard: undefined, previewAttempt: true }
  } else if (early) associated.add(early.messageId)
  const overall = Date.now() + PAGE_DELIVERY_MS
  const tracker = service?.publications
  const publication = proposal?.seq === undefined ? undefined
    : tracker?.begin(session, proposal.seq, msg, associated, overall, input.signal)
  if (publication === 'duplicate') throw retired('duplicate')
  try {
    return await sendParts(publication ? { ...input, signal: publication.signal } : input,
      associated, overall, publication?.finish)
  } finally {
    publication?.finish()
  }
}

async function sendParts(input: Delivery, associated: Set<string>, overall: number, finish?: () => void) {
  const { msg, replyMode, service, footer } = input
  let text = input.empty ? '想用交互页探索什么？请在 /page 后写下问题。' : liveReplyText(input.text)
  const result = input.empty || input.recoveredText ? undefined : await prepare(input)
  let ready = typeof result === 'object' ? result : undefined
  if (!ready) {
    if (input.earlyCard) input.onPreviewRevoked?.()
    finish?.()
    if (result === 'cancelled' || result === 'recalled') throw retired(result)
    if (typeof result === 'string') {
      input.warn(`[workmate] 交互页未发布（${result}），保留文字回复`)
      text += '\n\n' + notices[result]
    }
  }
  const confirmed: SendLarkReplyResult[] = []
  let anchor = pageReplyAnchor(msg, replyMode)
  const stopped = () => input.signal.aborted || input.cancelled() ||
    (ready ? !ready.available([...associated]) : !!service?.hasRecalled(msg, [...associated]))
  if (stopped()) throw stoppedError(input, associated)
  if (msg.threadId && (replyMode === 'chat' || !msg.rootId)) {
    throw new LiveDeliveryError('交互页话题信息不完整，已停止投递')
  }
  try {
    const parts = liveReplyParts(text, footer, input.useCard, ready?.entry, input.earlyCard || input.previewAttempt ? 'preview' : undefined)
    let first = input.earlyCard !== undefined
    while (parts.length) {
      if (stopped()) throw stoppedError(input, associated)
      const part = parts.shift()!
      const last = !parts.length
      const patched = first && await updateFirst(input, part, associated, stopped, overall)
      first = false
      const sent = patched || await withPageReceipt(service, msg,
        () => sendPart(input, part, anchor, stopped, overall, !!part.card || (last && !!ready), confirmed), associated)
      if (sent === null) {
        if (part.card) {
          const suffix = [part, ...parts].map(p => p.markdown).join('\n\n')
          parts.splice(0, parts.length, ...liveReplyParts(suffix, footer, false, ready?.entry))
        } else {
          finish?.()
          ready = undefined
          const notice = '\n\n交互页链接发送失败，已改为仅发送正文。'
          text += notice
          parts.push(...liveReplyParts(part.markdown + notice, footer, false))
        }
        continue
      }
      confirmed.push(sent)
      const ids = confirmedParts(msg, replyMode, confirmed)
      if (!ids) {
        throw new LiveDeliveryError('交互页回复回执缺失或受众不一致，已停止投递')
      }
      associated.add(sent.messageId!)
      if (stopped()) throw stoppedError(input, associated)
      if (last && ready) {
        let published
        try {
          published = ready.delivered(confirmed)
        } catch {
          throw new LiveDeliveryError('正文已送达，交互页发布失败，未重复发送')
        }
        if (!published) throw stoppedError(input, associated)
      }
      input.record(sent.messageId!)
      if (last) {
        if (ready) input.onPublished?.()
        return { sent: ids.length === 1 ? sent : { ...sent, partMessageIds: ids }, text, cancelled: false }
      }
      anchor = pageReplyAnchor(msg, replyMode, confirmed[0])
      associated.add(anchor)
    }
    throw new LiveDeliveryError('交互页没有可投递的正文')
  } catch (error) {
    if (error instanceof LiveDeliveryError) throw error
    if (isLarkMessageRecalledError(error)) throw retired()
    if (stopped()) throw stoppedError(input, associated)
    throw new LiveDeliveryError(`交互页回复未确认，已送达 ${confirmed.length} 段，未重复发送`)
  }
}
