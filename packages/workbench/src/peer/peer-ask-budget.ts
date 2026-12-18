import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import {
  buildRouteKey,
  isSilentReplySentinel,
  normalizeReplyText,
  type LarkBotConfig,
  type TriageHistoryEntry,
} from '@workmate/channel-lark'
import { trySteerLiveAgent } from '../inbound/turn-steer.js'
import type { RuntimeCatalog } from '../runtime-catalog.js'
import type { LlmTriageService } from '../triage-service.js'
import { isSilenceCliToolCallEvent } from '../turn-runner.js'
import { withTimeout } from './helpers.js'

export const DEFAULT_PEER_ASK_MAX_TOOL_CALLS = 6
export const PEER_ASK_HARD_TOOL_CAP_GRACE = 2
export const PEER_ASK_SOFT_BRAKE_RATIO = 0.75
export const MAX_PEER_ASK_RECENT_MESSAGES = 6
export const MAX_PEER_ASK_PARTIAL_ANSWER_CHARS = 1_500
export const RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS = 2_000
const MAX_PEER_ASK_RECENT_MESSAGE_CHARS = 240

export type PeerAskRuntimeEffortCatalog = Partial<
  Pick<
    RuntimeCatalog,
    'getModelReasoningEfforts' | 'listAvailableModelsForPreset' | 'modelsForRuntime' | 'modelsForProvider'
  >
>

export interface PauseableTimer {
  readonly pause: () => void
  readonly resume: () => void
  readonly isPaused: () => boolean
  readonly getRemainingMs: () => number
  readonly dispose: () => void
}

/**
 * Single-shot countdown timer that supports exact pause/resume cycles (e.g. while a
 * `peer ask` ephemeral session is blocked awaiting human approval or question cards).
 */
export function createPauseableTimer(delayMs: number, onFire: () => void): PauseableTimer {
  let remainingMs = Math.max(0, Math.round(delayMs))
  let startedAtMs: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let paused = false
  let fired = false
  let disposed = false

  const arm = (): void => {
    if (disposed || fired || paused) return
    if (remainingMs <= 0) {
      fired = true
      onFire()
      return
    }
    startedAtMs = Date.now()
    timer = setTimeout(() => {
      timer = undefined
      startedAtMs = undefined
      remainingMs = 0
      if (disposed || fired) return
      fired = true
      onFire()
    }, remainingMs)
    timer.unref?.()
  }

  arm()

  return {
    pause: () => {
      if (disposed || fired || paused) return
      paused = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      if (startedAtMs !== undefined) {
        const elapsed = Math.max(0, Date.now() - startedAtMs)
        remainingMs = Math.max(0, remainingMs - elapsed)
        startedAtMs = undefined
      }
    },
    resume: () => {
      if (disposed || fired || !paused) return
      paused = false
      arm()
    },
    isPaused: () => paused,
    getRemainingMs: () => {
      if (disposed || fired) return 0
      if (!paused && startedAtMs !== undefined) {
        return Math.max(0, remainingMs - Math.max(0, Date.now() - startedAtMs))
      }
      return remainingMs
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      if (timer) {
        clearTimeout(timer)
        timer = undefined
      }
      startedAtMs = undefined
    },
  }
}

/**
 * Pure capability-driven reasoning effort clamp for `peer ask`:
 * derives the median cap strictly from the model's declared ordered
 * `reasoningEfforts` array (`capIdx = Math.floor((len - 1) / 2)`), NEVER hardcoding
 * effort names such as `'medium'`.
 */
export function clampPeerAskReasoningEffort(
  efforts: readonly string[] | undefined,
  currentEffort: string | undefined,
): string | undefined {
  const cleanCurrent = currentEffort?.trim() || undefined
  const cleanEfforts = (efforts ?? []).map((e) => e.trim()).filter(Boolean)
  if (cleanEfforts.length === 0) return undefined
  if (cleanEfforts.length === 1) return cleanEfforts[0]

  const capIdx = Math.floor((cleanEfforts.length - 1) / 2)
  if (cleanCurrent) {
    const curIdx = cleanEfforts.indexOf(cleanCurrent)
    if (curIdx >= 0 && curIdx <= capIdx) {
      return cleanCurrent
    }
  }
  return cleanEfforts[capIdx]
}

async function queryModelReasoningEfforts(input: {
  readonly runtimes?: PeerAskRuntimeEffortCatalog
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly provider?: string
  readonly model?: string
}): Promise<readonly string[] | undefined> {
  const { runtimes } = input
  if (!runtimes) return undefined

  if (typeof runtimes.getModelReasoningEfforts === 'function') {
    const efforts = await withTimeout(
      runtimes
        .getModelReasoningEfforts({
          agentPreset: input.agentPreset,
          ...(input.runtimeProfileId ? { runtimeProfileId: input.runtimeProfileId } : {}),
          ...(input.provider ? { provider: input.provider } : {}),
          ...(input.model ? { model: input.model } : {}),
        })
        .catch(() => undefined),
      RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS,
    )
    if (efforts && efforts.length > 0) return efforts
    return undefined
  }

  if (typeof runtimes.listAvailableModelsForPreset === 'function') {
    const catalog = await withTimeout(
      runtimes
        .listAvailableModelsForPreset(input.agentPreset, input.runtimeProfileId)
        .catch(() => undefined),
      RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS,
    )
    const models = catalog?.models ?? []
    if (models.length === 0) return undefined
    const targetModel = input.model?.trim()
    const matched =
      (targetModel ? models.find((m) => m.id === targetModel) : undefined) ??
      models.find((m) => m.isDefault) ??
      models[0]
    return matched?.reasoningEfforts
  }

  if (typeof runtimes.modelsForRuntime === 'function') {
    const models = await withTimeout(
      runtimes.modelsForRuntime(input.agentPreset, input.runtimeProfileId).catch(() => undefined),
      RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS,
    )
    if (!models || models.length === 0) return undefined
    const targetModel = input.model?.trim()
    const matched =
      (targetModel ? models.find((m) => m.id === targetModel) : undefined) ??
      models.find((m) => m.isDefault) ??
      models[0]
    return matched?.reasoningEfforts
  }

  return undefined
}

/**
 * Resolves the effective `reasoningEffort` for a `peer ask` ephemeral session by
 * querying `RuntimeCatalog` (cached model metadata, bounded by `RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS`).
 */
export async function resolvePeerAskReasoningEffort(input: {
  readonly runtimes?: PeerAskRuntimeEffortCatalog
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly provider?: string
  readonly model?: string
  readonly currentEffort?: string
}): Promise<string | undefined> {
  const efforts = await queryModelReasoningEfforts(input)
  return clampPeerAskReasoningEffort(efforts, input.currentEffort)
}

/**
 * Pure in-memory lookup of recent thread/chat messages from `TriageContextStore`
 * without triggering any Feishu HTTP hydration.
 */
export function selectPeerAskRecentMessages(input: {
  readonly triage?: Pick<LlmTriageService, 'context'>
  readonly sourceBot: Pick<LarkBotConfig, 'id' | 'larkAppId'>
  readonly targetBot: Pick<LarkBotConfig, 'id' | 'larkAppId'>
  readonly chatId: string
  readonly threadAnchors?: ReadonlySet<string>
  readonly maxCount?: number
}): readonly TriageHistoryEntry[] {
  const ctxStore = input.triage?.context
  if (!ctxStore || typeof ctxStore.getRecentMessages !== 'function') return []
  const maxCount = input.maxCount ?? MAX_PEER_ASK_RECENT_MESSAGES
  const anchors = [...(input.threadAnchors ?? [])]

  for (const anchor of anchors) {
    const targetRoute = buildRouteKey(input.targetBot.larkAppId, input.chatId, anchor)
    const fromTarget = ctxStore.getRecentMessages(targetRoute, '', { maxCount })
    if (fromTarget.length > 0) return fromTarget
  }
  for (const anchor of anchors) {
    const sourceRoute = buildRouteKey(input.sourceBot.larkAppId, input.chatId, anchor)
    const fromSource = ctxStore.getRecentMessages(sourceRoute, '', { maxCount })
    if (fromSource.length > 0) return fromSource
  }

  const fromTargetChat = ctxStore.getRecentMessages('', `chat:${input.targetBot.id}:${input.chatId}`, {
    maxCount,
  })
  if (fromTargetChat.length > 0) return fromTargetChat
  return ctxStore.getRecentMessages('', `chat:${input.sourceBot.id}:${input.chatId}`, {
    maxCount,
  })
}

export function composePeerAskRecentContextReminder(
  entries: readonly TriageHistoryEntry[],
): string | undefined {
  if (!entries || entries.length === 0) return undefined
  const sliced = entries.slice(-MAX_PEER_ASK_RECENT_MESSAGES)
  const lines: string[] = []
  for (const item of sliced) {
    const raw = item.text.replace(/\s+/g, ' ').trim()
    if (!raw) continue
    const clipped =
      raw.length > MAX_PEER_ASK_RECENT_MESSAGE_CHARS
        ? `${raw.slice(0, MAX_PEER_ASK_RECENT_MESSAGE_CHARS)}…`
        : raw
    const speaker =
      item.role === 'worker'
        ? '伙伴回复'
        : item.role === 'router'
          ? '分流快回'
          : item.senderName?.trim() || '成员'
    lines.push(`- ${speaker}：${clipped}`)
  }
  if (lines.length === 0) return undefined
  return [
    `<recent_thread_context count="${lines.length}">`,
    '当前群/话题近期对话摘要（仅内存缓存，用于理解背景）：',
    ...lines,
    '</recent_thread_context>',
  ].join('\n')
}

export type PeerAskSoftBrakeReason = 'tool_limit' | 'time_budget'

export interface PeerAskHardToolCapEvent {
  readonly toolCalls: number
  readonly maxToolCalls: number
  readonly hardCap: number
  readonly softBrakeReason?: PeerAskSoftBrakeReason
  readonly partialAnswer?: string
}

export interface PeerAskBudgetGuard {
  readonly getToolCallCount: () => number
  readonly getActiveToolCallCount: () => number
  readonly hasSoftBrakeTriggered: () => boolean
  readonly isDeferredTimeBrakePending: () => boolean
  readonly hasHardToolCapTriggered: () => boolean
  readonly getSoftBrakeReason: () => PeerAskSoftBrakeReason | undefined
  readonly getPartialAnswer: () => string | undefined
  readonly pause: () => void
  readonly resume: () => void
  readonly dispose: () => void
}

export interface PeerAskBudgetGuardOptions {
  readonly ctx: Context
  readonly agent: Agent
  readonly sessionId: string
  readonly timeoutMs: number
  readonly maxToolCalls: number
  readonly hardToolCapGrace?: number
  readonly elapsedMs?: number
  readonly trySteer?: (agent: Agent, message: UserMessage) => Promise<'steered' | 'fallback'>
  readonly onSoftBrake?: (
    reason: PeerAskSoftBrakeReason,
    outcome: 'steered' | 'fallback',
  ) => void
  readonly onHardToolCapExceeded?: (event: PeerAskHardToolCapEvent) => void
}

function normalizeIdString(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim()
  return clean.length > 0 ? clean : undefined
}

function extractToolCallId(event: SessionEvent): string | undefined {
  const data = event.data as
    | {
        readonly callId?: unknown
        readonly toolCallId?: unknown
        readonly message?: { readonly toolCallId?: unknown; readonly callId?: unknown }
      }
    | undefined
  return (
    normalizeIdString(data?.message?.toolCallId) ??
    normalizeIdString(data?.toolCallId) ??
    normalizeIdString(data?.callId) ??
    normalizeIdString(data?.message?.callId)
  )
}

function extractToolResultCallId(event: SessionEvent): string | undefined {
  const data = event.data as
    | {
        readonly callId?: unknown
        readonly toolCallId?: unknown
        readonly message?: {
          readonly toolCallId?: unknown
          readonly callId?: unknown
          readonly source?: { readonly callId?: unknown }
        }
      }
    | undefined
  return (
    normalizeIdString(data?.message?.toolCallId) ??
    normalizeIdString(data?.message?.source?.callId) ??
    normalizeIdString(data?.toolCallId) ??
    normalizeIdString(data?.callId) ??
    normalizeIdString(data?.message?.callId)
  )
}

export function extractValidAssistantText(event: SessionEvent): string | undefined {
  if (event.type !== 'assistant/message') return undefined
  const data = event.data as
    | {
        readonly interrupted?: boolean
        readonly content?: readonly ContentBlock[]
        readonly message?: { readonly content?: readonly ContentBlock[] }
      }
    | undefined
  if (data?.interrupted) return undefined
  const blocks = data?.message?.content ?? data?.content ?? []
  const joined = blocks
    .filter(
      (b): b is Extract<ContentBlock, { type: 'text' }> =>
        Boolean(b) && b.type === 'text' && typeof b.text === 'string',
    )
    .map((b) => b.text)
    .join('\n')
  if (!joined || isSilentReplySentinel(joined)) return undefined
  const cleaned = normalizeReplyText(joined)
  if (!cleaned || isSilentReplySentinel(cleaned)) return undefined
  return cleaned
}

/**
 * Installs a live `session/event` observer and a pauseable 75%-budget timer for a single
 * ephemeral `peer ask` run:
 * - Tracks in-flight `activeToolCallIds` (`tool/call` -> `tool/result`) so the 75% time
 *   budget NEVER interrupts pure reasoning / text wrap-up (avoiding ACP
 *   `supersedePrompt` resets); instead defers until the next `tool/call` or fires cleanly
 *   at the `tool/result` boundary when in-flight tools drain to zero.
 * - Counts `tool/call` events (excluding `workmate silence` CLI calls) and fires an
 *   idempotent single-shot soft brake at the `tool/result` boundary upon reaching
 *   `maxToolCalls` (never degrading to raw `agent.steer()` on external agents).
 * - When `steerFn` reports `'fallback'` (e.g. standard ACP with `steeringMode === 'none'`)
 *   and tool invocations keep expanding past `hardCap` (`+2` grace), triggers
 *   `onHardToolCapExceeded` so the caller can stop early and return captured findings.
 * - Continuously retains the latest valid non-interrupted `assistant/message` text and
 *   guarantees 100% listener & timer cleanup in `dispose()`.
 */
export function createPeerAskBudgetGuard(options: PeerAskBudgetGuardOptions): PeerAskBudgetGuard {
  let disposed = false
  let toolCalls = 0
  let anonSeq = 0
  let softBrakeTriggered = false
  let softBrakeReason: PeerAskSoftBrakeReason | undefined
  let softBrakeToolCalls = 0
  let deferredTimeBrake = false
  let pendingBrakeReason: PeerAskSoftBrakeReason | undefined
  let steerFallback = false
  let hardToolCapTriggered = false
  let lastPartialText = ''
  let softBrakeTimer: PauseableTimer | undefined
  let offSessionEvent: (() => void) | undefined

  const activeToolCallIds = new Set<string>()
  const anonToolCallIds: string[] = []
  const steerFn = options.trySteer ?? trySteerLiveAgent
  const hardToolCapGrace = Math.max(
    1,
    Math.floor(options.hardToolCapGrace ?? PEER_ASK_HARD_TOOL_CAP_GRACE),
  )

  const getPartialAnswer = (): string | undefined => {
    if (!lastPartialText) return undefined
    if (lastPartialText.length <= MAX_PEER_ASK_PARTIAL_ANSWER_CHARS) {
      return lastPartialText
    }
    return `${lastPartialText.slice(0, MAX_PEER_ASK_PARTIAL_ANSWER_CHARS)}…`
  }

  const maybeTriggerHardToolCap = (): void => {
    if (disposed || hardToolCapTriggered || !steerFallback) return
    const capBase = Math.min(options.maxToolCalls, softBrakeToolCalls || options.maxToolCalls)
    const hardCap = capBase + hardToolCapGrace
    if (toolCalls <= hardCap) return
    hardToolCapTriggered = true
    const partial = getPartialAnswer()
    options.onHardToolCapExceeded?.({
      toolCalls,
      maxToolCalls: options.maxToolCalls,
      hardCap,
      ...(softBrakeReason ? { softBrakeReason } : {}),
      ...(partial ? { partialAnswer: partial } : {}),
    })
  }

  const triggerSoftBrake = (reason: PeerAskSoftBrakeReason): void => {
    if (disposed || softBrakeTriggered) return
    softBrakeTriggered = true
    softBrakeReason = reason
    softBrakeToolCalls = toolCalls
    deferredTimeBrake = false
    pendingBrakeReason = undefined
    softBrakeTimer?.dispose()
    softBrakeTimer = undefined

    const prefix =
      reason === 'tool_limit'
        ? `工具步数已达受控只读快问上限（${options.maxToolCalls} 步）`
        : '本次同步快问的时间预算已达 75%'
    const brakeText = `${prefix}，请立即停止继续调用工具，直接基于已有发现汇总给出结论与仍待确认点。`
    try {
      void Promise.resolve(
        steerFn(
          options.agent,
          createUserMessage({
            content: [{ type: 'text', text: brakeText }],
            source: { kind: 'user' },
          }),
        ),
      )
        .then((outcome) => {
          if (disposed) return
          options.onSoftBrake?.(reason, outcome)
          if (outcome === 'fallback') {
            steerFallback = true
            maybeTriggerHardToolCap()
          }
        })
        .catch(() => {
          if (disposed) return
          steerFallback = true
          maybeTriggerHardToolCap()
        })
    } catch {
      steerFallback = true
      maybeTriggerHardToolCap()
    }
  }

  const handleTimeBudgetReached = (): void => {
    if (disposed || softBrakeTriggered) return
    if (activeToolCallIds.size === 0) {
      // Pure reasoning or text wrap-up: defer brake until a new tool/call is attempted.
      deferredTimeBrake = true
      return
    }
    pendingBrakeReason ??= 'time_budget'
  }

  const handleEvent = (event: SessionEvent): void => {
    if (disposed) return
    if (event.type === 'tool/call') {
      if (isSilenceCliToolCallEvent(event)) return
      toolCalls += 1
      const rawId = extractToolCallId(event)
      const trackedId = rawId ?? `__anon_tool_${++anonSeq}`
      activeToolCallIds.add(trackedId)
      if (!rawId) {
        anonToolCallIds.push(trackedId)
      }

      if (softBrakeTriggered) {
        maybeTriggerHardToolCap()
        return
      }
      if (deferredTimeBrake) {
        triggerSoftBrake('time_budget')
        return
      }
      if (pendingBrakeReason && toolCalls > options.maxToolCalls) {
        triggerSoftBrake(pendingBrakeReason)
        return
      }
      if (toolCalls >= options.maxToolCalls) {
        pendingBrakeReason ??= 'tool_limit'
      }
      return
    }

    if (event.type === 'tool/result') {
      const rawResultId = extractToolResultCallId(event)
      if (rawResultId) {
        activeToolCallIds.delete(rawResultId)
      } else if (anonToolCallIds.length > 0) {
        const oldest = anonToolCallIds.shift()
        if (oldest) activeToolCallIds.delete(oldest)
      }
      if (!softBrakeTriggered && pendingBrakeReason && activeToolCallIds.size === 0) {
        triggerSoftBrake(pendingBrakeReason)
      }
      return
    }

    if (event.type === 'assistant/message') {
      const text = extractValidAssistantText(event)
      if (text) {
        lastPartialText = text
      }
    }
  }

  if (typeof options.ctx.on === 'function') {
    offSessionEvent = options.ctx.on(
      'session/event',
      (session: Session, event: SessionEvent) => {
        if (disposed || !session || String(session.id) !== options.sessionId) return
        handleEvent(event)
      },
      { global: true },
    )
  }

  if (options.timeoutMs > 0) {
    const softBrakeAtMs = Math.floor(options.timeoutMs * PEER_ASK_SOFT_BRAKE_RATIO)
    const remainingMs = Math.max(0, softBrakeAtMs - Math.max(0, options.elapsedMs ?? 0))
    softBrakeTimer = createPauseableTimer(remainingMs, handleTimeBudgetReached)
  }

  return {
    getToolCallCount: () => toolCalls,
    getActiveToolCallCount: () => activeToolCallIds.size,
    hasSoftBrakeTriggered: () => softBrakeTriggered,
    isDeferredTimeBrakePending: () => deferredTimeBrake,
    hasHardToolCapTriggered: () => hardToolCapTriggered,
    getSoftBrakeReason: () => softBrakeReason,
    getPartialAnswer,
    pause: () => {
      softBrakeTimer?.pause()
    },
    resume: () => {
      softBrakeTimer?.resume()
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      softBrakeTimer?.dispose()
      softBrakeTimer = undefined
      activeToolCallIds.clear()
      anonToolCallIds.length = 0
      if (offSessionEvent) {
        const off = offSessionEvent
        offSessionEvent = undefined
        try {
          off()
        } catch {
          // Ignore already detached listener.
        }
      }
    },
  }
}
