import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { buildReplyCard, type InboundLarkMessage, type LarkBotConfig, type LarkBotTransport,
  type SendLarkReplyResult } from '@workmate/channel-lark'
import { MAX_LIVE_ANSWER, readProgram } from '@workmate/live'
import type { LiveProposal } from '../turn-stream-collector.js'
import type { LiveService } from './service.js'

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
interface Receipt { sent: SendLarkReplyResult; id: string }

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
    const prepared = await service.prepare(msg, session, -turn - 1, program, '交互已就绪，正在补充说明…', signal)
    if (!prepared || this.stopped || signal.aborted || suppressed()) return undefined
    const sent = await transport.sendReply({ chatId: msg.chatId, replyToMessageId: msg.messageId,
      replyMode, signal, card: prepared.card })
    if (!sent.messageId) throw Error('Missing Live receipt')
    prepared.confirm(sent.messageId)
    return { id: prepared.id, sent }
  }

  cancel() {
    if (this.stopped) return
    this.stopped = true
    void this.receipt?.then(async receipt => {
      const message = receipt?.sent.messageId
      if (!message) return
      const { bot, transport, service } = this.target
      service.revoke(bot.id, message)
      await transport.patchMessageCard(message, buildReplyCard({
        markdown: '本次生成已中止，交互已失效。', bot: { ...bot, replyFooterEnabled: false },
      }), { throwOnError: true })
    }).catch(() => this.target.warn('Live preview retirement failed'))
  }

  async finish(proposal: LiveProposal | undefined, summary: string) {
    if (!proposal || this.program !== proposal.program.replaceAll('\r\n', '\n') || this.target.suppressed() ||
        (this.seq !== undefined && this.seq !== proposal.seq)) {
      this.cancel()
      return undefined
    }
    const receipt = await this.receipt
    if (!receipt || this.stopped || this.target.signal.aborted || this.target.suppressed()) {
      this.cancel()
      return undefined
    }
    await this.target.service.complete(receipt.id, proposal.seq, summary)
    this.stopped = true
    return receipt.sent
  }
}
