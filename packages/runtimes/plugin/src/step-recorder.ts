import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import {
  AssistantStreamAccumulator,
  BlockAssembler,
  createAssistantMessage,
  createToolResultMessage,
  type LlmAttemptId,
  type StreamChunk,
  type TokenUsage,
  type ToolCallId,
  type UserMessage,
} from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { MarkdownFileLinkNormalizer } from './markdown-file-links.js'
import type { ExternalTurnEvent } from './types.js'

export interface StreamEmitter {
  emitStream(event: AssistantStreamFrame): void
}

const DEFAULT_POST_USAGE_SETTLE_MS = 350
const DEFAULT_POST_USAGE_IDLE_SETTLE_MS = 1_000

interface ActiveAttempt {
  readonly attemptId: LlmAttemptId
  readonly accumulator: AssistantStreamAccumulator
  readonly assembler: BlockAssembler
  chunkIndex: number
  nextBlockIndex: number
  hasTextContent: boolean
  usageSettled: boolean
  messagePhase?: string
  openBlock?: {
    readonly index: number
    readonly kind: 'text' | 'reasoning'
    buffer: string
    readonly normalizer: MarkdownFileLinkNormalizer
  }
}

interface PendingTool {
  readonly callId: ToolCallId
  readonly name: string
  readonly arguments: string
}

export interface StepRecorderOptions {
  readonly agentId: string
  readonly session: Session
  readonly emitter: StreamEmitter
  readonly turn: number
  readonly provider: string
  readonly model: string
  readonly nextAttemptId: () => LlmAttemptId
  readonly nextFrameRevision: () => number
  /**
   * Delay (ms) after a `context-usage` (`usage_update`) signal before committing a
   * standalone text attempt when background tools (e.g. `schedule`, async commands)
   * remain open. Must exceed same-step `usage_update -> tool_call` IPC jitter (~3–20ms).
   */
  readonly postUsageSettleMs?: number
  /**
   * Delay (ms) after `context-usage` before committing a standalone text attempt when
   * no tools are currently open. Exceeds normal `usage_update -> turn_end` latency (~80ms)
   * while still flushing before an async wakeup starts a follow-up step.
   */
  readonly postUsageIdleSettleMs?: number
}

/**
 * DSH `TokenUsage` counts are strictly disjoint (`inputTokens` = uncached input only;
 * billed prompt = `inputTokens + cacheReadTokens + cacheWriteTokens`). Providers whose
 * wire payloads fold cache tokens into `inputTokens` (such that `inputTokens + outputTokens
 * === totalTokens` while cache counts are non-zero) are normalized by subtracting cached
 * prompt tokens out of `inputTokens` so totals are never double-counted.
 */
function normalizeDisjointTokenUsage(usage: TokenUsage): TokenUsage {
  const input = Math.max(0, usage.inputTokens)
  const output = Math.max(0, usage.outputTokens)
  const cacheRead = Math.max(0, usage.cacheReadTokens ?? 0)
  const cacheWrite = Math.max(0, usage.cacheWriteTokens ?? 0)
  const cached = cacheRead + cacheWrite
  const total = usage.totalTokens
  if (
    cached > 0 &&
    typeof total === 'number' &&
    Number.isFinite(total) &&
    input >= cached &&
    input + output === total &&
    input + cached + output > total
  ) {
    return {
      ...usage,
      inputTokens: input - cached,
    }
  }
  return usage
}

function hasPositiveTokenUsage(usage: TokenUsage): boolean {
  return (
    usage.inputTokens > 0 ||
    usage.outputTokens > 0 ||
    (usage.cacheReadTokens ?? 0) > 0 ||
    (usage.cacheWriteTokens ?? 0) > 0 ||
    (usage.reasoningTokens ?? 0) > 0 ||
    (usage.totalTokens ?? 0) > 0
  )
}

function disjointTokenTotal(usage: TokenUsage): number {
  return (
    Math.max(0, usage.inputTokens) +
    Math.max(0, usage.outputTokens) +
    Math.max(0, usage.cacheReadTokens ?? 0) +
    Math.max(0, usage.cacheWriteTokens ?? 0)
  )
}

/**
 * Sums two already-normalized disjoint `TokenUsage` snapshots so multiple model
 * steps reporting usage between `assistant/message` commits never overwrite and
 * drop earlier steps' token accounting.
 */
function mergeTokenUsage(prev: TokenUsage, next: TokenUsage): TokenUsage {
  const inputTokens = prev.inputTokens + next.inputTokens
  const outputTokens = prev.outputTokens + next.outputTokens
  const hasCacheRead = prev.cacheReadTokens !== undefined || next.cacheReadTokens !== undefined
  const hasCacheWrite = prev.cacheWriteTokens !== undefined || next.cacheWriteTokens !== undefined
  const hasReasoning = prev.reasoningTokens !== undefined || next.reasoningTokens !== undefined
  const hasTotal = prev.totalTokens !== undefined || next.totalTokens !== undefined
  return {
    inputTokens,
    outputTokens,
    ...(hasCacheRead
      ? { cacheReadTokens: (prev.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0) }
      : {}),
    ...(hasCacheWrite
      ? { cacheWriteTokens: (prev.cacheWriteTokens ?? 0) + (next.cacheWriteTokens ?? 0) }
      : {}),
    ...(hasReasoning
      ? { reasoningTokens: (prev.reasoningTokens ?? 0) + (next.reasoningTokens ?? 0) }
      : {}),
    ...(hasTotal
      ? {
          totalTokens:
            (prev.totalTokens ?? disjointTokenTotal(prev)) +
            (next.totalTokens ?? disjointTokenTotal(next)),
        }
      : {}),
  }
}

/**
 * Translates an external agent's event stream into a strictly valid DSH v4
 * step/assistant/tool event sequence so persisted logs always pass cold-resume
 * relationship validation.
 */
export class ExternalStepRecorder {
  private step = 0
  private stepOpen = false
  private attempt?: ActiveAttempt
  private pendingMessagePhase?: string
  private postUsageTimer?: ReturnType<typeof setTimeout>
  private latestUsage?: TokenUsage
  private pendingUsage?: TokenUsage
  private readonly openTools = new Map<string, PendingTool>()
  private readonly deferredSteeredMessages: UserMessage[] = []
  private readonly postUsageSettleMs: number
  private readonly postUsageIdleSettleMs: number

  constructor(private readonly opts: StepRecorderOptions) {
    this.postUsageSettleMs = Math.max(0, opts.postUsageSettleMs ?? DEFAULT_POST_USAGE_SETTLE_MS)
    this.postUsageIdleSettleMs = Math.max(
      0,
      opts.postUsageIdleSettleMs ?? DEFAULT_POST_USAGE_IDLE_SETTLE_MS,
    )
  }

  get currentStep(): number {
    return this.step
  }

  get usage(): TokenUsage | undefined {
    return this.latestUsage
  }

  startInitialStep(): number {
    if (this.stepOpen) return this.step
    this.step += 1
    this.stepOpen = true
    this.opts.session.append('step/start', { turn: this.opts.turn, step: this.step })
    return this.step
  }

  handleEvent(event: ExternalTurnEvent): void {
    if (event.type === 'usage') {
      const normalized = normalizeDisjointTokenUsage(event.usage)
      this.latestUsage = this.latestUsage ? mergeTokenUsage(this.latestUsage, normalized) : normalized
      this.pendingUsage = this.pendingUsage
        ? mergeTokenUsage(this.pendingUsage, normalized)
        : normalized
      return
    }
    if (event.type === 'context-usage') {
      if (this.isStandaloneTextAttempt(this.attempt)) {
        this.attempt.usageSettled = true
        this.schedulePostUsageSettle()
      }
      return
    }
    if (event.type === 'title') {
      return
    }
    if (event.type === 'tool-output-delta') {
      return
    }
    if (event.type === 'message-start') {
      this.clearPostUsageTimer()
      this.pendingMessagePhase = event.phase
      if (this.attempt) {
        if (this.attempt.openBlock?.kind === 'text') {
          this.closeOpenTextualBlock(this.attempt)
        }
        this.attempt.messagePhase = event.phase
        this.attempt.usageSettled = false
      }
      return
    }

    this.ensureOpenStep()

    if (event.type === 'reasoning-delta') {
      this.clearPostUsageTimer()
      if (this.isStandaloneTextAttempt(this.attempt)) {
        // Reasoning never follows visible text inside a single model response; flush the
        // completed standalone reply into its own non-tool `assistant/message` first.
        this.commitStandaloneTextAttempt()
        this.ensureOpenStep()
      }
      this.appendTextualDelta('reasoning', event.text)
      return
    }
    if (event.type === 'text-delta') {
      this.clearPostUsageTimer()
      this.appendTextualDelta('text', event.text)
      return
    }
    if (event.type === 'tool-start') {
      this.handleToolStart(event.callId, event.name, event.arguments)
      return
    }
    if (event.type === 'tool-complete') {
      this.handleToolComplete(event.callId, event.name, event.output, event.isError, event.meta)
    }
  }

  /**
   * Records mid-turn steered user messages into the session log while strictly preserving
   * DSH v4 step and tool-pairing invariants (never interleaving `user/message` between an
   * assistant `tool-call` and its `tool/result`).
   */
  recordSteeredUserMessages(messages: readonly UserMessage[]): void {
    if (messages.length === 0) return
    if (this.openTools.size > 0) {
      this.deferredSteeredMessages.push(...messages)
      return
    }
    this.appendSteeredNow(messages)
  }

  /**
   * Finalize any pending assistant content, close any dangling tool lifecycles
   * (synthesizing error results if interrupted), and close the open step.
   */
  finish(interrupted: boolean, fallbackErrorMessage?: string): void {
    this.clearPostUsageTimer()
    if (this.stepOpen) {
      if (this.attempt) {
        this.commitAttempt(interrupted ? 'abort' : 'stop', interrupted)
      }

      const hadOpenTools = this.openTools.size > 0
      if (hadOpenTools) {
        const reason = fallbackErrorMessage ?? (interrupted ? 'Tool interrupted' : 'Tool did not return a result')
        for (const tool of [...this.openTools.values()]) {
          this.appendToolResult(tool.callId, reason, true)
        }
        this.openTools.clear()
      }

      if (!hadOpenTools && this.pendingUsage && hasPositiveTokenUsage(this.pendingUsage)) {
        this.appendTrailingUsageMessage()
      }

      this.opts.session.append('step/end', { turn: this.opts.turn, step: this.step })
      this.stepOpen = false
    }

    if (this.pendingUsage && hasPositiveTokenUsage(this.pendingUsage)) {
      this.startInitialStep()
      this.appendTrailingUsageMessage()
      this.opts.session.append('step/end', { turn: this.opts.turn, step: this.step })
      this.stepOpen = false
    }

    if (this.deferredSteeredMessages.length > 0) {
      const deferred = this.deferredSteeredMessages.splice(0, this.deferredSteeredMessages.length)
      this.startInitialStep()
      for (const msg of deferred) {
        this.opts.session.append('user/message', msg, { surfaceOp: 'append' })
      }
      this.opts.session.append('step/end', { turn: this.opts.turn, step: this.step })
      this.stepOpen = false
    }
  }

  /**
   * Persists trailing turn/step usage when no open textual/tool attempt remains to carry it
   * (e.g. tool-only turns or usage arriving after the final tool-start commit). Per DSH v4
   * surface derivation rules, an empty-content `assistant/message` hosts token accounting
   * without injecting a visible bubble or transcript turn.
   */
  private appendTrailingUsageMessage(): void {
    const usage = this.pendingUsage
    this.pendingUsage = undefined
    if (!usage || !hasPositiveTokenUsage(usage)) return
    const now = Date.now()
    const accumulator = new AssistantStreamAccumulator()
    accumulator.push({ time: now, chunk: { type: 'usage', usage } })
    accumulator.push({ time: now, chunk: { type: 'finish', reason: { kind: 'stop' } } })
    const message = createAssistantMessage({
      content: [],
      source: {
        provider: this.opts.provider,
        model: this.opts.model,
      },
    })
    this.opts.session.append(
      'assistant/message',
      {
        turn: this.opts.turn,
        step: this.step,
        message,
        usage,
        stream: [...accumulator.snapshot()],
      },
      { surfaceOp: 'append' },
    )
  }

  private clearPostUsageTimer(): void {
    if (!this.postUsageTimer) return
    clearTimeout(this.postUsageTimer)
    this.postUsageTimer = undefined
  }

  private isStandaloneTextAttempt(attempt: ActiveAttempt | undefined): attempt is ActiveAttempt {
    return Boolean(attempt && attempt.hasTextContent && attempt.messagePhase !== 'commentary')
  }

  private commitStandaloneTextAttempt(): void {
    this.clearPostUsageTimer()
    if (!this.attempt) return
    this.commitAttempt('stop', false)
    if (this.stepOpen && this.openTools.size === 0) {
      this.opts.session.append('step/end', { turn: this.opts.turn, step: this.step })
      this.stepOpen = false
      if (this.deferredSteeredMessages.length > 0) {
        const deferred = this.deferredSteeredMessages.splice(0, this.deferredSteeredMessages.length)
        this.appendSteeredNow(deferred)
      }
    }
  }

  private schedulePostUsageSettle(): void {
    this.clearPostUsageTimer()
    if (!this.isStandaloneTextAttempt(this.attempt) || !this.attempt.usageSettled) return
    const delayMs =
      this.openTools.size > 0 ? this.postUsageSettleMs : this.postUsageIdleSettleMs
    if (delayMs <= 0) return
    const targetAttempt = this.attempt
    this.postUsageTimer = setTimeout(() => {
      this.postUsageTimer = undefined
      if (
        this.attempt !== targetAttempt ||
        !this.isStandaloneTextAttempt(this.attempt) ||
        !this.attempt.usageSettled
      ) {
        return
      }
      this.commitStandaloneTextAttempt()
    }, delayMs)
    this.postUsageTimer.unref?.()
  }

  private appendSteeredNow(messages: readonly UserMessage[]): void {
    this.clearPostUsageTimer()
    if (this.attempt) {
      this.commitAttempt('stop', false)
      if (this.stepOpen) {
        this.opts.session.append('step/end', { turn: this.opts.turn, step: this.step })
        this.stepOpen = false
      }
    }
    if (!this.stepOpen) {
      this.startInitialStep()
    }
    for (const msg of messages) {
      this.opts.session.append('user/message', msg, { surfaceOp: 'append' })
    }
  }

  private ensureOpenStep(): void {
    if (!this.stepOpen) {
      this.startInitialStep()
    }
  }

  private ensureAttempt(): ActiveAttempt {
    if (this.attempt) return this.attempt
    const attemptId = this.opts.nextAttemptId()
    const attempt: ActiveAttempt = {
      attemptId,
      accumulator: new AssistantStreamAccumulator(),
      assembler: new BlockAssembler(),
      chunkIndex: 0,
      nextBlockIndex: 0,
      hasTextContent: false,
      usageSettled: false,
      ...(this.pendingMessagePhase ? { messagePhase: this.pendingMessagePhase } : {}),
    }
    this.attempt = attempt
    this.opts.emitter.emitStream({
      type: 'start',
      attemptId,
      revision: this.opts.nextFrameRevision(),
      turn: this.opts.turn,
      step: this.step,
    })
    return attempt
  }

  private pushChunk(attempt: ActiveAttempt, chunk: StreamChunk): void {
    const timed = attempt.accumulator.push({ time: Date.now(), chunk })
    attempt.assembler.push(timed.chunk)
    this.opts.emitter.emitStream({
      type: 'chunk',
      attemptId: attempt.attemptId,
      revision: this.opts.nextFrameRevision(),
      index: attempt.chunkIndex++,
      time: timed.time,
      chunk: timed.chunk,
    })
  }

  private emitNormalizedTextChunk(
    attempt: ActiveAttempt,
    open: NonNullable<ActiveAttempt['openBlock']>,
    normalized: string,
  ): void {
    if (!normalized) return
    open.buffer += normalized
    if (open.kind === 'text') {
      this.pushChunk(attempt, { type: 'text-delta', index: open.index, text: normalized })
    } else {
      this.pushChunk(attempt, { type: 'reasoning-delta', index: open.index, text: normalized })
    }
  }

  private closeOpenTextualBlock(attempt: ActiveAttempt): void {
    const open = attempt.openBlock
    if (!open) return
    attempt.openBlock = undefined
    const tail = open.normalizer.flush()
    if (tail) {
      this.emitNormalizedTextChunk(attempt, open, tail)
    }
    if (open.kind === 'text') {
      this.pushChunk(attempt, {
        type: 'block-end',
        index: open.index,
        block: { type: 'text', text: open.buffer },
      })
    } else {
      this.pushChunk(attempt, {
        type: 'block-end',
        index: open.index,
        block: { type: 'reasoning', text: open.buffer },
      })
    }
  }

  private appendTextualDelta(kind: 'text' | 'reasoning', text: string): void {
    if (!text) return
    const attempt = this.ensureAttempt()
    if (kind === 'text') {
      attempt.usageSettled = false
      if (text.trim().length > 0) {
        attempt.hasTextContent = true
      }
    }
    if (attempt.openBlock && attempt.openBlock.kind !== kind) {
      this.closeOpenTextualBlock(attempt)
    }
    if (!attempt.openBlock) {
      const index = attempt.nextBlockIndex++
      attempt.openBlock = { index, kind, buffer: '', normalizer: new MarkdownFileLinkNormalizer() }
      this.pushChunk(attempt, { type: 'block-start', index, blockType: kind })
    }
    const normalized = attempt.openBlock.normalizer.push(text)
    this.emitNormalizedTextChunk(attempt, attempt.openBlock, normalized)
  }

  private handleToolStart(rawCallId: string, name: string, args: string): void {
    this.clearPostUsageTimer()
    if (this.openTools.has(rawCallId)) return
    const callId = brandString<ToolCallId>(rawCallId)
    const attempt = this.ensureAttempt()
    this.closeOpenTextualBlock(attempt)

    const index = attempt.nextBlockIndex++
    this.pushChunk(attempt, { type: 'block-start', index, blockType: 'tool-call' })
    this.pushChunk(attempt, {
      type: 'tool-call-delta',
      index,
      id: callId,
      name,
      argumentsDelta: args,
    })
    this.pushChunk(attempt, {
      type: 'block-end',
      index,
      block: { type: 'tool-call', id: callId, name, arguments: args },
    })

    // Commit assistant/message immediately so the tool call is advertised before tool/call.
    this.commitAttempt('tool-calls', false)
    this.opts.session.append('tool/call', {
      turn: this.opts.turn,
      step: this.step,
      callId,
      name,
      arguments: args,
    })
    this.openTools.set(rawCallId, { callId, name, arguments: args })
  }

  private handleToolComplete(
    rawCallId: string,
    name: string,
    output: string,
    isError: boolean,
    meta?: Record<string, unknown>,
  ): void {
    if (this.isStandaloneTextAttempt(this.attempt) && this.attempt.usageSettled) {
      // Commit a standalone reply that already finished before this background tool settled
      // so the step can close cleanly instead of gluing the reply to a subsequent tool call.
      this.clearPostUsageTimer()
      this.commitAttempt('stop', false)
    }

    let tool = this.openTools.get(rawCallId)
    if (!tool) {
      // Synthesize advertisement + tool/call if an external runtime emits completion without start.
      this.handleToolStart(rawCallId, name, '{}')
      tool = this.openTools.get(rawCallId)
    }
    if (!tool) return

    this.appendToolResult(tool.callId, output, isError, meta)
    this.openTools.delete(rawCallId)

    // Close the step once all in-flight tools for this step are settled so subsequent
    // assistant output starts cleanly on step + 1 (matching native AgentLoop layout).
    if (this.openTools.size === 0 && !this.attempt) {
      this.opts.session.append('step/end', { turn: this.opts.turn, step: this.step })
      this.stepOpen = false
      if (this.deferredSteeredMessages.length > 0) {
        const deferred = this.deferredSteeredMessages.splice(0, this.deferredSteeredMessages.length)
        this.appendSteeredNow(deferred)
      }
    }
  }

  private sanitizeJsonMeta(meta: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!meta || Object.keys(meta).length === 0) return undefined
    try {
      const cleaned = JSON.parse(JSON.stringify(meta)) as unknown
      if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned) && Object.keys(cleaned).length > 0) {
        return cleaned as Record<string, unknown>
      }
    } catch {
      return undefined
    }
    return undefined
  }

  private appendToolResult(
    callId: ToolCallId,
    output: string,
    isError: boolean,
    meta?: Record<string, unknown>,
  ): void {
    const safeMeta = this.sanitizeJsonMeta(meta)
    this.opts.session.append(
      'tool/result',
      {
        turn: this.opts.turn,
        step: this.step,
        message: createToolResultMessage({
          callId,
          content: [{ type: 'text', text: output }],
          isError,
        }),
        ...(isError ? { error: { name: 'ExternalToolError', code: 'EXECUTION_FAILED' } } : {}),
        ...(safeMeta ? { meta: safeMeta as never } : {}),
      },
      { surfaceOp: 'append' },
    )
  }

  private commitAttempt(finishReason: 'stop' | 'tool-calls' | 'abort', interrupted: boolean): void {
    this.clearPostUsageTimer()
    const attempt = this.attempt
    if (!attempt) return
    this.attempt = undefined
    this.pendingMessagePhase = undefined

    this.closeOpenTextualBlock(attempt)
    const blocks = attempt.assembler.blocks()
    if (blocks.length === 0) {
      this.pushChunk(attempt, {
        type: 'finish',
        reason: finishReason === 'tool-calls' ? { kind: 'tool-calls' } : { kind: 'stop' },
      })
      this.opts.emitter.emitStream({
        type: 'end',
        attemptId: attempt.attemptId,
        revision: this.opts.nextFrameRevision(),
        index: attempt.chunkIndex,
        outcome: { kind: 'abandoned' },
      })
      return
    }

    const usage = this.pendingUsage
    this.pendingUsage = undefined
    if (usage) {
      this.pushChunk(attempt, { type: 'usage', usage })
    }
    this.pushChunk(attempt, {
      type: 'finish',
      reason: finishReason === 'tool-calls' ? { kind: 'tool-calls' } : { kind: 'stop' },
    })

    const message = createAssistantMessage({
      content: blocks,
      source: {
        provider: this.opts.provider,
        model: this.opts.model,
      },
    })
    const committed = this.opts.session.append(
      'assistant/message',
      {
        turn: this.opts.turn,
        step: this.step,
        message,
        ...(usage ? { usage } : {}),
        ...(interrupted ? { interrupted: true } : {}),
        stream: [...attempt.accumulator.snapshot()],
      },
      { surfaceOp: 'append' },
    )
    this.opts.emitter.emitStream({
      type: 'end',
      attemptId: attempt.attemptId,
      revision: this.opts.nextFrameRevision(),
      index: attempt.chunkIndex,
      outcome: { kind: 'committed', eventType: 'assistant/message', seq: committed.seq },
    })
  }
}
