import { describeLarkApiError, isLarkRateLimitError, type SendLarkReplyResult } from '@workmate/channel-lark'
import type { PendingQuestionDelivery } from '../ask-user-model.js'
import type { AgentDecision } from '../session-coordinator.js'
import { PartialReplyError } from '../turn-stream-collector.js'

/** Created only for the standalone notice appended by reconcileAskUserNotice. */
export interface ReplyNotice {
  readonly phase: 'intermediate' | 'final'
  readonly text: string
  readonly current: () => PendingQuestionDelivery | undefined
  readonly interruption: () => 'stopped' | 'cancelled' | undefined
}

export interface ReplyTransmission {
  readonly text: string
  readonly sent?: SendLarkReplyResult
  readonly noticeAcknowledged: boolean
  readonly cancelled?: boolean
}

interface FallbackInput {
  readonly chunks: readonly string[]
  readonly onInterruptedError: (error: unknown) => void
  readonly text: string
  readonly notice?: ReplyNotice
  readonly replyMode: AgentDecision['replyMode']
  readonly replyToMessageId: string
  readonly send: (text: string, anchor: string, withFooter: boolean) => Promise<SendLarkReplyResult | undefined>
}

function updateNotice(text: string, original: string, current: string | undefined): string {
  if (original === current) return text
  // The small notice is always the last, unsplit paragraph. Never search the preceding prose.
  const body = text.slice(0, -original.length).trimEnd()
  return current ? [body, current].filter(Boolean).join('\n\n') : body
}

// Only an explicit rejection makes the attempted post safe to include in the terminal reply.
// A timeout or a lost receipt does not tell us whether Feishu accepted it.
function wasPostRejected(err: unknown): boolean {
  const { code, message } = describeLarkApiError(err)
  if (isLarkRateLimitError(err)) return true
  if (code) return Number(code) >= 1000
  return /\b(?:rejected|refused)\b|拒收|拒绝/i.test(message)
}

export async function sendFallbackPosts(input: FallbackInput): Promise<ReplyTransmission> {
  const { chunks, notice, replyMode, replyToMessageId, send } = input
  let text = input.text
  const last = chunks.length - 1
  // A standalone notice may disappear while the body is in flight. Keep the footer on the last body post.
  const footer = last > 0 && chunks[last] === notice?.text ? last - 1 : last
  const confirmed: string[] = []
  let firstConfirmed: SendLarkReplyResult | undefined
  let firstSent: SendLarkReplyResult | undefined
  let allAcknowledged = true
  let noticeAcknowledged = false
  const interruption = (): ReplyTransmission | undefined => {
    const reason = notice?.interruption()
    if (!reason) return
    if (reason === 'stopped' && firstConfirmed) {
      return { text: confirmed.join('\n\n'), sent: firstConfirmed, noticeAcknowledged, cancelled: true }
    }
    return { text: '', noticeAcknowledged: false, cancelled: true }
  }
  for (let i = 0; i <= last; i++) {
    const interrupted = interruption()
    if (interrupted) return interrupted
    let chunk = chunks[i]!
    let carriesNotice = false
    if (notice && i === last && (chunk === notice.text || chunk.endsWith(`\n\n${notice.text}`))) {
      const latest = notice.current()
      const current = latest?.delivered === false ? latest.notice : undefined
      chunk = updateNotice(chunk, notice.text, current)
      text = updateNotice(text, notice.text, current)
      if (!chunk) {
        if (!text && !latest?.delivered) return { text, noticeAcknowledged, cancelled: true }
        break
      }
      carriesNotice = !!current
    }
    const anchor = i > 0 && replyMode === 'new-topic'
      ? firstSent?.rootId || firstSent?.messageId || replyToMessageId : replyToMessageId
    let sent: SendLarkReplyResult | undefined
    try {
      sent = await send(chunk, anchor, i === footer)
    } catch (err) {
      const interrupted = interruption()
      if (interrupted) {
        input.onInterruptedError(err)
        return interrupted
      }
      if (notice?.phase !== 'intermediate') throw err
      const unsent = chunks.slice(i + 1)
      if (wasPostRejected(err)) unsent.unshift(chunk)
      throw new PartialReplyError(unsent.join('\n\n'), err)
    }
    const acknowledged = !!sent?.messageId?.trim()
    if (carriesNotice) noticeAcknowledged = acknowledged
    if (notice && acknowledged) {
      firstConfirmed ??= sent
      confirmed.push(chunk)
    }
    if (!acknowledged) allAcknowledged = false
    if (i === 0) firstSent = sent
  }
  // A stop can also arrive while the very last request is in flight.
  return interruption() ?? { text, sent: allAcknowledged ? firstSent : undefined, noticeAcknowledged }
}
