import {
  isLarkApiRejection, isLarkCardFallbackError, isLarkMessageRecalledError, splitLarkPostMarkdownChunks,
  type LarkBotTransport, type SendLarkReplyOptions, type SendLarkReplyResult,
} from '@workmate/channel-lark'
import type { PendingQuestionDelivery } from '../ask-user-model.js'
import { PartialReplyError } from '../turn-stream-collector.js'
import { confirmedReplyId } from './confirmed-reply.js'
import { FinalReplyError } from './reply-failure.js'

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
  /** Present only for final replies owned by an already claimed batch. */
  readonly finalInterruption?: ReplyNotice['interruption']
  readonly target?: Parameters<typeof confirmedReplyId>[0]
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

// Only an explicit rejection permits final card fallback. Retry callbacks execute
// inside sendReply but their rendering and local state errors are not SDK failures.
function trackAttempt(input: ReplyInput, chunks: readonly string[], index = 0) {
  const { notice, finalInterruption } = input
  const progress = notice?.phase === 'intermediate' ? notice : undefined
  let state: 'attempted' | 'rejected' | undefined
  let localFailure = false
  const onAttemptState: SendLarkReplyOptions['onAttemptState'] = next => { state = next }
  const rejected = (cause: unknown) => state === 'rejected' || (state === undefined && isLarkApiRejection(cause))
  return {
    options: finalInterruption || progress ? { onAttemptState } : {},
    prepare<T>(callback: () => T) {
      try { return callback() } catch (err) {
        localFailure = true
        throw err
      }
    },
    get localFailure() { return localFailure && !!finalInterruption },
    canFallback: (cause: unknown) => finalInterruption ? rejected(cause) : state !== 'attempted',
    failure(cause: unknown, confirmed = 0) {
      if (finalInterruption) {
        if (isLarkMessageRecalledError(cause)) return new FinalReplyError('recalled')
        return new FinalReplyError(rejected(cause) ? 'rejected' : 'unknown', confirmed)
      }
      if (!progress) return cause
      const remaining = chunks.slice(state === 'attempted' ? index + 1 : index).join('\n\n')
      // Settlement supplies the latest notice, even when none of the original body remains.
      return new PartialReplyError(remaining ? updateNotice(remaining, progress.text, undefined) : '', cause)
    },
  }
}

export async function sendReplyWithCardFallback(input: ReplyInput): Promise<ReplyTransmission> {
  const { botId, transport, chatId, replyToMessageId, replyMode, text, notice, render } = input
  const attempt = trackAttempt(input, [text])
  const interruption = notice?.interruption ?? input.finalInterruption
  if (input.finalInterruption?.()) return { text: '', noticeAcknowledged: false, cancelled: true }
  let initial: ReplyContent | undefined
  let retry: ReturnType<typeof refreshNotice> | undefined
  const resolveRetryContent = notice ? () => attempt.prepare(() => {
    retry = notice.interruption() ? undefined : refreshNotice(text, text, notice)
    return retry?.text ? render(retry.text) : undefined
  }) : undefined

  let sent: SendLarkReplyResult | undefined
  try {
    initial = attempt.prepare(() => render(text))
    sent = await transport.sendReply({
      chatId, replyToMessageId, replyMode, ...initial, ...attempt.options,
      ...(resolveRetryContent ? { resolveRetryContent } : {}),
      ...(input.finalInterruption ? {
        resolveRetryTarget: () => attempt.prepare(() => interruption?.() ? undefined : replyToMessageId),
      } : {}),
    })
  } catch (err) {
    if (attempt.localFailure) throw err
    if (interruption?.()) {
      input.warn('[workmate] Reply interrupted during delivery')
      return { text: '', noticeAcknowledged: false, cancelled: true }
    }
    if (!initial?.card || !attempt.canFallback(err) || !isLarkCardFallbackError(err)) {
      throw attempt.failure(err)
    }
    const cardBytes = Buffer.byteLength(JSON.stringify(initial.card), 'utf8')
    const chunks = splitLarkPostMarkdownChunks(text)
    input.warn(
      `[workmate][bot=${botId}][chat=${chatId}] card delivery failed (cardBytes=${cardBytes}, chunks=${chunks.length}); falling back to plain post`,
    )
    return sendFallbackPosts(input, chunks.length ? chunks : [text])
  }
  if (sent?.retrySkipped) {
    // A withdrawn notice can mean that the original card itself is now the reply.
    return { text: '', noticeAcknowledged: false, cancelled: retry?.cancelled ?? true }
  }
  input.record(sent?.messageId)
  const acknowledged = input.target ? !!confirmedReplyId(input.target, sent) : !!sent?.messageId?.trim()
  const reason = notice?.interruption() ?? (!acknowledged ? input.finalInterruption?.() : undefined)
  if (reason && !(reason === 'stopped' && acknowledged)) {
    return { text: '', noticeAcknowledged: false, cancelled: true }
  }
  if (input.finalInterruption && !acknowledged) throw new FinalReplyError('unknown')
  if (notice?.phase === 'intermediate' && !acknowledged) return { text: '', noticeAcknowledged: false }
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
  const check = notice?.interruption ?? input.finalInterruption
  const interruption = (): ReplyTransmission | undefined => {
    const reason = check?.()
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
    const attempt = trackAttempt(input, chunks, i)
    let payload: ReplyContent | undefined
    let sent: SendLarkReplyResult | undefined
    try {
      payload = attempt.prepare(refresh ?? (() => render(source)))
      if (payload) {
        sent = await transport.sendReply({
          chatId, replyToMessageId: anchor, replyMode, ...payload, ...attempt.options,
          ...(check ? { resolveRetryTarget: () => attempt.prepare(() => check() ? undefined : anchor) } : {}),
          ...(refresh ? { resolveRetryContent: () => attempt.prepare(refresh) } : {}),
        })
      }
    } catch (err) {
      if (attempt.localFailure) throw err
      const interrupted = interruption()
      if (interrupted) {
        input.warn('[workmate] Fallback post interrupted during delivery')
        return interrupted
      }
      throw attempt.failure(err, confirmed.length)
    }
    text = part.text
    if (part.cancelled) return { text: '', noticeAcknowledged: false, cancelled: true }
    if (!payload || sent?.retrySkipped) {
      if (payload && part.chunk && input.finalInterruption && !check?.()) {
        throw new FinalReplyError('unknown', confirmed.length)
      }
      break
    }
    input.record(sent?.messageId)
    const acknowledged = input.target ? !!confirmedReplyId(input.target, sent) : !!sent?.messageId?.trim()
    if (part.carriesNotice) noticeAcknowledged = acknowledged
    if (acknowledged) {
      firstConfirmed ??= sent
      confirmed.push(part.chunk)
    } else {
      allAcknowledged = false
      if (input.finalInterruption && !notice) break
    }
    if (i === 0) firstSent = sent
  }
  // A stop can also arrive while the very last request is in flight.
  const interrupted = interruption()
  if (interrupted) return interrupted
  if (input.finalInterruption && !allAcknowledged) throw new FinalReplyError('unknown', confirmed.length)
  if (notice?.phase === 'intermediate' && !firstConfirmed) return { text: '', noticeAcknowledged: false }
  return { text, sent: allAcknowledged ? firstSent : undefined, noticeAcknowledged }
}
