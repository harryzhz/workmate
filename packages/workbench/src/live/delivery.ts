import { isLarkMessageRecalledError, liveReplyParts, liveReplyText, type InboundLarkMessage,
  type LarkBotTransport, type SendLarkReplyOptions, type SendLarkReplyResult } from '@workmate/channel-lark'
import type { LiveProposal } from '../turn-stream-collector.js'
import type { LiveService } from './service.js'

export class LiveDeliveryError extends Error {
  constructor(message: string, readonly retired = false) { super(message) }
}

interface Delivery {
  service?: LiveService
  proposal?: LiveProposal
  msg: InboundLarkMessage
  session: string
  sessionMode?: string
  text: string
  empty: boolean
  transport: Pick<LarkBotTransport, 'sendReply'>
  replyMode: SendLarkReplyOptions['replyMode']
  signal: AbortSignal
  cancelled(): boolean
  warn(message: string): void
  record(message: string): void
}

type Prepared = Awaited<ReturnType<LiveService['prepare']>>

async function prepare(input: Delivery, text: string): Promise<Prepared> {
  const { service, proposal, msg, session, signal } = input
  if (!proposal || input.empty) return
  try {
    return await service?.prepare(msg, session, proposal.seq, proposal.program, text, signal, input)
  } catch {
    input.warn('[workmate] Live program unavailable, preserving the text reply')
  }
}

const retired = () => new LiveDeliveryError('Live 已取消或失效，已停止投递', true)

const PART_TIMEOUT_MS = 5000
const MAX_DELIVERY_MS = 60_000

async function sendPart(input: Delivery, post: Record<string, unknown>, anchor: string,
  stopped: () => boolean, overall: number, canReplace: boolean) {
  const now = Date.now()
  const remaining = Math.min(PART_TIMEOUT_MS, overall - now)
  if (remaining <= 0) throw Error('Live delivery deadline reached')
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
      post, chatId: input.msg.chatId, replyToMessageId: anchor, replyMode: input.replyMode,
      signal, httpDeadlineMs: deadline, resolveRetryTarget: () => stopped() ? undefined : anchor,
      onAttemptState: state => { rejected = state === 'rejected' },
    }), aborted])
    signal.throwIfAborted()
    return sent
  } catch (error) {
    if (!canReplace || !rejected || stopped() || signal.aborted || isLarkMessageRecalledError(error)) throw error
    return null
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', interrupt!)
  }
}

// Each confirmed part is final. Only an explicit rejection of the last part
// allows us to replace that unsent suffix with plain rich text.
export async function deliverLive(input: Delivery) {
  const { msg, replyMode, service } = input
  let text = input.empty ? '想探索什么？请在 /live 后写下问题和希望调整的条件。' : liveReplyText(input.text)
  let ready = await prepare(input, text)
  if (!ready && !input.empty) text += '\n\n未生成可用交互，请补充条件后用 /live 重试。'
  const confirmed: SendLarkReplyResult[] = []
  const recalled = (id: string) => service?.recalls?.has(msg.botId, id)
  const stopped = () => input.signal.aborted || input.cancelled() || recalled(msg.messageId) ||
    confirmed.some(r => recalled(r.messageId!)) || (!!ready && !ready.available())
  if (stopped()) throw retired()
  let anchor = msg.replyAnchorMessageId || msg.messageId
  try {
    const parts = ready?.parts ?? liveReplyParts(text)
    // Reserve room for the rejected tail and its notice, without extending the budget on retries.
    const attempts = parts.length + (ready ? 2 : 0)
    const overall = Date.now() + Math.min(MAX_DELIVERY_MS, attempts * PART_TIMEOUT_MS)
    let first: SendLarkReplyResult | undefined
    for (let i = 0; i < parts.length; i++) {
      if (stopped()) throw retired()
      const { post, markdown } = parts[i]!
      const last = i === parts.length - 1
      const sent = await sendPart(input, post, anchor, stopped, overall, last && !!ready)
      if (sent === null) {
        ready = undefined
        const notice = '\n\n交互链接发送失败，请用 /live 重试。'
        text += notice
        parts.push(...liveReplyParts(markdown + notice))
        continue
      }
      const id = sent.messageId?.trim()
      if (stopped() || (id && recalled(id))) throw retired()
      if (!id) throw new LiveDeliveryError('Live 回复回执未确认，未重复发送')
      confirmed.push(sent)
      if (last && ready && !ready.delivered(id, confirmed)) throw retired()
      input.record(id)
      first ??= sent
      if (last) return { sent: { ...first, ...sent, rootId: sent.rootId || first.rootId,
        threadId: sent.threadId || first.threadId }, text, cancelled: false }
      if (replyMode === 'new-topic') anchor = first.rootId || first.messageId!
    }
    throw new LiveDeliveryError('Live 没有可投递的正文')
  } catch (error) {
    if (error instanceof LiveDeliveryError) throw error
    if (stopped() || isLarkMessageRecalledError(error)) throw retired()
    throw new LiveDeliveryError(`Live 回复未确认，已送达 ${confirmed.length} 段，未重复发送`)
  }
}
