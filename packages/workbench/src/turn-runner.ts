import type {} from '@deepseek-ai/dsh-user-questions'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, type ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { watchQuestionAdmission } from './question-admission.js'
import type { AssistantStreamOptions } from './assistant-text-stream.js'
import {
  TurnStreamCollector,
  extractUserMessageText,
} from './turn-stream-collector.js'

export { isSilenceCliToolCallEvent } from './turn-silence.js'
export {
  TurnAbortedError,
  TurnFinalReplyTracker,
  TurnStreamCollector,
  detectRuntimeExecutorErrorBanner,
  isShutdownInterruption,
  type TurnAbortKind,
  type TurnDispatchedReplyKind,
  type TurnReplyTrackerOptions,
  type TurnStreamCollectorOptions,
  type TurnStreamCompletedPayload,
  type TurnStreamPhase,
} from './turn-stream-collector.js'

const DEFAULT_REATTACH_IDLE_GRACE_MS = 1_500
const DEFAULT_REATTACH_UNBOUND_TIMEOUT_MS = 5_000

export interface RunTurnOptions extends AssistantStreamOptions {
  readonly onLive?: (proposal: import('./turn-stream-collector.js').LiveProposal) => void
  readonly onIntermediate?: (text: string) => void | Promise<void>
  readonly onStandaloneReply?: (text: string) => void | Promise<void>
  readonly onActivity?: (timestampMs: number) => void
  readonly onAdmitted?: () => void
  readonly questionCallId?: string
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
  /** Explicit single-turn Swarm activation passed to `ExternalAgent.followupWithSwarm`. */
  readonly swarmMode?: 'one-shot'
  /** Suppress session-persistent `team/mode` for this turn on `ExternalAgent` (e.g. `peer-collab` anti-recursion). */
  readonly suppressSessionSwarm?: boolean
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
export function runTurnAndCollectReply(
  ctx: Context,
  agent: Agent,
  content: ContentBlock[],
  options: RunTurnOptions = {},
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const userMessage = createUserMessage({
      content,
      source: options.questionCallId
        ? { kind: 'user-question-reply', callId: brandString<ToolCallId>(options.questionCallId), outcome: 'answered' }
        : { kind: 'user' },
    })
    const expectedUserMessageId = (userMessage as { id?: string }).id

    let stopAdmission: (() => void) | undefined
    const collector = new TurnStreamCollector({
      ctx,
      agent,
      effectName: 'workmate.turn-runner',
      allowUnidentifiedUserMessageMatch: true,
      ...(expectedUserMessageId ? { expectedUserMessageId } : {}),
      ...(options.onIntermediate ? { onIntermediate: options.onIntermediate } : {}),
      ...(options.onStandaloneReply ? { onStandaloneReply: options.onStandaloneReply } : {}),
      onCotEvent: options.onCotEvent,
      onAssistantTextDelta: options.onAssistantTextDelta,
      onPreviewInput: options.onPreviewInput,
      onPreviewInvalidated: options.onPreviewInvalidated,
      ...(options.onActivity ? { onActivity: options.onActivity } : {}),
      ...(options.onTurnBound ? { onTurnBound: options.onTurnBound } : {}),
      ...(options.onEventSeq ? { onEventSeq: options.onEventSeq } : {}),
      ...(options.onSilenceInvalidated
        ? { onSilenceInvalidated: options.onSilenceInvalidated }
        : {}),
      ...(options.onUnsentSubstantiveChange
        ? { onUnsentSubstantiveChange: options.onUnsentSubstantiveChange }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cancelSignal ? { cancelSignal: options.cancelSignal } : {}),
      ...(options.cancelFallbackTimeoutMs !== undefined
        ? { cancelFallbackTimeoutMs: options.cancelFallbackTimeoutMs }
        : {}),
      onComplete: ({ replyText, live }) => {
        if (!live?.program) options.onPreviewInvalidated?.()
        if (live) options.onLive?.(live)
        stopAdmission?.()
        resolve(replyText)
      },
      onError: (error) => {
        options.onPreviewInvalidated?.()
        stopAdmission?.()
        reject(error)
      },
    })

    try {
      if (!collector.start({ bufferLiveEvents: false })) return
      if (options.onAdmitted) {
        if (!expectedUserMessageId) throw new Error('无法识别原会话答复')
        stopAdmission = watchQuestionAdmission(
          ctx, agent.session.id, { kind: 'followup', messageId: expectedUserMessageId }, options.onAdmitted,
          () => collector.fail(new Error('原会话未接收回答，请在原卡重试')),
        )
      }
      if (expectedUserMessageId) {
        options.onUserMessageSubmitted?.(expectedUserMessageId)
      }
      const swarmAgent = agent as Agent & {
        followupWithSwarm?: (
          message: ReturnType<typeof createUserMessage>,
          mode: 'one-shot' | 'suppress-session',
        ) => void
      }
      if (typeof swarmAgent.followupWithSwarm === 'function') {
        if (options.swarmMode === 'one-shot') {
          swarmAgent.followupWithSwarm(userMessage, 'one-shot')
        } else if (options.suppressSessionSwarm) {
          swarmAgent.followupWithSwarm(userMessage, 'suppress-session')
        } else {
          agent.followup(userMessage)
        }
      } else {
        agent.followup(userMessage)
      }
    } catch (err) {
      collector.fail(err instanceof Error ? err : new Error(String(err)))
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

function isAgentAliveBusy(agent: Agent): boolean {
  const status = (agent as { readonly status?: string }).status
  const inbox = (agent as { readonly inbox?: { readonly hasPending?: boolean } }).inbox
  return status === 'running' || Boolean(inbox?.hasPending)
}

/**
 * Reattach to an already-submitted turn on a surviving live host agent after a
 * `workmate` hot-reload swap without calling `agent.followup()` again.
 *
 * Guarantees gap-free and duplicate-free delivery across the reload window by:
 * 1. Installing the live `session/event` listener first (buffering events while scanning),
 * 2. Replaying the turn's committed snapshot events through `TurnStreamCollector` with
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
    const snapshotCriteria = {
      ...(options.targetTurn !== undefined ? { targetTurn: options.targetTurn } : {}),
      ...(options.expectedUserMessageId
        ? { expectedUserMessageId: options.expectedUserMessageId }
        : {}),
      ...(options.expectedFeishuMessageId
        ? { expectedFeishuMessageId: options.expectedFeishuMessageId }
        : {}),
    }

    const collector = new TurnStreamCollector({
      ctx,
      agent,
      effectName: 'workmate.turn-reattach',
      allowUnidentifiedUserMessageMatch: false,
      ...snapshotCriteria,
      ...(options.skipFirstIntermediates !== undefined
        ? { skipFirstIntermediates: options.skipFirstIntermediates }
        : {}),
      ...(options.onIntermediate ? { onIntermediate: options.onIntermediate } : {}),
      ...(options.onStandaloneReply ? { onStandaloneReply: options.onStandaloneReply } : {}),
      onCotEvent: options.onCotEvent,
      onAssistantTextDelta: options.onAssistantTextDelta,
      onPreviewInput: options.onPreviewInput,
      onPreviewInvalidated: options.onPreviewInvalidated,
      ...(options.onActivity ? { onActivity: options.onActivity } : {}),
      ...(options.onTurnBound ? { onTurnBound: options.onTurnBound } : {}),
      ...(options.onEventSeq ? { onEventSeq: options.onEventSeq } : {}),
      ...(options.onSilenceInvalidated
        ? { onSilenceInvalidated: options.onSilenceInvalidated }
        : {}),
      ...(options.onSilencedByTool ? { onSilencedByTool: options.onSilencedByTool } : {}),
      ...(options.onUnsentSubstantiveChange
        ? { onUnsentSubstantiveChange: options.onUnsentSubstantiveChange }
        : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.cancelSignal ? { cancelSignal: options.cancelSignal } : {}),
      ...(options.cancelFallbackTimeoutMs !== undefined
        ? { cancelFallbackTimeoutMs: options.cancelFallbackTimeoutMs }
        : {}),
      onComplete: (payload) => {
        if (!payload.live?.program) options.onPreviewInvalidated?.()
        if (payload.live) options.onLive?.(payload.live)
        resolve({
          outcome: 'completed',
          replyText: payload.replyText,
          turn: payload.turn,
          silencedByTool: payload.silencedByTool,
          ...(payload.silenceReason ? { silenceReason: payload.silenceReason } : {}),
        })
      },
      onError: error => {
        options.onPreviewInvalidated?.()
        reject(error)
      },
    })

    const settleNotFound = () => {
      collector.settleExternally(() => resolve({ outcome: 'not_found', replyText: '' }))
    }

    const readSnapshot = (): readonly SessionEvent[] =>
      typeof agent.session.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []

    try {
      // 1. Register live listener BEFORE snapshotting so zero events are missed in between.
      if (!collector.start({ bufferLiveEvents: true })) return

      // 2. Inspect existing snapshot events for our turn.
      const snapshot = readSnapshot()
      const located = locateTurnInSnapshot(snapshot, snapshotCriteria)
      if (located) {
        if (!collector.bindAndReplaySnapshotTurn(located.turn, snapshot, located.startIndex)) {
          // Another listener already owns this turn.
          settleNotFound()
          return
        }
      }

      // 3. Switch from buffering to live streaming and drain any events that arrived during scan.
      collector.finishBufferingAndDrain()

      if (collector.currentPhase !== 'running') return

      const armIdleGraceGuard = () => {
        const graceMs = Math.max(50, options.idleGraceMs ?? DEFAULT_REATTACH_IDLE_GRACE_MS)
        collector.armGuardTimer(graceMs, () => {
          collector.replaySnapshotForBoundTurn(readSnapshot())
          if (collector.currentPhase === 'running' && !isAgentAliveBusy(agent)) {
            settleNotFound()
          }
        })
      }

      // 4. Safeguards so reattach never hangs indefinitely if the turn never started or the agent already went idle.
      if (collector.boundTurn === undefined) {
        if (!isAgentAliveBusy(agent)) {
          settleNotFound()
          return
        }
        const waitMs = Math.max(50, options.unboundTimeoutMs ?? DEFAULT_REATTACH_UNBOUND_TIMEOUT_MS)
        collector.armGuardTimer(waitMs, () => {
          if (collector.boundTurn !== undefined) return
          const latestSnap = readSnapshot()
          const retryLoc = locateTurnInSnapshot(latestSnap, snapshotCriteria)
          if (retryLoc) {
            const claimed = collector.bindAndReplaySnapshotTurn(
              retryLoc.turn,
              latestSnap,
              retryLoc.startIndex,
            )
            if (!claimed) {
              settleNotFound()
              return
            }
            if (collector.currentPhase !== 'running') return
            if (!isAgentAliveBusy(agent)) {
              armIdleGraceGuard()
            }
            return
          }
          settleNotFound()
        })
      } else if (!isAgentAliveBusy(agent)) {
        // Turn started in snapshot without `turn/end`, yet agent reports idle — wait briefly for late flush.
        armIdleGraceGuard()
      }
    } catch (err) {
      collector.fail(err instanceof Error ? err : new Error(String(err)))
    }
  })
}
