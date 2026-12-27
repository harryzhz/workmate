import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'
import { hasVisibleText, isSilentReplySentinel, trimInvisibleText } from '@workmate/channel-lark'
import { projectReplyBlocks, publicReplyBlocks } from '@workmate/live'
import type { TurnCotInputEvent } from './cot-stream-controller.js'
import {
  TurnSilenceTracker,
  isSilenceCliToolCallEvent,
  isWaitScheduleToolCallEvent,
} from './turn-silence.js'

export type TurnAbortKind =
  | 'disposed'
  | 'recalled'
  | 'disabled'
  | 'user'
  | 'parent'
  | 'hook'
  | 'interrupted'
  | 'blocked'
  | 'other'

/** Only remainingText is safe to include in the final reply after a failed dispatch. */
export class PartialReplyError extends Error {
  constructor(readonly remainingText: string, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'PartialReplyError'
  }
}

export class TurnAbortedError extends Error {
  readonly kind: TurnAbortKind

  constructor(kind: TurnAbortKind, message: string) {
    super(message)
    this.name = 'TurnAbortedError'
    this.kind = kind
  }
}

export function isShutdownInterruption(params: {
  readonly disposed: boolean
  readonly shutdownSignal?: AbortSignal
  readonly store?: { readonly isOpen?: boolean }
  readonly err?: unknown
}): boolean {
  return (
    params.disposed ||
    Boolean(params.shutdownSignal?.aborted) ||
    params.store?.isOpen === false ||
    (params.err instanceof TurnAbortedError && params.err.kind === 'disposed')
  )
}

export function createTurnAbortedError(reason: TurnEndReason): TurnAbortedError | undefined {
  if (reason.kind === 'aborted') {
    const cause = reason.reason
    switch (cause?.kind) {
      case 'disposed':
        return new TurnAbortedError('disposed', '本轮执行因服务重载或会话关闭已中断')
      case 'user':
        return new TurnAbortedError('user', '本轮执行已被手动停止')
      case 'parent':
        return new TurnAbortedError('parent', '本轮执行因上级任务中止已停止')
      case 'hook':
        return new TurnAbortedError('hook', cause.reason?.trim() || '本轮执行被拦截中止')
      default:
        return new TurnAbortedError('other', '本轮执行已中断')
    }
  }
  if (reason.kind === 'interrupted') {
    return new TurnAbortedError('interrupted', '本轮执行因服务中断已停止')
  }
  if (reason.kind === 'blocked') {
    return new TurnAbortedError('blocked', '本轮执行已阻塞终止')
  }
  if (reason.kind === 'forked') {
    return new TurnAbortedError('other', '本轮执行因会话分叉已结束')
  }
  return undefined
}

export function toCancelAbortError(reason: unknown): TurnAbortedError {
  if (reason instanceof TurnAbortedError) return reason
  return new TurnAbortedError('recalled', '原消息已撤回，已取消当前轮次并停止执行')
}

export function extractUserMessageText(event: SessionEvent): string {
  if (event.type !== 'user/message') return ''
  const data = event.data as {
    content?: readonly ContentBlock[]
    message?: { content?: readonly ContentBlock[] }
  }
  const blocks = data.content ?? data.message?.content ?? []
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

export function eventSeqOf(event: SessionEvent): number | undefined {
  const seq = (event as { readonly seq?: unknown }).seq
  return typeof seq === 'number' && Number.isFinite(seq) ? seq : undefined
}

function extractToolResultText(message: unknown): string {
  if (!message || typeof message !== 'object') return ''
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    const rec = block as Record<string, unknown>
    if (rec.type === 'text' && typeof rec.text === 'string') {
      parts.push(rec.text)
    } else if (rec.type === 'tool-result' && Array.isArray(rec.content)) {
      for (const nested of rec.content) {
        if (nested && typeof nested === 'object') {
          const nRec = nested as Record<string, unknown>
          if (nRec.type === 'text' && typeof nRec.text === 'string') {
            parts.push(nRec.text)
          }
        }
      }
    }
  }
  return parts.join('\n')
}

function emitSessionEventForCot(
  event: SessionEvent,
  onCotEvent: ((ev: TurnCotInputEvent) => void) | undefined,
): void {
  if (!onCotEvent) return
  if (event.type === 'assistant/message') {
    const data = event.data as {
      readonly turn: number
      readonly step?: number
      readonly interrupted?: boolean
      readonly message: { readonly content: readonly ContentBlock[] }
    }
    if (data.interrupted) return
    const content = data.message.content
    const hasToolCall = content.some((b) => b.type === 'tool-call')
    const stepKey =
      typeof data.step === 'number' ? `turn:${data.turn}:step:${data.step}` : undefined
    const comments = hasToolCall
      ? content.flatMap(block => block.type === 'text' && hasVisibleText(block.text) ? [block.text] : [])
      : []
    const visible = publicReplyBlocks(comments)
    let index = 0
    for (const block of content) {
      if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
        onCotEvent({
          type: 'reasoning-message',
          ...(stepKey ? { stepKey } : {}),
          text: block.text,
        })
      } else if (hasToolCall && block.type === 'text' && hasVisibleText(block.text)) {
        const text = visible[index++]
        if (text) onCotEvent({ type: 'commentary-text', text: trimInvisibleText(text) })
      }
    }
    return
  }
  if (event.type === 'tool/call') {
    if (isSilenceCliToolCallEvent(event)) return
    const data = event.data as { callId?: unknown; name?: unknown; arguments?: unknown }
    const callId = typeof data.callId === 'string' ? data.callId.trim() : ''
    if (!callId) return
    const name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : 'tool'
    const args =
      typeof data.arguments === 'string'
        ? data.arguments
        : data.arguments !== undefined
          ? JSON.stringify(data.arguments)
          : ''
    onCotEvent({ type: 'tool-call', callId, name, arguments: args })
    return
  }
  if (event.type === 'tool/result') {
    const data = event.data as {
      message?: {
        toolCallId?: unknown
        source?: { callId?: unknown }
        isError?: unknown
        content?: unknown
      }
      error?: unknown
    }
    const msg = data.message
    const rawId = msg?.toolCallId ?? msg?.source?.callId
    const callId = typeof rawId === 'string' ? rawId.trim() : ''
    if (!callId) return
    onCotEvent({
      type: 'tool-result',
      callId,
      output: extractToolResultText(msg),
      isError: Boolean(msg?.isError || data.error),
    })
  }
}

function subscribeAssistantStreamForCot(
  ctx: Context,
  sessionId: string,
  getTargetTurn: () => number | undefined,
  canEmit: () => boolean,
  onCotEvent: ((ev: TurnCotInputEvent) => void) | undefined,
): (() => void) | undefined {
  if (!onCotEvent) return undefined
  const attempts = new Map<string, { readonly turn: number; readonly step: number }>()
  return (
    ctx.on as (
      name: string,
      listener: (payload: { readonly agent?: Agent; readonly frame?: AssistantStreamFrame }) => void,
      options?: { readonly global?: boolean },
    ) => () => void
  )(
    'agent/assistant-stream',
    (payload) => {
      if (!canEmit()) return
      const streamAgent = payload?.agent
      const frame = payload?.frame
      if (!streamAgent || !frame || String(streamAgent.session.id) !== sessionId) return
      if (frame.type === 'start') {
        attempts.set(String(frame.attemptId), { turn: frame.turn, step: frame.step })
        return
      }
      const meta = attempts.get(String(frame.attemptId))
      if (frame.type === 'end') {
        attempts.delete(String(frame.attemptId))
        return
      }
      if (!meta) return
      const targetTurn = getTargetTurn()
      if (targetTurn === undefined || meta.turn !== targetTurn) return
      const chunk = frame.chunk
      if (chunk.type === 'reasoning-delta' && chunk.text) {
        onCotEvent({
          type: 'reasoning-delta',
          blockKey: `${String(frame.attemptId)}:${chunk.index}`,
          stepKey: `turn:${meta.turn}:step:${meta.step}`,
          text: chunk.text,
        })
      } else if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') {
        onCotEvent({
          type: 'reasoning-block-end',
          blockKey: `${String(frame.attemptId)}:${chunk.index}`,
        })
      }
    },
    { global: true },
  )
}

export type TurnDispatchedReplyKind = 'intermediate' | 'standalone'

export interface TurnReplyTrackerOptions {
  /**
   * Invoked immediately whenever an intermediate progress/commentary message is
   * committed (e.g. alongside a tool call or earlier block inside the same message).
   * Controlled by `sendIntermediateMessages`.
   */
  readonly onIntermediate?: (text: string) => void | Promise<void>
  /**
   * Invoked immediately whenever a standalone non-tool assistant reply is committed
   * mid-turn (while background tools remain open, or before a subsequent
   * continuation/wakeup step). Controlled by `sendIntermediateMessages`; when
   * omitted, mid-turn standalone updates are mirrored via `onMidTurnStandalone`
   * (e.g. into the native CoT bubble) instead of sending separate Feishu messages,
   * while the latest non-empty standalone text is retained as terminal fallback if
   * trailing tool steps emit no newer text.
   */
  readonly onStandaloneReply?: (text: string) => void | Promise<void>
  /**
   * Synchronous observer invoked when `onStandaloneReply` is omitted and a
   * standalone non-tool text is confirmed mid-turn (emitted while background tools
   * remain open, or superseded by a newer standalone reply). Mirrors mid-turn
   * waiting/progress notes into native CoT without spamming the chat timeline.
   */
  readonly onMidTurnStandalone?: (text: string) => void
  /**
   * Suppress the first N dispatch-eligible mid-turn messages (used when replaying an
   * append-only session log during seamless hot-reload reattach so already-delivered
   * progress/stage updates are never duplicated in Feishu).
   */
  readonly skipFirstIntermediates?: number
  /** Optional observer notified when a mid-turn dispatch callback rejects. */
  readonly onDispatchError?: (kind: TurnDispatchedReplyKind, err: unknown) => void
  /**
   * When true, a trailing bare silent sentinel (`<no_reply/>`) emitted in a later
   * continuation/wakeup step will not overwrite an earlier unsent substantive reply
   * (emitted with no open tools and outside a `schedule` wait). Provisional waiting
   * notes (`openToolCallIds > 0` or right after a `schedule` wait call) remain
   * safely clearable by `<no_reply/>`.
   */
  readonly preserveSubstantiveOnTrailingSentinel?: boolean
  /**
   * Synchronous observer notified whenever the unsent substantive terminal reply
   * buffer changes (used by live silence control to prevent background task wakeups
   * from accidentally swallowing an already-composed but undelivered reply).
   */
  readonly onUnsentSubstantiveChange?: (text: string | undefined) => void
}

function extractToolCallIdFromEvent(event: SessionEvent): string {
  if (event.type === 'tool/call') {
    const raw = (event.data as { callId?: unknown }).callId
    return typeof raw === 'string' ? raw.trim() : ''
  }
  if (event.type === 'tool/result') {
    const msg = (
      event.data as {
        message?: { toolCallId?: unknown; source?: { callId?: unknown } }
      }
    ).message
    const raw = msg?.toolCallId ?? msg?.source?.callId
    return typeof raw === 'string' ? raw.trim() : ''
  }
  return ''
}

// A rejected or incomplete page still requires a reply without session access.
type PageMarker = { program?: never; seq?: number }
export type LiveProposal = { program: string; seq: number } | PageMarker

/**
 * Separates tool-accompanied commentary from standalone non-tool replies and a
 * turn's terminal response:
 * - Tool-accompanied commentary (`hasToolCall === true` or leading in-message blocks)
 *   is dispatched only when `onIntermediate` is supplied, and otherwise discarded.
 * - Standalone non-tool replies emitted mid-turn (e.g. waiting notes while async
 *   tools remain open, or earlier replies before a continuation step) are dispatched
 *   via `onStandaloneReply` ONLY when explicitly enabled (`sendIntermediateMessages`).
 * - When `onStandaloneReply` is omitted, mid-turn standalone updates are mirrored to
 *   `onMidTurnStandalone` (CoT) without spamming chat, and `pendingFinalText` tracks
 *   the latest non-empty standalone reply (never wiped by trailing tool-only steps) so
 *   substantive answers followed by silent cleanup are never lost while transient wait
 *   notes never pollute the final reply.
 */
export class TurnFinalReplyTracker {
  // A later step invalidates execution even when its text is ignored. The
  // restriction on session access follows the text retained for delivery.
  private pendingPage?: PageMarker
  private retryPage?: PageMarker
  private pendingProgram?: string
  private dispatchedPage = false

  get pageMarker(): PageMarker | undefined {
    return this.pendingPage ?? this.retryPage
  }

  // Completed recovery also sends any missed intermediates collected by this tracker.
  get hasPageOutput(): boolean {
    return this.dispatchedPage || !!this.pageMarker
  }

  liveProposal(): LiveProposal | undefined {
    if (this.pendingProgram && this.pendingPage?.seq !== undefined && !this.retryTexts.length) {
      return { program: this.pendingProgram, seq: this.pendingPage.seq }
    }
    return this.pageMarker
  }

  private pendingFinalText = ''
  private pendingFinalKind: 'none' | 'substantive' | 'wait' = 'none'
  private pendingFinalMirroredToCot = false
  private seenIntermediates = 0
  private sentCount = 0
  private sentStandaloneCount = 0
  private queue: Promise<void> = Promise.resolve()
  private readonly openToolCallIds = new Set<string>()
  private readonly scheduleCallIds = new Set<string>()
  private awaitingScheduleWait = false
  private readonly retryTexts: string[] = []
  private readonly onIntermediate?: (text: string) => void | Promise<void>
  private readonly onStandaloneReply?: (text: string) => void | Promise<void>
  private readonly onMidTurnStandalone?: (text: string) => void
  private readonly onDispatchError?: (kind: TurnDispatchedReplyKind, err: unknown) => void
  private readonly preserveSubstantiveOnTrailingSentinel: boolean
  private readonly onUnsentSubstantiveChange?: (text: string | undefined) => void
  private readonly skipFirstIntermediates: number

  constructor(options: TurnReplyTrackerOptions = {}) {
    this.onIntermediate = options.onIntermediate
    this.onStandaloneReply = options.onStandaloneReply
    this.onMidTurnStandalone = options.onMidTurnStandalone
    this.onDispatchError = options.onDispatchError
    this.preserveSubstantiveOnTrailingSentinel = Boolean(
      options.preserveSubstantiveOnTrailingSentinel,
    )
    this.onUnsentSubstantiveChange = options.onUnsentSubstantiveChange
    this.skipFirstIntermediates = Math.max(0, Math.floor(options.skipFirstIntermediates ?? 0))
  }

  get intermediateCount(): number {
    return this.sentCount
  }

  get standaloneCount(): number {
    return this.sentStandaloneCount
  }

  get totalIntermediateCount(): number {
    return this.seenIntermediates
  }

  get unsentSubstantiveReply(): string | undefined {
    if (this.onStandaloneReply) return undefined
    if (this.pendingFinalKind !== 'substantive') return undefined
    return this.pendingFinalText || undefined
  }

  private setPendingFinal(
    text: string,
    kind: 'none' | 'substantive' | 'wait',
    mirrored: boolean,
    page?: PageMarker,
  ): void {
    const prevUnsent = this.unsentSubstantiveReply
    this.pendingFinalText = text
    this.pendingPage = page
    this.pendingFinalKind = kind
    this.pendingFinalMirroredToCot = mirrored
    const nextUnsent = this.unsentSubstantiveReply
    if (prevUnsent !== nextUnsent) {
      this.onUnsentSubstantiveChange?.(nextUnsent)
    }
  }

  private mirrorMidTurnStandalone(text: string): void {
    const trimmed = trimInvisibleText(text)
    if (!trimmed || isSilentReplySentinel(trimmed)) return
    this.onMidTurnStandalone?.(trimmed)
  }

  private enqueueDispatched(kind: TurnDispatchedReplyKind, text: string, page?: PageMarker): void {
    const trimmed = trimInvisibleText(text)
    if (!trimmed) return
    if (kind === 'standalone' && isSilentReplySentinel(trimmed)) return

    const cb = kind === 'standalone' ? this.onStandaloneReply : this.onIntermediate
    if (!cb) return

    this.seenIntermediates += 1
    if (this.seenIntermediates <= this.skipFirstIntermediates) return
    if (page) this.dispatchedPage = true
    this.sentCount += 1
    if (kind === 'standalone') {
      this.sentStandaloneCount += 1
    }
    this.queue = this.queue
      .then(async () => {
        await cb(trimmed)
      })
      .catch((err) => {
        // Preserve failed standalone replies, but never replay an already sent prefix.
        if (kind === 'standalone') {
          this.sentCount = Math.max(0, this.sentCount - 1)
          this.sentStandaloneCount = Math.max(0, this.sentStandaloneCount - 1)
        }
        const retry = err instanceof PartialReplyError ? err.remainingText : kind === 'standalone' ? trimmed : ''
        if (retry) {
          this.retryTexts.push(retry)
          this.retryPage ??= page
        }
        this.onDispatchError?.(kind, err)
      })
  }

  onEvent(event: SessionEvent): void {
    if (event.type === 'assistant/message' || event.type === 'tool/call') this.pendingProgram = undefined
    if (event.type === 'tool/result') {
      const callId = extractToolCallIdFromEvent(event)
      if (callId) {
        this.openToolCallIds.delete(callId)
        if (this.scheduleCallIds.delete(callId)) {
          const data = event.data as { error?: unknown; message?: { isError?: unknown } }
          if (data.error || data.message?.isError) {
            this.awaitingScheduleWait = false
          }
        }
      }
      return
    }
    if (event.type === 'tool/call') {
      const callId = extractToolCallIdFromEvent(event)
      if (callId) {
        this.openToolCallIds.add(callId)
      }
      if (isWaitScheduleToolCallEvent(event)) {
        this.awaitingScheduleWait = true
        if (callId) this.scheduleCallIds.add(callId)
      } else if (this.scheduleCallIds.size === 0) {
        this.awaitingScheduleWait = false
      }
      if (
        this.pendingFinalText &&
        this.onStandaloneReply &&
        !isSilentReplySentinel(this.pendingFinalText)
      ) {
        this.enqueueDispatched('standalone', this.pendingFinalText, this.pendingPage)
        this.setPendingFinal('', 'none', false)
      }
      return
    }
    if (event.type !== 'assistant/message') return
    if ((event.data as { interrupted?: boolean }).interrupted) return

    const content = event.data.message.content
    const hasToolCall = content.some((b) => b.type === 'tool-call')
    const texts = content
      .filter(
        (b): b is Extract<ContentBlock, { type: 'text' }> =>
          b.type === 'text' && hasVisibleText(b.text),
      )
      .map((b) => b.text)

    // Some runtimes split the conclusion and private fences across text blocks.
    const projected = projectReplyBlocks(texts)
    const page = projected.pageDetected ? { seq: eventSeqOf(event) } : undefined
    const nonEmptyTexts = projected.texts.map(trimInvisibleText)

    // Ignore purely invisible/reasoning trailing assistant messages so they neither erase
    // a previously committed visible response nor leak zero-width filler text.
    if (!hasToolCall && nonEmptyTexts.length === 0) {
      return
    }

    if (hasToolCall) {
      if (
        this.pendingFinalText &&
        this.onStandaloneReply &&
        !isSilentReplySentinel(this.pendingFinalText)
      ) {
        this.enqueueDispatched('standalone', this.pendingFinalText, this.pendingPage)
        this.setPendingFinal('', 'none', false)
      }
      for (const part of nonEmptyTexts) {
        this.enqueueDispatched('intermediate', part, page)
      }
      return
    }

    const standaloneText = nonEmptyTexts[nonEmptyTexts.length - 1]!
    const isSentinel = isSilentReplySentinel(standaloneText)

    // Guard against background-task completion wakeups inside the same turn where the model
    // mistakenly assumes its earlier substantive reply was already delivered to Feishu and
    // emits a bare `<no_reply/>` to avoid repeating itself. Provisional waiting notes
    // (`pendingFinalKind === 'wait'`) remain cleanly clearable by `<no_reply/>`.
    if (
      isSentinel &&
      this.preserveSubstantiveOnTrailingSentinel &&
      !this.onStandaloneReply &&
      this.pendingFinalKind === 'substantive' &&
      this.pendingFinalText
    ) {
      return
    }

    // A newer standalone non-tool reply supersedes any previous pending standalone reply:
    // dispatch the earlier one when mid-turn delivery is enabled, or mirror it into CoT.
    if (this.pendingFinalText) {
      if (this.onStandaloneReply) {
        this.enqueueDispatched('standalone', this.pendingFinalText, this.pendingPage)
      } else if (!this.pendingFinalMirroredToCot) {
        this.mirrorMidTurnStandalone(this.pendingFinalText)
      }
      this.setPendingFinal('', 'none', false)
    }

    for (let i = 0; i < nonEmptyTexts.length - 1; i += 1) {
      this.enqueueDispatched('intermediate', nonEmptyTexts[i]!, page)
    }
    if (isSentinel) {
      this.setPendingFinal(standaloneText, 'none', false)
      return
    }

    const isOpenToolWait = this.openToolCallIds.size > 0
    const isScheduleWait = this.awaitingScheduleWait
    this.awaitingScheduleWait = false

    if (isOpenToolWait && this.onStandaloneReply) {
      // Mid-turn standalone delivery explicitly enabled (`sendIntermediateMessages: true`).
      this.enqueueDispatched('standalone', standaloneText, page)
      return
    }
    if ((isOpenToolWait || isScheduleWait) && !this.onStandaloneReply) {
      // Background tools or a built-in `schedule` wait are active while mid-turn Feishu
      // pushing is off: mirror progress into CoT immediately, and mark as provisional wait
      // text so a later `<no_reply/>` cleanly silences without leaking the waiting note.
      this.mirrorMidTurnStandalone(standaloneText)
      this.setPendingFinal(standaloneText, 'wait', true, page)
      return
    }
    this.pendingProgram = projected.program
    this.setPendingFinal(standaloneText, this.onStandaloneReply ? 'none' : 'substantive', false, page)
  }

  flush(): Promise<void> {
    return this.queue
  }

  result(): string {
    if (this.retryTexts.length === 0) {
      return this.pendingFinalText
    }
    if (this.pendingFinalText && !isSilentReplySentinel(this.pendingFinalText)) {
      return [...this.retryTexts, this.pendingFinalText].join('\n\n')
    }
    return this.retryTexts.join('\n\n')
  }
}

const RUNTIME_EXECUTOR_ERROR_BANNER_RE = /^⚠\s*agent executor error:\s*([^\r\n]+)$/u

/**
 * Secondary guard against external ACP runtimes that surface internal fatal
 * executor errors (e.g. `⚠ agent executor error: ...`) as a standalone plain
 * assistant message followed by `turn/end (completed)`.
 */
export function detectRuntimeExecutorErrorBanner(text: string): string | undefined {
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const match = RUNTIME_EXECUTOR_ERROR_BANNER_RE.exec(trimmed)
  if (!match?.[1]) return undefined
  return `agent executor error: ${match[1].trim()}`
}

const claimedTurnsBySession = new Map<string, Set<number>>()
const POST_STEP_STALL_WARN_MS = 3_000
const DEFAULT_CANCEL_SETTLE_TIMEOUT_MS = 5_000

export function claimSessionTurn(sessionId: string, turn: number): boolean {
  let set = claimedTurnsBySession.get(sessionId)
  if (set?.has(turn)) return false
  if (!set) {
    set = new Set<number>()
    claimedTurnsBySession.set(sessionId, set)
  }
  set.add(turn)
  return true
}

export function releaseSessionTurn(sessionId: string, turn: number | undefined): void {
  if (turn === undefined) return
  const set = claimedTurnsBySession.get(sessionId)
  if (!set) return
  set.delete(turn)
  if (set.size === 0) {
    claimedTurnsBySession.delete(sessionId)
  }
}

export type TurnStreamPhase = 'running' | 'flushing' | 'settled'

export interface TurnStreamCompletedPayload {
  readonly live?: LiveProposal
  readonly replyText: string
  readonly turn: number
  readonly silencedByTool: boolean
  readonly silenceReason?: string
}

export interface TurnStreamCollectorOptions {
  readonly ctx: Context
  readonly agent: Agent
  readonly effectName: string
  readonly targetTurn?: number
  readonly expectedUserMessageId?: string
  readonly expectedFeishuMessageId?: string
  /**
   * When true (new-turn submission), an unconfirmed `user/message` lacking an `id`
   * confirms the turn even when `expectedUserMessageId` is supplied. When false
   * (reattach), explicit message filters require a positive match.
   */
  readonly allowUnidentifiedUserMessageMatch?: boolean
  readonly skipFirstIntermediates?: number
  readonly onIntermediate?: (text: string) => void | Promise<void>
  readonly onStandaloneReply?: (text: string) => void | Promise<void>
  readonly onCotEvent?: (event: TurnCotInputEvent) => void
  readonly onActivity?: (timestampMs: number) => void
  readonly onTurnBound?: (info: { readonly turn: number; readonly userMessageId?: string }) => void
  readonly onEventSeq?: (seq: number) => void
  readonly onSilenceInvalidated?: (
    cause: 'schedule_wakeup' | 'silence_rejected' | 'mid_turn_steer',
  ) => void
  readonly onSilencedByTool?: (reason?: string) => void
  readonly onUnsentSubstantiveChange?: (text: string | undefined) => void
  readonly signal?: AbortSignal
  readonly cancelSignal?: AbortSignal
  readonly cancelFallbackTimeoutMs?: number
  readonly onComplete: (payload: TurnStreamCompletedPayload) => void
  readonly onError: (err: Error) => void
}

/**
 * Unified single-source-of-truth state machine for collecting one agent turn across
 * both fresh submissions (`runTurnAndCollectReply`) and seamless hot-reload reattach
 * (`reattachTurnAndCollectReply`).
 *
 * Manages:
 * - Lifecycle phases (`running` -> `flushing` -> `settled`) & session turn claiming;
 * - Event deduplication across snapshot replay and live streaming (`processedRefs` + `maxProcessedSeq`);
 * - Shutdown (`signal`) and user/recall (`cancelSignal` + fallback timer) cancellation, including
 *   immediate abort during `flushing` with 100% listener/timer cleanup;
 * - `TurnFinalReplyTracker`, `TurnSilenceTracker`, live CoT stream/event forwarding, and
 *   runtime executor error banner detection.
 */
export class TurnStreamCollector {
  private readonly options: TurnStreamCollectorOptions
  private readonly sessionId: string
  private processedRefs = new WeakSet<object>()
  private readonly bufferedLiveEvents: SessionEvent[] = []

  private phase: TurnStreamPhase = 'running'
  private buffering = false
  private replayingSnapshot = false
  private maxProcessedSeq = -1
  private targetTurn: number | undefined
  private targetTurnConfirmed = false
  private boundNotifiedTurn: number | undefined
  private lastStepEndAtMs: number | undefined
  private lastAssistantMessageAtMs: number | undefined

  private tracker: TurnFinalReplyTracker
  private silenceTracker = new TurnSilenceTracker()

  private cancelError: TurnAbortedError | undefined
  private cancelTimer: ReturnType<typeof setTimeout> | undefined
  private guardTimer: ReturnType<typeof setTimeout> | undefined
  private offEvent: (() => void) | undefined
  private offStream: (() => void) | undefined
  private offDispose: (() => void) | undefined
  private signalListenerAttached = false
  private cancelListenerAttached = false

  constructor(options: TurnStreamCollectorOptions) {
    this.options = options
    this.sessionId = String(options.agent.session.id)
    this.tracker = this.createTracker()
  }

  get currentPhase(): TurnStreamPhase {
    return this.phase
  }

  get boundTurn(): number | undefined {
    return this.targetTurn
  }

  private createTracker(): TurnFinalReplyTracker {
    const guardedOnIntermediate = this.options.onIntermediate
      ? (text: string) => {
          if (this.isCancelled()) return
          return this.options.onIntermediate!(text)
        }
      : undefined
    const guardedOnStandaloneReply = this.options.onStandaloneReply
      ? (text: string) => {
          if (this.isCancelled()) return
          return this.options.onStandaloneReply!(text)
        }
      : undefined
    const guardedOnMidTurnStandalone =
      this.options.onCotEvent && !guardedOnStandaloneReply
        ? (text: string) => {
            if (this.replayingSnapshot || this.isCancelled()) return
            this.options.onCotEvent?.({ type: 'commentary-text', text })
          }
        : undefined
    return new TurnFinalReplyTracker({
      ...(guardedOnIntermediate ? { onIntermediate: guardedOnIntermediate } : {}),
      ...(guardedOnStandaloneReply ? { onStandaloneReply: guardedOnStandaloneReply } : {}),
      ...(guardedOnMidTurnStandalone ? { onMidTurnStandalone: guardedOnMidTurnStandalone } : {}),
      ...(this.options.skipFirstIntermediates !== undefined
        ? { skipFirstIntermediates: this.options.skipFirstIntermediates }
        : {}),
      preserveSubstantiveOnTrailingSentinel: true,
      ...(this.options.onUnsentSubstantiveChange
        ? { onUnsentSubstantiveChange: this.options.onUnsentSubstantiveChange }
        : {}),
    })
  }

  private isCancelled(): boolean {
    return Boolean(this.cancelError || this.options.cancelSignal?.aborted)
  }

  private notifyTurnBound(turn: number): void {
    if (this.boundNotifiedTurn === turn) return
    this.boundNotifiedTurn = turn
    this.options.onTurnBound?.({
      turn,
      ...(this.options.expectedUserMessageId
        ? { userMessageId: this.options.expectedUserMessageId }
        : {}),
    })
  }

  private readonly onAbortSignal = (): void => {
    this.fail(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
  }

  private readonly onCancelSignal = (): void => {
    if (this.cancelError) return
    this.cancelError = toCancelAbortError(this.options.cancelSignal?.reason)
    if (this.phase === 'settled') return
    if (this.phase === 'flushing') {
      this.phase = 'settled'
      this.cleanup()
      this.options.onError(this.cancelError)
      return
    }
    const cancelFn = (this.options.agent as { cancel?: Agent['cancel'] }).cancel
    if (typeof cancelFn === 'function') {
      try {
        cancelFn.call(
          this.options.agent,
          { kind: 'user' },
          this.cancelError.kind === 'user' ? undefined : { keepInbox: true },
        )
      } catch {
        // Fall through to timeout/immediate rejection if agent.cancel throws.
      }
      const fallbackMs = Math.max(
        50,
        this.options.cancelFallbackTimeoutMs ?? DEFAULT_CANCEL_SETTLE_TIMEOUT_MS,
      )
      this.cancelTimer = setTimeout(() => {
        if (this.phase === 'running' && this.cancelError) {
          this.fail(this.cancelError)
        }
      }, fallbackMs)
      this.cancelTimer.unref?.()
    } else {
      this.fail(this.cancelError)
    }
  }

  /**
   * Detaches session stream listeners, timers, Cordis effect, and turn claim.
   * When `keepCancelSignal` is true (during `flushing`), `cancelSignal` stays armed
   * so user/recall cancellation aborts pending intermediate flushes immediately.
   */
  private detachListeners(options: {
    readonly skipDisposeEffect?: boolean
    readonly keepCancelSignal?: boolean
  } = {}): void {
    releaseSessionTurn(this.sessionId, this.targetTurn)
    if (this.signalListenerAttached) {
      this.signalListenerAttached = false
      this.options.signal?.removeEventListener('abort', this.onAbortSignal)
    }
    if (!options.keepCancelSignal && this.cancelListenerAttached) {
      this.cancelListenerAttached = false
      this.options.cancelSignal?.removeEventListener('abort', this.onCancelSignal)
    }
    if (this.cancelTimer) {
      clearTimeout(this.cancelTimer)
      this.cancelTimer = undefined
    }
    if (this.guardTimer) {
      clearTimeout(this.guardTimer)
      this.guardTimer = undefined
    }
    if (this.offEvent) {
      const fn = this.offEvent
      this.offEvent = undefined
      try {
        fn()
      } catch {
        // Listener may already be detached by Cordis fiber disposal.
      }
    }
    if (this.offStream) {
      const fn = this.offStream
      this.offStream = undefined
      try {
        fn()
      } catch {
        // Listener may already be detached by Cordis fiber disposal.
      }
    }
    if (!options.skipDisposeEffect && this.offDispose) {
      const fn = this.offDispose
      this.offDispose = undefined
      try {
        fn()
      } catch {
        // Effect may already be disposing.
      }
    }
  }

  cleanup(skipDisposeEffect = false): void {
    this.detachListeners({ skipDisposeEffect, keepCancelSignal: false })
  }

  fail(err: Error, skipDisposeEffect = false): void {
    if (this.phase !== 'running') return
    this.phase = 'settled'
    this.cleanup(skipDisposeEffect)
    this.options.onError(err)
  }

  /**
   * Cleanly settles the collector from an external control path (e.g. reattach `not_found`)
   * after releasing all listeners, timers, and session turn claims.
   */
  settleExternally(onSettled: () => void): void {
    if (this.phase === 'settled') return
    this.phase = 'settled'
    this.cleanup()
    onSettled()
  }

  /**
   * Registers abort listeners, Cordis `session/event` & CoT stream hooks, and disposal effect.
   * Returns `false` if already pre-aborted before attaching listeners.
   */
  start(config: { readonly bufferLiveEvents?: boolean } = {}): boolean {
    if (this.options.signal?.aborted) {
      this.fail(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
      return false
    }
    if (this.options.cancelSignal?.aborted) {
      this.fail(toCancelAbortError(this.options.cancelSignal.reason))
      return false
    }

    this.buffering = Boolean(config.bufferLiveEvents)

    if (this.options.signal) {
      this.options.signal.addEventListener('abort', this.onAbortSignal, { once: true })
      this.signalListenerAttached = true
    }
    if (this.options.cancelSignal) {
      this.options.cancelSignal.addEventListener('abort', this.onCancelSignal, { once: true })
      this.cancelListenerAttached = true
    }

    this.offEvent = this.options.ctx.on(
      'session/event',
      (session: Session, event: SessionEvent) => {
        if (this.phase !== 'running' || session.id !== this.options.agent.session.id) return
        if (this.buffering) {
          this.bufferedLiveEvents.push(event)
          return
        }
        this.processEvent(event, { fromSnapshot: false })
      },
      { global: true },
    )

    this.offStream = subscribeAssistantStreamForCot(
      this.options.ctx,
      this.sessionId,
      () => (this.targetTurnConfirmed ? this.targetTurn : undefined),
      () => this.phase === 'running' && !this.buffering && !this.isCancelled(),
      this.options.onCotEvent,
    )

    // Guard against Cordis LIFO fiber disposal detaching `ctx.on` before `turn/end`
    // arrives (e.g. during HMR or plugin unload), which would otherwise strand the promise.
    if (typeof this.options.ctx.effect === 'function') {
      this.offDispose = this.options.ctx.effect(
        () => () => {
          if (this.phase !== 'running') return
          this.fail(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'), true)
        },
        this.options.effectName,
      )
    }

    return true
  }

  /**
   * Claims and replays an already-located turn slice from `session.snapshotEvents()`.
   * Returns `false` when another active collector already owns `turn`.
   */
  bindAndReplaySnapshotTurn(
    turn: number,
    snapshot: readonly SessionEvent[],
    startIndex: number,
  ): boolean {
    if (!claimSessionTurn(this.sessionId, turn)) {
      return false
    }
    this.resetProcessedState()
    this.targetTurn = turn
    this.targetTurnConfirmed = true
    this.notifyTurnBound(turn)
    for (let i = startIndex; i < snapshot.length && this.phase === 'running'; i += 1) {
      const ev = snapshot[i]!
      if (ev.type === 'turn/start') {
        if (i === startIndex) {
          this.markProcessed(ev)
          const seq = eventSeqOf(ev)
          if (seq !== undefined) this.options.onEventSeq?.(seq)
          continue
        }
        if (ev.data.turn !== turn) break
      }
      this.processEvent(ev, { fromSnapshot: true })
    }
    return true
  }

  /** Replays any newly committed snapshot events for the currently bound turn (deduped by seq/ref). */
  replaySnapshotForBoundTurn(snapshot: readonly SessionEvent[]): void {
    if (this.targetTurn === undefined || this.phase !== 'running') return
    for (const ev of snapshot) {
      if (this.phase !== 'running') break
      if ((ev.data as { turn?: number } | undefined)?.turn === this.targetTurn) {
        this.processEvent(ev, { fromSnapshot: true })
      }
    }
  }

  /** Exits snapshot buffering mode and drains all live events queued during snapshot scan. */
  finishBufferingAndDrain(): void {
    this.buffering = false
    while (this.bufferedLiveEvents.length > 0 && this.phase === 'running') {
      this.processEvent(this.bufferedLiveEvents.shift()!, { fromSnapshot: false })
    }
  }

  /** Arms a single managed guard timeout cleared automatically on settlement/cleanup. */
  armGuardTimer(delayMs: number, onTimeout: () => void): void {
    if (this.guardTimer) {
      clearTimeout(this.guardTimer)
      this.guardTimer = undefined
    }
    this.guardTimer = setTimeout(() => {
      this.guardTimer = undefined
      if (this.phase !== 'running') return
      onTimeout()
    }, delayMs)
    this.guardTimer.unref?.()
  }

  private resetProcessedState(): void {
    this.processedRefs = new WeakSet<object>()
    this.maxProcessedSeq = -1
  }

  private markProcessed(event: SessionEvent): boolean {
    if (this.processedRefs.has(event as unknown as object)) return false
    const seq = eventSeqOf(event)
    if (seq !== undefined) {
      if (seq <= this.maxProcessedSeq) return false
      this.maxProcessedSeq = seq
    }
    this.processedRefs.add(event as unknown as object)
    return true
  }

  private matchesExpectedUserMessage(event: SessionEvent): boolean {
    const eventMsgId = (event.data as { id?: string }).id
    if (this.options.allowUnidentifiedUserMessageMatch) {
      if (eventMsgId && this.options.expectedUserMessageId) {
        return eventMsgId === this.options.expectedUserMessageId
      }
      return true
    }
    const hasExplicitFilter = Boolean(
      this.options.expectedUserMessageId || this.options.expectedFeishuMessageId,
    )
    if (!hasExplicitFilter) return true
    if (this.options.expectedUserMessageId && eventMsgId === this.options.expectedUserMessageId) {
      return true
    }
    if (
      this.options.expectedFeishuMessageId &&
      extractUserMessageText(event).includes(this.options.expectedFeishuMessageId)
    ) {
      return true
    }
    return false
  }

  private runTrackerWithSnapshotFlag(event: SessionEvent, fromSnapshot: boolean): void {
    this.replayingSnapshot = fromSnapshot
    try {
      this.tracker.onEvent(event)
    } finally {
      this.replayingSnapshot = false
    }
  }

  processEvent(event: SessionEvent, opts: { readonly fromSnapshot: boolean }): void {
    if (this.phase !== 'running') return
    const { fromSnapshot } = opts
    const seq = eventSeqOf(event)

    if (this.targetTurn === undefined) {
      if (event.type === 'turn/start') {
        if (this.options.targetTurn !== undefined && event.data.turn !== this.options.targetTurn) {
          return
        }
        if (!claimSessionTurn(this.sessionId, event.data.turn)) return
        if (!this.markProcessed(event)) {
          releaseSessionTurn(this.sessionId, event.data.turn)
          return
        }
        this.targetTurn = event.data.turn
        this.targetTurnConfirmed = this.options.targetTurn !== undefined
        this.lastStepEndAtMs = undefined
        this.lastAssistantMessageAtMs = undefined
        if (seq !== undefined) this.options.onEventSeq?.(seq)
        if (!fromSnapshot) this.options.onActivity?.(Date.now())
        if (this.targetTurnConfirmed) this.notifyTurnBound(this.targetTurn)
      }
      return
    }

    // Only deduplicate and advance seq watermarks for events belonging to the currently bound/candidate turn.
    const belongsToTargetTurn =
      event.type === 'user/message' ||
      (event.data as { readonly turn?: number } | undefined)?.turn === this.targetTurn
    if (!belongsToTargetTurn) return
    if (!this.markProcessed(event)) return

    if (event.type === 'user/message') {
      if (!this.targetTurnConfirmed) {
        if (this.matchesExpectedUserMessage(event)) {
          this.targetTurnConfirmed = true
          if (seq !== undefined) this.options.onEventSeq?.(seq)
          this.notifyTurnBound(this.targetTurn)
          return
        }
        // Turn belongs to another caller (e.g. Web UI or scheduled run); release and wait for ours.
        releaseSessionTurn(this.sessionId, this.targetTurn)
        this.targetTurn = undefined
        this.lastStepEndAtMs = undefined
        this.lastAssistantMessageAtMs = undefined
        this.resetProcessedState()
        this.tracker = this.createTracker()
        this.silenceTracker = new TurnSilenceTracker()
        this.options.onUnsentSubstantiveChange?.(undefined)
        return
      }
      if (seq !== undefined) this.options.onEventSeq?.(seq)
      if (this.silenceTracker.invalidate()) {
        this.options.onSilenceInvalidated?.('mid_turn_steer')
      }
      if (!fromSnapshot) {
        this.options.onActivity?.(Date.now())
      }
      return
    }

    if (
      (event.type === 'assistant/message' || event.type === 'tool/call') &&
      event.data.turn === this.targetTurn
    ) {
      this.targetTurnConfirmed = true
      this.notifyTurnBound(this.targetTurn)
      if (seq !== undefined) this.options.onEventSeq?.(seq)
      if (event.type === 'tool/call') {
        // Only infer silence from shell CLI events during snapshot replay (covering the reload gap).
        // Live calls go directly through the active `/agent/silence` HTTP control plane.
        const observed = this.silenceTracker.observeToolCall(event, {
          detectSilenceCli: fromSnapshot,
        })
        if (observed.matchedSilenceCli) {
          this.options.onSilencedByTool?.(observed.reason)
        }
      }
      if (this.isCancelled()) return
      if (!fromSnapshot) {
        const nowMs = Date.now()
        if (event.type === 'assistant/message') {
          this.lastAssistantMessageAtMs = nowMs
        }
        this.options.onActivity?.(nowMs)
        emitSessionEventForCot(event, this.options.onCotEvent)
      }
      this.runTrackerWithSnapshotFlag(event, fromSnapshot)
      return
    }

    if (
      (event.type === 'step/start' || event.type === 'tool/result') &&
      (event.data as { turn?: number }).turn === this.targetTurn
    ) {
      this.targetTurnConfirmed = true
      this.notifyTurnBound(this.targetTurn)
      if (seq !== undefined) this.options.onEventSeq?.(seq)
      if (event.type === 'tool/result') {
        const observed = this.silenceTracker.observeToolResult(event)
        if (observed.silenceConfirmed && observed.reason) {
          this.options.onSilencedByTool?.(observed.reason)
        } else if (observed.silenceRejected) {
          this.options.onSilenceInvalidated?.('silence_rejected')
        } else if (observed.scheduleWokeUp) {
          this.options.onSilenceInvalidated?.('schedule_wakeup')
        }
        this.runTrackerWithSnapshotFlag(event, fromSnapshot)
      }
      if (!fromSnapshot) {
        this.options.onActivity?.(Date.now())
        if (event.type === 'tool/result' && !this.isCancelled()) {
          emitSessionEventForCot(event, this.options.onCotEvent)
        }
      }
      return
    }

    if (event.type === 'step/end' && event.data.turn === this.targetTurn) {
      if (!this.options.allowUnidentifiedUserMessageMatch) {
        this.targetTurnConfirmed = true
        this.notifyTurnBound(this.targetTurn)
      }
      if (seq !== undefined) this.options.onEventSeq?.(seq)
      if (!fromSnapshot) {
        const nowMs = Date.now()
        this.lastStepEndAtMs = nowMs
        this.options.onActivity?.(nowMs)
      }
      return
    }

    if (event.type === 'turn/end' && event.data.turn === this.targetTurn) {
      if (seq !== undefined) this.options.onEventSeq?.(seq)
      if (this.isCancelled()) {
        this.fail(this.cancelError ?? toCancelAbortError(this.options.cancelSignal?.reason))
        return
      }
      if (!fromSnapshot) {
        const stallAnchorMs = this.lastStepEndAtMs ?? this.lastAssistantMessageAtMs
        if (stallAnchorMs !== undefined) {
          const postStepGapMs = Date.now() - stallAnchorMs
          if (postStepGapMs >= POST_STEP_STALL_WARN_MS) {
            this.options.ctx.logger?.warn?.(
              `[workmate][session=${this.sessionId}][turn=${this.targetTurn}] post-step turn-stopping stall detected: ${postStepGapMs}ms between step completion and turn/end (check DSH workspace-changes git snapshot or turn-stopping hooks)`,
            )
          }
        }
      }
      const reason = event.data.reason
      if (reason.kind === 'error') {
        this.fail(new Error(reason.error.message || 'Agent turn failed'))
        return
      }
      const abortedErr = createTurnAbortedError(reason)
      if (abortedErr) {
        this.fail(abortedErr)
        return
      }

      // Leave `running` before detaching stream listeners/effects so tearing down our own
      // `ctx.effect` handle (or a racing plugin dispose during intermediate flush)
      // cannot invoke `fail()` and falsely reject an already completed turn.
      // Keep `cancelSignal` attached through `flushing` so cancellation aborts immediately.
      const completedTurn = this.targetTurn
      this.phase = 'flushing'
      this.detachListeners({ keepCancelSignal: true })
      void this.tracker.flush().then(() => {
        if (this.phase === 'settled') return
        if (this.isCancelled()) {
          this.phase = 'settled'
          this.cleanup()
          this.options.onError(
            this.cancelError ?? toCancelAbortError(this.options.cancelSignal?.reason),
          )
          return
        }
        const finalReply = this.tracker.result()
        const executorError = detectRuntimeExecutorErrorBanner(finalReply)
        if (executorError) {
          this.phase = 'settled'
          this.cleanup()
          this.options.onError(new Error(executorError))
          return
        }
        this.phase = 'settled'
        this.cleanup()
        try {
          this.options.onComplete({
            replyText: finalReply,
            live: reason.kind === 'completed' ? this.tracker.liveProposal() : this.tracker.pageMarker,
            turn: completedTurn,
            silencedByTool: this.silenceTracker.silencedByTool,
            ...(this.silenceTracker.silenceReason
              ? { silenceReason: this.silenceTracker.silenceReason }
              : {}),
          })
        } catch (error) {
          // The collector is already detached, so fail() would ignore a persistence failure.
          this.options.onError(error instanceof Error ? error : new Error(String(error)))
        }
      })
    }
  }
}
