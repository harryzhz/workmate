import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'
import { hasVisibleText, isSilentReplySentinel, trimInvisibleText } from '@workmate/channel-lark'
import type { TurnCotInputEvent } from './cot-stream-controller.js'
import {
  TurnSilenceTracker,
  isSilenceCliToolCallEvent,
  isWaitScheduleToolCallEvent,
} from './turn-silence.js'

export { isSilenceCliToolCallEvent } from './turn-silence.js'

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

function createTurnAbortedError(reason: TurnEndReason): TurnAbortedError | undefined {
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

function extractUserMessageText(event: SessionEvent): string {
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

function eventSeqOf(event: SessionEvent): number | undefined {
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
    for (const block of content) {
      if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
        onCotEvent({
          type: 'reasoning-message',
          ...(stepKey ? { stepKey } : {}),
          text: block.text,
        })
      } else if (
        hasToolCall &&
        block.type === 'text' &&
        typeof block.text === 'string' &&
        hasVisibleText(block.text)
      ) {
        onCotEvent({
          type: 'commentary-text',
          text: trimInvisibleText(block.text),
        })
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
  private readonly failedStandaloneTexts: string[] = []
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
  ): void {
    const prevUnsent = this.unsentSubstantiveReply
    this.pendingFinalText = text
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

  private enqueueDispatched(kind: TurnDispatchedReplyKind, text: string): void {
    const trimmed = trimInvisibleText(text)
    if (!trimmed) return
    if (kind === 'standalone' && isSilentReplySentinel(trimmed)) return

    const cb = kind === 'standalone' ? this.onStandaloneReply : this.onIntermediate
    if (!cb) return

    this.seenIntermediates += 1
    if (this.seenIntermediates <= this.skipFirstIntermediates) return
    this.sentCount += 1
    if (kind === 'standalone') {
      this.sentStandaloneCount += 1
    }
    this.queue = this.queue
      .then(async () => {
        await cb(trimmed)
      })
      .catch((err) => {
        // Isolate mid-turn delivery errors so the turn itself continues cleanly,
        // while preserving failed standalone replies for terminal fallback delivery.
        if (kind === 'standalone') {
          this.sentCount = Math.max(0, this.sentCount - 1)
          this.sentStandaloneCount = Math.max(0, this.sentStandaloneCount - 1)
          this.failedStandaloneTexts.push(trimmed)
        }
        this.onDispatchError?.(kind, err)
      })
  }

  onEvent(event: SessionEvent): void {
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
        this.enqueueDispatched('standalone', this.pendingFinalText)
        this.setPendingFinal('', 'none', false)
      }
      return
    }
    if (event.type !== 'assistant/message') return
    if ((event.data as { interrupted?: boolean }).interrupted) return

    const content = event.data.message.content
    const hasToolCall = content.some((b) => b.type === 'tool-call')
    const nonEmptyTexts = content
      .filter(
        (b): b is Extract<ContentBlock, { type: 'text' }> =>
          b.type === 'text' && hasVisibleText(b.text),
      )
      .map((b) => trimInvisibleText(b.text))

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
        this.enqueueDispatched('standalone', this.pendingFinalText)
        this.setPendingFinal('', 'none', false)
      }
      for (const part of nonEmptyTexts) {
        this.enqueueDispatched('intermediate', part)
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
        this.enqueueDispatched('standalone', this.pendingFinalText)
      } else if (!this.pendingFinalMirroredToCot) {
        this.mirrorMidTurnStandalone(this.pendingFinalText)
      }
      this.setPendingFinal('', 'none', false)
    }

    for (let i = 0; i < nonEmptyTexts.length - 1; i += 1) {
      this.enqueueDispatched('intermediate', nonEmptyTexts[i]!)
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
      this.enqueueDispatched('standalone', standaloneText)
      return
    }
    if ((isOpenToolWait || isScheduleWait) && !this.onStandaloneReply) {
      // Background tools or a built-in `schedule` wait are active while mid-turn Feishu
      // pushing is off: mirror progress into CoT immediately, and mark as provisional wait
      // text so a later `<no_reply/>` cleanly silences without leaking the waiting note.
      this.mirrorMidTurnStandalone(standaloneText)
      this.setPendingFinal(standaloneText, 'wait', true)
      return
    }
    this.setPendingFinal(standaloneText, this.onStandaloneReply ? 'none' : 'substantive', false)
  }

  flush(): Promise<void> {
    return this.queue
  }

  result(): string {
    if (this.failedStandaloneTexts.length === 0) {
      return this.pendingFinalText
    }
    if (this.pendingFinalText && !isSilentReplySentinel(this.pendingFinalText)) {
      return [...this.failedStandaloneTexts, this.pendingFinalText].join('\n\n')
    }
    return this.failedStandaloneTexts.join('\n\n')
  }
}

const claimedTurnsBySession = new Map<string, Set<number>>()
const POST_STEP_STALL_WARN_MS = 3_000
const DEFAULT_CANCEL_SETTLE_TIMEOUT_MS = 5_000
const DEFAULT_REATTACH_IDLE_GRACE_MS = 1_500
const DEFAULT_REATTACH_UNBOUND_TIMEOUT_MS = 5_000

function toCancelAbortError(reason: unknown): TurnAbortedError {
  if (reason instanceof TurnAbortedError) return reason
  return new TurnAbortedError('recalled', '原消息已撤回，已取消当前轮次并停止执行')
}

function claimSessionTurn(sessionId: string, turn: number): boolean {
  let set = claimedTurnsBySession.get(sessionId)
  if (set?.has(turn)) return false
  if (!set) {
    set = new Set<number>()
    claimedTurnsBySession.set(sessionId, set)
  }
  set.add(turn)
  return true
}

function releaseSessionTurn(sessionId: string, turn: number | undefined): void {
  if (turn === undefined) return
  const set = claimedTurnsBySession.get(sessionId)
  if (!set) return
  set.delete(turn)
  if (set.size === 0) {
    claimedTurnsBySession.delete(sessionId)
  }
}

export interface RunTurnOptions {
  readonly onIntermediate?: (text: string) => void | Promise<void>
  readonly onStandaloneReply?: (text: string) => void | Promise<void>
  readonly onCotEvent?: (event: TurnCotInputEvent) => void
  readonly onActivity?: (timestampMs: number) => void
  readonly onUserMessageSubmitted?: (userMessageId: string) => void
  readonly onTurnBound?: (info: { readonly turn: number; readonly userMessageId?: string }) => void
  readonly onEventSeq?: (seq: number) => void
  /**
   * Invoked when a built-in async wait timer (`schedule`) completes inside the
   * same turn, a recovered silence CLI call turns out rejected, or a mid-turn
   * steered user message arrives, clearing any stale turn-level silence lock so
   * later substantive replies are not swallowed.
   */
  readonly onSilenceInvalidated?: (
    cause: 'schedule_wakeup' | 'silence_rejected' | 'mid_turn_steer',
  ) => void
  /**
   * Synchronous observer notified whenever this turn's unsent substantive standalone
   * reply changes (only when mid-turn standalone delivery is disabled).
   */
  readonly onUnsentSubstantiveChange?: (text: string | undefined) => void
  readonly signal?: AbortSignal
  /**
   * Optional per-turn cancellation signal (e.g. inbound message recalled).
   * Fires `agent.cancel({ kind: 'user' }, { keepInbox: true })` to stop active
   * execution and awaits `turn/end` settlement up to `cancelFallbackTimeoutMs`.
   */
  readonly cancelSignal?: AbortSignal
  readonly cancelFallbackTimeoutMs?: number
}

export interface ReattachTurnOptions extends RunTurnOptions {
  readonly targetTurn?: number
  readonly expectedUserMessageId?: string
  readonly expectedFeishuMessageId?: string
  readonly skipFirstIntermediates?: number
  readonly onSilencedByTool?: (reason?: string) => void
  /** Override idle grace window in tests (defaults to 1500ms). */
  readonly idleGraceMs?: number
  /** Override unbound wait timeout in tests (defaults to 5000ms). */
  readonly unboundTimeoutMs?: number
}

export interface ReattachTurnResult {
  readonly outcome: 'completed' | 'not_found'
  readonly replyText: string
  readonly turn?: number
  readonly silencedByTool?: boolean
  readonly silenceReason?: string
}

/**
 * Submit one user turn to an agent and resolve with ONLY the assistant's final
 * response text for that turn; when `options.onIntermediate` is supplied, intermediate
 * progress messages are dispatched immediately as they arrive.
 */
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

export function runTurnAndCollectReply(
  ctx: Context,
  agent: Agent,
  content: ContentBlock[],
  options: RunTurnOptions = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
      return
    }
    if (options.cancelSignal?.aborted) {
      reject(toCancelAbortError(options.cancelSignal.reason))
      return
    }

    const sessionId = String(agent.session.id)
    const userMessage = createUserMessage({ content, source: { kind: 'user' } })
    const expectedUserMessageId = (userMessage as { id?: string }).id
    let cancelError: TurnAbortedError | undefined
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    const guardedOnIntermediate = options.onIntermediate
      ? (text: string) => {
          if (cancelError || options.cancelSignal?.aborted) return
          return options.onIntermediate!(text)
        }
      : undefined
    const guardedOnStandaloneReply = options.onStandaloneReply
      ? (text: string) => {
          if (cancelError || options.cancelSignal?.aborted) return
          return options.onStandaloneReply!(text)
        }
      : undefined
    const guardedOnMidTurnStandalone =
      options.onCotEvent && !guardedOnStandaloneReply
        ? (text: string) => {
            if (cancelError || options.cancelSignal?.aborted) return
            options.onCotEvent?.({ type: 'commentary-text', text })
          }
        : undefined
    const createTracker = () =>
      new TurnFinalReplyTracker({
        ...(guardedOnIntermediate ? { onIntermediate: guardedOnIntermediate } : {}),
        ...(guardedOnStandaloneReply ? { onStandaloneReply: guardedOnStandaloneReply } : {}),
        ...(guardedOnMidTurnStandalone ? { onMidTurnStandalone: guardedOnMidTurnStandalone } : {}),
        preserveSubstantiveOnTrailingSentinel: true,
        ...(options.onUnsentSubstantiveChange
          ? { onUnsentSubstantiveChange: options.onUnsentSubstantiveChange }
          : {}),
      })
    let tracker = createTracker()
    let silenceTracker = new TurnSilenceTracker()
    let targetTurn: number | undefined
    let targetTurnConfirmed = false
    let boundNotifiedTurn: number | undefined
    let lastStepEndAtMs: number | undefined
    let lastAssistantMessageAtMs: number | undefined
    let phase: 'running' | 'flushing' | 'settled' = 'running'
    let offEvent: (() => void) | undefined
    let offStream: (() => void) | undefined
    let offDispose: (() => void) | undefined

    const notifyTurnBound = (turn: number) => {
      if (boundNotifiedTurn === turn) return
      boundNotifiedTurn = turn
      options.onTurnBound?.({
        turn,
        ...(expectedUserMessageId ? { userMessageId: expectedUserMessageId } : {}),
      })
    }

    const onAbortSignal = () => {
      fail(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
    }

    const onCancelSignal = () => {
      if (cancelError) return
      cancelError = toCancelAbortError(options.cancelSignal?.reason)
      if (phase === 'settled') return
      if (phase === 'flushing') {
        phase = 'settled'
        cleanup()
        reject(cancelError)
        return
      }
      const cancelFn = (agent as { cancel?: Agent['cancel'] }).cancel
      if (typeof cancelFn === 'function') {
        try {
          cancelFn.call(
            agent,
            { kind: 'user' },
            cancelError.kind === 'user' ? undefined : { keepInbox: true },
          )
        } catch {
          // Fall through to timeout/immediate rejection if agent.cancel throws.
        }
        const fallbackMs = Math.max(
          50,
          options.cancelFallbackTimeoutMs ?? DEFAULT_CANCEL_SETTLE_TIMEOUT_MS,
        )
        cancelTimer = setTimeout(() => {
          if (phase === 'running' && cancelError) {
            fail(cancelError)
          }
        }, fallbackMs)
        cancelTimer.unref?.()
      } else {
        fail(cancelError)
      }
    }

    const cleanup = (skipDisposeEffect = false) => {
      releaseSessionTurn(sessionId, targetTurn)
      options.signal?.removeEventListener('abort', onAbortSignal)
      options.cancelSignal?.removeEventListener('abort', onCancelSignal)
      if (cancelTimer) {
        clearTimeout(cancelTimer)
        cancelTimer = undefined
      }
      if (offEvent) {
        const fn = offEvent
        offEvent = undefined
        try {
          fn()
        } catch {
          // Listener may already be detached by Cordis fiber disposal.
        }
      }
      if (offStream) {
        const fn = offStream
        offStream = undefined
        try {
          fn()
        } catch {
          // Listener may already be detached by Cordis fiber disposal.
        }
      }
      if (!skipDisposeEffect && offDispose) {
        const fn = offDispose
        offDispose = undefined
        try {
          fn()
        } catch {
          // Effect may already be disposing.
        }
      }
    }

    const succeed = (text: string) => {
      if (phase === 'settled') return
      if (cancelError || options.cancelSignal?.aborted) {
        phase = 'settled'
        cleanup()
        reject(cancelError ?? toCancelAbortError(options.cancelSignal?.reason))
        return
      }
      phase = 'settled'
      cleanup()
      resolve(text)
    }

    const fail = (err: Error, skipDisposeEffect = false) => {
      if (phase !== 'running') return
      phase = 'settled'
      cleanup(skipDisposeEffect)
      reject(err)
    }

    options.signal?.addEventListener('abort', onAbortSignal, { once: true })
    options.cancelSignal?.addEventListener('abort', onCancelSignal, { once: true })

    try {
      offEvent = ctx.on(
        'session/event',
        (session: Session, event: SessionEvent) => {
          if (phase !== 'running' || session.id !== agent.session.id) return
          const seq = eventSeqOf(event)
          if (event.type === 'turn/start' && targetTurn === undefined) {
            if (!claimSessionTurn(sessionId, event.data.turn)) return
            targetTurn = event.data.turn
            targetTurnConfirmed = false
            lastStepEndAtMs = undefined
            lastAssistantMessageAtMs = undefined
            if (seq !== undefined) options.onEventSeq?.(seq)
            options.onActivity?.(Date.now())
            return
          }
          if (targetTurn === undefined) return
          if (event.type === 'user/message') {
            if (!targetTurnConfirmed) {
              const eventMsgId = (event.data as { id?: string }).id
              if (eventMsgId && expectedUserMessageId) {
                if (eventMsgId === expectedUserMessageId) {
                  targetTurnConfirmed = true
                  if (seq !== undefined) options.onEventSeq?.(seq)
                  notifyTurnBound(targetTurn)
                  return
                }
                // Turn belongs to another caller (e.g. Web UI or scheduled run); release and wait for ours.
                releaseSessionTurn(sessionId, targetTurn)
                targetTurn = undefined
                lastStepEndAtMs = undefined
                lastAssistantMessageAtMs = undefined
                tracker = createTracker()
                silenceTracker = new TurnSilenceTracker()
                options.onUnsentSubstantiveChange?.(undefined)
                return
              }
              targetTurnConfirmed = true
              if (seq !== undefined) options.onEventSeq?.(seq)
              notifyTurnBound(targetTurn)
              return
            }
            if (seq !== undefined) options.onEventSeq?.(seq)
            if (silenceTracker.invalidate()) {
              options.onSilenceInvalidated?.('mid_turn_steer')
            }
            options.onActivity?.(Date.now())
            return
          }
          if (
            (event.type === 'assistant/message' || event.type === 'tool/call') &&
            event.data.turn === targetTurn
          ) {
            targetTurnConfirmed = true
            notifyTurnBound(targetTurn)
            if (seq !== undefined) options.onEventSeq?.(seq)
            if (event.type === 'tool/call') {
              silenceTracker.observeToolCall(event, { detectSilenceCli: false })
            }
            if (cancelError || options.cancelSignal?.aborted) return
            const nowMs = Date.now()
            if (event.type === 'assistant/message') {
              lastAssistantMessageAtMs = nowMs
            }
            options.onActivity?.(nowMs)
            emitSessionEventForCot(event, options.onCotEvent)
            tracker.onEvent(event)
            return
          }
          if (
            (event.type === 'step/start' || event.type === 'tool/result') &&
            (event.data as { turn?: number }).turn === targetTurn
          ) {
            targetTurnConfirmed = true
            notifyTurnBound(targetTurn)
            if (seq !== undefined) options.onEventSeq?.(seq)
            if (event.type === 'tool/result') {
              const observed = silenceTracker.observeToolResult(event)
              if (observed.scheduleWokeUp) {
                options.onSilenceInvalidated?.('schedule_wakeup')
              }
              tracker.onEvent(event)
            }
            options.onActivity?.(Date.now())
            if (event.type === 'tool/result' && !cancelError && !options.cancelSignal?.aborted) {
              emitSessionEventForCot(event, options.onCotEvent)
            }
            return
          }
          if (event.type === 'step/end' && event.data.turn === targetTurn) {
            const nowMs = Date.now()
            lastStepEndAtMs = nowMs
            if (seq !== undefined) options.onEventSeq?.(seq)
            options.onActivity?.(nowMs)
            return
          }
          if (event.type === 'turn/end' && event.data.turn === targetTurn) {
            if (seq !== undefined) options.onEventSeq?.(seq)
            if (cancelError || options.cancelSignal?.aborted) {
              fail(cancelError ?? toCancelAbortError(options.cancelSignal?.reason))
              return
            }
            const stallAnchorMs = lastStepEndAtMs ?? lastAssistantMessageAtMs
            if (stallAnchorMs !== undefined) {
              const postStepGapMs = Date.now() - stallAnchorMs
              if (postStepGapMs >= POST_STEP_STALL_WARN_MS) {
                ctx.logger?.warn?.(
                  `[workmate][session=${sessionId}][turn=${targetTurn}] post-step turn-stopping stall detected: ${postStepGapMs}ms between step completion and turn/end (check DSH workspace-changes git snapshot or turn-stopping hooks)`,
                )
              }
            }
            const reason = event.data.reason
            if (reason.kind === 'error') {
              fail(new Error(reason.error.message || 'Agent turn failed'))
              return
            }
            const abortedErr = createTurnAbortedError(reason)
            if (abortedErr) {
              fail(abortedErr)
              return
            }
            // Leave `running` before detaching listeners/effects so tearing down our own
            // `ctx.effect` handle (or a racing plugin dispose during intermediate flush)
            // cannot invoke `fail()` and falsely reject an already completed turn.
            phase = 'flushing'
            cleanup()
            void tracker.flush().then(() => {
              const finalReply = tracker.result()
              const executorError = detectRuntimeExecutorErrorBanner(finalReply)
              if (executorError) {
                if (phase === 'settled') return
                phase = 'settled'
                reject(new Error(executorError))
                return
              }
              succeed(finalReply)
            })
          }
        },
        { global: true },
      )

      offStream = subscribeAssistantStreamForCot(
        ctx,
        sessionId,
        () => (targetTurnConfirmed ? targetTurn : undefined),
        () => phase === 'running' && !cancelError && !options.cancelSignal?.aborted,
        options.onCotEvent,
      )

      // Guard against Cordis LIFO fiber disposal detaching `ctx.on` before `turn/end`
      // arrives (e.g. during HMR or plugin unload), which would otherwise strand the promise.
      if (typeof ctx.effect === 'function') {
        offDispose = ctx.effect(
          () => () => {
            if (phase !== 'running') return
            fail(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'), true)
          },
          'workmate.turn-runner',
        )
      }

      if (expectedUserMessageId) {
        options.onUserMessageSubmitted?.(expectedUserMessageId)
      }
      agent.followup(userMessage)
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

function locateTurnInSnapshot(
  events: readonly SessionEvent[],
  criteria: {
    readonly targetTurn?: number
    readonly expectedUserMessageId?: string
    readonly expectedFeishuMessageId?: string
  },
): { readonly turn: number; readonly startIndex: number } | undefined {
  if (criteria.targetTurn !== undefined) {
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i]!
      if (ev.type === 'turn/start' && ev.data.turn === criteria.targetTurn) {
        return { turn: criteria.targetTurn, startIndex: i }
      }
    }
  }

  let currentTurn: number | undefined
  let currentStartIndex = -1
  let matchedByUserId: { readonly turn: number; readonly startIndex: number } | undefined
  let matchedByFeishuId: { readonly turn: number; readonly startIndex: number } | undefined

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]!
    if (ev.type === 'turn/start') {
      currentTurn = ev.data.turn
      currentStartIndex = i
    } else if (ev.type === 'user/message' && currentTurn !== undefined) {
      const eventMsgId = (ev.data as { id?: string }).id
      if (criteria.expectedUserMessageId && eventMsgId === criteria.expectedUserMessageId) {
        matchedByUserId = { turn: currentTurn, startIndex: currentStartIndex }
      }
      if (criteria.expectedFeishuMessageId) {
        const text = extractUserMessageText(ev)
        if (text.includes(criteria.expectedFeishuMessageId)) {
          matchedByFeishuId = { turn: currentTurn, startIndex: currentStartIndex }
        }
      }
    }
  }

  return matchedByUserId ?? matchedByFeishuId
}

/**
 * Reattach to an already-submitted turn on a surviving live host agent after a
 * `workmate` hot-reload swap without calling `agent.followup()` again.
 *
 * Guarantees gap-free and duplicate-free delivery across the reload window by:
 * 1. Installing the live `session/event` listener first (buffering events while scanning),
 * 2. Replaying the turn's committed snapshot events through `TurnFinalReplyTracker` with
 *    `skipFirstIntermediates` so already-sent progress updates are skipped while gap updates
 *    are flushed immediately,
 * 3. Draining buffered live events deduplicated by `event.seq` / object identity and then
 *    streaming live events until `turn/end`.
 */
export function reattachTurnAndCollectReply(
  ctx: Context,
  agent: Agent,
  options: ReattachTurnOptions = {},
): Promise<ReattachTurnResult> {
  return new Promise<ReattachTurnResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
      return
    }
    if (options.cancelSignal?.aborted) {
      reject(toCancelAbortError(options.cancelSignal.reason))
      return
    }

    const sessionId = String(agent.session.id)
    let cancelError: TurnAbortedError | undefined
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    let guardTimer: ReturnType<typeof setTimeout> | undefined
    const guardedOnIntermediate = options.onIntermediate
      ? (text: string) => {
          if (cancelError || options.cancelSignal?.aborted) return
          return options.onIntermediate!(text)
        }
      : undefined
    const guardedOnStandaloneReply = options.onStandaloneReply
      ? (text: string) => {
          if (cancelError || options.cancelSignal?.aborted) return
          return options.onStandaloneReply!(text)
        }
      : undefined
    let replayingSnapshot = false
    const guardedOnMidTurnStandalone =
      options.onCotEvent && !guardedOnStandaloneReply
        ? (text: string) => {
            if (replayingSnapshot || cancelError || options.cancelSignal?.aborted) return
            options.onCotEvent?.({ type: 'commentary-text', text })
          }
        : undefined
    const createTracker = () =>
      new TurnFinalReplyTracker({
        ...(guardedOnIntermediate ? { onIntermediate: guardedOnIntermediate } : {}),
        ...(guardedOnStandaloneReply ? { onStandaloneReply: guardedOnStandaloneReply } : {}),
        ...(guardedOnMidTurnStandalone ? { onMidTurnStandalone: guardedOnMidTurnStandalone } : {}),
        ...(options.skipFirstIntermediates !== undefined
          ? { skipFirstIntermediates: options.skipFirstIntermediates }
          : {}),
        preserveSubstantiveOnTrailingSentinel: true,
        ...(options.onUnsentSubstantiveChange
          ? { onUnsentSubstantiveChange: options.onUnsentSubstantiveChange }
          : {}),
      })
    let tracker = createTracker()

    let targetTurn: number | undefined
    let targetTurnConfirmed = false
    let boundNotifiedTurn: number | undefined
    let silenceTracker = new TurnSilenceTracker()
    let phase: 'running' | 'flushing' | 'settled' = 'running'
    let offEvent: (() => void) | undefined
    let offStream: (() => void) | undefined
    let offDispose: (() => void) | undefined
    let buffering = true
    const bufferedLiveEvents: SessionEvent[] = []
    let maxProcessedSeq = -1
    const processedRefs = new WeakSet<object>()

    const notifyTurnBound = (turn: number) => {
      if (boundNotifiedTurn === turn) return
      boundNotifiedTurn = turn
      options.onTurnBound?.({
        turn,
        ...(options.expectedUserMessageId ? { userMessageId: options.expectedUserMessageId } : {}),
      })
    }

    const cleanup = (skipDisposeEffect = false) => {
      releaseSessionTurn(sessionId, targetTurn)
      options.signal?.removeEventListener('abort', onAbortSignal)
      options.cancelSignal?.removeEventListener('abort', onCancelSignal)
      if (cancelTimer) {
        clearTimeout(cancelTimer)
        cancelTimer = undefined
      }
      if (guardTimer) {
        clearTimeout(guardTimer)
        guardTimer = undefined
      }
      if (offEvent) {
        const fn = offEvent
        offEvent = undefined
        try {
          fn()
        } catch {
          // Listener may already be detached by Cordis fiber disposal.
        }
      }
      if (offStream) {
        const fn = offStream
        offStream = undefined
        try {
          fn()
        } catch {
          // Listener may already be detached by Cordis fiber disposal.
        }
      }
      if (!skipDisposeEffect && offDispose) {
        const fn = offDispose
        offDispose = undefined
        try {
          fn()
        } catch {
          // Effect may already be disposing.
        }
      }
    }

    const succeed = (result: ReattachTurnResult) => {
      if (phase === 'settled') return
      if (result.outcome === 'completed' && (cancelError || options.cancelSignal?.aborted)) {
        phase = 'settled'
        cleanup()
        reject(cancelError ?? toCancelAbortError(options.cancelSignal?.reason))
        return
      }
      phase = 'settled'
      cleanup()
      resolve(result)
    }

    const fail = (err: Error, skipDisposeEffect = false) => {
      if (phase !== 'running') return
      phase = 'settled'
      cleanup(skipDisposeEffect)
      reject(err)
    }

    const onAbortSignal = () => {
      fail(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'))
    }

    const onCancelSignal = () => {
      if (cancelError) return
      cancelError = toCancelAbortError(options.cancelSignal?.reason)
      if (phase === 'settled') return
      if (phase === 'flushing') {
        phase = 'settled'
        cleanup()
        reject(cancelError)
        return
      }
      const cancelFn = (agent as { cancel?: Agent['cancel'] }).cancel
      if (typeof cancelFn === 'function') {
        try {
          cancelFn.call(
            agent,
            { kind: 'user' },
            cancelError.kind === 'user' ? undefined : { keepInbox: true },
          )
        } catch {
          // Fall through to timeout/immediate rejection if agent.cancel throws.
        }
        const fallbackMs = Math.max(
          50,
          options.cancelFallbackTimeoutMs ?? DEFAULT_CANCEL_SETTLE_TIMEOUT_MS,
        )
        cancelTimer = setTimeout(() => {
          if (phase === 'running' && cancelError) {
            fail(cancelError)
          }
        }, fallbackMs)
        cancelTimer.unref?.()
      } else {
        fail(cancelError)
      }
    }

    const markProcessed = (event: SessionEvent): boolean => {
      if (processedRefs.has(event as unknown as object)) return false
      const seq = eventSeqOf(event)
      if (seq !== undefined) {
        if (seq <= maxProcessedSeq) return false
        maxProcessedSeq = seq
      }
      processedRefs.add(event as unknown as object)
      return true
    }

    const processEvent = (event: SessionEvent, fromSnapshot: boolean): void => {
      if (phase !== 'running') return
      if (!markProcessed(event)) return
      const seq = eventSeqOf(event)

      if (targetTurn === undefined) {
        if (event.type === 'turn/start') {
          if (
            options.targetTurn !== undefined &&
            event.data.turn !== options.targetTurn
          ) {
            return
          }
          if (!claimSessionTurn(sessionId, event.data.turn)) return
          targetTurn = event.data.turn
          targetTurnConfirmed = options.targetTurn !== undefined
          if (seq !== undefined) options.onEventSeq?.(seq)
          if (!fromSnapshot) options.onActivity?.(Date.now())
          if (targetTurnConfirmed) notifyTurnBound(targetTurn)
        }
        return
      }

      if (event.type === 'user/message') {
        if (!targetTurnConfirmed) {
          const eventMsgId = (event.data as { id?: string }).id
          const matchesUserId = Boolean(
            options.expectedUserMessageId && eventMsgId === options.expectedUserMessageId,
          )
          const matchesFeishuId = Boolean(
            options.expectedFeishuMessageId &&
              extractUserMessageText(event).includes(options.expectedFeishuMessageId),
          )
          const hasExplicitFilter = Boolean(
            options.expectedUserMessageId || options.expectedFeishuMessageId,
          )
          if (!hasExplicitFilter || matchesUserId || matchesFeishuId) {
            targetTurnConfirmed = true
            if (seq !== undefined) options.onEventSeq?.(seq)
            notifyTurnBound(targetTurn)
            return
          }
          // Belongs to another turn; release and continue waiting.
          releaseSessionTurn(sessionId, targetTurn)
          targetTurn = undefined
          tracker = createTracker()
          silenceTracker = new TurnSilenceTracker()
          options.onUnsentSubstantiveChange?.(undefined)
          return
        }
        if (seq !== undefined) options.onEventSeq?.(seq)
        if (silenceTracker.invalidate()) {
          options.onSilenceInvalidated?.('mid_turn_steer')
        }
        if (!fromSnapshot) {
          options.onActivity?.(Date.now())
        }
        return
      }

      if (
        (event.type === 'assistant/message' || event.type === 'tool/call') &&
        event.data.turn === targetTurn
      ) {
        targetTurnConfirmed = true
        notifyTurnBound(targetTurn)
        if (seq !== undefined) options.onEventSeq?.(seq)
        if (event.type === 'tool/call') {
          // Only infer silence from shell CLI events during snapshot replay (covering the reload gap).
          // Live post-reattach calls go directly through the active `/agent/silence` HTTP control plane.
          const observed = silenceTracker.observeToolCall(event, { detectSilenceCli: fromSnapshot })
          if (observed.matchedSilenceCli) {
            options.onSilencedByTool?.(observed.reason)
          }
        }
        if (cancelError || options.cancelSignal?.aborted) return
        if (!fromSnapshot) {
          options.onActivity?.(Date.now())
          emitSessionEventForCot(event, options.onCotEvent)
        }
        replayingSnapshot = fromSnapshot
        try {
          tracker.onEvent(event)
        } finally {
          replayingSnapshot = false
        }
        return
      }

      if (
        (event.type === 'step/start' || event.type === 'step/end' || event.type === 'tool/result') &&
        (event.data as { turn?: number }).turn === targetTurn
      ) {
        targetTurnConfirmed = true
        notifyTurnBound(targetTurn)
        if (seq !== undefined) options.onEventSeq?.(seq)
        if (event.type === 'tool/result') {
          const observed = silenceTracker.observeToolResult(event)
          if (observed.silenceConfirmed && observed.reason) {
            options.onSilencedByTool?.(observed.reason)
          } else if (observed.silenceRejected) {
            options.onSilenceInvalidated?.('silence_rejected')
          } else if (observed.scheduleWokeUp) {
            options.onSilenceInvalidated?.('schedule_wakeup')
          }
          replayingSnapshot = fromSnapshot
          try {
            tracker.onEvent(event)
          } finally {
            replayingSnapshot = false
          }
        }
        if (!fromSnapshot) {
          options.onActivity?.(Date.now())
          if (event.type === 'tool/result' && !cancelError && !options.cancelSignal?.aborted) {
            emitSessionEventForCot(event, options.onCotEvent)
          }
        }
        return
      }

      if (event.type === 'turn/end' && event.data.turn === targetTurn) {
        if (seq !== undefined) options.onEventSeq?.(seq)
        if (cancelError || options.cancelSignal?.aborted) {
          fail(cancelError ?? toCancelAbortError(options.cancelSignal?.reason))
          return
        }
        const reason = event.data.reason
        if (reason.kind === 'error') {
          fail(new Error(reason.error.message || 'Agent turn failed'))
          return
        }
        const abortedErr = createTurnAbortedError(reason)
        if (abortedErr) {
          fail(abortedErr)
          return
        }
        const completedTurn = targetTurn
        phase = 'flushing'
        cleanup()
        void tracker.flush().then(() => {
          const finalReply = tracker.result()
          const executorError = detectRuntimeExecutorErrorBanner(finalReply)
          if (executorError) {
            if (phase === 'settled') return
            phase = 'settled'
            reject(new Error(executorError))
            return
          }
          succeed({
            outcome: 'completed',
            replyText: finalReply,
            turn: completedTurn,
            silencedByTool: silenceTracker.silencedByTool,
            ...(silenceTracker.silenceReason ? { silenceReason: silenceTracker.silenceReason } : {}),
          })
        })
      }
    }

    const hasPendingInbox = (): boolean => {
      const inbox = (agent as { readonly inbox?: { readonly hasPending?: boolean } }).inbox
      return Boolean(inbox?.hasPending)
    }

    const isAgentAliveBusy = (): boolean => {
      const status = (agent as { readonly status?: string }).status
      return status === 'running' || hasPendingInbox()
    }

    options.signal?.addEventListener('abort', onAbortSignal, { once: true })
    options.cancelSignal?.addEventListener('abort', onCancelSignal, { once: true })

    try {
      // 1. Register live listener BEFORE snapshotting so zero events are missed in between.
      offEvent = ctx.on(
        'session/event',
        (session: Session, event: SessionEvent) => {
          if (phase !== 'running' || session.id !== agent.session.id) return
          if (buffering) {
            bufferedLiveEvents.push(event)
            return
          }
          processEvent(event, false)
        },
        { global: true },
      )

      offStream = subscribeAssistantStreamForCot(
        ctx,
        sessionId,
        () => (targetTurnConfirmed ? targetTurn : undefined),
        () => phase === 'running' && !buffering && !cancelError && !options.cancelSignal?.aborted,
        options.onCotEvent,
      )

      if (typeof ctx.effect === 'function') {
        offDispose = ctx.effect(
          () => () => {
            if (phase !== 'running') return
            fail(new TurnAbortedError('disposed', '本轮执行因服务重载或停机已中断'), true)
          },
          'workmate.turn-reattach',
        )
      }

      // 2. Inspect existing snapshot events for our turn.
      const snapshot =
        typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
      const located = locateTurnInSnapshot(snapshot, {
        ...(options.targetTurn !== undefined ? { targetTurn: options.targetTurn } : {}),
        ...(options.expectedUserMessageId
          ? { expectedUserMessageId: options.expectedUserMessageId }
          : {}),
        ...(options.expectedFeishuMessageId
          ? { expectedFeishuMessageId: options.expectedFeishuMessageId }
          : {}),
      })

      if (located) {
        if (!claimSessionTurn(sessionId, located.turn)) {
          // Another listener already owns this turn.
          succeed({ outcome: 'not_found', replyText: '' })
          return
        }
        targetTurn = located.turn
        targetTurnConfirmed = true
        notifyTurnBound(located.turn)
        for (let i = located.startIndex; i < snapshot.length && phase === 'running'; i += 1) {
          const ev = snapshot[i]!
          if (ev.type === 'turn/start' && i === located.startIndex) {
            markProcessed(ev)
            const seq = eventSeqOf(ev)
            if (seq !== undefined) options.onEventSeq?.(seq)
            continue
          }
          processEvent(ev, true)
        }
      }

      // 3. Switch from buffering to live streaming and drain any events that arrived during scan.
      buffering = false
      while (bufferedLiveEvents.length > 0 && phase === 'running') {
        processEvent(bufferedLiveEvents.shift()!, false)
      }

      if (phase !== 'running') return

      // 4. Safeguards so reattach never hangs indefinitely if the turn never started or the agent already went idle.
      if (targetTurn === undefined) {
        if (!isAgentAliveBusy()) {
          succeed({ outcome: 'not_found', replyText: '' })
          return
        }
        const waitMs = Math.max(50, options.unboundTimeoutMs ?? DEFAULT_REATTACH_UNBOUND_TIMEOUT_MS)
        guardTimer = setTimeout(() => {
          guardTimer = undefined
          if (phase !== 'running' || targetTurn !== undefined) return
          // Final snapshot check before declaring not_found.
          const latestSnap =
            typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
          const retryLoc = locateTurnInSnapshot(latestSnap, {
            ...(options.targetTurn !== undefined ? { targetTurn: options.targetTurn } : {}),
            ...(options.expectedUserMessageId
              ? { expectedUserMessageId: options.expectedUserMessageId }
              : {}),
            ...(options.expectedFeishuMessageId
              ? { expectedFeishuMessageId: options.expectedFeishuMessageId }
              : {}),
          })
          if (retryLoc) {
            if (claimSessionTurn(sessionId, retryLoc.turn)) {
              targetTurn = retryLoc.turn
              targetTurnConfirmed = true
              notifyTurnBound(retryLoc.turn)
              for (let i = retryLoc.startIndex; i < latestSnap.length && phase === 'running'; i += 1) {
                processEvent(latestSnap[i]!, true)
              }
            }
            if (phase !== 'running') return
          }
          if (targetTurn === undefined) {
            succeed({ outcome: 'not_found', replyText: '' })
          }
        }, waitMs)
        guardTimer.unref?.()
      } else if (!isAgentAliveBusy()) {
        // Turn started in snapshot without `turn/end`, yet agent reports idle — wait briefly for late flush.
        const graceMs = Math.max(50, options.idleGraceMs ?? DEFAULT_REATTACH_IDLE_GRACE_MS)
        guardTimer = setTimeout(() => {
          guardTimer = undefined
          if (phase !== 'running') return
          const latestSnap =
            typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
          for (const ev of latestSnap) {
            if (phase !== 'running') break
            if ((ev.data as { turn?: number } | undefined)?.turn === targetTurn) {
              processEvent(ev, true)
            }
          }
          if (phase === 'running' && !isAgentAliveBusy()) {
            succeed({ outcome: 'not_found', replyText: '' })
          }
        }, graceMs)
        guardTimer.unref?.()
      }
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)))
    }
  })
}
