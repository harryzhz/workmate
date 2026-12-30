import type { Context } from '@deepseek-ai/cordis'
import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { MAX_PROGRAM_ANSWER } from '@workmate/apps'
import type { TurnCotInputEvent } from './cot-stream-controller.js'

type Start = Extract<AssistantStreamFrame, { type: 'start' }>
type Chunk = Extract<AssistantStreamFrame, { type: 'chunk' }>
const MAX_ATTEMPTS_PER_STEP = 64

export interface AssistantTextDelta {
  readonly sessionId: string
  readonly turn: number
  readonly step: number
  readonly attemptId: string
  readonly frameIndex: number
  readonly blockIndex: number
  /** Ordered text so far. A block-end may correct, rather than extend, the current block. */
  readonly text: string
  /** Invalidated synchronously when this attempt no longer owns a preview. */
  readonly signal: AbortSignal
}

export interface AssistantStreamOptions {
  readonly onPreviewInput?: (turn: number, userMessageId: string) => void
  readonly onPreviewInvalidated?: () => void
  readonly onAssistantTextDelta?: (update: AssistantTextDelta) => void
  readonly onCotEvent?: (event: TurnCotInputEvent) => void
}

// Only keep text. The host's general block assembler also retains tool arguments and reasoning.
class OrderedText {
  readonly controller = new AbortController()
  private nextFrame = 0
  private block = -1
  private kind = ''
  private closed = false
  private finished = false
  private prefix = ''
  private current = ''
  private bytes = 0

  constructor(
    private readonly sessionId: string,
    private readonly start: Start,
    private readonly emit: (update: AssistantTextDelta) => void,
  ) {}

  push(frame: Chunk) {
    if (this.finished || frame.index !== this.nextFrame++) return false
    const chunk = frame.chunk
    if (chunk.type === 'usage') return true
    if (chunk.type === 'finish') {
      this.finished = true
      return chunk.reason.kind === 'stop'
    }
    if (chunk.type === 'tool-call-delta') return false
    const kind = chunk.type === 'block-start' ? chunk.blockType : chunk.type === 'block-end'
      ? chunk.block.type : chunk.type === 'text-delta' ? 'text' : 'reasoning'
    if (kind !== 'text' && kind !== 'reasoning') return false
    if (chunk.index === this.block + 1) {
      if (this.kind === 'text' && this.current) {
        this.prefix += this.current + '\n'
        this.bytes++
      }
      this.current = ''
      this.kind = kind
      this.block = chunk.index
      this.closed = false
    } else if (chunk.index !== this.block || this.closed || kind !== this.kind || chunk.type === 'block-start') {
      return false
    }
    if (chunk.type === 'block-end') this.closed = true
    if (chunk.type === 'text-delta') return this.update(frame.index, chunk.text, false)
    if (chunk.type === 'block-end' && chunk.block.type === 'text') return this.update(frame.index, chunk.block.text, true)
    return true
  }

  private update(frameIndex: number, text: string, replace: boolean) {
    if (typeof text !== 'string' || text.length > MAX_PROGRAM_ANSWER) return false
    if (replace ? text === this.current : !text) return true
    if (replace) this.bytes -= Buffer.byteLength(this.current)
    this.bytes += Buffer.byteLength(text)
    if (this.bytes > MAX_PROGRAM_ANSWER) return false
    this.current = replace ? text : this.current + text
    const { turn, step, attemptId } = this.start
    this.emit({
      sessionId: this.sessionId, turn, step, attemptId, frameIndex, blockIndex: this.block,
      text: this.prefix + this.current, signal: this.controller.signal,
    })
    return true
  }
}

function reasoning(start: Start, chunk: StreamChunk, emit: NonNullable<AssistantStreamOptions['onCotEvent']>) {
  if (chunk.type === 'reasoning-delta' && chunk.text) {
    emit({
      type: 'reasoning-delta', blockKey: `${start.attemptId}:${chunk.index}`,
      stepKey: `turn:${start.turn}:step:${start.step}`, text: chunk.text,
    })
  } else if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') {
    emit({ type: 'reasoning-block-end', blockKey: `${start.attemptId}:${chunk.index}` })
  }
}

// One listener for the bound turn. A broken text stream must not stop CoT or final delivery.
export function subscribeAssistantStream(
  ctx: Context, sessionId: string, targetTurn: () => number | undefined,
  { onAssistantTextDelta, onCotEvent, onPreviewInvalidated }: AssistantStreamOptions,
) {
  if (!onAssistantTextDelta && !onCotEvent && !onPreviewInvalidated) return
  let active: Start | undefined
  let text: OrderedText | undefined
  let step: number | undefined
  let closed = false
  let revision = 0
  const attempts = onAssistantTextDelta && new Set<string>()
  const stopText = () => {
    const previous = text
    text = undefined
    previous?.controller.abort()
  }
  const reset = () => {
    active = undefined
    stopText()
  }
  const off = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (!frame || String(agent?.session?.id) !== sessionId) return
    const turn = targetTurn()
    if (turn === undefined) return
    if (frame.type === 'start') {
      if (frame.turn !== turn || closed || !Number.isSafeInteger(frame.step) || frame.step < 1) return
      if (!frame.attemptId || (step !== undefined && frame.step !== step)) return
      if (frame.revision <= revision || attempts?.has(frame.attemptId)) return
      if (active || attempts?.size || frame.step !== 1) onPreviewInvalidated?.()
      reset()
      revision = frame.revision ?? revision
      active = frame
      if (attempts && attempts.size < MAX_ATTEMPTS_PER_STEP && onAssistantTextDelta) {
        attempts.add(frame.attemptId)
        text = new OrderedText(sessionId, frame, onAssistantTextDelta)
      }
      return
    }
    if (!active || active.attemptId !== frame.attemptId) return
    if (frame.type === 'end') {
      if (frame.outcome?.kind !== 'committed' || frame.outcome.eventType !== 'assistant/message') onPreviewInvalidated?.()
      return reset()
    }
    if (onCotEvent) reasoning(active, frame.chunk, onCotEvent)
    if (text && !text.push(frame)) {
      stopText()
      onPreviewInvalidated?.()
    }
  }, { global: true })

  return {
    reset,
    session(event: SessionEvent) {
      const type: string = event.type
      const index = (event.data as { step?: number }).step
      if (step !== undefined && index !== undefined && index < step) return
      if (onPreviewInvalidated && ((event.type === 'step/start' && event.data.step > 1) || type === 'assistant/attempt' ||
          type === 'tool/call' || type === 'tool/result' || type === 'llm/retry' || type === 'llm/retry-started' ||
          (event.type === 'assistant/message' && (event.data.interrupted ||
            !Array.isArray(event.data.message?.content) ||
            event.data.message.content.some(block => block.type === 'tool-call'))))) onPreviewInvalidated()
      if (event.type === 'step/start') {
        if (step === event.data.step) return
        step = event.data.step
        closed = false
        attempts?.clear()
      } else if (event.type === 'step/end') {
        closed = true
      } else if (type !== 'assistant/message' && type !== 'assistant/attempt' && type !== 'tool/call' &&
        type !== 'tool/result' && type !== 'user/message' && type !== 'llm/retry' && type !== 'llm/retry-started') return
      reset()
    },
    dispose() { reset(); off() },
  }
}
