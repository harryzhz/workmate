import { asRecord, type JsonRecord, type JsonRpcDispatcher } from '@workmate/runtime-shared-stdio'
import {
  ACP_REQUEST_CANCELLED,
  JSON_RPC_INVALID_PARAMS,
  JSON_RPC_METHOD_NOT_FOUND,
  isMethodNotFound,
  isRequestCancelled,
} from './errors.js'
import { normalizeAcpElicitationRequest } from './elicitation.js'
import {
  addAcpTokenUsage,
  extractAcpPromptUsageFromResult,
  extractAcpSessionUpdateMeta,
  normalizeAcpPermissionRequest,
  normalizeAcpSessionUpdate,
  pickDefaultAllowOptionId,
} from './event-normalizer.js'
import type {
  AcpActiveToolCall,
  AcpPromptBlock,
  AcpSteerResult,
  AcpSteeringMode,
  AcpTokenUsage,
  AcpTurnHandlers,
  AcpTurnResult,
  AcpTurnRunOptions,
} from './types.js'

export interface ActiveTurnContext {
  readonly sessionId: string
  readonly startedAtMs: number
  readonly idleTimeoutMs?: number
  text: string
  usage?: AcpTokenUsage
  supersededUsage?: AcpTokenUsage
  lastContextUsage?: { readonly used: number; readonly size?: number }
  cancelPending: boolean
  updateCount: number
  lastUpdateKind?: string
  promptGeneration: number
  readonly activeTools: Map<string, AcpActiveToolCall>
  readonly handlers: AcpTurnHandlers
  readonly abortController: AbortController
  touchActivity?: () => void
  pauseIdleTimer?: () => void
  resumeIdleTimer?: () => void
  beginCancelGrace?: () => void
  clearActivePromptTimers?: () => void
  supersedePrompt?: (nextPromise: Promise<unknown>, nextGeneration: number) => void
}

/** Default idle timeout (ms) while one or more tool calls remain open without updates. */
export const DEFAULT_ACTIVE_TOOL_IDLE_TIMEOUT_MS = 2 * 60 * 60_000
/** Hard upper bound (ms) for idle timeout extension inferred from tool wait/timeout parameters. */
export const MAX_TOOL_DECLARED_WAIT_TIMEOUT_MS = 24 * 60 * 60_000

const MAX_DIAGNOSTIC_TOOL_NAMES = 8
const MAX_PENDING_INTERACTIONS = 64

const TOOL_WAIT_SECONDS_KEYS = [
  'DurationSeconds',
  'durationSeconds',
  'duration_seconds',
  'TimeoutSeconds',
  'timeoutSeconds',
  'timeout_seconds',
  'timeoutSec',
  'timeout_sec',
] as const

const TOOL_WAIT_MS_KEYS = [
  'TimeoutMs',
  'timeoutMs',
  'timeout_ms',
  'DurationMs',
  'durationMs',
  'duration_ms',
] as const

function parsePositiveFiniteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
  }
  return undefined
}

function parseRawInputRecord(rawInput: unknown): JsonRecord | undefined {
  const direct = asRecord(rawInput)
  if (direct) return direct
  if (typeof rawInput !== 'string') return undefined
  const trimmed = rawInput.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    return asRecord(JSON.parse(trimmed))
  } catch {
    return undefined
  }
}

function extractToolDeclaredWaitMs(rawInput: unknown): number | undefined {
  const record = parseRawInputRecord(rawInput)
  if (!record) return undefined
  let maxMs = 0
  for (const key of TOOL_WAIT_SECONDS_KEYS) {
    const sec = parsePositiveFiniteNumber(record[key])
    if (sec !== undefined) {
      maxMs = Math.max(maxMs, sec * 1_000)
    }
  }
  for (const key of TOOL_WAIT_MS_KEYS) {
    const ms = parsePositiveFiniteNumber(record[key])
    if (ms !== undefined) {
      maxMs = Math.max(maxMs, ms)
    }
  }
  return maxMs > 0 ? maxMs : undefined
}

function formatActiveToolNames(activeTools: ReadonlyMap<string, AcpActiveToolCall>): string {
  if (activeTools.size === 0) return ''
  const names: string[] = []
  for (const tool of activeTools.values()) {
    names.push(tool.emittedName ?? tool.rawName ?? tool.title ?? tool.kind ?? 'unknown')
    if (names.length >= MAX_DIAGNOSTIC_TOOL_NAMES) break
  }
  const extra = activeTools.size - names.length
  return extra > 0 ? `${names.join(',')}+${extra}` : names.join(',')
}

/**
 * Computes the effective idle timeout for an in-flight ACP turn.
 * - `baseIdleMs <= 0` disables idle timeout (`0`).
 * - With no open tool calls (`activeTools.size === 0`), returns `baseIdleMs`.
 * - With open tool calls, widens the idle window to at least `activeToolIdleMs`
 *   and extends further (capped at `MAX_TOOL_DECLARED_WAIT_TIMEOUT_MS`) when any
 *   open tool declares an explicit wait/timeout duration (e.g. `schedule.DurationSeconds`).
 */
export function computeEffectiveIdleTimeoutMs(
  baseIdleMs: number,
  activeToolIdleMs: number,
  activeTools: ReadonlyMap<string, AcpActiveToolCall>,
): number {
  if (!Number.isFinite(baseIdleMs) || baseIdleMs <= 0) {
    return 0
  }
  if (activeTools.size === 0) {
    return baseIdleMs
  }
  const normalizedActiveToolIdleMs =
    Number.isFinite(activeToolIdleMs) && activeToolIdleMs > 0 ? activeToolIdleMs : 0
  let maxDeclaredTimeoutMs = 0
  for (const tool of activeTools.values()) {
    const declaredWaitMs = extractToolDeclaredWaitMs(tool.rawInput)
    if (declaredWaitMs === undefined) continue
    const bounded = Math.min(MAX_TOOL_DECLARED_WAIT_TIMEOUT_MS, declaredWaitMs + baseIdleMs)
    if (bounded > maxDeclaredTimeoutMs) {
      maxDeclaredTimeoutMs = bounded
    }
  }
  return Math.max(baseIdleMs, normalizedActiveToolIdleMs, maxDeclaredTimeoutMs)
}

export interface AcpTurnRunnerHost {
  readonly label: string
  readonly promptIdleTimeoutMs: number
  readonly activeToolIdleTimeoutMs: number
  readonly cancelGraceTimeoutMs: number
  readonly enableFormElicitation: boolean
  readonly dispatcher: JsonRpcDispatcher
  readonly logger: (message: string) => void
  readonly isClosed: () => boolean
  readonly resolveTurnForSession: (sessionId?: string) => ActiveTurnContext | undefined
}

interface PendingInteractionEntry {
  readonly id: number | string
  readonly turn: ActiveTurnContext
  readonly controller: AbortController
  readonly resumeIdleOnce: () => void
  responded: boolean
}

function extractCancelRequestId(params: unknown): number | string | undefined {
  const record = asRecord(params)
  const rawId = record?.id ?? record?.requestId
  if (typeof rawId === 'number' && Number.isFinite(rawId)) return rawId
  if (typeof rawId === 'string' && rawId.length > 0) return rawId
  return undefined
}

/**
 * Encapsulates single-turn ACP `session/prompt` execution, activity-resetting
 * idle & cancel-grace timers, streaming `session/update` aggregation, and
 * interactive `session/request_permission` / `elicitation/create` mediation.
 */
export class AcpTurnRunner {
  private readonly pendingPermissionsById = new Map<string, PendingInteractionEntry>()
  private readonly pendingElicitationsById = new Map<string, PendingInteractionEntry>()

  constructor(private readonly host: AcpTurnRunnerHost) {}

  get pendingPermissionCount(): number {
    return this.pendingPermissionsById.size
  }

  get pendingElicitationCount(): number {
    return this.pendingElicitationsById.size
  }

  abortPendingPermissions(turn?: ActiveTurnContext): void {
    this.abortPendingMap(this.pendingPermissionsById, turn)
  }

  abortPendingElicitations(turn?: ActiveTurnContext): void {
    this.abortPendingMap(this.pendingElicitationsById, turn)
  }

  private abortPendingMap(
    map: Map<string, PendingInteractionEntry>,
    turn?: ActiveTurnContext,
  ): void {
    for (const [key, entry] of [...map.entries()]) {
      if (turn && entry.turn !== turn) continue
      map.delete(key)
      entry.responded = true
      entry.controller.abort()
      entry.resumeIdleOnce()
    }
  }

  async executeTurn(
    sessionId: string,
    prompt: readonly AcpPromptBlock[],
    handlers: AcpTurnHandlers,
    signal: AbortSignal | undefined,
    bindTurn: (turn: ActiveTurnContext) => () => void,
    options?: AcpTurnRunOptions,
  ): Promise<AcpTurnResult> {
    if (signal?.aborted) {
      return { text: '', stopReason: 'cancelled' }
    }

    const abortController = new AbortController()
    const customIdleTimeoutMs =
      options?.idleTimeoutMs !== undefined && Number.isFinite(options.idleTimeoutMs)
        ? Math.max(0, options.idleTimeoutMs)
        : undefined
    const turn: ActiveTurnContext = {
      sessionId,
      startedAtMs: Date.now(),
      ...(customIdleTimeoutMs !== undefined ? { idleTimeoutMs: customIdleTimeoutMs } : {}),
      text: '',
      cancelPending: false,
      updateCount: 0,
      promptGeneration: 1,
      activeTools: new Map(),
      handlers,
      abortController,
    }
    const unbind = bindTurn(turn)

    const onExternalAbort = () => {
      turn.cancelPending = true
      abortController.abort(signal?.reason)
      turn.beginCancelGrace?.()
      this.host.dispatcher.notify('session/cancel', { sessionId })
    }
    signal?.addEventListener('abort', onExternalAbort, { once: true })

    const buildContextFallbackUsage = (): AcpTokenUsage | undefined =>
      turn.lastContextUsage
        ? {
            inputTokens: turn.lastContextUsage.used,
            outputTokens: 0,
            contextUsed: turn.lastContextUsage.used,
            ...(turn.lastContextUsage.size !== undefined
              ? { contextSize: turn.lastContextUsage.size }
              : {}),
          }
        : undefined

    const recordedSupersededPrompts = new WeakSet<Promise<unknown>>()
    const pendingSupersededSettlements: Promise<void>[] = []
    const trackSupersededPrompt = (prevPrompt: Promise<unknown>) => {
      if (recordedSupersededPrompts.has(prevPrompt)) return
      recordedSupersededPrompts.add(prevPrompt)
      const settled = prevPrompt.then(
        (prevRes) => {
          const prevUsage = extractAcpPromptUsageFromResult(prevRes)
          if (prevUsage) {
            turn.supersededUsage = addAcpTokenUsage(turn.supersededUsage, prevUsage)
          }
        },
        () => {
          // Ignore superseded prompt rejection; the superseding prompt owns settlement.
        },
      )
      pendingSupersededSettlements.push(settled)
    }

    const flushSupersededSettlements = async (): Promise<void> => {
      if (pendingSupersededSettlements.length === 0) return
      let settleTimer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          Promise.allSettled(pendingSupersededSettlements),
          new Promise<void>((resolve) => {
            settleTimer = setTimeout(resolve, 25)
            settleTimer.unref?.()
          }),
        ])
      } finally {
        if (settleTimer) clearTimeout(settleTimer)
      }
    }

    try {
      let currentGeneration = 1
      let currentPrompt = this.sendPromptRequest(sessionId, prompt, turn, currentGeneration)
      let notifySuperseded: (() => void) | undefined

      turn.supersedePrompt = (nextPromise, nextGen) => {
        trackSupersededPrompt(currentPrompt)
        currentGeneration = nextGen
        currentPrompt = nextPromise
        const wake = notifySuperseded
        notifySuperseded = undefined
        wake?.()
      }

      let res: { stopReason?: string; usage?: unknown } | undefined
      while (true) {
        const awaitedGen = currentGeneration
        const awaitedPrompt = currentPrompt
        const superseded = new Promise<'superseded'>((resolve) => {
          notifySuperseded = () => resolve('superseded')
        })
        const outcome = await Promise.race([
          awaitedPrompt.then((value) => ({ kind: 'settled' as const, value })),
          superseded.then(() => ({ kind: 'superseded' as const })),
        ])
        notifySuperseded = undefined
        if (outcome.kind === 'superseded' || currentGeneration !== awaitedGen) {
          if (outcome.kind === 'settled') {
            trackSupersededPrompt(awaitedPrompt)
          }
          continue
        }
        res = outcome.value as { stopReason?: string; usage?: unknown } | undefined
        break
      }

      await flushSupersededSettlements()
      const finalPromptUsage = extractAcpPromptUsageFromResult(res)
      const promptUsage = addAcpTokenUsage(turn.supersededUsage, finalPromptUsage)
      const fallbackUsage = !promptUsage && !turn.usage ? buildContextFallbackUsage() : undefined
      const usageToEmit = promptUsage ?? fallbackUsage
      const usage = usageToEmit ?? turn.usage
      if (usageToEmit) {
        try {
          handlers.onEvent?.({ type: 'usage', usage: usageToEmit })
        } catch {
          // Isolate callback errors.
        }
      }
      return {
        text: turn.text,
        stopReason: res?.stopReason ?? 'end_turn',
        ...(usage ? { usage } : {}),
      }
    } catch (err) {
      await flushSupersededSettlements()
      const errUsage =
        turn.supersededUsage ?? (!turn.usage ? buildContextFallbackUsage() : undefined)
      if (errUsage) {
        try {
          handlers.onEvent?.({ type: 'usage', usage: errUsage })
        } catch {
          // Isolate callback errors.
        }
      }
      if (isRequestCancelled(err)) {
        const usage = errUsage ?? turn.usage
        return {
          text: turn.text,
          stopReason: 'cancelled',
          ...(usage ? { usage } : {}),
        }
      }
      throw err
    } finally {
      signal?.removeEventListener('abort', onExternalAbort)
      turn.supersedePrompt = undefined
      turn.clearActivePromptTimers = undefined
      this.abortPendingPermissions(turn)
      this.abortPendingElicitations(turn)
      abortController.abort()
      unbind()
    }
  }

  /**
   * Injects supplemental input into an actively running ACP turn according to the
   * server's negotiated steering protocol (`extension` = `_session/steering`,
   * `concurrent_prompt` = overlapping `session/prompt` takeover).
   */
  async steerTurn(
    sessionId: string,
    turn: ActiveTurnContext | undefined,
    mode: AcpSteeringMode,
    prompt: readonly AcpPromptBlock[],
    signal?: AbortSignal,
  ): Promise<AcpSteerResult> {
    if (mode === 'none') {
      return { status: 'unsupported' }
    }
    if (!turn || turn.cancelPending || this.host.isClosed() || signal?.aborted) {
      return { status: 'not-running' }
    }
    if (mode === 'extension') {
      return await this.steerWithExtension(sessionId, turn, prompt)
    }
    return this.steerWithConcurrentPrompt(sessionId, turn, prompt)
  }

  private async steerWithExtension(
    sessionId: string,
    turn: ActiveTurnContext,
    prompt: readonly AcpPromptBlock[],
  ): Promise<AcpSteerResult> {
    try {
      const raw = (await this.host.dispatcher.request('_session/steering', {
        sessionId,
        prompt,
        _meta: { steering: { idleBehavior: 'promptRequired' } },
      })) as { outcome?: unknown } | undefined
      const outcome = typeof raw?.outcome === 'string' ? raw.outcome : ''
      if (outcome === 'promptRequired') {
        return { status: 'not-running' }
      }
      turn.touchActivity?.()
      return { status: 'steered' }
    } catch (err) {
      if (isMethodNotFound(err)) {
        return { status: 'unsupported' }
      }
      this.host.logger(
        `${this.host.label} _session/steering fallback to queue: ${err instanceof Error ? err.message : String(err)}`,
      )
      return { status: 'not-running' }
    }
  }

  private steerWithConcurrentPrompt(
    sessionId: string,
    turn: ActiveTurnContext,
    prompt: readonly AcpPromptBlock[],
  ): AcpSteerResult {
    if (!turn.supersedePrompt || turn.cancelPending || this.host.isClosed()) {
      return { status: 'not-running' }
    }
    const nextGen = turn.promptGeneration + 1
    turn.clearActivePromptTimers?.()
    turn.promptGeneration = nextGen
    try {
      const nextPrompt = this.sendPromptRequest(sessionId, prompt, turn, nextGen)
      turn.supersedePrompt(nextPrompt, nextGen)
      return { status: 'steered' }
    } catch (err) {
      this.host.logger(
        `${this.host.label} concurrent session/prompt steer failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      return { status: 'not-running' }
    }
  }

  async handleServerRequest(
    id: number | string,
    method: string,
    params: unknown,
  ): Promise<void> {
    if (method === 'session/request_permission') {
      await this.handlePermissionRequest(id, params)
      return
    }
    if (method === 'elicitation/create' && this.host.enableFormElicitation) {
      await this.handleElicitationRequest(id, params)
      return
    }
    this.host.dispatcher.respondError(id, {
      code: JSON_RPC_METHOD_NOT_FOUND,
      message: `Method not found: ${method}`,
    })
  }

  private async handlePermissionRequest(id: number | string, params: unknown): Promise<void> {
    const request = normalizeAcpPermissionRequest(params)
    const turn = this.host.resolveTurnForSession(request.sessionId)
    if (!turn || turn.cancelPending) {
      this.host.dispatcher.respond(id, { outcome: { outcome: 'cancelled' } })
      return
    }
    const handler = turn.handlers.onPermission
    if (!handler) {
      turn.touchActivity?.()
      const optionId = pickDefaultAllowOptionId(request.options)
      this.host.dispatcher.respond(
        id,
        optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } },
      )
      return
    }
    if (this.pendingPermissionsById.size >= MAX_PENDING_INTERACTIONS) {
      this.host.dispatcher.respond(id, { outcome: { outcome: 'cancelled' } })
      return
    }
    await this.runPendingInteraction(
      this.pendingPermissionsById,
      id,
      turn,
      (sig) => handler(request, sig),
      (outcome) => ({ outcome }),
      () => ({ outcome: { outcome: 'cancelled' } }),
    )
  }

  private async handleElicitationRequest(id: number | string, params: unknown): Promise<void> {
    const request = normalizeAcpElicitationRequest(params)
    if (
      request.mode !== 'form' ||
      !request.requestedSchema ||
      Object.keys(request.requestedSchema.properties).length === 0
    ) {
      this.host.dispatcher.respondError(id, {
        code: JSON_RPC_INVALID_PARAMS,
        message:
          request.mode !== 'form'
            ? `Unsupported elicitation mode: ${request.mode || 'unknown'}`
            : 'Form elicitation requires a non-empty requestedSchema.properties object',
      })
      return
    }
    const turn = this.host.resolveTurnForSession(request.sessionId)
    if (!turn || turn.cancelPending) {
      this.host.dispatcher.respond(id, { action: 'cancel' })
      return
    }
    const handler = turn.handlers.onElicitation
    if (!handler || this.pendingElicitationsById.size >= MAX_PENDING_INTERACTIONS) {
      this.host.dispatcher.respond(id, { action: 'cancel' })
      return
    }
    await this.runPendingInteraction(
      this.pendingElicitationsById,
      id,
      turn,
      (sig) => handler(request, sig),
      (outcome) => outcome,
      () => ({ action: 'cancel' }),
    )
  }

  private async runPendingInteraction<T>(
    map: Map<string, PendingInteractionEntry>,
    id: number | string,
    turn: ActiveTurnContext,
    execute: (signal: AbortSignal) => Promise<T>,
    formatResult: (result: T) => unknown,
    formatFallback: () => unknown,
  ): Promise<void> {
    const key = String(id)
    const previous = map.get(key)
    if (previous) {
      map.delete(key)
      previous.responded = true
      previous.controller.abort()
      previous.resumeIdleOnce()
    }

    const interactionAbort = new AbortController()
    const onTurnAbort = () => {
      interactionAbort.abort(turn.abortController.signal.reason)
    }
    if (turn.abortController.signal.aborted) {
      interactionAbort.abort(turn.abortController.signal.reason)
    } else {
      turn.abortController.signal.addEventListener('abort', onTurnAbort, { once: true })
    }

    turn.pauseIdleTimer?.()
    let idleResumed = false
    const resumeIdleOnce = () => {
      if (idleResumed) return
      idleResumed = true
      turn.resumeIdleTimer?.()
    }

    const entry: PendingInteractionEntry = {
      id,
      turn,
      controller: interactionAbort,
      resumeIdleOnce,
      responded: false,
    }
    map.set(key, entry)

    try {
      const outcome = await execute(interactionAbort.signal)
      if (!entry.responded && !this.host.isClosed()) {
        entry.responded = true
        this.host.dispatcher.respond(id, formatResult(outcome))
      }
    } catch {
      if (!entry.responded && !this.host.isClosed()) {
        entry.responded = true
        this.host.dispatcher.respond(id, formatFallback())
      }
    } finally {
      turn.abortController.signal.removeEventListener('abort', onTurnAbort)
      if (map.get(key) === entry) {
        map.delete(key)
      }
      resumeIdleOnce()
    }
  }

  private cancelPendingInMap(map: Map<string, PendingInteractionEntry>, key: string): boolean {
    const entry = map.get(key)
    if (!entry) return false
    map.delete(key)
    entry.responded = true
    entry.controller.abort(new Error('Request cancelled by agent'))
    if (!this.host.isClosed()) {
      this.host.dispatcher.respondError(entry.id, {
        code: ACP_REQUEST_CANCELLED,
        message: 'Request cancelled',
      })
    }
    entry.resumeIdleOnce()
    return true
  }

  handleCancelRequest(params: unknown): void {
    const cancelId = extractCancelRequestId(params)
    if (cancelId === undefined) return
    const key = String(cancelId)
    if (this.cancelPendingInMap(this.pendingPermissionsById, key)) return
    this.cancelPendingInMap(this.pendingElicitationsById, key)
  }

  handleSessionUpdate(params: unknown): void {
    const meta = extractAcpSessionUpdateMeta(params)
    const turn = this.host.resolveTurnForSession(meta.sessionId)
    if (!turn) return
    turn.updateCount += 1
    if (meta.updateKind) {
      turn.lastUpdateKind = meta.updateKind
    }
    const events = normalizeAcpSessionUpdate(params, turn.activeTools)
    turn.touchActivity?.()
    for (const event of events) {
      if (event.type === 'text-delta') {
        turn.text += event.text
      } else if (event.type === 'usage') {
        turn.usage = event.usage
      } else if (event.type === 'context-usage') {
        turn.lastContextUsage = {
          used: event.used,
          ...(event.size !== undefined ? { size: event.size } : {}),
        }
      }
      try {
        turn.handlers.onEvent?.(event)
      } catch (err) {
        this.host.logger(
          `${this.host.label} event handler threw: ${err instanceof Error ? err.message : String(err)}`,
        )
      }
    }
  }

  private sendPromptRequest(
    sessionId: string,
    prompt: readonly AcpPromptBlock[],
    turn: ActiveTurnContext,
    generation: number,
  ): Promise<unknown> {
    if (this.host.isClosed()) {
      return Promise.reject(
        new Error(`cannot send ${this.host.label} RPC "session/prompt": transport closed`),
      )
    }
    const baseIdleTimeoutMs = turn.idleTimeoutMs ?? this.host.promptIdleTimeoutMs
    const activeToolIdleTimeoutMs = this.host.activeToolIdleTimeoutMs
    let idlePauseCount = 0
    const isCurrentGen = () => turn.promptGeneration === generation

    return this.host.dispatcher.sendManagedRequest('session/prompt', { sessionId, prompt }, (ctx) => {
      const armIdleTimer = () => {
        ctx.clearTimer()
        if (
          !isCurrentGen() ||
          turn.cancelPending ||
          baseIdleTimeoutMs <= 0 ||
          idlePauseCount > 0 ||
          !ctx.isPending()
        ) {
          return
        }
        const effectiveIdleTimeoutMs = computeEffectiveIdleTimeoutMs(
          baseIdleTimeoutMs,
          activeToolIdleTimeoutMs,
          turn.activeTools,
        )
        if (effectiveIdleTimeoutMs <= 0) {
          return
        }
        const timer = setTimeout(() => {
          if (!isCurrentGen()) return
          const elapsedSec = Math.max(0, Math.round((Date.now() - turn.startedAtMs) / 1000))
          const activeToolNames = formatActiveToolNames(turn.activeTools)
          const diag = `session=${sessionId}, elapsed=${elapsedSec}s, updates=${turn.updateCount}, lastUpdate=${turn.lastUpdateKind ?? 'none'}, textChars=${turn.text.length}, openTools=${turn.activeTools.size}${activeToolNames ? `, activeTools=${activeToolNames}` : ''}`
          const err = new Error(
            `${this.host.label} RPC "session/prompt" idle timed out after ${effectiveIdleTimeoutMs}ms without updates (${diag})`,
          )
          if (!ctx.fail(err)) return
          this.host.logger(err.message)
          turn.cancelPending = true
          turn.abortController.abort(err)
          this.host.dispatcher.notify('session/cancel', { sessionId })
        }, effectiveIdleTimeoutMs)
        timer.unref?.()
        ctx.setTimer(timer)
      }

      turn.clearActivePromptTimers = () => {
        ctx.clearTimer()
      }
      turn.touchActivity = () => {
        if (!isCurrentGen() || turn.cancelPending) return
        armIdleTimer()
      }
      turn.pauseIdleTimer = () => {
        if (!isCurrentGen()) return
        idlePauseCount += 1
        ctx.clearTimer()
      }
      turn.resumeIdleTimer = () => {
        if (!isCurrentGen()) return
        idlePauseCount = Math.max(0, idlePauseCount - 1)
        if (turn.cancelPending) return
        armIdleTimer()
      }
      turn.beginCancelGrace = () => {
        ctx.clearTimer()
        if (!isCurrentGen() || !ctx.isPending()) return
        const timer = setTimeout(() => {
          if (!isCurrentGen()) return
          ctx.fail(
            new Error(
              `${this.host.label} RPC "session/prompt" cancel timed out after ${this.host.cancelGraceTimeoutMs}ms`,
            ),
          )
        }, this.host.cancelGraceTimeoutMs)
        timer.unref?.()
        ctx.setTimer(timer)
      }

      if (turn.cancelPending) {
        turn.beginCancelGrace()
      } else {
        armIdleTimer()
      }
    })
  }
}
