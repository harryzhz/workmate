import type { SendLarkReplyResult } from '@workmate/channel-lark'
import type { PendingQuestionDelivery } from '../ask-user-model.js'
import type { AgentDecision } from '../session-coordinator.js'
import { PartialReplyError } from '../turn-stream-collector.js'

/** Created only for the standalone notice appended by reconcileAskUserNotice. */
export interface ReplyNotice {
  readonly phase: 'intermediate' | 'final'
  readonly text: string
  readonly current: () => PendingQuestionDelivery | undefined
  readonly cancelled: () => boolean
}

export interface ReplyTransmission {
  readonly text: string
  readonly sent?: SendLarkReplyResult
  readonly noticeAcknowledged: boolean
  readonly cancelled?: boolean
}

interface FallbackInput {
  readonly chunks: readonly string[]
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

export async function sendFallbackPosts(input: FallbackInput): Promise<ReplyTransmission> {
  const { chunks, notice, replyMode, replyToMessageId, send } = input
  let text = input.text
  const last = chunks.length - 1
  // A standalone notice may disappear while the body is in flight. Keep the footer on the last body post.
  const footer = last > 0 && chunks[last] === notice?.text ? last - 1 : last
  let firstSent: SendLarkReplyResult | undefined
  let allAcknowledged = true
  let noticeAcknowledged = false
  for (let i = 0; i <= last; i++) {
    if (notice?.cancelled()) return { text: '', noticeAcknowledged: false, cancelled: true }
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
      if (i === 0 || notice?.phase !== 'intermediate') throw err
      throw new PartialReplyError([chunk, ...chunks.slice(i + 1)].join('\n\n'), err)
    }
    const acknowledged = !!sent?.messageId?.trim()
    if (carriesNotice) noticeAcknowledged = acknowledged
    if (!acknowledged) allAcknowledged = false
    if (i === 0) firstSent = sent
  }
  return { text, sent: allAcknowledged ? firstSent : undefined, noticeAcknowledged }
}
