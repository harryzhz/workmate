import {
  describeLarkApiError, isLarkCardFallbackError, isLarkRateLimitError, splitLarkPostMarkdownChunks,
  type LarkBotTransport, type SendLarkReplyOptions, type SendLarkReplyResult,
} from '@workmate/channel-lark'
import type { PendingQuestionDelivery } from '../ask-user-model.js'
import { PartialReplyError } from '../turn-stream-collector.js'

/** Created only for the standalone notice appended by reconcileAskUserNotice. */
export interface ReplyNotice {
  readonly phase: 'intermediate' | 'final'
  readonly text: string
  readonly current: () => PendingQuestionDelivery | undefined
  readonly interruption: () => 'stopped' | 'cancelled' | undefined
}

interface ReplyTransmission {
  readonly text: string
  readonly sent?: SendLarkReplyResult
  readonly noticeAcknowledged: boolean
  readonly cancelled?: boolean
}

type ReplyContent = Pick<SendLarkReplyOptions, 'text' | 'card' | 'post'>

interface ReplyInput {
  readonly botId: string
  readonly transport: Pick<LarkBotTransport, 'sendReply'>
  readonly chatId: string
  readonly replyToMessageId: string
  readonly replyMode: SendLarkReplyOptions['replyMode']
  readonly text: string
  readonly notice?: ReplyNotice
  readonly render: (markdown: string) => ReplyContent
  readonly buildFallbackPost: (chunk: string, withFooter: boolean) => Record<string, unknown>
  readonly record: (messageId: string | undefined) => void
  readonly warn: (message: string) => void
}

function updateNotice(text: string, original: string, current: string | undefined): string {
  if (original === current) return text
  // The small notice is always the last, unsplit paragraph. Never search the preceding prose.
  const body = text.slice(0, -original.length).trimEnd()
  return current ? [body, current].filter(Boolean).join('\n\n') : body
}

/** Always start from the original paragraph, even if an earlier attempt already replaced it. */
function refreshNotice(text: string, chunk: string, notice: ReplyNotice) {
  const latest = notice.current()
  const current = latest?.delivered === false ? latest.notice : undefined
  const reply = updateNotice(text, notice.text, current)
  return {
    text: reply, chunk: updateNotice(chunk, notice.text, current), carriesNotice: !!current,
    cancelled: !reply && !latest?.delivered,
  }
}

// Only an explicit rejection makes the attempted post safe to include in the terminal reply.
// A timeout or a lost receipt does not tell us whether Feishu accepted it.
function wasPostRejected(err: unknown): boolean {
  const { code, message } = describeLarkApiError(err)
  if (isLarkRateLimitError(err)) return true
  if (code) return Number(code) >= 1000
  return /\b(?:rejected|refused)\b|拒收|拒绝/i.test(message)
}

export async function sendReplyWithCardFallback(input: ReplyInput): Promise<ReplyTransmission> {
  const { botId, transport, chatId, replyToMessageId, replyMode, text, notice, render } = input
  const initial = render(text)
  let retry: ReturnType<typeof refreshNotice> | undefined
  const resolveRetryContent = notice ? () => {
    retry = notice.interruption() ? undefined : refreshNotice(text, text, notice)
    return retry?.text ? render(retry.text) : undefined
  } : undefined

  let sent: SendLarkReplyResult | undefined
  try {
    sent = await transport.sendReply({
      chatId, replyToMessageId, replyMode, ...initial,
      ...(resolveRetryContent ? { resolveRetryContent } : {}),
    })
  } catch (err) {
    if (notice?.interruption()) {
      input.warn(`[workmate] interrupted reply failed: ${describeLarkApiError(err).message}`)
      return { text: '', noticeAcknowledged: false, cancelled: true }
    }
    if (!initial.card || !isLarkCardFallbackError(err)) {
      // The collector must not replay an uncertain standalone send as part of the final reply.
      if (retry && notice?.phase === 'intermediate' && !wasPostRejected(err)) throw new PartialReplyError('', err)
      throw err
    }
    const detail = describeLarkApiError(err)
    const cardBytes = Buffer.byteLength(JSON.stringify(initial.card), 'utf8')
    const chunks = splitLarkPostMarkdownChunks(text)
    input.warn(
      `[workmate][bot=${botId}][chat=${chatId}] card delivery failed (code=${detail.code ?? 'unknown'}, cardBytes=${cardBytes}, chunks=${chunks.length}): ${detail.message}; falling back to plain post`,
    )
    return sendFallbackPosts(input, chunks.length ? chunks : [text])
  }
  if (sent?.retrySkipped) {
    // A withdrawn notice can mean that the original card itself is now the reply.
    return { text: '', noticeAcknowledged: false, cancelled: retry?.cancelled ?? true }
  }
  input.record(sent?.messageId)
  const acknowledged = !!sent?.messageId?.trim()
  const reason = notice?.interruption()
  if (reason && !(reason === 'stopped' && acknowledged)) {
    return { text: '', noticeAcknowledged: false, cancelled: true }
  }
  return {
    text: retry?.text ?? text, sent, cancelled: !!reason,
    noticeAcknowledged: (retry?.carriesNotice ?? !!notice) && acknowledged,
  }
}

async function sendFallbackPosts(input: ReplyInput, chunks: readonly string[]): Promise<ReplyTransmission> {
  const { notice, replyMode, replyToMessageId, transport, chatId } = input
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
    const source = chunks[i]!
    const anchor = i > 0 && replyMode === 'new-topic'
      ? firstSent?.rootId || firstSent?.messageId || replyToMessageId : replyToMessageId
    const render = (chunk: string) => ({ text: chunk, post: input.buildFallbackPost(chunk, i === footer) })
    let part = { text, chunk: source, carriesNotice: false, cancelled: false }
    const refresh = notice && i === last && (source === notice.text || source.endsWith(`\n\n${notice.text}`))
      ? () => {
          part = refreshNotice(input.text, source, notice)
          return part.chunk ? render(part.chunk) : undefined
        }
      : undefined
    const payload = refresh ? refresh() : render(source)
    let sent: SendLarkReplyResult | undefined
    try {
      if (payload) {
        sent = await transport.sendReply({
          chatId, replyToMessageId: anchor, replyMode, ...payload,
          ...(notice ? { resolveRetryTarget: () => notice.interruption() ? undefined : anchor } : {}),
          ...(refresh ? { resolveRetryContent: refresh } : {}),
        })
      }
    } catch (err) {
      const interrupted = interruption()
      if (interrupted) {
        input.warn(`[workmate] interrupted fallback post failed: ${describeLarkApiError(err).message}`)
        return interrupted
      }
      if (notice?.phase !== 'intermediate') throw err
      const unsent = chunks.slice(i + 1)
      if (wasPostRejected(err)) unsent.unshift(part.chunk)
      throw new PartialReplyError(unsent.join('\n\n'), err)
    }
    text = part.text
    if (part.cancelled) return { text: '', noticeAcknowledged: false, cancelled: true }
    if (!payload || sent?.retrySkipped) break
    input.record(sent?.messageId)
    const acknowledged = !!sent?.messageId?.trim()
    if (part.carriesNotice) noticeAcknowledged = acknowledged
    if (notice && acknowledged) {
      firstConfirmed ??= sent
      confirmed.push(part.chunk)
    }
    if (!acknowledged) allAcknowledged = false
    if (i === 0) firstSent = sent
  }
  // A stop can also arrive while the very last request is in flight.
  return interruption() ?? { text, sent: allAcknowledged ? firstSent : undefined, noticeAcknowledged }
}
