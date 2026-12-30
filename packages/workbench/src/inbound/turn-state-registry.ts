import { randomBytes, randomUUID } from 'node:crypto'
import { immediateOutcome, settleTopicTurn, type ImmediateHandoffs } from './topic-settlement.js'
import type { PreviewRetirements } from '../apps/preview-retirement.js'
import { isPinnedApps } from '../apps/turn.js'
import {
  matchesAppsSource,
  appsSource,
  appsSourceIds,
  type AppsRecord,
  type RoutingApps,
} from './apps-recall.js'
import { MessageRecalls } from '../message-recalls.js'
import type { Context } from '@deepseek-ai/cordis'
import {
  buildRouteKey,
  isGroupEnabled,
  type GroupReplyMode,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type RecalledLarkMessageEvent,
  type RecentContextImageRef,
  type RouterHandoffTurn,
  type TriageActiveListenerSummary,
} from '@workmate/channel-lark'
import type { PendingQuestionDelivery } from '../ask-user-model.js'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { IssuedConsoleLoginLink } from '../console-login.js'
import { closeOrphanCotBubble, type TurnCotController } from '../cot-stream-controller.js'
import type { HotReloadRecoveryReport } from '../hot-reload-handoff.js'
import type { ListenerDebounceBuffer } from '../listener-debounce.js'
import type { ImageRefTarget, InboundMediaCache, PrefetchedQuotedMessage } from '../media-intake.js'
import type { MemberIdentityService } from '../identity/identity-service.js'
import type { MemoryService } from '../memory-service.js'
import type {
  PeerCollabOriginHuman,
  PeerCollabPipelineBridge,
  PendingPeerHandoff,
} from '../peer/types.js'
import type { RuntimeCatalog } from '../runtime-catalog.js'
import type { RuntimeConcurrencyLimiter } from '../runtime-concurrency.js'
import type { AgentDecision, SessionCoordinator } from '../session-coordinator.js'
import type { SessionTitleGuard } from '../session-title-guard.js'
import type { LarkBridgeStore } from '../store.js'
import type { TopicBoardService } from '../topics/topic-board-service.js'
import type { TopicExecution } from '../topics/topic-execution.js'
import type { TopicService } from '../topics/topic-service.js'
import type { LlmTriageService } from '../triage-service.js'
import { canAutoResumePendingTurn } from '../turn-recovery.js'
import { TurnAbortedError } from '../turn-runner.js'
import type {
  ActiveTurnSummary,
  LarkPendingTurn,
  PendingTurnInterruptKind,
  PendingTurnStatus,
} from '../types.js'

import {
  buildEffectiveBatchDecision,
  buildExecutingTurnContext,
  canSilenceTurnBatch,
  canSilenceTurnByControl,
  isEligibleForNativeCot,
  taintExecutingTurnContextForSteer,
  type ExecutingTurnContext,
  type TurnExecutionEnvelope,
} from './turn-execution-envelope.js'
import {
  clearTurnSilencedState,
  resolveTurnCancelOutcome,
  transitionTurnLifecycle,
  type DisableCancelScope,
  type TurnLifecycleState,
} from './turn-lifecycle-state.js'

export type { DisableCancelScope, ExecutingTurnContext, TurnExecutionEnvelope, TurnLifecycleState }
export {
  buildEffectiveBatchDecision,
  buildExecutingTurnContext,
  canSilenceTurnBatch,
  canSilenceTurnByControl,
  clearTurnSilencedState,
  isEligibleForNativeCot,
  resolveTurnCancelOutcome,
  transitionTurnLifecycle,
}

const ACTIVE_TURN_HEARTBEAT_PERSIST_INTERVAL_MS = 15_000

export function createTraceId(): string {
  return `tr_${randomBytes(4).toString('hex')}`
}

export function createRecalledAbortError(): TurnAbortedError {
  return new TurnAbortedError('recalled', '原消息已撤回，已取消当前轮次并停止执行')
}

export function createDisabledAbortError(scope: DisableCancelScope): TurnAbortedError {
  return new TurnAbortedError(
    'disabled',
    scope === 'bot'
      ? '智能体已停用，已取消当前轮次并停止执行'
      : '群聊响应开关已关闭，已取消当前轮次并停止执行',
  )
}

export function disabledCancelSummary(scope: DisableCancelScope, suffix: string): string {
  return `${scope === 'bot' ? '智能体已停用' : '群聊响应开关已关闭'}，${suffix}`
}

export interface InflightCancelEntry {
  readonly startedAtMs: number
  readonly humanThreadMention?: boolean
  readonly replayMentionIds?: Set<string>
  readonly botId: string
  readonly chatId: string
  readonly chatType: string
  readonly messageId: string
  readonly routeKey?: string
  readonly threadId?: string
  readonly rootId?: string
  readonly senderOpenId?: string
  readonly sessionId?: string
  readonly cotMessageId?: string
  readonly controller: AbortController
}

export function linkAbortSignals(signals: readonly (AbortSignal | undefined)[]): {
  readonly signal: AbortSignal
  readonly dispose: () => void
} {
  const controller = new AbortController()
  const activeSignals = signals.filter((s): s is AbortSignal => Boolean(s))
  const listeners: Array<{ readonly signal: AbortSignal; readonly fn: () => void }> = []

  const forward = (source: AbortSignal) => {
    if (!controller.signal.aborted) {
      controller.abort(source.reason)
    }
  }

  for (const sig of activeSignals) {
    if (sig.aborted) {
      forward(sig)
      return { signal: controller.signal, dispose: () => {} }
    }
  }

  for (const sig of activeSignals) {
    const fn = () => forward(sig)
    sig.addEventListener('abort', fn, { once: true })
    listeners.push({ signal: sig, fn })
  }

  return {
    signal: controller.signal,
    dispose: () => {
      for (const entry of listeners) {
        entry.signal.removeEventListener('abort', entry.fn)
      }
      listeners.length = 0
    },
  }
}

export interface ActiveTurnRecord {
  readonly replayMentionIds?: Set<string>
  appsRecalled?: true
  preview?: import('../apps/preview-turn.js').PreviewTurn
  previewInput?: boolean
  mergedInput?: true
  appsDelivery?: import('../apps/turn.js').AppsTurn
  answer?: import('../turn-stream-collector.js').AppsAnswerRef
  readonly id: string
  readonly traceId: string
  readonly botId: string
  readonly chatId: string
  readonly chatName?: string
  readonly messageId: string
  routeKey: string
  readonly replyMode: GroupReplyMode
  readonly trigger: string
  readonly listenerName?: string
  allowSilentEmptyReply: boolean
  /** Set when an explicit `/steer` or non-silent mid-turn supplement forbids silencing this turn. */
  silenceForbidden?: boolean
  reactionId?: string
  /** Set once explicit `/steer` already swapped the message reaction to the queued emoji. */
  queuedReactionApplied?: boolean
  readonly startedAtMs: number
  readonly transport: LarkBotTransport
  readonly inboundMsg?: LarkPendingTurn['inboundMsg']
  readonly senderName?: string
  readonly cancelController?: AbortController
  handoffTurns?: readonly RouterHandoffTurn[]
  sessionId?: string
  targetTurn?: number
  userMessageId?: string
  lastEventSeq?: number
  cotId?: string
  cotMessageId?: string
  cotController?: TurnCotController
  /**
   * Unsent substantive standalone reply buffered in this executing turn while mid-turn
   * Feishu delivery (`sendIntermediateMessages`) is disabled.
   */
  unsentSubstantiveReply?: string
  intermediateSentCount: number
  /** Only a Feishu receipt for an actual console notice counts, and only in this execution. */
  questionNoticeExecutionId?: string
  recoveryAttempts: number
  gracefulRecoveryAttempts: number
  lastActivityAtMs: number
  lastPersistedActivityAtMs: number
  interruptedAtMs?: number
  interruptKind?: PendingTurnInterruptKind
  status: PendingTurnStatus
  lifecycleState: TurnLifecycleState
  silencedByControl: boolean
  silenceReason?: string
  cancelledByRecall: boolean
  cancelledByUser: boolean
  cancelledByDisable?: DisableCancelScope
  peerCollabFinalRound?: boolean
  peerCollabHopIndex?: number
  readonly originHuman?: PeerCollabOriginHuman
  topicExecution?: TopicExecution
  immediateHandoffs?: ImmediateHandoffs
  pendingHandoff?: PendingPeerHandoff
  settled: boolean
  reactionRemoved: boolean
}

export interface InboundPipelineHost {
  readonly appsAnswers?: import('../apps/service.js').AppsService
  readonly pendingQuestionForTurn?: (sessionId: string, activeTurnId: string) => PendingQuestionDelivery | undefined
  readonly cancelQuestions?: (scope: { botId: string; chatId?: string; messageId?: string; sessionId?: string; routeKey?: string }) => number
  readonly ctx: Context
  readonly dataDir?: string
  readonly store: LarkBridgeStore
  readonly runtimes: RuntimeCatalog
  readonly connections: BotConnectionPool
  readonly sessions: SessionCoordinator
  readonly runtimeLimiter?: RuntimeConcurrencyLimiter
  readonly listenerDebounceEnabled?: boolean
  readonly listenerDebounceOverrideMs?: number
  readonly memory?: MemoryService
  readonly identity?: MemberIdentityService
  readonly triage?: LlmTriageService
  readonly peerCollab?: PeerCollabPipelineBridge
  readonly topics?: TopicService
  readonly topicBoard?: TopicBoardService
  readonly titleGuard: SessionTitleGuard
  readonly shutdownSignal: AbortSignal
  readonly isDisposed: () => boolean
  readonly isDraining?: () => boolean
  readonly onActivityChange?: () => void
  readonly onHotReloadRecoveryUpdated?: (report: HotReloadRecoveryReport) => void
  readonly onTriageRecorded?: (input: {
    readonly botId: string
    readonly chatId: string
    readonly chatType?: 'group' | 'p2p'
    readonly triageSessionId?: string
    readonly traceId?: string
    readonly senderOpenId?: string
    readonly senderUnionId?: string
    readonly senderName?: string
    readonly senderType?: 'user' | 'bot'
    readonly listenerName?: string
    readonly action: 'silent' | 'quick_reply' | 'handoff'
    readonly fallback?: boolean
    readonly errorCode?: string
    readonly provider?: string
    readonly model?: string
    readonly durationMs: number
    readonly usage?: import('@deepseek-ai/dsh-llm').TokenUsage
  }) => void
  readonly sessionWebUrl: (sessionId: string) => string
  readonly issueConsoleLoginLink?: (input: {
    readonly botId: string
    readonly botName: string
    readonly adminOpenId: string
  }) => IssuedConsoleLoginLink | undefined
}

export interface RecoveryRunContext {
  readonly admissions?: readonly import('../storage/topic-admissions.js').TopicAdmission[]
  readonly replayMentionIds?: Set<string>
  readonly mergedInput?: true
  readonly appsDelivery?: import('../apps/turn.js').AppsTurn
  readonly questionReply?: import('../ask-user-resume.js').QuestionResume
  readonly pendingTurnId: string
  readonly existingReactionId?: string
  readonly previousSessionId?: string
  /** Force SessionCoordinator to resume this persisted sessionId rather than creating a new one on config drift. */
  readonly forceResumeSessionId?: string
  readonly recoveryAttempts: number
  readonly gracefulRecoveryAttempts: number
  readonly totalRecoveryAttempts: number
  readonly previousIntermediateSentCount: number
  readonly handoffTurns?: readonly RouterHandoffTurn[]
  readonly extraImageTargets?: readonly ImageRefTarget[]
  readonly originHumanConflict?: boolean
  readonly batchSourceMsgs?: readonly InboundLarkMessage[]
  readonly peerCollabFinalRound?: boolean
  readonly peerCollabHopIndex?: number
  readonly startedAtMs: number
  /** Optional callback notifying recovery telemetry once `acquireAgent` resolves. */
  readonly onSessionAcquired?: (info: {
    readonly previousSessionId?: string
    readonly acquiredSessionId: string
    readonly isNew: boolean
  }) => void
  /** Optional callback fired once this recovery turn holds the exclusive `SessionActor` turn slot. */
  readonly onTurnSlotAcquired?: () => void
}

export interface QueuedWorkerTurnItem {
  readonly msg: InboundLarkMessage
  readonly decision: AgentDecision
  readonly activeTurn: ActiveTurnRecord
  readonly cancelController: AbortController
  readonly mediaCache: InboundMediaCache
  readonly extraImageTargets?: readonly ImageRefTarget[]
  readonly recentContextImages?: readonly RecentContextImageRef[]
  readonly prefetchedQuote?: PrefetchedQuotedMessage
  readonly traceId: string
  readonly senderName?: string
  readonly handoffTurns?: readonly RouterHandoffTurn[]
  readonly triageNote?: string
  readonly recoveryReminder?: string
  readonly originHuman?: PeerCollabOriginHuman
}

export interface DebouncedInboundItem {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly decision: AgentDecision
  readonly groupConfig: LarkGroupConfig | undefined
  readonly traceId: string
  readonly receivedAtMs: number
}

export interface DebouncedTurnRunOptions {
  readonly extraImageTargets?: readonly ImageRefTarget[]
  readonly debouncedCount?: number
  readonly startedAtMs?: number
}

export function composeDebouncedListenerUserText(
  items: ReadonlyArray<{
    readonly messageId: string
    readonly senderName?: string
    readonly senderOpenId?: string
    readonly text: string
  }>,
): string {
  if (items.length === 0) return ''
  if (items.length === 1) return items[0]!.text
  const lines = [`以下 ${items.length} 条群内连续消息在短时间内相继到达，请结合上下文统一判断并处理：`]
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    const who = item.senderName || item.senderOpenId || '成员'
    lines.push(`[${i + 1}] ${who} (message_id="${item.messageId}"): ${item.text || '[空消息]'}`)
  }
  return lines.join('\n')
}

export async function closePendingTurnOrphanCot(
  transport: LarkBotTransport | undefined,
  turn: Pick<LarkPendingTurn, 'cotId' | 'cotMessageId'>,
  reason: 'done' | 'error',
  notice?: string,
): Promise<boolean> {
  if (!transport || !turn.cotId || !turn.cotMessageId) return false
  return closeOrphanCotBubble(transport, {
    cotId: turn.cotId,
    messageId: turn.cotMessageId,
    reason,
    ...(notice ? { notice } : {}),
  })
}

export class ThreadRetiredError extends Error {
  constructor() {
    super('话题已移交或重置，已跳过未提交的消息')
  }
}

/**
 * Layer-0 shared turn state registry & cancellation control plane.
 * Owns `activeTurns`, `executingTurnBySession`, `recalledMessages`, and
 * `inflightCancels` so execution, triage, reply delivery, and recovery
 * collaborators stay acyclic.
 */
export class TurnStateRegistry {
  readonly activeTurns = new Map<string, ActiveTurnRecord>()
  readonly executingTurnBySession = new Map<string, ExecutingTurnContext>()
  private readonly recalledMessages: MessageRecalls
  // A natural question may turn into a apps much later. Remember only its
  // controller until the turn ends, without cancelling ordinary replies.
  private readonly withdrawnSources = new WeakSet<AbortController>()
  // Keep the live receipt through final delivery, after claimActiveTurn
  // removes the record from activeTurns but before the caller untracks it.
  private readonly appsInputs = new WeakMap<AbortController, () => RoutingApps | undefined>()
  private readonly inflightCancels = new Set<InflightCancelEntry>()
  // Admission ends at submission. Retiring a route must not cancel a running agent.
  private readonly threadAdmissions = new WeakMap<AbortSignal, AbortController>()

  constructor(private readonly host: InboundPipelineHost) {
    this.recalledMessages = host?.appsAnswers?.recalls ?? new MessageRecalls()
  }

  getExecutingTurnContext(sessionId: string): ExecutingTurnContext | undefined {
    const sid = sessionId.trim()
    return sid ? this.executingTurnBySession.get(sid) : undefined
  }

  /**
   * Transfers ownership of an in-flight turn's initial reaction on a topic root message
   * to `TopicService` (e.g. when Turn 1 enters `waiting` before reply delivery), marking
   * `reactionRemoved = true` so turn-end cleanup will not double-remove or race with it.
   */
  claimActiveTurnReaction(input: {
    readonly sessionId: string
    readonly botId: string
    readonly messageId: string
  }): { readonly reactionId: string } | undefined {
    const sid = input.sessionId.trim()
    const botId = input.botId.trim()
    const messageId = input.messageId.trim()
    if (!sid || !botId || !messageId) return undefined
    for (const turn of this.activeTurns.values()) {
      if (
        turn.settled ||
        turn.reactionRemoved ||
        !turn.reactionId ||
        turn.sessionId !== sid ||
        turn.botId !== botId ||
        turn.messageId !== messageId
      ) {
        continue
      }
      const reactionId = turn.reactionId
      turn.reactionRemoved = true
      return { reactionId }
    }
    return undefined
  }

  liveTopicMembers(target: TopicExecution | undefined, items: readonly QueuedWorkerTurnItem[]): QueuedWorkerTurnItem[] {
    if (!target || this.host.isDisposed() || this.isBatchUserCancelled(items)) return []
    return items.filter(item => this.isLiveTopicMember(target, item.activeTurn))
  }

  private isLiveTopicMember(target: TopicExecution, turn: ActiveTurnRecord): boolean {
    const execution = turn.topicExecution
    return Boolean(execution?.isLive() &&
      execution.topic.chatId === target.topic.chatId &&
      execution.topic.topicAnchor === target.topic.topicAnchor &&
      !turn.cancelledByRecall && !turn.cancelledByUser && !turn.cancelledByDisable &&
      !turn.cancelController?.signal.aborted && !this.isMessageRecalled(turn.botId, turn.messageId, Date.now(), turn.chatId))
  }

  registerExecutingTurnContext(
    sessionId: string,
    ctx: ExecutingTurnContext,
  ): () => void {
    const sid = sessionId.trim()
    if (!sid) return () => {}
    const executionId = ctx.executionId ?? randomUUID()
    const ids = ctx.activeTurnIds
    const lastId = ids?.at(-1)
    const target = lastId && this.activeTurns.get(lastId)?.topicExecution
    const stored: ExecutingTurnContext = ctx.executionId === executionId ? ctx : { ...ctx, executionId }
    if (target && ids) {
      // Inspect only this execution's members, never queued follow-ups sharing its session.
      stored.hasLiveTopicMember = () => !stored.cancelSignal?.aborted && ids.some(id => {
        const turn = this.activeTurns.get(id)
        return turn && !turn.settled && this.isLiveTopicMember(target, turn)
      })
    }
    this.executingTurnBySession.set(sid, stored)
    return () => {
      if (this.executingTurnBySession.get(sid)?.executionId === executionId) {
        this.executingTurnBySession.delete(sid)
      }
    }
  }

  registerEphemeralExecutingContext(
    sessionId: string,
    ctx: ExecutingTurnContext,
  ): () => void {
    return this.registerExecutingTurnContext(sessionId, ctx)
  }

  updateExecutingTurnRouting(
    sessionId: string,
    executionId: string | undefined,
    patch: {
      readonly routeKey?: string
      readonly threadId?: string
      readonly rootId?: string
      readonly replyToMessageId?: string
      readonly replyInThread?: boolean
    },
  ): void {
    const sid = sessionId.trim()
    if (!sid) return
    const current = this.executingTurnBySession.get(sid)
    if (!current) return
    if (executionId && current.executionId !== executionId) return
    if (patch.routeKey !== undefined) current.routeKey = patch.routeKey
    if (patch.threadId !== undefined) current.threadId = patch.threadId
    if (patch.rootId !== undefined) current.rootId = patch.rootId
    if (patch.replyToMessageId !== undefined) current.replyToMessageId = patch.replyToMessageId
    if (patch.replyInThread !== undefined) current.replyInThread = patch.replyInThread
  }

  /**
   * Taints the live `ExecutingTurnContext` with a mid-turn steer sender before
   * injection so a non-admin or bot steer cannot inherit admin CLI privileges,
   * while preserving `executionId` so turn teardown still unregisters cleanly.
   */
  taintExecutingTurnForSteer(
    sessionId: string,
    msg: Pick<InboundLarkMessage, 'senderType' | 'senderOpenId' | 'senderUnionId'>,
  ): () => void {
    const sid = sessionId.trim()
    if (!sid) return () => {}
    const prev = this.executingTurnBySession.get(sid)
    if (!prev) return () => {}

    const { tainted, restoreOn } = taintExecutingTurnContextForSteer(prev, msg, (query) =>
      this.host.identity?.resolveCanonicalMemberId(query).unionId,
    )
    // The driver can emit steered text before its acknowledgement or user/message.
    for (const turn of this.resolveExecutingActiveTurns(sid)) void turn.preview?.stop()
    this.executingTurnBySession.set(sid, tainted)
    return () => {
      const current = this.executingTurnBySession.get(sid)
      if (current !== tainted) return
      this.executingTurnBySession.set(sid, restoreOn(current))
    }
  }

  hasUnsettledTurnForSession(sessionId: string): boolean {
    const sid = sessionId.trim()
    if (!sid) return false
    for (const turn of this.activeTurns.values()) {
      if (!turn.settled && turn.sessionId === sid) return true
    }
    return false
  }

  /**
   * Resolves ONLY the unsettled `ActiveTurnRecord` entries belonging to the batch
   * currently executing on `sessionId`, strictly excluding follow-up turns waiting
   * behind the session slot lock.
   */
  resolveExecutingActiveTurns(sessionId: string): ActiveTurnRecord[] {
    const sid = sessionId.trim()
    if (!sid) return []
    const execCtx = this.executingTurnBySession.get(sid)
    const ids = execCtx?.activeTurnIds
    if (!ids || ids.length === 0) return []
    const matched: ActiveTurnRecord[] = []
    for (const id of ids) {
      const turn = this.activeTurns.get(id)
      if (!turn || turn.settled) continue
      if (turn.sessionId && turn.sessionId !== sid) continue
      matched.push(turn)
    }
    return matched
  }

  getSessionCancelSignal(sessionId: string): AbortSignal | undefined {
    const sid = sessionId.trim()
    if (!sid) return undefined
    const execCtx = this.executingTurnBySession.get(sid)
    if (execCtx?.cancelSignal) return execCtx.cancelSignal
    for (const turn of this.resolveExecutingActiveTurns(sid)) {
      if (turn.cancelController) {
        return turn.cancelController.signal
      }
    }
    return undefined
  }

  countActiveUnsettled(): number {
    let active = 0
    for (const turn of this.activeTurns.values()) {
      if (!turn.settled) active += 1
    }
    return active
  }

  listActiveTurnSummaries(nowMs = Date.now()): ActiveTurnSummary[] {
    const out: ActiveTurnSummary[] = []
    for (const turn of this.activeTurns.values()) {
      if (turn.settled) continue
      const lastActivityAtMs = turn.lastActivityAtMs || turn.startedAtMs
      out.push({
        id: turn.id,
        botId: turn.botId,
        chatId: turn.chatId,
        ...(turn.chatName ? { chatName: turn.chatName } : {}),
        messageId: turn.messageId,
        routeKey: turn.routeKey,
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
        trigger: turn.trigger,
        startedAtMs: turn.startedAtMs,
        lastActivityAtMs,
        idleSec: Math.max(0, Math.round((nowMs - lastActivityAtMs) / 1000)),
        willAutoResume: canAutoResumePendingTurn(turn, nowMs, { phase: 'shutdown' }),
      })
    }
    return out.sort((a, b) => a.startedAtMs - b.startedAtMs)
  }

  markSessionTurnSilent(
    sessionId: string,
    reason?: string,
    options?: { readonly force?: boolean },
  ): {
    readonly matched: boolean
    readonly turnId?: string
    readonly allowSilent: boolean
    readonly blockedByUnsentReply?: boolean
    readonly unsentReplyText?: string
  } {
    const matching = this.resolveExecutingActiveTurns(sessionId)
    if (matching.length === 0) return { matched: false, allowSilent: false }
    const first = matching[0]!
    if (matching.some((turn) => !canSilenceTurnByControl(turn))) {
      return { matched: true, turnId: first.id, allowSilent: false }
    }
    if (!options?.force) {
      const totalIntermediateSent = matching.reduce((sum, turn) => sum + turn.intermediateSentCount, 0)
      const unsentReplyText = matching
        .find((turn) => Boolean(turn.unsentSubstantiveReply?.trim()))
        ?.unsentSubstantiveReply?.trim()
      if (totalIntermediateSent === 0 && unsentReplyText) {
        return {
          matched: true,
          turnId: first.id,
          allowSilent: true,
          blockedByUnsentReply: true,
          unsentReplyText,
        }
      }
    }
    const trimmedReason = reason?.trim()
    for (const turn of matching) {
      void turn.preview?.stop()
      transitionTurnLifecycle(turn, 'silenced', {
        ...(trimmedReason ? { silenceReason: trimmedReason } : {}),
      })
    }
    return { matched: true, turnId: first.id, allowSilent: true }
  }

  clearSessionTurnSilent(sessionId: string): boolean {
    let cleared = false
    for (const turn of this.resolveExecutingActiveTurns(sessionId)) {
      if (clearTurnSilencedState(turn)) {
        cleared = true
      }
    }
    return cleared
  }

  /**
   * Ensures an in-flight executing session turn cannot silently drop its reply after a
   * non-silent mid-turn steering supplement (e.g. explicit `/steer` or `@mention`) arrives.
   */
  markSessionTurnsNonSilent(sessionId: string): void {
    for (const turn of this.resolveExecutingActiveTurns(sessionId)) {
      turn.allowSilentEmptyReply = false
      turn.silenceForbidden = true
      clearTurnSilencedState(turn)
    }
  }

  stagePendingHandoff(
    sessionId: string,
    handoff: PendingPeerHandoff,
  ): {
    readonly matched: boolean
    readonly finalRoundBlocked: boolean
    readonly turnId?: string
  } {
    const matching = this.resolveExecutingActiveTurns(sessionId)
    if (matching.length === 0) return { matched: false, finalRoundBlocked: false }
    if (matching.some((t) => t.peerCollabFinalRound)) {
      return { matched: true, finalRoundBlocked: true, turnId: matching[0]!.id }
    }
    // Stage onto the latest active turn in the executing batch; repeated calls replace the previous draft.
    matching.sort((a, b) => a.startedAtMs - b.startedAtMs)
    const target = matching[matching.length - 1]!
    for (const turn of matching) {
      const hadHandoff = Boolean(turn.pendingHandoff)
      turn.pendingHandoff = undefined
      if (hadHandoff && turn !== target) {
        this.persistActiveTurn(turn)
      }
    }
    target.pendingHandoff = handoff
    this.persistActiveTurn(target)
    return { matched: true, finalRoundBlocked: false, turnId: target.id }
  }

  isSessionInFinalCollabRound(sessionId: string): boolean {
    for (const turn of this.resolveExecutingActiveTurns(sessionId)) {
      if (turn.peerCollabFinalRound) {
        return true
      }
    }
    return false
  }

  listActiveChatListeners(
    botId: string,
    chatId: string,
    excludeMessageId: string,
    nowMs = Date.now(),
  ): TriageActiveListenerSummary[] {
    const out: Array<TriageActiveListenerSummary & { readonly startedAtMs: number }> = []
    for (const turn of this.activeTurns.values()) {
      if (turn.settled) continue
      if (turn.botId !== botId || turn.chatId !== chatId) continue
      if (turn.trigger !== 'listener') continue
      if (turn.messageId === excludeMessageId) continue
      const rawPreview =
        turn.inboundMsg?.text?.trim() ||
        (turn.inboundMsg && turn.inboundMsg.imageKeys.length > 0 ? '[图片消息]' : '[监听消息]')
      const cleanPreview = rawPreview.replace(/\s+/g, ' ').trim()
      out.push({
        ...(turn.senderName ? { senderName: turn.senderName } : {}),
        preview: cleanPreview.length > 80 ? `${cleanPreview.slice(0, 80)}…` : cleanPreview,
        elapsedSec: Math.max(0, Math.round((nowMs - turn.startedAtMs) / 1000)),
        startedAtMs: turn.startedAtMs,
      })
    }
    return out
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .slice(0, 3)
      .map(({ startedAtMs: _ignore, ...rest }) => rest)
  }

  isMessageRecalled(botId: string, messageId: string, nowMs = Date.now(), chatId?: string): boolean {
    return this.recalledMessages.has(botId, messageId, nowMs, chatId)
  }

  markMessageRecalled(botId: string, messageId: string, nowMs = Date.now()): boolean {
    return this.recalledMessages.mark(botId, messageId, nowMs)
  }

  isAppsTurnRecalled(turn: AppsRecord): boolean {
    const source = appsSource(turn)
    if (!source || !isPinnedApps(source.apps)) return false
    if (!turn.appsRecalled && !turn.inboundMsg?.appsSourceRecalled &&
        !(turn.cancelController && this.withdrawnSources.has(turn.cancelController)) &&
        !this.host.store.pendingAppsSourceRecalled?.(turn.id) &&
        !this.host.appsAnswers?.hasRecalled?.(source.msg,
          appsSourceIds(source, 'lifecycleState' in turn ? this.host.appsAnswers.retirements : undefined))) return false
    if ('lifecycleState' in turn) turn.appsRecalled = true
    this.host.store.retireAppsTurn?.(turn.id)
    return true
  }

  // Before arbitration the message is cancellable, but is not a participating mention.
  trackInboundWait(bot: LarkBotConfig, msg: InboundLarkMessage) {
    const controller = new AbortController()
    const scope = msg.rootId ?? msg.threadId ?? msg.messageId
    const untrack = this.trackInflightController(bot.id, msg.chatId, msg.chatType, msg.messageId, controller, {
      routeKey: buildRouteKey(bot.larkAppId, msg.chatId, scope),
      threadId: msg.threadId,
      rootId: msg.rootId,
      senderOpenId: msg.senderOpenId,
    })
    const admission = this.threadAdmissionSignal(controller.signal)
    return {
      signal: AbortSignal.any([this.host.shutdownSignal, controller.signal, admission]),
      retired: () => admission.aborted,
      untrack,
    }
  }

  trackInflightController(
    botId: string,
    chatId: string,
    chatType: string,
    messageId: string,
    controller: AbortController,
    meta?: {
      readonly appsTurn?: AppsRecord
      readonly routingApps?: RoutingApps
      readonly humanThreadMention?: boolean
      readonly replayMentionIds?: Set<string>
      readonly routeKey?: string
      readonly threadId?: string
      readonly rootId?: string
      readonly senderOpenId?: string
      readonly sessionId?: string
      readonly cotMessageId?: string
    },
  ): () => void {
    // The cancellation entry and shutdown snapshot share the same live set.
    const replayMentionIds = meta?.replayMentionIds
    if (replayMentionIds) {
      for (const id of replayMentionIds) {
        if (this.isMessageRecalled(botId, id, Date.now(), chatId)) replayMentionIds.delete(id)
      }
    }
    const entry: InflightCancelEntry = {
      startedAtMs: Date.now(),
      humanThreadMention: meta?.humanThreadMention,
      replayMentionIds,
      botId,
      chatId,
      chatType,
      messageId,
      ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta?.cotMessageId ? { cotMessageId: meta.cotMessageId } : {}),
      ...(meta?.routeKey ? { routeKey: meta.routeKey } : {}),
      ...(meta?.threadId ? { threadId: meta.threadId } : {}),
      ...(meta?.rootId ? { rootId: meta.rootId } : {}),
      ...(meta?.senderOpenId ? { senderOpenId: meta.senderOpenId } : {}),
      controller,
    }
    const source = meta?.routingApps
    const previous = meta?.appsTurn
    if (previous) this.appsInputs.set(controller, () => appsSource(previous))
    else if (source) this.appsInputs.set(controller, () => source)
    if (source && this.host.appsAnswers?.hasRecalled?.(source.msg, appsSourceIds(source))) {
      this.withdrawnSources.add(controller)
      if (isPinnedApps(source.apps)) controller.abort(createRecalledAbortError())
    }
    this.inflightCancels.add(entry)
    return () => {
      this.appsInputs.delete(controller)
      this.inflightCancels.delete(entry)
    }
  }

  // Let running work settle, but never reuse its mention, late quick reply or restart snapshot.
  retireThread(
    botId: string, chatId: string, routes: ReadonlySet<string>, threadId?: string, keepSessionId?: string,
  ): void {
    for (const entry of this.inflightCancels) {
      if (entry.botId !== botId || entry.chatId !== chatId || (keepSessionId && entry.sessionId === keepSessionId)) continue
      const matches = entry.threadId && threadId
        ? entry.threadId === threadId
        : entry.routeKey && routes.has(entry.routeKey)
      if (matches) this.admissionController(entry.controller.signal).abort(new ThreadRetiredError())
    }
    for (const turn of this.activeTurns.values()) {
      if (turn.botId === botId && turn.chatId === chatId && this.isThreadRetired(turn.cancelController?.signal)) {
        this.persistActiveTurn(turn)
      }
    }
    // A cold replay can still be inspecting its snapshot, before it owns a controller.
    // Claim the pending row so its next membership check also sees the retirement.
    for (const turn of this.host.store.listPendingTurns({ botId, chatId })) {
      const msg = turn.inboundMsg
      if (turn.botId !== botId || turn.chatId !== chatId || turn.trigger === 'p2p' || msg?.chatType === 'p2p' ||
          (keepSessionId && turn.sessionId === keepSessionId && !msg?.threadRetired)) continue
      const matches = msg?.threadId && threadId ? msg.threadId === threadId : routes.has(turn.routeKey)
      if (matches) this.retirePendingThreadTurn(turn)
    }
  }

  retirePendingThreadTurn(turn: LarkPendingTurn): void {
    if (this.activeTurns.has(turn.id) || !this.host.store.deletePendingTurn(turn.id)) return
    const { botId, chatId, messageId, reactionId } = turn
    const transport = this.host.connections.getTransport(botId)
    const summary = '话题已移交或重置，已跳过旧会话恢复'
    if (transport && reactionId && !this.host.topics?.isManagedStatusReaction(botId, messageId, reactionId)) {
      void transport.removeReaction(messageId, reactionId).catch(() => {
        this.host.ctx.logger.warn('[workmate] 清理旧话题的待恢复消息表情失败')
      })
    }
    if (transport && turn.cotId && turn.cotMessageId) {
      void closePendingTurnOrphanCot(transport, turn, 'error', summary).then(closed => {
        if (!closed) this.host.ctx.logger.warn('[workmate] 关闭旧话题的待恢复进度卡失败')
      })
    }
    this.host.store.recordEvent({
      botId, chatId, chatName: turn.chatName, routeKey: turn.routeKey, sessionId: turn.sessionId,
      traceId: turn.traceId, kind: 'lifecycle', summary,
    })
  }

  private admissionController(source: AbortSignal): AbortController {
    let controller = this.threadAdmissions.get(source)
    if (!controller) {
      controller = new AbortController()
      this.threadAdmissions.set(source, controller)
    }
    return controller
  }

  threadAdmissionSignal(source: AbortSignal): AbortSignal {
    return this.admissionController(source).signal
  }

  isThreadRetired(signal?: AbortSignal): boolean {
    return !!signal && this.threadAdmissions.get(signal)?.signal.aborted === true
  }

  listInflightCancels(): readonly InflightCancelEntry[] {
    return [...this.inflightCancels]
  }

  getDisabledScope(
    botId: string,
    chatType: string,
    chatId: string,
  ): DisableCancelScope | undefined {
    const currentBot = this.host.store.getBot(botId)
    if (!currentBot || !currentBot.enabled) return 'bot'
    if (chatType === 'group') {
      const currentGroup =
        typeof this.host.store.getEffectiveGroup === 'function'
          ? this.host.store.getEffectiveGroup(botId, chatId)
          : this.host.store.getGroup(botId, chatId)
      if (!isGroupEnabled(currentBot, currentGroup)) return 'group'
    }
    return undefined
  }

  isSignalDisabled(signal?: AbortSignal): boolean {
    return Boolean(
      signal?.aborted &&
        signal.reason instanceof TurnAbortedError &&
        signal.reason.kind === 'disabled',
    )
  }

  isSignalUserCancelled(signal?: AbortSignal): boolean {
    return Boolean(
      signal?.aborted &&
        signal.reason instanceof TurnAbortedError &&
        signal.reason.kind === 'user',
    )
  }

  isTurnUserCancelled(
    item: Pick<QueuedWorkerTurnItem, 'activeTurn' | 'cancelController'>,
  ): boolean {
    return (
      Boolean(item.activeTurn.cancelledByUser) ||
      this.isSignalUserCancelled(item.cancelController.signal)
    )
  }

  isBatchUserCancelled(
    items: readonly Pick<QueuedWorkerTurnItem, 'activeTurn' | 'cancelController'>[],
  ): boolean {
    return items.some((item) => this.isTurnUserCancelled(item))
  }

  getTurnDisabledScope(
    botId: string,
    item: Pick<QueuedWorkerTurnItem, 'msg' | 'activeTurn'>,
  ): DisableCancelScope | undefined {
    return (
      item.activeTurn.cancelledByDisable ??
      this.getDisabledScope(botId, item.msg.chatType, item.msg.chatId)
    )
  }

  getBatchDisabledScope(
    botId: string,
    items: readonly Pick<QueuedWorkerTurnItem, 'msg' | 'activeTurn'>[],
  ): DisableCancelScope | undefined {
    for (const item of items) {
      const scope = this.getTurnDisabledScope(botId, item)
      if (scope) return scope
    }
    return undefined
  }

  isTurnRecalled(
    botId: string,
    item: Pick<QueuedWorkerTurnItem, 'msg' | 'activeTurn' | 'cancelController'>,
  ): boolean {
    if (item.activeTurn.cancelledByRecall || this.isMessageRecalled(botId, item.msg.messageId, Date.now(), item.msg.chatId)) {
      return true
    }
    return (
      item.cancelController.signal.aborted &&
      !item.activeTurn.cancelledByDisable &&
      !this.isSignalDisabled(item.cancelController.signal) &&
      !this.isTurnUserCancelled(item)
    )
  }

  /**
   * Links per-item cancel controllers of a coalesced batch into a single batch
   * cancel signal: disable and explicit user `/stop` aborts fire immediately,
   * whereas recall only aborts when every member in the batch has been recalled.
   */
  createBatchCancelBinding(
    botId: string,
    getBatchItems: () => readonly QueuedWorkerTurnItem[],
  ): { readonly signal: AbortSignal; readonly dispose: () => void } {
    const batchCancelController = new AbortController()
    const cancelListeners: Array<{ readonly signal: AbortSignal; readonly fn: () => void }> = []
    const evaluate = (source: AbortSignal) => {
      if (batchCancelController.signal.aborted) return
      if (this.isSignalDisabled(source) || this.isSignalUserCancelled(source)) {
        batchCancelController.abort(source.reason)
        return
      }
      if (getBatchItems().every((i) => this.isTurnRecalled(botId, i))) {
        batchCancelController.abort(source.reason)
      }
    }
    for (const item of getBatchItems()) {
      const sig = item.cancelController.signal
      if (sig.aborted) {
        evaluate(sig)
      } else {
        const fn = () => evaluate(sig)
        sig.addEventListener('abort', fn, { once: true })
        cancelListeners.push({ signal: sig, fn })
      }
    }
    return {
      signal: batchCancelController.signal,
      dispose: () => {
        for (const entry of cancelListeners) {
          entry.signal.removeEventListener('abort', entry.fn)
        }
        cancelListeners.length = 0
      },
    }
  }

  cancelDisabledTurns(
    botId: string,
    chatId: string | undefined,
    listenerDebounce: ListenerDebounceBuffer<DebouncedInboundItem>,
  ): number {
    if (this.host.isDisposed()) return 0
    const normalizedBotId = botId.trim()
    const normalizedChatId = chatId?.trim() || undefined
    if (!normalizedBotId) return 0

    let cancelled = 0
    const abortedControllers = new Set<AbortController>()

    const droppedDebounced = listenerDebounce.cancelScope(normalizedBotId, normalizedChatId)
    if (droppedDebounced > 0) {
      cancelled += droppedDebounced
      this.host.onActivityChange?.()
    }

    for (const turn of this.activeTurns.values()) {
      if (turn.settled || turn.botId !== normalizedBotId) continue
      if (normalizedChatId && turn.chatId !== normalizedChatId) continue
      const chatType = turn.inboundMsg?.chatType ?? (turn.trigger === 'p2p' ? 'p2p' : 'group')
      const scope = this.getDisabledScope(turn.botId, chatType, turn.chatId)
      if (!scope) continue
      const hadHandoff = Boolean(turn.pendingHandoff)
      transitionTurnLifecycle(turn, 'cancelled_disable', { disableScope: scope })
      if (hadHandoff) {
        this.persistActiveTurn(turn)
      }
      cancelled += 1
      if (turn.cancelController && !turn.cancelController.signal.aborted) {
        abortedControllers.add(turn.cancelController)
        turn.cancelController.abort(createDisabledAbortError(scope))
      }
    }

    for (const entry of [...this.inflightCancels]) {
      if (entry.botId !== normalizedBotId) continue
      if (normalizedChatId && entry.chatId !== normalizedChatId) continue
      if (abortedControllers.has(entry.controller) || entry.controller.signal.aborted) continue
      const scope = this.getDisabledScope(entry.botId, entry.chatType, entry.chatId)
      if (!scope) continue
      cancelled += 1
      abortedControllers.add(entry.controller)
      entry.controller.abort(createDisabledAbortError(scope))
    }

    const activeTurnIds = new Set(this.activeTurns.keys())
    const transport = this.host.connections.getTransport(normalizedBotId)
    for (const pending of this.host.store.listPendingTurns()) {
      if (pending.botId !== normalizedBotId) continue
      if (normalizedChatId && pending.chatId !== normalizedChatId) continue
      if (activeTurnIds.has(pending.id)) continue
      const chatType = pending.inboundMsg?.chatType ?? (pending.trigger === 'p2p' ? 'p2p' : 'group')
      const scope = this.getDisabledScope(pending.botId, chatType, pending.chatId)
      if (!scope) continue
      cancelled += 1
      this.host.store.deletePendingTurn(pending.id, 'interrupted')
      if (pending.reactionId && transport) {
        void transport.removeReaction(pending.messageId, pending.reactionId).catch(() => {})
      }
      if (pending.cotId && pending.cotMessageId && transport) {
        void closePendingTurnOrphanCot(
          transport,
          pending,
          'error',
          disabledCancelSummary(scope, '已取消执行'),
        )
      }
      this.host.store.recordEvent({
        botId: pending.botId,
        chatId: pending.chatId,
        ...(pending.chatName ? { chatName: pending.chatName } : {}),
        routeKey: pending.routeKey,
        ...(pending.sessionId ? { sessionId: pending.sessionId } : {}),
        ...(pending.traceId ? { traceId: pending.traceId } : {}),
        kind: 'lifecycle',
        summary: disabledCancelSummary(scope, '已取消待恢复轮次'),
      })
    }

    if (cancelled > 0) {
      this.host.ctx.logger.info(
        `[workmate][bot=${normalizedBotId}]${normalizedChatId ? `[chat=${normalizedChatId}]` : ''} scope disabled; cancelled ${cancelled} in-flight/queued turn(s)`,
      )
    }
    return cancelled
  }

  handleMessageRecalled(
    botId: string,
    transport: LarkBotTransport,
    event: RecalledLarkMessageEvent,
    listenerDebounce: ListenerDebounceBuffer<DebouncedInboundItem>,
  ): void {
    // stop() stops intake before it awaits the last snapshot. The current
    // connection can still deliver recalls until it is detached.
    const stopping = this.host.isDisposed()
    if (stopping && (!this.host.store.isOpen || this.host.connections.getTransport(botId) !== transport)) return
    if (!this.host.connections.isActiveTransport(botId, transport)) return
    const messageId = event.messageId.trim()
    if (!messageId) return

    const chatId = event.chatId?.trim() || undefined
    const scope = this.host.appsAnswers?.revokeSource(botId, messageId, chatId, event.recallType ?? 'unknown')
    const appsChat = scope?.chatId ?? chatId
    // An administrator withdrawal cannot be an echo of the author's own DELETE.
    const deleting = event.recallType === 'group_admin' ? undefined : this.host.appsAnswers?.retirements
    const firstSeen = !stopping && (scope?.firstSeen ??
      this.recalledMessages.mark(botId, messageId, Date.now(), chatId))
    const matches = (item: Pick<InflightCancelEntry, 'botId' | 'messageId' | 'chatId'>) =>
      item.botId === botId && item.messageId === messageId && (!chatId || item.chatId === chatId)
    const reason = createRecalledAbortError()
    const handoffs: ActiveTurnRecord[] = []
    let matchedAny = false

    // Complete cancellation before touching persisted handoffs, waiting questions or audit rows.
    for (const turn of this.activeTurns.values()) {
      if (turn.settled) continue
      const source = appsSource(turn)
      if (matchesAppsSource(source, botId, messageId, appsChat, deleting)) {
        if (turn.cancelController) this.withdrawnSources.add(turn.cancelController)
        if (isPinnedApps(source?.apps)) {
          turn.appsRecalled = true
          turn.cancelController?.abort(reason)
          matchedAny = true
        }
      }
      if (!firstSeen || !matches(turn)) continue
      matchedAny = true
      if (turn.pendingHandoff) handoffs.push(turn)
      transitionTurnLifecycle(turn, 'cancelled_recall')
      turn.cancelController?.abort(reason)
    }
    for (const entry of [...this.inflightCancels]) {
      // Retire the original mention for this replay even after the recall cache expires.
      if (entry.botId === botId && (!chatId || entry.chatId === chatId)) entry.replayMentionIds?.delete(messageId)
      const source = this.appsInputs.get(entry.controller)?.()
      const affected = matchesAppsSource(source, botId, messageId, appsChat, deleting)
      if (affected) this.withdrawnSources.add(entry.controller)
      if (!(firstSeen && matches(entry)) && !(affected && isPinnedApps(source?.apps))) continue
      matchedAny = true
      entry.controller.abort(reason)
    }

    const pending = this.recallCleanup('读取待恢复轮次', () => this.host.store.listPendingTurns())
    // A recall can arrive after the last shutdown snapshot or before recovery starts.
    for (const turn of pending ?? []) {
      const msg = turn.inboundMsg
      if (turn.botId !== botId || (chatId && turn.chatId !== chatId) || !Array.isArray(msg?.replayMentionIds) ||
          !msg.replayMentionIds.includes(messageId)) continue
      const replayMentionIds = msg.replayMentionIds.filter(id => id !== messageId)
      this.recallCleanup('撤销合批点名', () => this.host.store.upsertPendingTurn({
        ...turn, inboundMsg: { ...msg, replayMentionIds },
      }))
    }
    const retiredApps = this.retirePendingApps(pending ?? [], botId, messageId, appsChat, deleting)
    if (retiredApps.size) matchedAny = true
    if (!firstSeen) return
    const buffered = listenerDebounce.cancelMessage(botId, messageId, chatId)
    this.recallCleanup('取消关联提问', () => this.host.cancelQuestions?.({ botId, chatId, messageId }))
    this.recallCleanup('清理分流上下文', () => this.host.triage?.context.removeMessage(messageId))
    for (const turn of handoffs) this.recallCleanup('清理待交棒记录', () => this.persistActiveTurn(turn))
    if (buffered) {
      matchedAny = true
      this.host.onActivityChange?.()
      this.recallCleanup('记录防抖取消', () => this.host.store.recordEvent({
        botId, chatId, kind: 'lifecycle', summary: '原消息已撤回，已取消防抖缓冲中的监听消息',
      }))
    }

    for (const turn of pending ?? []) {
      if (!matches(turn) || this.activeTurns.has(turn.id) || retiredApps.has(turn.id)) continue
      const deleted = this.recallCleanup('删除待恢复轮次', () => this.host.store.deletePendingTurn(turn.id))
      if (!deleted) continue
      matchedAny = true
      if (turn.cotId && turn.cotMessageId) {
        void closePendingTurnOrphanCot(transport, turn, 'error', '原消息已撤回，已取消执行')
      }
      this.recallCleanup('记录待恢复轮次取消', () => this.host.store.recordEvent({
        botId, chatId: turn.chatId,
        ...(turn.chatName ? { chatName: turn.chatName } : {}),
        routeKey: turn.routeKey,
        ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
        ...(turn.traceId ? { traceId: turn.traceId } : {}),
        kind: 'lifecycle',
        summary: '原消息已撤回，已取消待恢复轮次',
      }))
    }

    if (matchedAny) this.host.ctx.logger.info('[workmate] 原消息已撤回，已取消关联轮次')
  }

  private retirePendingApps(pending: readonly LarkPendingTurn[], bot: string, id: string, chat?: string,
    deleting?: PreviewRetirements) {
    const confirmed = new Set<string>()
    const undecided: string[] = []
    for (const turn of pending) {
      const source = appsSource(this.activeTurns.get(turn.id) ?? turn)
      if (!source || !matchesAppsSource(source, bot, id, chat, deleting)) continue
      if (isPinnedApps(source.apps)) {
        confirmed.add(turn.id)
      } else if (!source.apps && !turn.inboundMsg?.mergedInput && source.msg.senderType === 'user' &&
          ['mention', 'active-thread', 'p2p'].includes(turn.trigger)) {
        undecided.push(turn.id)
      }
    }
    if (confirmed.size || undecided.length) {
      this.recallCleanup('清理已撤回Apps', () => this.host.store.recallPendingApps([...confirmed], undecided))
    }
    return confirmed
  }

  private recallCleanup<T>(action: string, run: () => T): T | undefined {
    try {
      return run()
    } catch {
      // Keep processing independent cleanup steps even if storage remains read-only.
      this.host.ctx.logger.warn(`[workmate] 原消息已撤回，${action}失败`)
    }
  }

  touchActiveTurnActivity(record: ActiveTurnRecord, nowMs = Date.now()): void {
    if (record.settled || this.host.isDisposed()) return
    record.lastActivityAtMs = nowMs
    if (nowMs - record.lastPersistedActivityAtMs >= ACTIVE_TURN_HEARTBEAT_PERSIST_INTERVAL_MS) {
      record.lastPersistedActivityAtMs = nowMs
      this.persistActiveTurn(record)
    }
  }

  settleDisabledTurn(
    record: ActiveTurnRecord,
    scope: DisableCancelScope,
    summary: string,
  ): void {
    transitionTurnLifecycle(record, 'cancelled_disable', { disableScope: scope })
    if (!this.claimActiveTurn(record)) return
    this.host.store.recordEvent({
      botId: record.botId,
      chatId: record.chatId,
      ...(record.chatName ? { chatName: record.chatName } : {}),
      routeKey: record.routeKey,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      traceId: record.traceId,
      durationMs: Date.now() - record.startedAtMs,
      kind: 'lifecycle',
      summary,
    })
  }

  settleRecalledTurn(record: ActiveTurnRecord, summary: string): void {
    transitionTurnLifecycle(record, 'cancelled_recall')
    if (!this.claimActiveTurn(record)) return
    this.recallCleanup('记录撤回轮次', () => this.host.store.recordEvent({
      botId: record.botId,
      chatId: record.chatId,
      ...(record.chatName ? { chatName: record.chatName } : {}),
      routeKey: record.routeKey,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      traceId: record.traceId,
      durationMs: Date.now() - record.startedAtMs,
      kind: 'lifecycle',
      summary,
    }))
  }

  settleUserCancelledTurn(record: ActiveTurnRecord, summary: string): void {
    transitionTurnLifecycle(record, 'cancelled_user')
    if (!this.claimActiveTurn(record)) return
    this.host.store.recordEvent({
      botId: record.botId,
      chatId: record.chatId,
      ...(record.chatName ? { chatName: record.chatName } : {}),
      routeKey: record.routeKey,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      traceId: record.traceId,
      durationMs: Date.now() - record.startedAtMs,
      kind: 'lifecycle',
      summary,
    })
  }

  suspendSingleTurnForRestart(
    record: ActiveTurnRecord,
    nowMs = Date.now(),
    options: { readonly preserveLiveAgents?: boolean } = {},
  ): void {
    if (record.settled) return
    if (this.isAppsTurnRecalled(record)) {
      transitionTurnLifecycle(record, 'cancelled_recall', { settle: true })
      this.activeTurns.delete(record.id)
      this.host.onActivityChange?.()
      return
    }
    const preserveLiveAgents = Boolean(options.preserveLiveAgents)
    transitionTurnLifecycle(record, 'suspended_reload', { settle: true })
    record.status = 'interrupted'
    record.interruptedAtMs = nowMs
    record.interruptKind = preserveLiveAgents ? 'hot_reload' : 'graceful_shutdown'
    this.activeTurns.delete(record.id)
    this.persistActiveTurn(record, { force: true })
    this.host.store.recordEvent({
      botId: record.botId,
      chatId: record.chatId,
      ...(record.chatName ? { chatName: record.chatName } : {}),
      routeKey: record.routeKey,
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      traceId: record.traceId,
      kind: 'lifecycle',
      summary: preserveLiveAgents
        ? '飞书桥接热更新切包，已保持后台会话运行，重载后自动续传'
        : '服务重载或停机，已保存处理中任务待重启自动恢复',
    })
    this.host.onActivityChange?.()
  }

  registerActiveTurn(
    input: Omit<
      ActiveTurnRecord,
      | 'id'
      | 'lifecycleState'
      | 'silencedByControl'
      | 'cancelledByRecall'
      | 'cancelledByUser'
      | 'settled'
      | 'reactionRemoved'
      | 'status'
      | 'lastActivityAtMs'
      | 'lastPersistedActivityAtMs'
      | 'interruptedAtMs'
      | 'interruptKind'
    > & { readonly id?: string },
  ): ActiveTurnRecord {
    const nowMs = Date.now()
    const record: ActiveTurnRecord = {
      ...input,
      ...(input.id && input.inboundMsg && this.host.store.pendingAppsSourceRecalled?.(input.id) &&
        { inboundMsg: { ...input.inboundMsg, appsSourceRecalled: true as const } }),
      id: input.id || randomUUID(),
      status: 'running',
      lifecycleState: 'running',
      lastActivityAtMs: nowMs,
      lastPersistedActivityAtMs: nowMs,
      silencedByControl: false,
      cancelledByRecall: false,
      cancelledByUser: false,
      settled: false,
      reactionRemoved: false,
    }
    if (record.cancelController) this.appsInputs.set(record.cancelController, () => appsSource(record))
    this.activeTurns.set(record.id, record)
    this.persistActiveTurn(record)
    this.host.onActivityChange?.()
    return record
  }

  persistActiveTurn(
    record: ActiveTurnRecord,
    options: { readonly force?: boolean } = {},
  ): void {
    if (!options.force && (record.settled || this.host.isDisposed())) return
    if (isPinnedApps(record.appsDelivery)) {
      // A second shutdown snapshot can arrive after the row was withdrawn
      // while the progress card was being detached. Never recreate it.
      if (options.force && this.host.store.hasPendingTurn && !this.host.store.hasPendingTurn(record.id)) return
      if (this.isAppsTurnRecalled(record)) {
        record.cancelController?.abort(createRecalledAbortError())
        return
      }
    }
    const sourceRecalled = (record.cancelController && this.withdrawnSources.has(record.cancelController)) ||
      (options.force && this.host.store.pendingAppsSourceRecalled?.(record.id))
    this.host.store.upsertPendingTurn({
      id: record.id,
      botId: record.botId,
      chatId: record.chatId,
      ...(record.chatName ? { chatName: record.chatName } : {}),
      messageId: record.messageId,
      routeKey: record.routeKey,
      replyMode: record.replyMode,
      trigger: record.trigger,
      allowSilentEmptyReply: record.allowSilentEmptyReply,
      ...(record.reactionId ? { reactionId: record.reactionId } : {}),
      ...(record.sessionId ? { sessionId: record.sessionId } : {}),
      ...(record.traceId ? { traceId: record.traceId } : {}),
      startedAtMs: record.startedAtMs,
      status: record.status,
      ...(record.inboundMsg && { inboundMsg: {
        ...record.inboundMsg,
        ...(record.immediateHandoffs && { immediateHandoff: immediateOutcome(record) }),
        ...(record.replayMentionIds && {
          replayMentionIds: [...record.replayMentionIds],
          mentions: record.inboundMsg.mentions.filter(m => m.openId !== record.inboundMsg?.botOpenId),
        }),
        ...(this.isThreadRetired(record.cancelController?.signal) && { threadRetired: true as const }),
        ...(sourceRecalled && { appsSourceRecalled: true as const }),
        ...(record.mergedInput && { mergedInput: true as const }),
        ...(record.appsDelivery && { appsDelivery: record.appsDelivery }),
      } }),
      ...(record.senderName ? { senderName: record.senderName } : {}),
      intermediateSentCount: record.intermediateSentCount,
      recoveryAttempts: record.recoveryAttempts,
      gracefulRecoveryAttempts: record.gracefulRecoveryAttempts,
      ...(record.handoffTurns && record.handoffTurns.length > 0
        ? { handoffTurns: record.handoffTurns }
        : {}),
      lastActivityAtMs: record.lastActivityAtMs,
      ...(record.interruptedAtMs !== undefined ? { interruptedAtMs: record.interruptedAtMs } : {}),
      ...(record.interruptKind ? { interruptKind: record.interruptKind } : {}),
      ...(record.targetTurn !== undefined ? { targetTurn: record.targetTurn } : {}),
      ...(record.userMessageId ? { userMessageId: record.userMessageId } : {}),
      ...(record.lastEventSeq !== undefined ? { lastEventSeq: record.lastEventSeq } : {}),
      ...(record.cotId ? { cotId: record.cotId } : {}),
      ...(record.cotMessageId ? { cotMessageId: record.cotMessageId } : {}),
      ...(record.originHuman ? { originHuman: record.originHuman } : {}),
      ...(record.pendingHandoff ? { pendingHandoff: record.pendingHandoff } : {}),
      ...(record.peerCollabHopIndex !== undefined
        ? { peerCollabHopIndex: record.peerCollabHopIndex }
        : {}),
      ...(record.peerCollabFinalRound ? { peerCollabFinalRound: true } : {}),
      updatedAtMs: Date.now(),
    })
  }

  claimActiveTurn(
    record: ActiveTurnRecord,
    finalState: 'completed' | 'failed' = 'completed',
  ): boolean {
    if (record.settled) return false
    if (record.cancelledByDisable || record.cancelledByUser || record.cancelledByRecall) {
      settleTopicTurn(record, 'interrupted')
    }
    transitionTurnLifecycle(record, finalState, { settle: true })
    this.activeTurns.delete(record.id)
    if (record.appsRecalled && isPinnedApps(record.appsDelivery)) this.host.store.retireAppsTurn(record.id)
    else this.host.store.deletePendingTurn(record.id)
    this.host.onActivityChange?.()
    return true
  }

  /**
   * Settles queued turns that were orphaned or abandoned while waiting for a
   * coalesced session slot, returning true if any item was cancelled by disable
   * or message recall.
   */
  settleAbandonedQueueItems(
    botId: string,
    items: readonly QueuedWorkerTurnItem[],
    mode: 'orphaned' | 'abandoned',
    nowMs = Date.now(),
  ): boolean {
    let anyCancelled = false
    const disableSuffix = mode === 'orphaned' ? '已取消排队轮次' : '已从合并队列移除'
    const userCancelSummary =
      mode === 'orphaned' ? '用户手动停止，已取消排队轮次' : '用户手动停止，已从合并队列移除'
    const recallSummary =
      mode === 'orphaned' ? '原消息已撤回，已取消排队轮次' : '原消息已撤回，已从合并队列移除'
    for (const item of items) {
      const disabledScope = this.getTurnDisabledScope(botId, item)
      if (disabledScope) {
        anyCancelled = true
        this.settleDisabledTurn(
          item.activeTurn,
          disabledScope,
          disabledCancelSummary(disabledScope, disableSuffix),
        )
      } else if (this.isTurnUserCancelled(item)) {
        anyCancelled = true
        this.settleUserCancelledTurn(item.activeTurn, userCancelSummary)
      } else if (this.isTurnRecalled(botId, item)) {
        anyCancelled = true
        this.settleRecalledTurn(item.activeTurn, recallSummary)
      } else if (
        mode === 'orphaned' &&
        this.host.isDisposed() &&
        canAutoResumePendingTurn(item.activeTurn, nowMs, { phase: 'shutdown' })
      ) {
        this.suspendSingleTurnForRestart(item.activeTurn, nowMs)
      } else {
        this.claimActiveTurn(item.activeTurn)
      }
    }
    return anyCancelled
  }

  /**
   * Filters recalled items out of an active coalesced batch, settling any
   * recalled items in-place. Returns `{ allRecalled: true }` when no surviving
   * items remain.
   */
  pruneRecalledBatchItems(
    botId: string,
    items: readonly QueuedWorkerTurnItem[],
  ): { readonly allRecalled: boolean; readonly surviving: readonly QueuedWorkerTurnItem[] } {
    const recalled: QueuedWorkerTurnItem[] = []
    const surviving: QueuedWorkerTurnItem[] = []
    for (const item of items) {
      if (this.isTurnRecalled(botId, item)) {
        recalled.push(item)
      } else {
        surviving.push(item)
      }
    }
    if (recalled.length === 0) return { allRecalled: false, surviving: items }
    if (surviving.length === 0) return { allRecalled: true, surviving: [] }
    for (const item of recalled) {
      this.settleRecalledTurn(item.activeTurn, '原消息已撤回，已从合并批次移除')
      if (item.activeTurn.topicExecution) item.activeTurn.topicExecution.outcome = 'joined'
    }
    return { allRecalled: false, surviving }
  }

  /**
   * Unified batch cancellation gate enforcing deterministic priority:
   * `disabled > user > recalled` (with in-place recall pruning).
   * Returns `{ abortedError }` when the whole batch must stop, or `{ surviving }`
   * when execution can continue.
   */
  evaluateBatchCancellation(
    botId: string,
    items: readonly QueuedWorkerTurnItem[],
    options: {
      readonly createUserCancelError: () => TurnAbortedError
      readonly pruneRecalled?: boolean
    },
  ):
    | { readonly abortedError: TurnAbortedError }
    | { readonly abortedError?: undefined; readonly surviving: readonly QueuedWorkerTurnItem[] } {
    const disabledScope = this.getBatchDisabledScope(botId, items)
    if (disabledScope) {
      return { abortedError: createDisabledAbortError(disabledScope) }
    }
    if (this.isBatchUserCancelled(items)) {
      return { abortedError: options.createUserCancelError() }
    }
    if (options.pruneRecalled !== false) {
      const pruned = this.pruneRecalledBatchItems(botId, items)
      if (pruned.allRecalled) {
        return { abortedError: createRecalledAbortError() }
      }
      return { surviving: pruned.surviving }
    }
    if (items.every((i) => this.isTurnRecalled(botId, i))) {
      return { abortedError: createRecalledAbortError() }
    }
    return { surviving: items }
  }
}
