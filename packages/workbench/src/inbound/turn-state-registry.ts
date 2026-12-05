import { randomBytes, randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import {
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
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { IssuedConsoleLoginLink } from '../console-login.js'
import { closeOrphanCotBubble, type TurnCotController } from '../cot-stream-controller.js'
import type { HotReloadRecoveryReport } from '../hot-reload-handoff.js'
import type { ListenerDebounceBuffer } from '../listener-debounce.js'
import type { ImageRefTarget, InboundMediaCache, PrefetchedQuotedMessage } from '../media-intake.js'
import type { MemberIdentityService } from '../identity/identity-service.js'
import { classifyExecutingTurnActor } from '../identity/turn-actor.js'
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
  clearTurnSilencedState,
  resolveTurnCancelOutcome,
  transitionTurnLifecycle,
  type DisableCancelScope,
  type TurnLifecycleState,
} from './turn-lifecycle-state.js'

export type { DisableCancelScope, TurnLifecycleState }
export { clearTurnSilencedState, resolveTurnCancelOutcome, transitionTurnLifecycle }

const ACTIVE_TURN_HEARTBEAT_PERSIST_INTERVAL_MS = 15_000
const RECALLED_MESSAGE_TTL_MS = 10 * 60_000
const MAX_RECALLED_MESSAGES = 2_000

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

export function canSilenceTurnByControl(
  turn: Pick<ActiveTurnRecord, 'allowSilentEmptyReply' | 'trigger' | 'silenceForbidden'>,
): boolean {
  if (turn.silenceForbidden) return false
  return turn.allowSilentEmptyReply || turn.trigger === 'active-thread' || turn.trigger === 'peer-collab'
}

export function canSilenceTurnBatch(
  turns: readonly Pick<ActiveTurnRecord, 'allowSilentEmptyReply' | 'trigger' | 'silenceForbidden'>[],
): boolean {
  return turns.length > 0 && turns.every((turn) => canSilenceTurnByControl(turn))
}

export function isEligibleForNativeCot(decision: AgentDecision): boolean {
  return Boolean(decision.cotEnabled)
}

export interface InflightCancelEntry {
  readonly botId: string
  readonly chatId: string
  readonly chatType: string
  readonly messageId: string
  readonly routeKey?: string
  readonly threadId?: string
  readonly rootId?: string
  readonly senderOpenId?: string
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

export interface ExecutingTurnContext {
  /** Unique token identifying this executing batch so mid-turn steer clones still clean up safely. */
  readonly executionId?: string
  /** Active turn IDs strictly belonging to the currently executing batch (never queued follow-ups). */
  readonly activeTurnIds?: readonly string[]
  /** Batch-scoped cancellation signal for the currently executing turn(s). */
  readonly cancelSignal?: AbortSignal
  readonly botId: string
  readonly larkAppId: string
  readonly chatId: string
  readonly chatType: 'p2p' | 'group'
  readonly chatName?: string
  readonly trigger?: AgentDecision['trigger'] | 'peer-ask'
  readonly senderOpenId?: string
  readonly senderUnionId?: string
  readonly senderType?: 'user' | 'bot'
  readonly senderName?: string
  /** True only when every message in a coalesced executing batch came from a human user. */
  readonly batchAllHuman?: boolean
  /** True only when every message in a coalesced executing batch came from a bot sender (no human mixed in). */
  readonly batchAllBot?: boolean
  /** Distinct human sender openIds across all messages in the executing batch. */
  readonly batchSenderOpenIds?: readonly string[]
  /** Distinct human sender unionIds across all messages in the executing batch. */
  readonly batchSenderUnionIds?: readonly string[]
  readonly originHumanOpenId?: string
  readonly originHumanUnionId?: string
  readonly originHumanName?: string
  /** True when a coalesced batch or mid-turn steer mixed conflicting human origins. */
  readonly originHumanAmbiguous?: boolean
  readonly workingDir?: string
  routeKey: string
  readonly messageId: string
  rootId?: string
  threadId?: string
  readonly replyMode: GroupReplyMode
  replyToMessageId?: string
  replyInThread: boolean
}

export function buildExecutingTurnContext(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  decision: AgentDecision,
  chatName?: string,
  senderName?: string,
  originHuman?: PeerCollabOriginHuman,
  batchMsgs?: readonly Pick<InboundLarkMessage, 'senderType' | 'senderOpenId' | 'senderUnionId'>[],
  execution?: {
    readonly executionId?: string
    readonly activeTurnIds?: readonly string[]
    readonly cancelSignal?: AbortSignal
    readonly originHumanAmbiguous?: boolean
  },
): ExecutingTurnContext {
  const chatType: 'p2p' | 'group' = msg.chatType === 'p2p' ? 'p2p' : 'group'
  const anchorMessageId = msg.replyAnchorMessageId || msg.messageId
  let replyToMessageId: string | undefined
  let replyInThread = false
  if (chatType === 'group') {
    if (msg.threadId) {
      replyToMessageId = msg.rootId ?? anchorMessageId
      replyInThread = true
    } else if (decision.replyMode === 'new-topic') {
      replyToMessageId = anchorMessageId
      replyInThread = true
    } else if (decision.replyMode === 'reply') {
      replyToMessageId = anchorMessageId
      replyInThread = false
    }
  }
  const sourceMsgs = batchMsgs && batchMsgs.length > 0 ? batchMsgs : [msg]
  const batchAllHuman = sourceMsgs.every(
    (m) => m.senderType === 'user' && Boolean(m.senderOpenId?.trim()),
  )
  const batchAllBot = sourceMsgs.length > 0 && sourceMsgs.every((m) => m.senderType === 'bot')
  const batchSenderOpenIds = [...new Set(
    sourceMsgs
      .map((m) => m.senderOpenId?.trim() ?? '')
      .filter(Boolean),
  )]
  const batchSenderUnionIds = [...new Set(
    sourceMsgs
      .map((m) => m.senderUnionId?.trim() ?? '')
      .filter(Boolean),
  )]
  const activeTurnIds = execution?.activeTurnIds
    ? [...new Set(execution.activeTurnIds.map((id) => id.trim()).filter(Boolean))]
    : undefined
  return {
    executionId: execution?.executionId ?? randomUUID(),
    ...(activeTurnIds && activeTurnIds.length > 0 ? { activeTurnIds } : {}),
    ...(execution?.cancelSignal ? { cancelSignal: execution.cancelSignal } : {}),
    botId: bot.id,
    larkAppId: bot.larkAppId,
    chatId: msg.chatId,
    chatType,
    ...(chatName ? { chatName } : {}),
    trigger: decision.trigger,
    ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
    ...(msg.senderUnionId ? { senderUnionId: msg.senderUnionId } : {}),
    senderType: msg.senderType,
    ...(senderName ? { senderName } : {}),
    batchAllHuman,
    batchAllBot,
    ...(batchSenderOpenIds.length > 0 ? { batchSenderOpenIds } : {}),
    ...(batchSenderUnionIds.length > 0 ? { batchSenderUnionIds } : {}),
    ...(originHuman?.openId ? { originHumanOpenId: originHuman.openId } : {}),
    ...(originHuman?.unionId ? { originHumanUnionId: originHuman.unionId } : {}),
    ...(originHuman?.name ? { originHumanName: originHuman.name } : {}),
    ...(execution?.originHumanAmbiguous ? { originHumanAmbiguous: true } : {}),
    ...(decision.workingDir ? { workingDir: decision.workingDir } : {}),
    routeKey: decision.routeKey,
    messageId: msg.messageId,
    ...(msg.rootId ? { rootId: msg.rootId } : {}),
    ...(msg.threadId ? { threadId: msg.threadId } : {}),
    replyMode: decision.replyMode,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    replyInThread,
  }
}

export interface ActiveTurnRecord {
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
  readonly reactionId?: string
  readonly startedAtMs: number
  readonly transport: LarkBotTransport
  readonly inboundMsg?: InboundLarkMessage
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
  pendingHandoff?: PendingPeerHandoff
  settled: boolean
  reactionRemoved: boolean
}

export interface InboundPipelineHost {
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

/**
 * Layer-0 shared turn state registry & cancellation control plane.
 * Owns `activeTurns`, `executingTurnBySession`, `recalledMessages`, and
 * `inflightCancels` so execution, triage, reply delivery, and recovery
 * collaborators stay acyclic.
 */
export class TurnStateRegistry {
  readonly activeTurns = new Map<string, ActiveTurnRecord>()
  readonly executingTurnBySession = new Map<string, ExecutingTurnContext>()
  private readonly recalledMessages = new Map<string, number>()
  private readonly inflightCancels = new Set<InflightCancelEntry>()

  constructor(private readonly host: InboundPipelineHost) {}

  getExecutingTurnContext(sessionId: string): ExecutingTurnContext | undefined {
    const sid = sessionId.trim()
    return sid ? this.executingTurnBySession.get(sid) : undefined
  }

  registerExecutingTurnContext(
    sessionId: string,
    ctx: ExecutingTurnContext,
  ): () => void {
    const sid = sessionId.trim()
    if (!sid) return () => {}
    const executionId = ctx.executionId ?? randomUUID()
    const stored: ExecutingTurnContext =
      ctx.executionId === executionId ? ctx : { ...ctx, executionId }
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

  private isSameOriginHumanSteer(
    prev: ExecutingTurnContext,
    msg: Pick<InboundLarkMessage, 'senderType' | 'senderOpenId' | 'senderUnionId'>,
  ): boolean {
    if (msg.senderType !== 'user' || prev.originHumanAmbiguous) return false
    const isPeerDelegated =
      (prev.trigger === 'peer-collab' || prev.trigger === 'peer-ask') &&
      Boolean(prev.originHumanUnionId?.trim() || prev.originHumanOpenId?.trim())
    if (!isPeerDelegated || classifyExecutingTurnActor(prev).kind !== 'human') {
      return false
    }

    const prevCanonical = this.host.identity?.resolveCanonicalMemberId({
      botId: prev.botId,
      ...(prev.originHumanUnionId ? { unionId: prev.originHumanUnionId } : {}),
      ...(prev.originHumanOpenId ? { openId: prev.originHumanOpenId } : {}),
    })
    const prevKey =
      prevCanonical?.unionId?.trim() ||
      prev.originHumanUnionId?.trim() ||
      (prev.originHumanOpenId?.trim() ? `open:${prev.originHumanOpenId.trim()}` : '')

    const steerCanonical = this.host.identity?.resolveCanonicalMemberId({
      botId: prev.botId,
      ...(msg.senderUnionId ? { unionId: msg.senderUnionId } : {}),
      ...(msg.senderOpenId ? { openId: msg.senderOpenId } : {}),
    })
    const steerKey =
      steerCanonical?.unionId?.trim() ||
      msg.senderUnionId?.trim() ||
      (msg.senderOpenId?.trim() ? `open:${msg.senderOpenId.trim()}` : '')

    return Boolean(prevKey && steerKey && prevKey === steerKey)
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

    const prevBatchAllHuman = prev.batchAllHuman
    const prevBatchAllBot = prev.batchAllBot
    const prevBatchSenderOpenIds = prev.batchSenderOpenIds
    const prevBatchSenderUnionIds = prev.batchSenderUnionIds
    const prevOriginHumanAmbiguous = prev.originHumanAmbiguous
    const steerSenderId = msg.senderOpenId?.trim() || ''
    const steerUnionId = msg.senderUnionId?.trim() || ''
    const sameOriginPeerSteer = this.isSameOriginHumanSteer(prev, msg)
    const prevHasOriginHuman =
      (prev.trigger === 'peer-collab' || prev.trigger === 'peer-ask') &&
      Boolean(prev.originHumanUnionId?.trim() || prev.originHumanOpenId?.trim())

    let nextSenders: readonly string[]
    let nextUnionIds: readonly string[]
    let nextOriginAmbiguous = prevOriginHumanAmbiguous
    if (sameOriginPeerSteer) {
      // Preserve single-human attribution when the originating human steers their own
      // peer-collab turn instead of mixing the relay bot's open_id into `batchSenderOpenIds`.
      const resolvedOpen = steerSenderId || prev.originHumanOpenId?.trim() || ''
      const resolvedUnion = steerUnionId || prev.originHumanUnionId?.trim() || ''
      nextSenders = resolvedOpen ? [resolvedOpen] : []
      nextUnionIds = resolvedUnion ? [resolvedUnion] : []
    } else {
      const existingSenders =
        prevBatchSenderOpenIds && prevBatchSenderOpenIds.length > 0
          ? prevBatchSenderOpenIds
          : prev.senderOpenId?.trim()
            ? [prev.senderOpenId.trim()]
            : []
      nextSenders = steerSenderId
        ? [...new Set([...existingSenders, steerSenderId])]
        : existingSenders
      const existingUnionIds =
        prevBatchSenderUnionIds && prevBatchSenderUnionIds.length > 0
          ? prevBatchSenderUnionIds
          : prev.senderUnionId?.trim()
            ? [prev.senderUnionId.trim()]
            : []
      nextUnionIds = steerUnionId
        ? [...new Set([...existingUnionIds, steerUnionId])]
        : existingUnionIds
      if (prevHasOriginHuman) {
        nextOriginAmbiguous = true
      }
    }

    const tainted: ExecutingTurnContext = {
      ...prev,
      batchAllHuman:
        prevBatchAllHuman !== false &&
        msg.senderType === 'user' &&
        Boolean(steerSenderId),
      batchAllBot:
        (prevBatchAllBot ?? prev.senderType === 'bot') === true &&
        msg.senderType === 'bot',
      batchSenderOpenIds: nextSenders,
      ...(nextUnionIds.length > 0 ? { batchSenderUnionIds: nextUnionIds } : {}),
      ...(nextOriginAmbiguous ? { originHumanAmbiguous: true } : {}),
    }
    this.executingTurnBySession.set(sid, tainted)
    return () => {
      const current = this.executingTurnBySession.get(sid)
      if (current !== tainted) return
      const restored: ExecutingTurnContext = {
        ...current,
        ...(prevBatchAllHuman !== undefined ? { batchAllHuman: prevBatchAllHuman } : {}),
        ...(prevBatchAllBot !== undefined ? { batchAllBot: prevBatchAllBot } : {}),
        ...(prevBatchSenderOpenIds !== undefined
          ? { batchSenderOpenIds: prevBatchSenderOpenIds }
          : {}),
        ...(prevBatchSenderUnionIds !== undefined
          ? { batchSenderUnionIds: prevBatchSenderUnionIds }
          : {}),
        ...(prevOriginHumanAmbiguous !== undefined
          ? { originHumanAmbiguous: prevOriginHumanAmbiguous }
          : {}),
      }
      if (prevBatchAllHuman === undefined) {
        delete (restored as { batchAllHuman?: boolean }).batchAllHuman
      }
      if (prevBatchAllBot === undefined) {
        delete (restored as { batchAllBot?: boolean }).batchAllBot
      }
      if (prevBatchSenderOpenIds === undefined) {
        delete (restored as { batchSenderOpenIds?: readonly string[] }).batchSenderOpenIds
      }
      if (prevBatchSenderUnionIds === undefined) {
        delete (restored as { batchSenderUnionIds?: readonly string[] }).batchSenderUnionIds
      }
      if (prevOriginHumanAmbiguous === undefined) {
        delete (restored as { originHumanAmbiguous?: boolean }).originHumanAmbiguous
      }
      this.executingTurnBySession.set(sid, restored)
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
  private resolveExecutingActiveTurns(sessionId: string): ActiveTurnRecord[] {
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
      turn.pendingHandoff = undefined
    }
    target.pendingHandoff = handoff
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

  private recallKey(botId: string, messageId: string): string {
    return `${botId}:${messageId}`
  }

  isMessageRecalled(botId: string, messageId: string, nowMs = Date.now()): boolean {
    const key = this.recallKey(botId, messageId)
    const ts = this.recalledMessages.get(key)
    if (ts === undefined) return false
    if (nowMs - ts > RECALLED_MESSAGE_TTL_MS) {
      this.recalledMessages.delete(key)
      return false
    }
    return true
  }

  markMessageRecalled(botId: string, messageId: string, nowMs = Date.now()): boolean {
    const key = this.recallKey(botId, messageId)
    const existing = this.recalledMessages.get(key)
    if (existing !== undefined && nowMs - existing <= RECALLED_MESSAGE_TTL_MS) {
      return false
    }
    this.recalledMessages.set(key, nowMs)
    if (this.recalledMessages.size > MAX_RECALLED_MESSAGES) {
      for (const [k, ts] of this.recalledMessages) {
        if (nowMs - ts > RECALLED_MESSAGE_TTL_MS) {
          this.recalledMessages.delete(k)
        }
      }
      while (this.recalledMessages.size > MAX_RECALLED_MESSAGES) {
        const oldest = this.recalledMessages.keys().next().value
        if (!oldest) break
        this.recalledMessages.delete(oldest)
      }
    }
    return true
  }

  trackInflightController(
    botId: string,
    chatId: string,
    chatType: string,
    messageId: string,
    controller: AbortController,
    meta?: {
      readonly routeKey?: string
      readonly threadId?: string
      readonly rootId?: string
      readonly senderOpenId?: string
    },
  ): () => void {
    const entry: InflightCancelEntry = {
      botId,
      chatId,
      chatType,
      messageId,
      ...(meta?.routeKey ? { routeKey: meta.routeKey } : {}),
      ...(meta?.threadId ? { threadId: meta.threadId } : {}),
      ...(meta?.rootId ? { rootId: meta.rootId } : {}),
      ...(meta?.senderOpenId ? { senderOpenId: meta.senderOpenId } : {}),
      controller,
    }
    this.inflightCancels.add(entry)
    return () => {
      this.inflightCancels.delete(entry)
    }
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
      const currentGroup = this.host.store.getGroup(botId, chatId)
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
    if (item.activeTurn.cancelledByRecall || this.isMessageRecalled(botId, item.msg.messageId)) {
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
      transitionTurnLifecycle(turn, 'cancelled_disable', { disableScope: scope })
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
      this.host.store.deletePendingTurn(pending.id)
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
    if (this.host.isDisposed()) return
    if (!this.host.connections.isActiveTransport(botId, transport)) return
    const messageId = event.messageId.trim()
    if (!messageId) return

    const firstSeen = this.markMessageRecalled(botId, messageId)
    this.host.triage?.context.removeMessage(messageId)
    if (!firstSeen) return

    const reason = createRecalledAbortError()
    let matchedAny = false

    if (listenerDebounce.cancelMessage(botId, messageId)) {
      matchedAny = true
      this.host.onActivityChange?.()
      this.host.store.recordEvent({
        botId,
        chatId: event.chatId,
        kind: 'lifecycle',
        summary: '原消息已撤回，已取消防抖缓冲中的监听消息',
      })
    }

    for (const turn of this.activeTurns.values()) {
      if (turn.settled || turn.botId !== botId || turn.messageId !== messageId) continue
      matchedAny = true
      transitionTurnLifecycle(turn, 'cancelled_recall')
      if (turn.cancelController && !turn.cancelController.signal.aborted) {
        turn.cancelController.abort(reason)
      }
    }

    for (const entry of [...this.inflightCancels]) {
      if (entry.botId !== botId || entry.messageId !== messageId) continue
      matchedAny = true
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(reason)
      }
    }

    const activeTurnIds = new Set(this.activeTurns.keys())
    for (const pending of this.host.store.listPendingTurns()) {
      if (pending.botId !== botId || pending.messageId !== messageId) continue
      if (activeTurnIds.has(pending.id)) continue
      matchedAny = true
      this.host.store.deletePendingTurn(pending.id)
      if (pending.cotId && pending.cotMessageId) {
        void closePendingTurnOrphanCot(
          transport,
          pending,
          'error',
          '原消息已撤回，已取消执行',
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
        summary: '原消息已撤回，已取消待恢复轮次',
      })
    }

    if (matchedAny) {
      this.host.ctx.logger.info(
        `[workmate][bot=${botId}][msg=${messageId}] message recalled; cancelling in-flight turn`,
      )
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
      ...(record.inboundMsg ? { inboundMsg: record.inboundMsg } : {}),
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
      updatedAtMs: Date.now(),
    })
  }

  claimActiveTurn(
    record: ActiveTurnRecord,
    finalState: 'completed' | 'failed' = 'completed',
  ): boolean {
    if (record.settled) return false
    transitionTurnLifecycle(record, finalState, { settle: true })
    this.activeTurns.delete(record.id)
    this.host.store.deletePendingTurn(record.id)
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
