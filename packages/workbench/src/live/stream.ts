import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { buildReplyCard, isLarkMessageRecalledError, type InboundLarkMessage, type LarkBotConfig, type LarkBotTransport,
  type SendLarkReplyResult } from '@workmate/channel-lark'
import { MAX_LIVE_ANSWER, readProgram } from '@workmate/live'
import type { LiveProposal } from '../turn-stream-collector.js'
import { expandHint, type LiveService } from './service.js'

interface StreamTarget {
  service: LiveService
  bot: LarkBotConfig
  msg: InboundLarkMessage
  session: string
  transport: Pick<LarkBotTransport, 'sendReply' | 'patchMessageCard'>
  replyMode: 'new-topic' | 'chat' | 'reply'
  signal: AbortSignal
  suppressed(): boolean
  warn(reason: string): void
}
interface Receipt { sent: SendLarkReplyResult & { messageId: string }; id: string }

export class LiveDeliveryError extends Error {
  constructor(message: string, readonly retired = false) { super(message) }
}

const retired = () => new LiveDeliveryError('Live 原卡已失效或生成已取消，已停止投递', true)
const followUpTimeoutMs = 5000

// At most one explicitly published, complete program per direct user request.
// Never send the surrounding draft or reasoning. A new attempt cannot inherit a click.
export class LiveStream {
  private attempt?: string
  private raw = ''
  private program?: string
  private receipt?: Promise<Receipt | undefined>
  private stopped = false
  private seq?: number
  constructor(private readonly target: StreamTarget) {}

  observe(frame: AssistantStreamFrame, turn: number) {
    if (this.stopped || this.target.suppressed()) return
    if (frame.type === 'start') {
      if (this.receipt) return this.cancel()
      this.attempt = String(frame.attemptId)
      this.seq = undefined
      this.raw = ''
      return
    }
    if (this.attempt !== String(frame.attemptId)) return
    if (frame.type === 'end') {
      if (frame.outcome.kind === 'committed' && frame.outcome.eventType === 'assistant/message') {
        this.seq = Number(frame.outcome.seq)
      } else this.cancel()
      return
    }
    const chunk = frame.chunk
    if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-start' && chunk.blockType === 'tool-call')) {
      return this.cancel()
    }
    if (this.receipt || chunk.type !== 'text-delta') return
    if (this.raw.length + chunk.text.length > MAX_LIVE_ANSWER) return this.cancel()
    this.raw += chunk.text
    if (!chunk.text.includes('\n') || !this.raw.includes('// live:publish')) return
    const src = readProgram(this.raw.slice(0, this.raw.lastIndexOf('\n')).replaceAll('\r\n', '\n'))
    if (!src?.startsWith('// live:publish\n')) return
    this.program = src
    this.receipt = this.start(src, turn).catch(() => {
      this.target.warn('Live preview unavailable, retaining final delivery')
      return undefined
    })
  }

  private async start(program: string, turn: number): Promise<Receipt | undefined> {
    const { service, session, transport, msg, replyMode, signal, suppressed } = this.target
    const prepared = await service.prepare(msg, session, -turn - 1, program, expandHint, signal)
    if (!prepared || this.stopped || signal.aborted || suppressed()) return undefined
    const sent = await transport.sendReply({ chatId: msg.chatId, replyToMessageId: msg.messageId,
      replyMode, signal, card: prepared.card })
    if (!sent.messageId?.trim()) throw Error('Missing Live receipt')
    prepared.confirm(sent.messageId)
    return { id: prepared.id, sent: { ...sent, messageId: sent.messageId } }
  }

  cancel() {
    if (this.stopped) return
    this.stopped = true
    void this.receipt?.then(async receipt => {
      const message = receipt?.sent.messageId
      if (!message) return
      const { bot, transport, service } = this.target
      if (!service.retirePreview(receipt.id)) return
      await transport.patchMessageCard(message, buildReplyCard({
        markdown: '本次生成已中止，交互已失效。', bot: { ...bot, replyFooterEnabled: false },
      }), { throwOnError: true })
    }).catch(() => this.target.warn('Live preview retirement failed'))
  }

  private async sendFollowUp(receipt: Receipt, text: string, cancelled: () => boolean) {
    const { service, transport, msg, replyMode } = this.target
    const tracked = service.trackFollowUp(receipt.id)
    const limit = new AbortController()
    const signal = AbortSignal.any([this.target.signal, tracked.signal, limit.signal])
    const httpDeadlineMs = Date.now() + followUpTimeoutMs
    const timer = setTimeout(() => limit.abort(), followUpTimeoutMs)
    const target = () => cancelled() || signal.aborted || Date.now() >= httpDeadlineMs
      ? undefined : receipt.sent.messageId
    let onAbort: (() => void) | undefined
    try {
      if (!target()) throw retired()
      // Also bound callers whose transport ignores cancellation. The SDK gets
      // the same signal for its HTTP socket, token retrieval and retry waits.
      const aborted = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
      })
      const sent = await Promise.race([aborted, transport.sendReply({
        chatId: msg.chatId, replyToMessageId: receipt.sent.messageId, signal, httpDeadlineMs,
        replyMode: replyMode === 'new-topic' ? replyMode : 'reply', text, resolveRetryTarget: target,
      })])
      signal.throwIfAborted()
      if (Date.now() >= httpDeadlineMs) throw Error('Live follow-up timeout')
      return sent
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
      tracked.dispose()
    }
  }

  async finish(proposal: LiveProposal | undefined, summary: string,
    record: (message: string) => void = () => {}) {
    if (!proposal || this.program !== proposal.program.replaceAll('\r\n', '\n') ||
        (this.seq !== undefined && this.seq !== proposal.seq)) {
      this.cancel()
      return undefined
    }
    const receipt = await this.receipt
    if (this.target.signal.aborted || this.target.suppressed()) {
      this.cancel()
      throw retired()
    }
    if (!receipt || this.stopped) {
      this.cancel()
      return undefined
    }
    const { service, signal, suppressed } = this.target
    const cancelled = () => this.stopped || signal.aborted || suppressed()
    const invalid = () => cancelled() || !service.available(receipt.id)
    record(receipt.sent.messageId)
    try {
      const result = await service.complete(receipt.id, proposal.seq, summary, cancelled)
      if (result === 'retired' || cancelled()) {
        this.cancel()
        throw retired()
      }
      if (result === 'updated') return receipt.sent
      // A timed-out PATCH can still land. Only point to the already saved
      // explanation in that case. A definite rejection permits one text reply.
      const unknown = result === 'unconfirmed'
      const text = unknown ? '原卡更新未确认，已暂停修改。请在原卡点「展开交互」查看完整说明。' : summary
      const sent = await this.sendFollowUp(receipt, text, invalid)
      if (invalid()) throw retired()
      if (sent?.messageId?.trim()) record(sent.messageId)
      if (unknown) throw new LiveDeliveryError('Live 原卡更新回执未确认，已暂停修改，完整说明已保存')
      if (!sent?.messageId?.trim()) throw new LiveDeliveryError('Live 文字回复回执未确认')
      return receipt.sent
    } catch (err) {
      if (invalid() || isLarkMessageRecalledError(err)) {
        service.revoke(this.target.bot.id, receipt.sent.messageId)
        throw retired()
      }
      if (err instanceof LiveDeliveryError) throw err
      throw new LiveDeliveryError('Live 最终说明投递未确认，未重复发送')
    } finally {
      this.stopped = true
    }
  }
}
