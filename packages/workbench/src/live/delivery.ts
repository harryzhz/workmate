import { PAGE_DELIVERY_MS } from '@workmate/live'
import { isLarkCardFallbackError, isLarkMessageRecalledError, isLarkRateLimitError, liveReplyParts, liveReplyText,
  type InboundLarkMessage, type LarkBotTransport, type ReplyFooterOptions,
  type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import type { LiveProposal } from '../turn-stream-collector.js'
import { confirmedParts, pageReplyAnchor } from './audience.js'
import type { LiveService } from './service.js'

export class LiveDeliveryError extends Error {
  constructor(message: string, readonly retired = false) { super(message) }
}

interface Delivery {
  service?: LiveService
  proposal?: LiveProposal
  msg: InboundLarkMessage
  session: string
  text: string
  empty: boolean
  recoveredText?: boolean
  useCard: boolean
  footer: ReplyFooterOptions
  transport: Pick<LarkBotTransport, 'sendReply'>
  replyMode: SendLarkReplyOptions['replyMode']
  signal: AbortSignal
  cancelled(): boolean
  warn(message: string): void
  record(message: string): void
}

async function prepare(input: Delivery) {
  const { service, proposal, msg, session, signal } = input
  if (!proposal?.program || input.empty) return
  try {
    return await service?.prepare(msg, session, proposal.seq, proposal.program, input.replyMode, signal)
  } catch {
    input.warn('[workmate] 交互页不可用，保留完整文字回复')
  }
}

const retired = () => new LiveDeliveryError('交互页已取消或失效，已停止投递', true)
const PART_TIMEOUT_MS = 5000
type Part = ReturnType<typeof liveReplyParts>[number]

async function sendPart(input: Delivery, part: Part, anchor: string,
  stopped: () => boolean, overall: number, canReplace: boolean) {
  const now = Date.now()
  const remaining = Math.min(PART_TIMEOUT_MS, overall - now)
  if (remaining <= 0) throw Error('交互页投递超时')
  const deadline = now + remaining
  const timeout = new AbortController()
  const signal = AbortSignal.any([input.signal, timeout.signal])
  signal.throwIfAborted()
  const timer = setTimeout(() => timeout.abort(), remaining)
  let interrupt: () => void
  const aborted = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason)
    signal.addEventListener('abort', interrupt, { once: true })
  })
  let rejected = false
  try {
    const sent = await Promise.race([input.transport.sendReply({
      card: part.card, post: part.post, pageAppId: input.msg.larkAppId,
      chatId: input.msg.chatId, replyToMessageId: anchor, replyMode: input.replyMode,
      signal, httpDeadlineMs: deadline, resolveRetryTarget: () => stopped() ? undefined : anchor,
      onAttemptState: state => { rejected = state === 'rejected' },
    }), aborted])
    signal.throwIfAborted()
    return sent
  } catch (error) {
    if (!canReplace || !rejected || (part.card && !isLarkCardFallbackError(error)) || stopped() || signal.aborted ||
        isLarkMessageRecalledError(error) || isLarkRateLimitError(error)) throw error
    return null
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', interrupt!)
  }
}

// Never replay an acknowledged prefix. An explicit card rejection can switch
// the unsent suffix to post. An uncertain response stops delivery entirely.
export async function deliverLive(input: Delivery) {
  const { msg, proposal, service, session } = input
  const associated = new Set([msg.messageId, pageReplyAnchor(msg, input.replyMode)])
  const overall = Date.now() + PAGE_DELIVERY_MS
  const tracker = service?.publications
  const publication = proposal?.seq === undefined ? undefined
    : tracker?.begin(session, proposal.seq, msg, associated, overall, input.signal)
  if (publication === 'duplicate') throw retired()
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
  let ready = await prepare(input)
  if (!ready) {
    finish?.()
    if (!input.empty && !input.recoveredText) text += '\n\n未生成可用交互页，请补充条件后用 /page 重试。'
  }
  const confirmed: SendLarkReplyResult[] = []
  let anchor = pageReplyAnchor(msg, replyMode)
  const stopped = () => input.signal.aborted || input.cancelled() ||
    (ready ? !ready.available([...associated]) : !!service?.hasRecalled(msg, [...associated]))
  if (stopped()) throw retired()
  if (msg.threadId && (replyMode === 'chat' || !msg.rootId)) {
    throw new LiveDeliveryError('交互页话题信息不完整，已停止投递')
  }
  try {
    const parts = liveReplyParts(text, footer, input.useCard, ready?.entry)
    while (parts.length) {
      if (stopped()) throw retired()
      const part = parts.shift()!
      const last = !parts.length
      const sent = await sendPart(input, part, anchor, stopped, overall, !!part.card || (last && !!ready))
      if (sent === null) {
        if (part.card) {
          const suffix = [part, ...parts].map(p => p.markdown).join('\n\n')
          parts.splice(0, parts.length, ...liveReplyParts(suffix, footer, false, ready?.entry))
        } else {
          finish?.()
          ready = undefined
          const notice = '\n\n交互页链接发送失败，请用 /page 重试。'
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
      if (stopped() || (last && ready && !ready.delivered(confirmed))) throw retired()
      input.record(sent.messageId!)
      if (last) return { sent: ids.length === 1 ? sent : { ...sent, partMessageIds: ids }, text, cancelled: false }
      anchor = pageReplyAnchor(msg, replyMode, confirmed[0])
      associated.add(anchor)
    }
    throw new LiveDeliveryError('交互页没有可投递的正文')
  } catch (error) {
    if (error instanceof LiveDeliveryError) throw error
    if (stopped() || isLarkMessageRecalledError(error)) throw retired()
    throw new LiveDeliveryError(`交互页回复未确认，已送达 ${confirmed.length} 段，未重复发送`)
  }
}
