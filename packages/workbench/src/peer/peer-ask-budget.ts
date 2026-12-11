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
export const DEEP_PEER_ASK_MAX_TOOL_CALLS = 18
export const PEER_ASK_SOFT_BRAKE_RATIO = 0.75
export const MAX_PEER_ASK_RECENT_MESSAGES = 6
export const MAX_PEER_ASK_PARTIAL_ANSWER_CHARS = 1_500
const MAX_PEER_ASK_RECENT_MESSAGE_CHARS = 240
const RUNTIME_EFFORT_LOOKUP_TIMEOUT_MS = 500

export type PeerAskRuntimeEffortCatalog = Partial<
  Pick<
    RuntimeCatalog,
    'getModelReasoningEfforts' | 'listAvailableModelsForPreset' | 'modelsForRuntime' | 'modelsForProvider'
  >
>

/**
 * Pure capability-driven reasoning effort clamp for `peer ask`:
 * - When `deep === true`, preserves `currentEffort` untouched.
 * - Otherwise derives the median cap strictly from the model's declared ordered
 *   `reasoningEfforts` array (`capIdx = Math.floor((len - 1) / 2)`), NEVER hardcoding
 *   effort names such as `'medium'`.
 */
export function clampPeerAskReasoningEffort(
  efforts: readonly string[] | undefined,
  currentEffort: string | undefined,
  deep?: boolean,
): string | undefined {
  const cleanCurrent = currentEffort?.trim() || undefined
  if (deep === true) return cleanCurrent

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
 * querying `RuntimeCatalog` (cached model metadata, bounded by a short timeout).
 */
export async function resolvePeerAskReasoningEffort(input: {
  readonly runtimes?: PeerAskRuntimeEffortCatalog
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly provider?: string
  readonly model?: string
  readonly currentEffort?: string
  readonly deep?: boolean
}): Promise<string | undefined> {
  if (input.deep === true) {
    return input.currentEffort?.trim() || undefined
  }
  const efforts = await queryModelReasoningEfforts(input)
  return clampPeerAskReasoningEffort(efforts, input.currentEffort, false)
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

export interface PeerAskBudgetGuard {
  readonly getToolCallCount: () => number
  readonly hasSoftBrakeTriggered: () => boolean
  readonly getSoftBrakeReason: () => PeerAskSoftBrakeReason | undefined
  readonly getPartialAnswer: () => string | undefined
  readonly dispose: () => void
}

export interface PeerAskBudgetGuardOptions {
  readonly ctx: Context
  readonly agent: Agent
  readonly sessionId: string
  readonly timeoutMs: number
  readonly maxToolCalls: number
  readonly elapsedMs?: number
  readonly trySteer?: (agent: Agent, message: UserMessage) => Promise<'steered' | 'fallback'>
  readonly onSoftBrake?: (
    reason: PeerAskSoftBrakeReason,
    outcome: 'steered' | 'fallback',
  ) => void
}

function extractValidAssistantText(event: SessionEvent): string | undefined {
  if (event.type !== 'assistant/message') return undefined
  const data = event.data as
    | {
        readonly interrupted?: boolean
        readonly message?: { readonly content?: readonly ContentBlock[] }
      }
    | undefined
  if (data?.interrupted) return undefined
  const blocks = data?.message?.content ?? []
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
 * Installs a live `session/event` observer and a 75%-budget timer for a single
 * ephemeral `peer ask` run:
 * - Counts `tool/call` events (excluding `workmate silence` CLI calls) and fires
 *   an idempotent single-shot soft brake via `trySteerLiveAgent` at `maxToolCalls`
 *   or 75% of `timeoutMs` (never falling back to raw `agent.steer()` on external agents).
 * - Continuously retains the latest valid non-interrupted `assistant/message` text
 *   so hard timeout can still surface partial findings to the caller.
 * - Guarantees 100% listener & timer cleanup in `dispose()`.
 */
export function createPeerAskBudgetGuard(options: PeerAskBudgetGuardOptions): PeerAskBudgetGuard {
  let disposed = false
  let toolCalls = 0
  let softBrakeTriggered = false
  let softBrakeReason: PeerAskSoftBrakeReason | undefined
  let lastPartialText = ''
  let softBrakeTimer: ReturnType<typeof setTimeout> | undefined
  let offSessionEvent: (() => void) | undefined

  const steerFn = options.trySteer ?? trySteerLiveAgent

  const triggerSoftBrake = (reason: PeerAskSoftBrakeReason): void => {
    if (disposed || softBrakeTriggered) return
    softBrakeTriggered = true
    softBrakeReason = reason
    if (softBrakeTimer) {
      clearTimeout(softBrakeTimer)
      softBrakeTimer = undefined
    }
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
          if (!disposed) {
            options.onSoftBrake?.(reason, outcome)
          }
        })
        .catch(() => {
          // Soft brake is best-effort; never interrupt the turn on steer failure.
        })
    } catch {
      // Ignore synchronous steer errors.
    }
  }

  const handleEvent = (event: SessionEvent): void => {
    if (disposed) return
    if (event.type === 'tool/call') {
      if (isSilenceCliToolCallEvent(event)) return
      toolCalls += 1
      if (toolCalls >= options.maxToolCalls) {
        triggerSoftBrake('tool_limit')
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
    if (remainingMs === 0) {
      triggerSoftBrake('time_budget')
    } else {
      softBrakeTimer = setTimeout(() => {
        softBrakeTimer = undefined
        triggerSoftBrake('time_budget')
      }, remainingMs)
      softBrakeTimer.unref?.()
    }
  }

  return {
    getToolCallCount: () => toolCalls,
    hasSoftBrakeTriggered: () => softBrakeTriggered,
    getSoftBrakeReason: () => softBrakeReason,
    getPartialAnswer: () => {
      if (!lastPartialText) return undefined
      if (lastPartialText.length <= MAX_PEER_ASK_PARTIAL_ANSWER_CHARS) {
        return lastPartialText
      }
      return `${lastPartialText.slice(0, MAX_PEER_ASK_PARTIAL_ANSWER_CHARS)}…`
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      if (softBrakeTimer) {
        clearTimeout(softBrakeTimer)
        softBrakeTimer = undefined
      }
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
