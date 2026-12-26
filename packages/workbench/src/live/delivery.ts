import { buildLarkPostPayload, isLarkMessageRecalledError, type InboundLarkMessage,
  type LarkBotTransport, type SendLarkReplyOptions } from '@workmate/channel-lark'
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
  text: string
  empty: boolean
  transport: Pick<LarkBotTransport, 'sendReply'>
  replyMode: SendLarkReplyOptions['replyMode']
  signal: AbortSignal
  cancelled(): boolean
  warn(message: string): void
  record(message: string): void
}

// The link is sent once, after the last assistant step. There is no provisional
// message to patch or duplicate if the model retries or appends a conclusion.
export async function deliverLive(input: Delivery) {
  const { msg, session, proposal, service, transport, replyMode } = input
  let text = input.text
  let ready: Awaited<ReturnType<LiveService['prepare']>>
  if (input.empty) text = '想探索什么？请在 /live 后写下问题和希望调整的条件。'
  else {
    if (proposal) {
      try {
        ready = await service?.prepare(msg, session, proposal.seq, proposal.program, text, input.signal)
      } catch {
        input.warn('[workmate] Live program unavailable, preserving the text reply')
      }
    }
    if (!ready) text += '\n\n未生成可用交互，请补充条件后用 /live 重试。'
  }
  const stopped = () => input.signal.aborted || input.cancelled() || (ready && !ready.available())
  const retired = () => new LiveDeliveryError('Live 已取消或失效，已停止投递', true)
  if (stopped()) throw retired()
  const deadline = Date.now() + 5000
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(5000)])
  const target = () => stopped() ? undefined : msg.replyAnchorMessageId || msg.messageId
  let rejected = false
  const send = (post: Record<string, unknown>) => transport.sendReply({
    post, chatId: msg.chatId, replyToMessageId: target(), replyMode, signal, httpDeadlineMs: deadline,
    resolveRetryTarget: target, onAttemptState: state => { rejected = state === 'rejected' },
  })
  let interrupt: () => void
  const aborted = new Promise<never>((_, reject) => {
    interrupt = () => reject(signal.reason)
    signal.addEventListener('abort', interrupt, { once: true })
  })
  try {
    const operation = send(ready?.post ?? buildLarkPostPayload(text)).catch(err => {
      if (!ready || !rejected || signal.aborted || stopped() || isLarkMessageRecalledError(err)) throw err
      ready = undefined
      text += '\n\n交互链接发送失败，请用 /live 重试。'
      return send(buildLarkPostPayload(text))
    })
    const sent = await Promise.race([operation, aborted])
    if (stopped()) throw retired()
    if (!sent.messageId?.trim() || signal.aborted) throw new LiveDeliveryError('Live 回复回执未确认，未重复发送')
    if (ready && !ready.delivered(sent.messageId)) throw retired()
    input.record(sent.messageId)
    return { sent, text, cancelled: false }
  } catch (error) {
    if (error instanceof LiveDeliveryError) throw error
    if (stopped() || isLarkMessageRecalledError(error)) throw retired()
    throw new LiveDeliveryError('Live 回复未确认，未重复发送')
  } finally {
    signal.removeEventListener('abort', interrupt!)
  }
}
