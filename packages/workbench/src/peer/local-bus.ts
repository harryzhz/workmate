import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import {
  composePeerAskPrompt,
  composeRoleReminder,
  composeTurnPrompt,
  formatPeerArtifactLine,
  isGroupEnabled,
  normalizeReplyText,
  resolveEffectiveAgentRuntime,
  resolveEffectiveWorkingDir,
  resolveMultiMentionCoordinator,
  resolvePeerCollabThreadAnchor,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkGroupConfig,
  type PeerArtifactRef,
} from '@workmate/channel-lark'
import type { AgentToolFacade } from '../agent-tool-facade.js'
import type { BotConnectionPool } from '../bot-connection-pool.js'
import type { InboundPipeline } from '../inbound-pipeline.js'
import type { trySteerLiveAgent } from '../inbound/turn-steer.js'
import { linkAbortSignals, type ExecutingTurnContext } from '../inbound/turn-state-registry.js'
import type { MemoryService } from '../memory-service.js'
import type { AgentDecision, SessionCoordinator } from '../session-coordinator.js'
import type { LarkBridgeStore } from '../store.js'
import { deriveInitialCollabTaskTitle } from '../storage/collab-task-repo.js'
import type { LlmTriageService } from '../triage-service.js'
import { TurnAbortedError, runTurnAndCollectReply } from '../turn-runner.js'
import type { LocalPeerBusPort, PeerCollabServicePort } from './contracts.js'
import {
  PeerCollabError,
  findLocalBotByPeer,
  findReciprocalPeerEntry,
  normalizePeerArtifacts,
  resolveTargetCollabPeer,
} from './helpers.js'
import { OriginHumanResolver } from './origin-human-resolver.js'
import {
  DEFAULT_PEER_ASK_MAX_TOOL_CALLS,
  PEER_ASK_SOFT_BRAKE_RATIO,
  clampPeerAskReasoningEffort,
  composePeerAskRecentContextReminder,
  createPauseableTimer,
  createPeerAskBudgetGuard,
  resolvePeerAskReasoningEffort,
  selectPeerAskRecentMessages,
  type PauseableTimer,
  type PeerAskBudgetGuard,
  type PeerAskRuntimeEffortCatalog,
} from './peer-ask-budget.js'
import { buildPeerAskTargetThreadMemoryReminder } from './peer-ask-thread-memory.js'
import type {
  ActivePeerAskSummary,
  MultiMentionArbitrationResult,
  PeerAskRequestInput,
  PeerAskResult,
  PeerCollabOriginHuman,
  PeerHandoffDispatchInput,
} from './types.js'

export {
  DEFAULT_PEER_ASK_MAX_TOOL_CALLS,
  PEER_ASK_SOFT_BRAKE_RATIO,
  clampPeerAskReasoningEffort,
  resolvePeerAskReasoningEffort,
}

export const DEFAULT_PEER_ASK_TIMEOUT_MS = 120_000
export const MIN_PEER_ASK_TIMEOUT_MS = 5_000
export const MAX_PEER_ASK_TIMEOUT_MS = 600_000
export const MAX_PEER_ASK_DEPTH = 2
export const MAX_CONCURRENT_PEER_ASKS = 4
const MAX_PEER_ASK_QUESTION_CHARS = 4_000
const MAX_PEER_ASK_CONTEXT_CHARS = 8_000

interface ActivePeerAskClockControl {
  readonly activeHumanWaitIds: Set<string>
  pause?: () => void
  resume?: () => void
}

interface PeerAskResources {
  deadlineTimer?: PauseableTimer
  linked?: ReturnType<typeof linkAbortSignals>
  budgetGuard?: PeerAskBudgetGuard
  session?: {
    readonly id: string
    readonly routeKey: string
    unregister?: () => void
  }
}

interface ActivePeerAskState {
  readonly askId: string
  readonly fromBotId: string
  readonly toBotId: string
  readonly toBotName: string
  readonly toOpenId?: string
  readonly startedAtMs: number
  readonly questionPreview: string
  readonly parentSessionId?: string
  readonly ephemeralSessionId?: string
  readonly chatId: string
  readonly threadAnchor?: string
  readonly threadAnchors: ReadonlySet<string>
  readonly callChain: readonly string[]
  readonly depth: number
  readonly originReplyToMessageId?: string
  readonly originReplyInThread: boolean
  readonly originHumanUnionId?: string
  readonly originHumanDelegatedFromSchedule?: boolean
  readonly originFromAutomation?: boolean
  readonly controller: AbortController
  readonly clockControl: ActivePeerAskClockControl
}

function collectThreadAnchors(
  ...sources: readonly (string | ReadonlySet<string> | readonly (string | undefined)[] | undefined)[]
): ReadonlySet<string> {
  const out = new Set<string>()
  for (const source of sources) {
    if (!source) continue
    if (typeof source === 'string') {
      const clean = source.trim()
      if (clean) out.add(clean)
      continue
    }
    for (const item of source) {
      const clean = item?.trim()
      if (clean) out.add(clean)
    }
  }
  return out
}

function threadAnchorsIntersect(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  for (const anchor of b) {
    if (a.has(anchor)) return true
  }
  return false
}

export interface LocalPeerBusHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly sessions: SessionCoordinator
  readonly runtimes?: PeerAskRuntimeEffortCatalog
  readonly memory?: Pick<MemoryService, 'composeFirstTurnReminder'>
  readonly triage?: Pick<LlmTriageService, 'context'>
  readonly shutdownSignal: AbortSignal
  readonly getFacade: () => AgentToolFacade
  readonly getInbound: () => InboundPipeline
  readonly getCollabService: () => PeerCollabServicePort
  /** Resolves explicit human attribution (creator / runAs) for an active schedule or reminder session. */
  readonly resolveAutomationOriginHuman?: (sessionId: string) => PeerCollabOriginHuman | undefined
  /** Returns true when `sessionId` belongs to a non-interactive automation session (schedule/reminder/dreaming). */
  readonly isAutomationSession?: (sessionId: string) => boolean
  readonly trySteer?: (
    agent: Parameters<typeof trySteerLiveAgent>[0],
    message: Parameters<typeof trySteerLiveAgent>[1],
  ) => Promise<'steered' | 'fallback'>
  readonly runTurn?: (
    agent: Parameters<typeof runTurnAndCollectReply>[1],
    content: ContentBlock[],
    options: { readonly signal: AbortSignal; readonly cancelSignal: AbortSignal },
  ) => Promise<string>
}

function clampAskTimeout(rawMs: number | undefined): number {
  if (rawMs === undefined || !Number.isFinite(rawMs)) return DEFAULT_PEER_ASK_TIMEOUT_MS
  return Math.min(MAX_PEER_ASK_TIMEOUT_MS, Math.max(MIN_PEER_ASK_TIMEOUT_MS, Math.round(rawMs)))
}

/**
 * In-process same-host collaboration bus:
 * - Zero-tail in-process handoff dispatch between co-hosted WorkMate bots
 * - Deterministic multi-`@` serialization (non-coordinator yields with 0ms delay)
 * - Synchronous background silent delegation (`workmate peer ask`) with cycle
 *   detection, depth cap, global concurrency cap, RuntimeConcurrencyLimiter
 *   deadlock bypass, cascading cancel, and target-app human approval backtrace.
 */
export class LocalPeerBus implements LocalPeerBusPort {
  private readonly activeAsksById = new Map<string, ActivePeerAskState>()
  private readonly activeAsksBySession = new Map<string, ActivePeerAskState>()
  private readonly inflightHandoffs = new Set<Promise<void>>()
  private readonly originHumanResolver: OriginHumanResolver

  constructor(private readonly host: LocalPeerBusHost) {
    this.originHumanResolver = new OriginHumanResolver(host.store, host.connections)
  }

  get activeAskCount(): number {
    return this.activeAsksById.size
  }

  /**
   * Returns true when `peerOpenId` (or `larkAppId`) resolves to an enabled,
   * connected local bot in this WorkMate process whose group `chatId` is
   * enabled with multi-agent collaboration turned on.
   */
  isSameHostCollabBotReady(
    identifier: { readonly openId?: string; readonly larkAppId?: string; readonly botId?: string },
    chatId: string,
  ): { readonly bot: LarkBotConfig; readonly status: LarkBotStatus; readonly group: LarkGroupConfig } | undefined {
    const statuses = this.host.connections.listBotStatuses()
    const bots = this.host.store.listBots()
    const found = findLocalBotByPeer(identifier, statuses, bots)
    if (!found || !found.bot.enabled || !found.status?.connected) return undefined
    const group =
      typeof this.host.store.getEffectiveGroup === 'function'
        ? this.host.store.getEffectiveGroup(found.bot.id, chatId)
        : this.host.store.getGroup(found.bot.id, chatId)
    if (!group || !isGroupEnabled(found.bot, group) || !group.collab?.enabled) return undefined
    return { bot: found.bot, status: found.status, group }
  }

  /**
   * Deterministic same-host multi-`@` coordinator arbitration:
   * - If human mentions >= 2 collab bots and self is NOT the elected coordinator,
   *   and the elected coordinator is an online local bot in this process, yield
   *   immediately (zero LLM, zero delay, zero collision).
   * - If self IS the elected coordinator, return `'lead'` with co-mentioned peers.
   */
  arbitrateSameHostMultiMention(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    group: LarkGroupConfig,
  ): MultiMentionArbitrationResult {
    const selfOpenId =
      this.host.connections.getTransport(bot.id)?.state?.botOpenId || msg.botOpenId
    const election = resolveMultiMentionCoordinator({
      msg,
      collab: group.collab,
      ...(selfOpenId ? { selfBotOpenId: selfOpenId } : {}),
      selfBotName: bot.name,
    })
    if (!election) return { action: 'proceed' }

    if (election.isSelfCoordinator) {
      const others = election.mentionedPeers.filter((p) => p.openId !== election.coordinatorOpenId)
      return { action: 'lead', coMentionedPeers: others }
    }

    const peerEntry = group.collab?.peers.find((p) => p.openId === election.coordinatorOpenId)
    const coordReady = this.isSameHostCollabBotReady(
      {
        openId: election.coordinatorOpenId,
        ...(peerEntry?.larkAppId ? { larkAppId: peerEntry.larkAppId } : {}),
        ...(peerEntry?.localBotId ? { botId: peerEntry.localBotId } : {}),
      },
      msg.chatId,
    )
    if (coordReady) {
      return {
        action: 'yield',
        mode: 'local',
        coordinatorOpenId: election.coordinatorOpenId,
        coordinatorName: coordReady.bot.name || election.coordinatorName,
        reason: `同机主控伙伴「${coordReady.bot.name || election.coordinatorName}」在线，确定性退让等待交棒`,
      }
    }

    return { action: 'proceed' }
  }

  /**
   * Dispatches a staged Turn-End handoff directly in-process to a co-hosted
   * WorkMate bot without emitting a redundant `"@Peer ..."` relay tail message.
   * Returns `{ delivered: false }` whenever preconditions aren't met so the
   * caller cleanly falls back to Feishu native `text @`.
   */
  async dispatchLocalHandoff(
    input: PeerHandoffDispatchInput,
  ): Promise<{ readonly delivered: boolean; readonly messageId?: string; readonly eventRecorded?: boolean }> {
    const startedMs = Date.now()
    const { bot: sourceBot, transport: sourceTransport, msg, decision, pending, sentReply } = input
    const targetReady = this.isSameHostCollabBotReady(
      {
        ...(pending.targetLocalBotId ? { botId: pending.targetLocalBotId } : {}),
        openId: pending.targetOpenId,
        ...(pending.targetAppId ? { larkAppId: pending.targetAppId } : {}),
      },
      msg.chatId,
    )
    if (!targetReady || targetReady.bot.id === sourceBot.id) {
      return { delivered: false }
    }

    const targetTransport = this.host.connections.getTransport(targetReady.bot.id)
    if (!targetTransport) {
      return { delivered: false }
    }

    // Verify reciprocal allowlist on target bot (fail-closed -> fall back to Feishu).
    const sourceOpenId = sourceTransport.state?.botOpenId?.trim() || msg.botOpenId?.trim() || ''
    const reciprocalPeer = findReciprocalPeerEntry(targetReady.group.collab?.peers, {
      botId: sourceBot.id,
      larkAppId: sourceBot.larkAppId,
      openId: sourceOpenId,
    })
    if (!reciprocalPeer || reciprocalPeer.allowHandoff === false) {
      return { delivered: false }
    }

    const rootOrExisting = sentReply?.rootId || msg.rootId
    const replyInThread = Boolean(
      sentReply?.threadId || msg.threadId || decision.replyMode === 'new-topic',
    )
    const replyAnchorMessageId =
      rootOrExisting || sentReply?.messageId || msg.replyAnchorMessageId || msg.messageId
    const effectiveArtifacts: PeerArtifactRef[] = [...pending.artifacts]

    // Upload file attachments to the Feishu thread first so humans & target bot share the real files.
    for (const file of pending.files) {
      const buf = Buffer.from(file.dataBase64, 'base64')
      const uploaded = await sourceTransport.uploadFileBuffer(buf, file.fileName)
      await sourceTransport.sendProactiveMessage({
        receiveIdType: 'chat_id',
        receiveId: msg.chatId,
        ...(replyAnchorMessageId ? { replyToMessageId: replyAnchorMessageId, replyInThread } : {}),
        msgType: 'file',
        content: JSON.stringify({ file_key: uploaded.fileKey }),
      })
      effectiveArtifacts.push({ kind: 'file', value: file.fileName })
    }

    const targetOpenId = targetReady.status.botOpenId?.trim() || pending.targetOpenId
    const syntheticId = `local_handoff_${randomUUID().slice(0, 12)}`
    const lines = [`@_user_1 ${pending.summary}`]
    for (const ref of effectiveArtifacts) {
      const line = formatPeerArtifactLine(ref)
      if (line) lines.push(line)
    }
    if (sentReply?.messageId) {
      lines.push(`（交棒来源：${sourceBot.name}，已发布主回复 message_id="${sentReply.messageId}"）`)
    }
    const text = lines.join('\n')

    const inbound = this.host.getInbound()
    const explicitOrigin = input.originHuman
    const sourceExecCtx = inbound.getExecutingTurnContext?.(input.sessionId)
    const isAutomationOrigin =
      Boolean(input.suppressThreadHistoryOriginFallback) ||
      (msg.senderType === 'bot' && Boolean(msg.localBusAutomationOrigin)) ||
      Boolean(sourceExecCtx?.senderType === 'bot' && sourceExecCtx.originFromAutomation) ||
      (!sourceExecCtx && Boolean(this.host.isAutomationSession?.(input.sessionId)))

    const syntheticMsg: InboundLarkMessage = {
      botId: targetReady.bot.id,
      larkAppId: targetReady.bot.larkAppId,
      botOpenId: targetOpenId,
      messageId: syntheticId,
      replyAnchorMessageId,
      localBusSynthetic: true,
      ...(isAutomationOrigin ? { localBusAutomationOrigin: true } : {}),
      chatId: msg.chatId,
      chatType: 'group',
      ...(rootOrExisting ? { rootId: rootOrExisting } : sentReply?.messageId ? { rootId: sentReply.messageId } : {}),
      ...(sentReply?.threadId || msg.threadId ? { threadId: sentReply?.threadId || msg.threadId } : {}),
      ...(sentReply?.messageId ? { parentId: sentReply.messageId } : {}),
      msgType: 'text',
      senderOpenId: reciprocalPeer.openId,
      senderType: 'bot',
      text,
      rawContent: JSON.stringify({ text }),
      mentions: [{ key: '@_user_1', openId: targetOpenId, name: targetReady.bot.name }],
      imageKeys: [],
      createTimeMs: Date.now(),
    }

    const automationOrigin =
      !explicitOrigin && !sourceExecCtx
        ? this.host.resolveAutomationOriginHuman?.(input.sessionId)
        : undefined
    const sourceHumanOpenId =
      explicitOrigin?.openId ??
      (sourceExecCtx?.senderType === 'bot'
        ? sourceExecCtx.originHumanOpenId
        : sourceExecCtx?.senderOpenId ?? (msg.senderType === 'user' ? msg.senderOpenId : undefined)) ??
      automationOrigin?.openId
    const sourceHumanUnionId =
      explicitOrigin?.unionId ??
      (sourceExecCtx?.senderType === 'bot'
        ? sourceExecCtx.originHumanUnionId
        : sourceExecCtx?.senderUnionId ?? (msg.senderType === 'user' ? msg.senderUnionId : undefined)) ??
      automationOrigin?.unionId
    const sourceHumanName =
      explicitOrigin?.name ??
      (sourceExecCtx?.senderType === 'bot'
        ? sourceExecCtx.originHumanName
        : sourceExecCtx?.senderName) ??
      automationOrigin?.name
    const sourceHumanDelegatedFromSchedule = explicitOrigin
      ? explicitOrigin.delegatedFromSchedule === true
      : sourceExecCtx?.senderType === 'bot'
        ? sourceExecCtx.originHumanDelegatedFromSchedule === true
        : sourceExecCtx?.senderType === 'user' || msg.senderType === 'user'
          ? false
          : automationOrigin?.delegatedFromSchedule === true
    const handoffThreadRef =
      sentReply?.threadId || msg.threadId || rootOrExisting || sentReply?.messageId
    const originHuman = await this.resolveOriginHumanForTargetBot({
      sourceBotId: sourceBot.id,
      targetBot: targetReady.bot,
      chatId: msg.chatId,
      ...(handoffThreadRef ? { threadRef: handoffThreadRef } : {}),
      ...(sourceHumanOpenId ? { sourceHumanOpenId } : {}),
      ...(sourceHumanUnionId ? { sourceHumanUnionId } : {}),
      ...(sourceHumanName ? { sourceHumanName } : {}),
      ...(sourceHumanDelegatedFromSchedule ? { delegatedFromSchedule: true } : {}),
      ...(isAutomationOrigin ? { skipThreadHistoryFallback: true } : {}),
    })

    // Synchronously persist `peer_collab_events` BEFORE dispatching async `inbound.handleInbound`
    // so target bot's `acquireAgent` backfill by `(chat_id, to_bot_id, trigger_message_id)` is race-free.
    const sentThreadId = sentReply?.threadId?.trim() || undefined
    const msgThreadId = msg.threadId?.trim() || undefined
    const existingSourceAnchor = this.host.store.findCollabTaskAnchorBySession?.(
      input.sessionId,
      msg.chatId,
    )
    const canonicalThreadId =
      (sentThreadId?.startsWith('omt_') ? sentThreadId : undefined) ??
      (msgThreadId?.startsWith('omt_') ? msgThreadId : undefined) ??
      (existingSourceAnchor?.startsWith('omt_') ? existingSourceAnchor : undefined)
    const eventThreadAnchor =
      canonicalThreadId ||
      sentReply?.rootId?.trim() ||
      msg.rootId?.trim() ||
      (replyInThread ? sentReply?.messageId?.trim() || msg.messageId?.trim() : undefined) ||
      existingSourceAnchor ||
      resolvePeerCollabThreadAnchor(msg)
    let eventRecorded = false
    if (typeof this.host.store.recordPeerCollabEvent === 'function') {
      this.host.store.recordPeerCollabEvent({
        kind: 'handoff',
        mode: 'local',
        fromBotId: sourceBot.id,
        ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
        fromSessionId: input.sessionId,
        toBotId: targetReady.bot.id,
        toOpenId: targetOpenId,
        chatId: msg.chatId,
        threadAnchor: eventThreadAnchor,
        ...(canonicalThreadId ? { threadId: canonicalThreadId } : {}),
        triggerMessageId: syntheticId,
        traceId: input.traceId,
        hopCount: input.hopIndex,
        status: 'ok',
        durationMs: Math.max(0, Date.now() - startedMs),
        summary: pending.summary,
        ...(effectiveArtifacts.length > 0 ? { artifacts: effectiveArtifacts } : {}),
      })
      eventRecorded = true
    }

    const task = inbound
      .handleInbound(
        targetReady.bot.id,
        targetTransport,
        syntheticMsg,
        originHuman ? { localHandoffOriginHuman: originHuman } : undefined,
      )
      .catch((err) => {
        this.host.ctx.logger.warn(
          `[workmate][local-bus] synthetic handoff ${syntheticId} (${sourceBot.id} -> ${targetReady.bot.id}) failed: ${err instanceof Error ? err.message : String(err)}`,
        )
      })
      .finally(() => {
        this.inflightHandoffs.delete(task)
      })
    this.inflightHandoffs.add(task)

    this.host.store.recordEvent({
      botId: sourceBot.id,
      chatId: msg.chatId,
      routeKey: input.deliveredRouteKey,
      sessionId: input.sessionId,
      traceId: input.traceId,
      kind: 'lifecycle',
      summary: `同机直通交棒 → ${targetReady.bot.name}（LocalBus，零群聊尾巴）`,
    })

    return { delivered: true, messageId: syntheticId, eventRecorded }
  }

  private async resolveOriginHumanForTargetBot(input: {
    readonly sourceBotId: string
    readonly targetBot: LarkBotConfig
    readonly chatId: string
    readonly threadRef?: string
    readonly sourceHumanOpenId?: string
    readonly sourceHumanUnionId?: string
    readonly sourceHumanName?: string
    readonly delegatedFromSchedule?: boolean
    readonly skipThreadHistoryFallback?: boolean
  }): Promise<PeerCollabOriginHuman | undefined> {
    return await this.originHumanResolver.resolveOriginHumanForTargetBot({
      sourceBotId: input.sourceBotId,
      targetBotId: input.targetBot.id,
      chatId: input.chatId,
      ...(input.threadRef ? { threadRef: input.threadRef } : {}),
      ...(input.sourceHumanOpenId ? { sourceHumanOpenId: input.sourceHumanOpenId } : {}),
      ...(input.sourceHumanUnionId ? { sourceHumanUnionId: input.sourceHumanUnionId } : {}),
      ...(input.sourceHumanName ? { sourceHumanName: input.sourceHumanName } : {}),
      ...(input.delegatedFromSchedule ? { delegatedFromSchedule: true } : {}),
      ...(input.skipThreadHistoryFallback ? { skipThreadHistoryFallback: true } : {}),
    })
  }

  /**
   * Synchronous background silent delegation (`workmate peer ask`).
   * Strictly local-only: spawns an isolated ephemeral sub-session on a co-hosted
   * whitelisted bot without posting to Feishu, bypassing RuntimeConcurrencyLimiter
   * (protected by depth <= 2 & global cap <= 4) to eliminate nested starvation deadlock.
   */
  async executePeerAsk(input: PeerAskRequestInput): Promise<PeerAskResult> {
    const startedMs = Date.now()
    const validated = this.validatePeerAskRequest(input)
    const artifacts = normalizePeerArtifacts(input.artifacts)
    const timeoutMs = clampAskTimeout(input.timeoutMs)
    // Reserve the concurrency slot synchronously BEFORE any `await` to eliminate TOCTOU races.
    const reservation = this.reservePeerAskSlot(input, validated, startedMs)
    const resources: PeerAskResources = {}
    let result: PeerAskResult
    let cleanupFailure: { error: unknown } | undefined
    try {
      const callCtx = await this.resolvePeerAskCallContext(reservation, validated, input.signal, artifacts, startedMs)
      const spec = await this.buildPeerAskExecutionSpec({
        askId: reservation.askId,
        startedMs,
        validated,
        callCtx,
        artifacts,
        timeoutMs,
      })
      result = await this.runEphemeralPeerAskSession({
        resources,
        askId: reservation.askId,
        askController: reservation.askController,
        clockControl: reservation.askState.clockControl,
        inputSignal: input.signal,
        startedMs,
        validated,
        callCtx,
        spec,
      })
    } finally {
      // A failed ask must keep its original error even if cleanup also fails.
      cleanupFailure = await this.releasePeerAsk(reservation.askState, resources)
    }
    if (cleanupFailure) throw cleanupFailure.error
    return result
  }

  private async releasePeerAsk(
    { askId, clockControl }: ActivePeerAskState,
    { budgetGuard, deadlineTimer, linked, session }: PeerAskResources,
  ): Promise<{ error: unknown } | undefined> {
    let failure: { error: unknown } | undefined
    const warn = (stage: string) => {
      // Storage and runtime errors can contain paths or message content.
      this.host.ctx.logger?.warn?.(`[workmate][peer-ask] cleanup failed askId=${askId} stage=${stage}`)
    }
    const attempt = (stage: string, release: () => void) => {
      try {
        release()
      } catch (error) {
        failure ??= { error }
        warn(stage)
      }
    }

    this.activeAsksById.delete(askId)
    clockControl.pause = undefined
    clockControl.resume = undefined
    attempt('budget', () => budgetGuard?.dispose())
    attempt('deadline', () => deadlineTimer?.dispose())
    if (session) {
      // Keep the session index until all ancestor clocks have been resumed.
      for (const waitId of [...clockControl.activeHumanWaitIds]) {
        attempt('human-wait', () => this.endSessionHumanWait(session.id, waitId))
      }
      this.activeAsksBySession.delete(session.id)
    }
    clockControl.activeHumanWaitIds.clear()
    attempt('cancel', () => linked?.dispose())
    if (!session) return failure

    attempt('context', () => session.unregister?.())
    const finishedMs = Date.now()
    attempt('touch', () => this.host.store.touchCollabTaskSessionActivity?.(session.id, finishedMs))
    attempt('archive', () => this.host.store.markCollabTaskSessionArchived?.(session.id, finishedMs))
    try {
      await this.host.sessions.disposeEphemeral(session.id, session.routeKey, { archive: false })
    } catch {
      // Disposal remains best-effort and must not turn a delivered answer into a retry.
      warn('dispose')
    }
    return failure
  }

  private validatePeerAskRequest(input: PeerAskRequestInput): {
    readonly question: string
    readonly contextText: string
    readonly chatId: string
    readonly sourceBot: LarkBotConfig
    readonly sourceOpenId: string
    readonly targetBot: LarkBotConfig
    readonly targetGroup: LarkGroupConfig
    readonly targetOpenId: string
  } {
    if (input.deep === true) {
      throw new PeerCollabError(
        'peer_ask_deep_deprecated',
        'peer ask 已废弃 --deep 重度模式（同步快问仅限单点轻量只读查核，上限 6 步）；多步复核、长耗时排查或独立验收请改用 workmate peer handoff 异步交棒',
        400,
      )
    }
    const question = input.question?.trim() ?? ''
    if (!question) {
      throw new PeerCollabError('missing_question', '咨询问题（--question）不能为空', 400)
    }
    if (question.length > MAX_PEER_ASK_QUESTION_CHARS) {
      throw new PeerCollabError(
        'question_too_long',
        `咨询问题不能超过 ${MAX_PEER_ASK_QUESTION_CHARS} 字`,
        400,
      )
    }
    const contextText = input.context?.trim() ?? ''
    if (contextText.length > MAX_PEER_ASK_CONTEXT_CHARS) {
      throw new PeerCollabError(
        'context_too_long',
        `补充上下文不能超过 ${MAX_PEER_ASK_CONTEXT_CHARS} 字`,
        400,
      )
    }

    const collabService = this.host.getCollabService()
    const listed = collabService.listGroupPeers({
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
      ...(input.enforceCliScope ? { enforceCliScope: true } : {}),
    })
    if (!listed.enabled) {
      throw new PeerCollabError(
        'collab_disabled',
        '当前群聊未开启多智能体协作（可在群配置「实验性 → 多智能体协作」中启用）',
        403,
      )
    }

    const target = resolveTargetCollabPeer(listed.peers, input.to)
    if (!target) {
      throw new PeerCollabError(
        'peer_not_whitelisted',
        `目标伙伴 "${input.to}" 不在本群多智能体协作白名单中`,
        403,
      )
    }
    if (!target.allowAsk) {
      throw new PeerCollabError(
        'peer_ask_disabled',
        `目标伙伴「${target.name}」已禁用后台静默咨询（allowAsk=false）`,
        403,
      )
    }

    const sourceBotId = listed.botId
    const chatId = listed.chatId
    const sourceBot = this.host.store.getBot(sourceBotId)
    if (!sourceBot) {
      throw new PeerCollabError('bot_not_found', `未找到来源数字伙伴 "${sourceBotId}"`, 404)
    }
    if (!target.isLocal || !target.localBotId || !target.connected) {
      throw new PeerCollabError(
        'peer_ask_local_only',
        `目标伙伴「${target.name}」不在本机或当前未连接，workmate peer ask 仅支持同机后台静默委派；跨机协作请改用 workmate peer handoff`,
        400,
      )
    }
    if (target.localBotId === sourceBotId) {
      throw new PeerCollabError('peer_self_ask_forbidden', '不能向自己发起 peer ask', 400)
    }

    const targetBot = this.host.store.getBot(target.localBotId)
    if (!targetBot || !targetBot.enabled) {
      throw new PeerCollabError(
        'peer_ask_local_only',
        `目标伙伴「${target.name}」已停用，无法发起同机后台委派`,
        409,
      )
    }
    const targetGroup =
      typeof this.host.store.getEffectiveGroup === 'function'
        ? this.host.store.getEffectiveGroup(targetBot.id, chatId)
        : this.host.store.getGroup(targetBot.id, chatId)
    if (!targetGroup || !isGroupEnabled(targetBot, targetGroup)) {
      throw new PeerCollabError(
        'peer_target_group_disabled',
        `目标伙伴「${targetBot.name}」未配置或未启用本群响应`,
        403,
      )
    }
    if (!targetGroup.collab?.enabled) {
      throw new PeerCollabError(
        'peer_target_collab_disabled',
        `目标伙伴「${targetBot.name}」在本群未开启多智能体协作`,
        403,
      )
    }

    const sourceOpenId =
      this.host.connections.getTransport(sourceBotId)?.state?.botOpenId?.trim() || ''
    const reciprocal = findReciprocalPeerEntry(targetGroup.collab.peers, {
      botId: sourceBotId,
      larkAppId: sourceBot.larkAppId,
      openId: sourceOpenId,
    })
    if (!reciprocal) {
      throw new PeerCollabError(
        'peer_not_whitelisted',
        `目标伙伴「${targetBot.name}」的本群协作白名单未授权来自「${sourceBot.name}」的静默咨询`,
        403,
      )
    }
    if (reciprocal.allowAsk === false) {
      throw new PeerCollabError(
        'peer_ask_disabled',
        `目标伙伴「${targetBot.name}」的本群配置禁止来自「${sourceBot.name}」的静默咨询`,
        403,
      )
    }

    return {
      question,
      contextText,
      chatId,
      sourceBot,
      sourceOpenId,
      targetBot,
      targetGroup,
      targetOpenId: target.openId,
    }
  }

  private reservePeerAskSlot(
    input: PeerAskRequestInput,
    validated: ReturnType<LocalPeerBus['validatePeerAskRequest']>,
    startedMs: number,
  ): {
    readonly askId: string
    readonly askController: AbortController
    readonly askState: ActivePeerAskState
    readonly parentSessionId?: string
    readonly callChain: readonly string[]
    readonly depth: number
    readonly parentCancelSignal?: AbortSignal
    readonly originReplyToMessageId?: string
    readonly originReplyInThread: boolean
    readonly threadAnchor?: string
    readonly threadAnchors: ReadonlySet<string>
    readonly sourceHumanOpenId?: string
    readonly sourceHumanUnionId?: string
    readonly sourceHumanName?: string
    readonly sourceHumanDelegatedFromSchedule?: boolean
    readonly skipThreadHistoryFallback?: boolean
  } {
    const { sourceBot, targetBot, targetOpenId, chatId, question } = validated
    const facade = this.host.getFacade()
    const identity = facade.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const parentSessionId = identity.canonicalSessionId
    const parentAsk = parentSessionId ? this.activeAsksBySession.get(parentSessionId) : undefined
    const callChain = parentAsk
      ? [...parentAsk.callChain, targetBot.id]
      : [sourceBot.id, targetBot.id]
    const depth = parentAsk ? parentAsk.depth + 1 : 1

    if ((parentAsk?.callChain ?? [sourceBot.id]).includes(targetBot.id)) {
      throw new PeerCollabError(
        'peer_ask_cycle_detected',
        `检测到循环委派调用链（${callChain.join(' -> ')}），已拦截`,
        409,
      )
    }
    if (depth > MAX_PEER_ASK_DEPTH) {
      throw new PeerCollabError(
        'peer_ask_max_depth',
        `同机静默委派嵌套深度超过上限（最大 ${MAX_PEER_ASK_DEPTH} 层，当前调用链：${callChain.join(' -> ')}）`,
        409,
      )
    }
    if (this.activeAsksById.size >= MAX_CONCURRENT_PEER_ASKS) {
      throw new PeerCollabError(
        'peer_ask_concurrency_limit',
        `当前同机后台静默委派并发已达上限（${MAX_CONCURRENT_PEER_ASKS}），请稍后重试或改用 workmate peer handoff`,
        429,
      )
    }

    const inbound = this.host.getInbound()
    const parentExecCtx = parentSessionId
      ? inbound.getExecutingTurnContext(parentSessionId)
      : undefined
    const parentCancelSignal = parentSessionId
      ? inbound.getSessionCancelSignal?.(parentSessionId)
      : undefined

    const originReplyToMessageId =
      parentAsk?.originReplyToMessageId ??
      parentExecCtx?.replyToMessageId ??
      parentExecCtx?.rootId ??
      parentExecCtx?.messageId
    const originReplyInThread =
      parentAsk?.originReplyInThread ??
      Boolean(parentExecCtx?.replyInThread || parentExecCtx?.threadId)
    const parentTaskAnchor = parentSessionId
      ? this.host.store.findCollabTaskAnchorBySession?.(parentSessionId, chatId)
      : undefined
    const threadAnchor =
      (parentAsk?.threadAnchor?.startsWith('omt_') ? parentAsk.threadAnchor : undefined) ??
      (parentExecCtx?.threadId?.startsWith('omt_') ? parentExecCtx.threadId : undefined) ??
      (parentTaskAnchor?.startsWith('omt_') ? parentTaskAnchor : undefined) ??
      parentAsk?.threadAnchor ??
      parentExecCtx?.threadId ??
      parentTaskAnchor ??
      parentExecCtx?.rootId ??
      parentExecCtx?.messageId
    const threadAnchors = collectThreadAnchors(
      parentAsk?.threadAnchors,
      parentAsk?.threadAnchor,
      parentAsk?.originReplyToMessageId,
      parentExecCtx?.threadId,
      parentExecCtx?.rootId,
      parentExecCtx?.replyToMessageId,
      parentExecCtx?.messageId,
      parentTaskAnchor,
      originReplyToMessageId,
      threadAnchor,
    )

    const parentAutomationOrigin =
      !parentExecCtx && parentSessionId
        ? this.host.resolveAutomationOriginHuman?.(parentSessionId)
        : undefined
    const isParentAutomation =
      Boolean(parentAsk?.originFromAutomation) ||
      Boolean(parentExecCtx?.senderType === 'bot' && parentExecCtx.originFromAutomation) ||
      (!parentAsk &&
        !parentExecCtx &&
        Boolean(parentSessionId && this.host.isAutomationSession?.(parentSessionId)))
    const sourceHumanOpenId =
      (parentExecCtx?.senderType === 'bot'
        ? parentExecCtx.originHumanOpenId
        : parentExecCtx?.senderOpenId) ?? parentAutomationOrigin?.openId
    const sourceHumanUnionId =
      parentAsk?.originHumanUnionId ??
      (parentExecCtx?.senderType === 'bot'
        ? parentExecCtx.originHumanUnionId
        : parentExecCtx?.senderUnionId) ??
      parentAutomationOrigin?.unionId
    const sourceHumanName =
      (parentExecCtx?.senderType === 'bot'
        ? parentExecCtx.originHumanName
        : parentExecCtx?.senderName) ?? parentAutomationOrigin?.name
    const sourceHumanDelegatedFromSchedule = parentAsk
      ? parentAsk.originHumanDelegatedFromSchedule === true
      : parentExecCtx?.senderType === 'bot'
        ? parentExecCtx.originHumanDelegatedFromSchedule === true
        : parentExecCtx?.senderType === 'user'
          ? false
          : parentAutomationOrigin?.delegatedFromSchedule === true

    const askId = `ask_${randomUUID().slice(0, 12)}`
    const askController = new AbortController()
    const askState: ActivePeerAskState = {
      askId,
      fromBotId: sourceBot.id,
      toBotId: targetBot.id,
      toBotName: targetBot.name,
      ...(targetOpenId ? { toOpenId: targetOpenId } : {}),
      startedAtMs: startedMs,
      questionPreview: question.slice(0, 80),
      ...(parentSessionId ? { parentSessionId } : {}),
      chatId,
      ...(threadAnchor ? { threadAnchor } : {}),
      threadAnchors,
      callChain,
      depth,
      ...(originReplyToMessageId ? { originReplyToMessageId } : {}),
      originReplyInThread,
      ...(sourceHumanUnionId ? { originHumanUnionId: sourceHumanUnionId } : {}),
      ...(sourceHumanDelegatedFromSchedule ? { originHumanDelegatedFromSchedule: true } : {}),
      ...(isParentAutomation ? { originFromAutomation: true } : {}),
      controller: askController,
      clockControl: { activeHumanWaitIds: new Set<string>() },
    }
    this.activeAsksById.set(askId, askState)

    return {
      askId,
      askController,
      askState,
      ...(parentSessionId ? { parentSessionId } : {}),
      callChain,
      depth,
      ...(parentCancelSignal ? { parentCancelSignal } : {}),
      ...(originReplyToMessageId ? { originReplyToMessageId } : {}),
      originReplyInThread,
      ...(threadAnchor ? { threadAnchor } : {}),
      threadAnchors,
      ...(sourceHumanOpenId ? { sourceHumanOpenId } : {}),
      ...(sourceHumanUnionId ? { sourceHumanUnionId } : {}),
      ...(sourceHumanName ? { sourceHumanName } : {}),
      ...(sourceHumanDelegatedFromSchedule ? { sourceHumanDelegatedFromSchedule: true } : {}),
      ...(isParentAutomation ? { skipThreadHistoryFallback: true } : {}),
    }
  }

  private async resolvePeerAskCallContext(
    reservation: ReturnType<LocalPeerBus['reservePeerAskSlot']>,
    validated: ReturnType<LocalPeerBus['validatePeerAskRequest']>,
    inputSignal: AbortSignal | undefined,
    artifacts: readonly PeerArtifactRef[],
    startedMs: number,
  ): Promise<{
    readonly parentSessionId?: string
    readonly callChain: readonly string[]
    readonly depth: number
    readonly parentCancelSignal?: AbortSignal
    readonly originReplyToMessageId?: string
    readonly originReplyInThread: boolean
    readonly threadAnchor?: string
    readonly threadAnchors: ReadonlySet<string>
    readonly originHuman?: PeerCollabOriginHuman
    readonly originFromAutomation?: boolean
  }> {
    const { sourceBot, sourceOpenId, targetBot, targetOpenId, chatId, question } = validated
    const originHuman = await this.resolveOriginHumanForTargetBot({
      sourceBotId: sourceBot.id,
      targetBot,
      chatId,
      ...(reservation.threadAnchor ? { threadRef: reservation.threadAnchor } : {}),
      ...(reservation.sourceHumanOpenId ? { sourceHumanOpenId: reservation.sourceHumanOpenId } : {}),
      ...(reservation.sourceHumanUnionId ? { sourceHumanUnionId: reservation.sourceHumanUnionId } : {}),
      ...(reservation.sourceHumanName ? { sourceHumanName: reservation.sourceHumanName } : {}),
      ...(reservation.sourceHumanDelegatedFromSchedule ? { delegatedFromSchedule: true } : {}),
      ...(reservation.skipThreadHistoryFallback ? { skipThreadHistoryFallback: true } : {}),
    })

    if (
      reservation.askController.signal.aborted ||
      inputSignal?.aborted ||
      reservation.parentCancelSignal?.aborted ||
      this.host.shutdownSignal.aborted
    ) {
      const errMsg = `向「${targetBot.name}」的同机静默委派已取消`
      this.host.store.recordPeerCollabEvent({
        kind: 'ask',
        mode: 'local',
        chatId,
        ...(reservation.threadAnchor ? { threadAnchor: reservation.threadAnchor } : {}),
        ...(reservation.threadAnchor?.startsWith('omt_') ? { threadId: reservation.threadAnchor } : {}),
        fromBotId: sourceBot.id,
        ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
        ...(reservation.parentSessionId ? { fromSessionId: reservation.parentSessionId } : {}),
        toBotId: targetBot.id,
        toOpenId: targetOpenId,
        triggerMessageId: reservation.askId,
        hopCount: reservation.depth,
        maxHops: MAX_PEER_ASK_DEPTH,
        status: 'cancelled',
        summary: `${question.slice(0, 80)}（${errMsg}）`,
        ...(artifacts.length > 0 ? { artifacts } : {}),
        durationMs: Math.max(0, Date.now() - startedMs),
      })
      throw new PeerCollabError('peer_ask_cancelled', errMsg, 499)
    }

    if (
      originHuman?.unionId &&
      (reservation.askState.originHumanUnionId !== originHuman.unionId ||
        Boolean(reservation.askState.originHumanDelegatedFromSchedule) !==
          Boolean(originHuman.delegatedFromSchedule))
    ) {
      this.activeAsksById.set(reservation.askId, {
        ...reservation.askState,
        originHumanUnionId: originHuman.unionId,
        ...(originHuman.delegatedFromSchedule ? { originHumanDelegatedFromSchedule: true } : {}),
      })
    }

    return {
      ...(reservation.parentSessionId ? { parentSessionId: reservation.parentSessionId } : {}),
      callChain: reservation.callChain,
      depth: reservation.depth,
      ...(reservation.parentCancelSignal ? { parentCancelSignal: reservation.parentCancelSignal } : {}),
      ...(reservation.originReplyToMessageId
        ? { originReplyToMessageId: reservation.originReplyToMessageId }
        : {}),
      originReplyInThread: reservation.originReplyInThread,
      ...(reservation.threadAnchor ? { threadAnchor: reservation.threadAnchor } : {}),
      threadAnchors: reservation.threadAnchors,
      ...(originHuman ? { originHuman } : {}),
      ...(reservation.skipThreadHistoryFallback ? { originFromAutomation: true } : {}),
    }
  }

  private async buildPeerAskExecutionSpec(options: {
    readonly askId: string
    readonly startedMs: number
    readonly validated: ReturnType<LocalPeerBus['validatePeerAskRequest']>
    readonly callCtx: Awaited<ReturnType<LocalPeerBus['resolvePeerAskCallContext']>>
    readonly artifacts: readonly PeerArtifactRef[]
    readonly timeoutMs: number
  }): Promise<{
    readonly askId: string
    readonly routeKey: string
    readonly timeoutMs: number
    readonly maxToolCalls: number
    readonly artifacts: readonly PeerArtifactRef[]
    readonly promptText: string
    readonly syntheticMsg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly execCtx: ExecutingTurnContext
  }> {
    const { askId, startedMs, validated, callCtx, artifacts, timeoutMs } = options
    const maxToolCalls = DEFAULT_PEER_ASK_MAX_TOOL_CALLS
    const { sourceBot, sourceOpenId, targetBot, targetGroup, targetOpenId, chatId, question, contextText } =
      validated
    const routeKey = `peer-ask:${targetBot.larkAppId}:${chatId}:${askId}`
    const chatName =
      this.host.store.resolveChatName(targetBot.id, chatId) ??
      this.host.store.resolveChatName(sourceBot.id, chatId)
    const runtime = resolveEffectiveAgentRuntime(targetBot, targetGroup)
    const effectiveReasoningEffort = await resolvePeerAskReasoningEffort({
      ...(this.host.runtimes ? { runtimes: this.host.runtimes } : {}),
      agentPreset: runtime.agentPreset,
      ...(runtime.runtimeProfileId ? { runtimeProfileId: runtime.runtimeProfileId } : {}),
      ...(targetBot.provider ? { provider: targetBot.provider } : {}),
      ...(runtime.model ? { model: runtime.model } : {}),
      ...(runtime.reasoningEffort ? { currentEffort: runtime.reasoningEffort } : {}),
    })
    const workingDir = resolveEffectiveWorkingDir(targetBot, targetGroup)
    const workspaceName = this.host.store.resolveGroupWorkspaceName(targetBot, targetGroup, chatName)

    // Zero-network lightweight first-turn context injection:
    // 1. Effective target <role> (honoring group inherit / append / override)
    // 2. Local Layer 1 <memory> matching current question
    // 3. Up to 6 recent thread/chat summaries from in-memory TriageContextStore (0 Feishu HTTP calls)
    // 4. Target bot's own latest 1~2 turns summary in this thread (local-only, <= 1,500 chars)
    const reminders: string[] = []
    const roleReminder = composeRoleReminder(targetBot, targetGroup)
    if (roleReminder) reminders.push(roleReminder)
    const memoryReminder = this.host.memory?.composeFirstTurnReminder(
      {
        botId: targetBot.id,
        chatId,
        workingDir,
      },
      {
        includeWhenEmpty: false,
        queryText: question,
      },
    )
    if (memoryReminder) reminders.push(memoryReminder)
    const recentEntries = selectPeerAskRecentMessages({
      ...(this.host.triage ? { triage: this.host.triage } : {}),
      sourceBot,
      targetBot,
      chatId,
      threadAnchors: callCtx.threadAnchors,
    })
    const recentReminder = composePeerAskRecentContextReminder(recentEntries)
    if (recentReminder) reminders.push(recentReminder)
    const targetThreadMemory = await buildPeerAskTargetThreadMemoryReminder({
      ctx: this.host.ctx,
      store: this.host.store,
      targetBot,
      chatId,
      threadAnchors: callCtx.threadAnchors,
      ...(callCtx.parentSessionId ? { excludeSessionId: callCtx.parentSessionId } : {}),
    })
    if (targetThreadMemory) reminders.push(targetThreadMemory)

    const askBody = composePeerAskPrompt({
      fromBotName: sourceBot.name,
      ...(sourceBot.role?.enabled && sourceBot.role.name.trim()
        ? { fromRoleSummary: sourceBot.role.name.trim() }
        : {}),
      ...(chatName ? { chatName } : {}),
      question,
      ...(contextText ? { context: contextText } : {}),
      ...(artifacts.length > 0 ? { artifacts } : {}),
      timeoutSec: Math.round(timeoutMs / 1000),
      maxToolCalls,
    })
    const promptText = composeTurnPrompt(reminders, askBody)

    const syntheticMsg: InboundLarkMessage = {
      botId: targetBot.id,
      larkAppId: targetBot.larkAppId,
      ...(targetOpenId ? { botOpenId: targetOpenId } : {}),
      messageId: askId,
      ...(callCtx.originReplyToMessageId ? { replyAnchorMessageId: callCtx.originReplyToMessageId } : {}),
      localBusSynthetic: true,
      ...(callCtx.originFromAutomation ? { localBusAutomationOrigin: true } : {}),
      chatId,
      chatType: 'group',
      ...(callCtx.threadAnchor ? { rootId: callCtx.threadAnchor } : {}),
      msgType: 'text',
      ...(sourceOpenId ? { senderOpenId: sourceOpenId } : {}),
      senderType: 'bot',
      text: question,
      rawContent: JSON.stringify({ text: question }),
      mentions: [],
      imageKeys: [],
      createTimeMs: startedMs,
    }

    const decision: AgentDecision = {
      action: 'agent',
      trigger: 'peer-ask',
      routeKey,
      replyMode: 'new-topic',
      sessionMode: 'per_message',
      workingDir,
      workspaceName,
      agentPreset: runtime.agentPreset,
      ...(runtime.runtimeProfileId ? { runtimeProfileId: runtime.runtimeProfileId } : {}),
      ...(runtime.model ? { model: runtime.model } : {}),
      ...(effectiveReasoningEffort ? { reasoningEffort: effectiveReasoningEffort } : {}),
      ...(chatName ? { chatName } : {}),
      ...(roleReminder ? { roleReminder } : {}),
      turnReminders: [],
      userText: question,
      promptText,
      useCard: false,
      sendIntermediateMessages: false,
      allowSilentEmptyReply: false,
      autoCloseAfterCompletion: true,
    }

    // Register executing turn context so approval / ask-user cards surface
    // directly in the original Feishu group thread for the human initiator.
    const execCtx: ExecutingTurnContext = {
      botId: targetBot.id,
      larkAppId: targetBot.larkAppId,
      chatId,
      chatType: 'group',
      ...(chatName ? { chatName } : {}),
      trigger: 'peer-ask',
      ...(sourceOpenId ? { senderOpenId: sourceOpenId } : {}),
      senderType: 'bot',
      batchAllHuman: false,
      senderName: sourceBot.name,
      ...(callCtx.originHuman?.openId ? { originHumanOpenId: callCtx.originHuman.openId } : {}),
      ...(callCtx.originHuman?.unionId ? { originHumanUnionId: callCtx.originHuman.unionId } : {}),
      ...(callCtx.originHuman?.name ? { originHumanName: callCtx.originHuman.name } : {}),
      ...(callCtx.originHuman?.delegatedFromSchedule
        ? { originHumanDelegatedFromSchedule: true }
        : {}),
      ...(callCtx.originFromAutomation ? { originFromAutomation: true } : {}),
      workingDir,
      routeKey,
      messageId: askId,
      ...(callCtx.threadAnchor ? { rootId: callCtx.threadAnchor } : {}),
      replyMode: 'new-topic',
      ...(callCtx.originReplyToMessageId ? { replyToMessageId: callCtx.originReplyToMessageId } : {}),
      replyInThread: callCtx.originReplyInThread,
    }

    return {
      askId,
      routeKey,
      timeoutMs,
      maxToolCalls,
      artifacts,
      promptText,
      syntheticMsg,
      decision,
      execCtx,
    }
  }

  private async runEphemeralPeerAskSession(options: {
    readonly resources: PeerAskResources
    readonly askId: string
    readonly askController: AbortController
    readonly clockControl: ActivePeerAskClockControl
    readonly inputSignal?: AbortSignal
    readonly startedMs: number
    readonly validated: ReturnType<LocalPeerBus['validatePeerAskRequest']>
    readonly callCtx: Awaited<ReturnType<LocalPeerBus['resolvePeerAskCallContext']>>
    readonly spec: Awaited<ReturnType<LocalPeerBus['buildPeerAskExecutionSpec']>>
  }): Promise<PeerAskResult> {
    const { resources, askId, askController, clockControl, inputSignal, startedMs, validated, callCtx, spec } =
      options
    const { sourceBot, sourceOpenId, targetBot, targetOpenId, chatId, question } = validated
    const { routeKey, timeoutMs, maxToolCalls, artifacts, promptText, syntheticMsg, decision, execCtx } =
      spec
    const inbound = this.host.getInbound()

    const askState: ActivePeerAskState = {
      askId,
      fromBotId: sourceBot.id,
      toBotId: targetBot.id,
      toBotName: targetBot.name,
      ...(targetOpenId ? { toOpenId: targetOpenId } : {}),
      startedAtMs: startedMs,
      questionPreview: question.slice(0, 80),
      ...(callCtx.parentSessionId ? { parentSessionId: callCtx.parentSessionId } : {}),
      chatId,
      ...(callCtx.threadAnchor ? { threadAnchor: callCtx.threadAnchor } : {}),
      threadAnchors: callCtx.threadAnchors,
      callChain: callCtx.callChain,
      depth: callCtx.depth,
      ...(callCtx.originReplyToMessageId ? { originReplyToMessageId: callCtx.originReplyToMessageId } : {}),
      originReplyInThread: callCtx.originReplyInThread,
      ...(callCtx.originHuman?.unionId ? { originHumanUnionId: callCtx.originHuman.unionId } : {}),
      ...(callCtx.originHuman?.delegatedFromSchedule
        ? { originHumanDelegatedFromSchedule: true }
        : {}),
      ...(callCtx.originFromAutomation ? { originFromAutomation: true } : {}),
      controller: askController,
      clockControl,
    }
    this.activeAsksById.set(askId, askState)

    let timedOut = false
    let hardToolCapExceeded = false
    const deadlineTimer = createPauseableTimer(timeoutMs, () => {
      timedOut = true
      if (!askController.signal.aborted) {
        askController.abort(new TurnAbortedError('user', `同机委派超时（${Math.round(timeoutMs / 1000)}s）`))
      }
    })
    resources.deadlineTimer = deadlineTimer
    clockControl.pause = () => {
      deadlineTimer.pause()
      resources.budgetGuard?.pause()
    }
    clockControl.resume = () => {
      deadlineTimer.resume()
      resources.budgetGuard?.resume()
    }

    const linked = linkAbortSignals([
      this.host.shutdownSignal,
      inputSignal,
      callCtx.parentCancelSignal,
      askController.signal,
    ])
    resources.linked = linked

    const initialAskAnchor =
      callCtx.threadAnchor ||
      (callCtx.parentSessionId
        ? this.host.store.findCollabTaskAnchorBySession?.(callCtx.parentSessionId, chatId)
        : undefined) ||
      askId
    const recordAskCollabSession = (sid: string) => {
      const liveAnchor =
        (callCtx.parentSessionId
          ? this.host.store.findCollabTaskAnchorBySession?.(callCtx.parentSessionId, chatId)
          : undefined) ?? initialAskAnchor
      const liveThreadId = liveAnchor.startsWith('omt_') ? liveAnchor : undefined
      this.host.store.upsertCollabTaskSession?.({
        chatId,
        taskAnchor: liveAnchor,
        sessionId: sid,
        botId: targetBot.id,
        roleKind: 'peer_ask',
        sessionScope: 'per_message',
        ...(callCtx.parentSessionId ? { parentSessionId: callCtx.parentSessionId } : {}),
        triggerMessageId: askId,
        ...(liveThreadId ? { threadId: liveThreadId } : {}),
        title: deriveInitialCollabTaskTitle(question),
        agentPreset: decision.agentPreset,
        ...(decision.model ? { model: decision.model } : {}),
        ...(callCtx.originHuman?.name ? { originSenderName: callCtx.originHuman.name } : {}),
        firstTurnAtMs: startedMs,
        lastActivityMs: Date.now(),
      })
    }
    const resolveFinalAskAnchor = (): string =>
      (resources.session
        ? this.host.store.findCollabTaskAnchorBySession?.(resources.session.id, chatId)
        : undefined) ??
      (callCtx.parentSessionId
        ? this.host.store.findCollabTaskAnchorBySession?.(callCtx.parentSessionId, chatId)
        : undefined) ??
      initialAskAnchor

    const bindSession = (id: string) => {
      const previous = resources.session
      resources.session = { id, routeKey }
      if (previous) {
        this.activeAsksBySession.delete(previous.id)
        previous.unregister?.()
      }
      const active = { ...askState, ephemeralSessionId: id }
      this.activeAsksById.set(askId, active)
      this.activeAsksBySession.set(id, active)
      recordAskCollabSession(id)
      resources.session.unregister = inbound.registerEphemeralExecutingContext?.(id, execCtx)
    }

    try {
      if (linked.signal.aborted) {
        throw linked.signal.reason ?? new TurnAbortedError('user', '同机后台委派已取消')
      }
      let acquired = await this.host.sessions.acquireAgent(targetBot, syntheticMsg, decision, {
        senderName: sourceBot.name,
        signal: linked.signal,
        ephemeralUntracked: true,
        allowRetiringBorrow: true,
      })
      bindSession(acquired.sessionId)

      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (linked.signal.aborted) {
          throw linked.signal.reason ?? new TurnAbortedError('user', '同机后台委派已取消')
        }
        if (
          typeof this.host.sessions.isAgentLive !== 'function' ||
          this.host.sessions.isAgentLive(acquired.sessionId, acquired.agent)
        ) {
          break
        }
        const prevSessionId = acquired.sessionId
        acquired = await this.host.sessions.acquireAgent(targetBot, syntheticMsg, decision, {
          forceResumeSessionId: prevSessionId,
          senderName: sourceBot.name,
          signal: linked.signal,
          ephemeralUntracked: true,
          allowRetiringBorrow: true,
        })
        if (acquired.sessionId !== prevSessionId) bindSession(acquired.sessionId)
      }
      if (linked.signal.aborted) {
        throw linked.signal.reason ?? new TurnAbortedError('user', '同机后台委派已取消')
      }

      resources.budgetGuard = createPeerAskBudgetGuard({
        ctx: this.host.ctx,
        agent: acquired.agent,
        sessionId: acquired.sessionId,
        timeoutMs,
        maxToolCalls,
        elapsedMs: Math.max(0, Date.now() - startedMs),
        ...(this.host.trySteer ? { trySteer: this.host.trySteer } : {}),
        onHardToolCapExceeded: (capEv) => {
          hardToolCapExceeded = true
          this.host.ctx.logger?.warn?.(
            `[workmate][peer-ask] hard tool cap exceeded for askId=${askId} target=${targetBot.name} toolCalls=${capEv.toolCalls} hardCap=${capEv.hardCap} softBrakeReason=${capEv.softBrakeReason ?? 'none'} hasPartialAnswer=${Boolean(capEv.partialAnswer)}`,
          )
          if (!askController.signal.aborted) {
            askController.abort(
              new TurnAbortedError(
                'user',
                `同机委派工具调用超出上限（${capEv.toolCalls}/${capEv.hardCap}），已提前止损`,
              ),
            )
          }
        },
      })
      if (clockControl.activeHumanWaitIds.size > 0) {
        resources.budgetGuard.pause()
      }

      const runner =
        this.host.runTurn ??
        ((agent, content, opts) =>
          runTurnAndCollectReply(this.host.ctx, agent, content, {
            signal: opts.signal,
            cancelSignal: opts.cancelSignal,
          }))

      const rawReply = await runner(acquired.agent, [{ type: 'text', text: promptText }], {
        signal: this.host.shutdownSignal,
        cancelSignal: linked.signal,
      })
      const answer = normalizeReplyText(rawReply) || '（伙伴已完成检查，无文本输出）'
      const durationMs = Math.max(0, Date.now() - startedMs)

      const finalAskAnchor = resolveFinalAskAnchor()
      const finalAskThreadId = finalAskAnchor.startsWith('omt_') ? finalAskAnchor : undefined
      this.host.store.recordPeerCollabEvent({
        kind: 'ask',
        mode: 'local',
        chatId,
        threadAnchor: finalAskAnchor,
        ...(finalAskThreadId ? { threadId: finalAskThreadId } : {}),
        fromBotId: sourceBot.id,
        ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
        ...(callCtx.parentSessionId ? { fromSessionId: callCtx.parentSessionId } : {}),
        toBotId: targetBot.id,
        toOpenId: targetOpenId,
        toSessionId: acquired.sessionId,
        triggerMessageId: askId,
        hopCount: callCtx.depth,
        maxHops: MAX_PEER_ASK_DEPTH,
        status: 'ok',
        summary: question.slice(0, 120),
        ...(artifacts.length > 0 ? { artifacts } : {}),
        durationMs,
      })

      return {
        mode: 'local',
        fromBotId: sourceBot.id,
        toBotId: targetBot.id,
        toBotName: targetBot.name,
        chatId,
        depth: callCtx.depth,
        durationMs,
        answer,
      }
    } catch (err) {
      const durationMs = Math.max(0, Date.now() - startedMs)
      const { budgetGuard } = resources
      const ephemeralSessionId = resources.session?.id
      const toolCalls = budgetGuard?.getToolCallCount()
      const softBrakeReason = budgetGuard?.getSoftBrakeReason()
      const partialAnswer = budgetGuard?.getPartialAnswer()
      const diagParts = [
        toolCalls !== undefined ? `toolCalls=${toolCalls}` : '',
        softBrakeReason ? `softBrakeReason=${softBrakeReason}` : '',
      ].filter(Boolean)
      const diagSuffix = diagParts.length > 0 ? ` [${diagParts.join(', ')}]` : ''

      if (hardToolCapExceeded && !timedOut) {
        const finalAskAnchor = resolveFinalAskAnchor()
        const finalAskThreadId = finalAskAnchor.startsWith('omt_') ? finalAskAnchor : undefined
        if (partialAnswer) {
          const stoppedAnswer = `${partialAnswer}\n\n（注：目标运行时不支持中途软刹车，工具调用已达 ${toolCalls ?? maxToolCalls} 步超出上限 ${maxToolCalls} 步，已提前止损并返回上述已捕获结论；如需多步深入排查请改用 workmate peer handoff 异步交棒）`
          this.host.store.recordPeerCollabEvent({
            kind: 'ask',
            mode: 'local',
            chatId,
            threadAnchor: finalAskAnchor,
            ...(finalAskThreadId ? { threadId: finalAskThreadId } : {}),
            fromBotId: sourceBot.id,
            ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
            ...(callCtx.parentSessionId ? { fromSessionId: callCtx.parentSessionId } : {}),
            toBotId: targetBot.id,
            toOpenId: targetOpenId,
            ...(ephemeralSessionId ? { toSessionId: ephemeralSessionId } : {}),
            triggerMessageId: askId,
            hopCount: callCtx.depth,
            maxHops: MAX_PEER_ASK_DEPTH,
            status: 'ok',
            summary: `${question.slice(0, 80)}（超步止损返回已捕获结论${diagSuffix}）`,
            ...(artifacts.length > 0 ? { artifacts } : {}),
            durationMs,
          })
          return {
            mode: 'local',
            fromBotId: sourceBot.id,
            toBotId: targetBot.id,
            toBotName: targetBot.name,
            chatId,
            depth: callCtx.depth,
            durationMs,
            answer: stoppedAnswer,
            stoppedByHardToolCap: true,
            ...(softBrakeReason ? { softBrakeReason } : {}),
            ...(toolCalls !== undefined ? { toolCalls } : {}),
          }
        }
        const capErrMsg = `向「${targetBot.name}」的同机静默委派因目标运行时不支持中途软刹车且工具调用超出上限（${toolCalls ?? maxToolCalls} 步 / 上限 ${maxToolCalls} 步）提前止损，未捕获到有效中间结论；请改用 workmate peer handoff 异步交棒`
        this.host.store.recordPeerCollabEvent({
          kind: 'ask',
          mode: 'local',
          chatId,
          threadAnchor: finalAskAnchor,
          ...(finalAskThreadId ? { threadId: finalAskThreadId } : {}),
          fromBotId: sourceBot.id,
          ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
          ...(callCtx.parentSessionId ? { fromSessionId: callCtx.parentSessionId } : {}),
          toBotId: targetBot.id,
          toOpenId: targetOpenId,
          ...(ephemeralSessionId ? { toSessionId: ephemeralSessionId } : {}),
          triggerMessageId: askId,
          hopCount: callCtx.depth,
          maxHops: MAX_PEER_ASK_DEPTH,
          status: 'error',
          summary: `${question.slice(0, 80)}（${capErrMsg}${diagSuffix}）`,
          ...(artifacts.length > 0 ? { artifacts } : {}),
          durationMs,
        })
        throw new PeerCollabError('peer_ask_tool_cap_exceeded', capErrMsg, 504, {
          ...(softBrakeReason ? { softBrakeReason } : {}),
          ...(toolCalls !== undefined ? { toolCalls } : {}),
        })
      }

      const isCancelled = !timedOut && (linked.signal.aborted || err instanceof TurnAbortedError)
      const status: 'timeout' | 'cancelled' | 'error' = timedOut
        ? 'timeout'
        : isCancelled
          ? 'cancelled'
          : 'error'
      const timeoutPartialAnswer = timedOut ? partialAnswer : undefined
      const baseTimeoutMsg = `向「${targetBot.name}」的同机静默委派已超时（${Math.round(timeoutMs / 1000)}s）；多步复核、长耗时排查或需对方修改代码/独立验收的任务请改用 workmate peer handoff 异步交棒`
      const errMsg = timedOut
        ? timeoutPartialAnswer
          ? `${baseTimeoutMsg}\n\n已捕获最后有效中间结论：\n${timeoutPartialAnswer}`
          : baseTimeoutMsg
        : isCancelled
          ? `向「${targetBot.name}」的同机静默委派已取消`
          : err instanceof Error
            ? err.message
            : String(err)
      const eventSummaryReason = timedOut ? `${baseTimeoutMsg}${diagSuffix}` : `${errMsg}${diagSuffix}`

      if (timedOut) {
        this.host.ctx.logger?.warn?.(
          `[workmate][peer-ask] timed out askId=${askId} target=${targetBot.name} timeoutMs=${timeoutMs} toolCalls=${toolCalls ?? 0} softBrakeReason=${softBrakeReason ?? 'none'} partialAnswerChars=${timeoutPartialAnswer?.length ?? 0}`,
        )
      }

      const finalAskAnchor = resolveFinalAskAnchor()
      const finalAskThreadId = finalAskAnchor.startsWith('omt_') ? finalAskAnchor : undefined
      this.host.store.recordPeerCollabEvent({
        kind: 'ask',
        mode: 'local',
        chatId,
        threadAnchor: finalAskAnchor,
        ...(finalAskThreadId ? { threadId: finalAskThreadId } : {}),
        fromBotId: sourceBot.id,
        ...(sourceOpenId ? { fromOpenId: sourceOpenId } : {}),
        ...(callCtx.parentSessionId ? { fromSessionId: callCtx.parentSessionId } : {}),
        toBotId: targetBot.id,
        toOpenId: targetOpenId,
        ...(ephemeralSessionId ? { toSessionId: ephemeralSessionId } : {}),
        triggerMessageId: askId,
        hopCount: callCtx.depth,
        maxHops: MAX_PEER_ASK_DEPTH,
        status,
        summary: `${question.slice(0, 80)}（${eventSummaryReason}）`,
        ...(artifacts.length > 0 ? { artifacts } : {}),
        durationMs,
      })

      if (timedOut) {
        throw new PeerCollabError('peer_ask_timeout', errMsg, 504, {
          ...(timeoutPartialAnswer ? { partialAnswer: timeoutPartialAnswer } : {}),
          ...(softBrakeReason ? { softBrakeReason } : {}),
          ...(toolCalls !== undefined ? { toolCalls } : {}),
        })
      }
      if (isCancelled) {
        throw new PeerCollabError('peer_ask_cancelled', errMsg, 499)
      }
      throw new PeerCollabError('peer_ask_failed', errMsg, 500)
    }
  }

  /**
   * Pauses the wall-clock timeout and 75% soft-brake timers for an active ephemeral
   * `peer ask` session (and any enclosing ancestor `peer ask`) while waiting for a
   * human approval or interactive question card.
   */
  beginSessionHumanWait(sessionId: string, interactionId: string): void {
    const cleanSid = sessionId.trim()
    const cleanId = interactionId.trim()
    if (!cleanSid || !cleanId) return
    const visited = new Set<string>()
    let cursor: string | undefined = cleanSid
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      const state = this.activeAsksBySession.get(cursor)
      if (!state) break
      const prevSize = state.clockControl.activeHumanWaitIds.size
      state.clockControl.activeHumanWaitIds.add(cleanId)
      if (prevSize === 0 && state.clockControl.activeHumanWaitIds.size > 0) {
        state.clockControl.pause?.()
      }
      cursor = state.parentSessionId
    }
  }

  /**
   * Resumes the wall-clock timeout and 75% soft-brake timers with remaining budget once
   * all foreground human-wait interactions for this `peer ask` session have settled.
   */
  endSessionHumanWait(sessionId: string, interactionId: string): void {
    const cleanSid = sessionId.trim()
    const cleanId = interactionId.trim()
    if (!cleanSid || !cleanId) return
    const visited = new Set<string>()
    let cursor: string | undefined = cleanSid
    while (cursor && !visited.has(cursor)) {
      visited.add(cursor)
      const state = this.activeAsksBySession.get(cursor)
      if (!state) break
      const had = state.clockControl.activeHumanWaitIds.delete(cleanId)
      if (had && state.clockControl.activeHumanWaitIds.size === 0) {
        state.clockControl.resume?.()
      }
      cursor = state.parentSessionId
    }
  }

  listActiveAsks(
    filter: {
      readonly chatId?: string
      readonly threadAnchor?: string
      readonly threadAnchors?: ReadonlySet<string> | readonly (string | undefined)[]
      readonly parentSessionId?: string
      readonly targetBotId?: string
      readonly nowMs?: number
    } = {},
  ): ActivePeerAskSummary[] {
    const now = filter.nowMs ?? Date.now()
    const filterAnchors = collectThreadAnchors(filter.threadAnchor, filter.threadAnchors)
    const out: ActivePeerAskSummary[] = []
    for (const state of this.activeAsksById.values()) {
      if (state.controller.signal.aborted) continue
      if (filter.chatId && state.chatId !== filter.chatId) continue
      if (filter.parentSessionId && state.parentSessionId !== filter.parentSessionId) continue
      if (
        filterAnchors.size > 0 &&
        state.threadAnchors.size > 0 &&
        !threadAnchorsIntersect(state.threadAnchors, filterAnchors)
      ) {
        continue
      }
      if (filter.targetBotId && state.toBotId !== filter.targetBotId) continue
      out.push({
        askId: state.askId,
        fromBotId: state.fromBotId,
        toBotId: state.toBotId,
        toBotName: state.toBotName,
        ...(state.toOpenId ? { toOpenId: state.toOpenId } : {}),
        chatId: state.chatId,
        ...(state.threadAnchor ? { threadAnchor: state.threadAnchor } : {}),
        ...(state.parentSessionId ? { parentSessionId: state.parentSessionId } : {}),
        ...(state.ephemeralSessionId ? { ephemeralSessionId: state.ephemeralSessionId } : {}),
        depth: state.depth,
        startedAtMs: state.startedAtMs,
        elapsedMs: Math.max(0, now - state.startedAtMs),
        questionPreview: state.questionPreview,
      })
    }
    return out.sort((a, b) => a.startedAtMs - b.startedAtMs)
  }

  /**
   * Precisely cancels in-flight `peer ask` delegation(s) matching a single
   * `askId` or a single target peer (`targetBotId` / `targetOpenId`) within the
   * scoped chat/thread/session, leaving the caller and other parallel peers untouched.
   */
  cancelTargetPeerAsks(filter: {
    readonly chatId: string
    readonly askId?: string
    readonly targetBotId?: string
    readonly targetOpenId?: string
    readonly parentSessionId?: string
    readonly threadAnchor?: string
    readonly threadAnchors?: ReadonlySet<string> | readonly (string | undefined)[]
    readonly reason?: string
  }): {
    readonly cancelledCount: number
    readonly cancelledAskIds: readonly string[]
    readonly matchedTargets: readonly { readonly botId: string; readonly botName: string; readonly openId?: string }[]
  } {
    const cleanAskId = filter.askId?.trim() || ''
    const cleanTargetBotId = filter.targetBotId?.trim() || ''
    const cleanTargetOpenId = filter.targetOpenId?.trim() || ''
    if (!cleanAskId && !cleanTargetBotId && !cleanTargetOpenId) {
      return { cancelledCount: 0, cancelledAskIds: [], matchedTargets: [] }
    }

    const filterAnchors = collectThreadAnchors(filter.threadAnchor, filter.threadAnchors)
    const cancelledAskIds: string[] = []
    const matchedById = new Map<string, { readonly botId: string; readonly botName: string; readonly openId?: string }>()
    const abortReason = new TurnAbortedError(
      'user',
      filter.reason?.trim() || '已精准停止指定的单个同机后台委派任务',
    )

    for (const state of this.activeAsksById.values()) {
      if (state.chatId !== filter.chatId) continue
      if (filter.parentSessionId && state.parentSessionId && state.parentSessionId !== filter.parentSessionId) {
        continue
      }
      if (
        !cleanAskId &&
        filterAnchors.size > 0 &&
        state.threadAnchors.size > 0 &&
        !threadAnchorsIntersect(state.threadAnchors, filterAnchors)
      ) {
        continue
      }
      const matched = cleanAskId
        ? state.askId === cleanAskId
        : (Boolean(cleanTargetBotId) && state.toBotId === cleanTargetBotId) ||
          (Boolean(cleanTargetOpenId) && state.toOpenId === cleanTargetOpenId)
      if (!matched) continue

      if (!state.controller.signal.aborted) {
        state.controller.abort(abortReason)
        cancelledAskIds.push(state.askId)
        if (!matchedById.has(state.toBotId)) {
          matchedById.set(state.toBotId, {
            botId: state.toBotId,
            botName: state.toBotName,
            ...(state.toOpenId ? { openId: state.toOpenId } : {}),
          })
        }
      }
    }

    return {
      cancelledCount: cancelledAskIds.length,
      cancelledAskIds,
      matchedTargets: [...matchedById.values()],
    }
  }

  cancelSessionAsks(sessionId: string): number {
    const sid = sessionId.trim()
    if (!sid) return 0
    let count = 0
    for (const state of this.activeAsksById.values()) {
      if (state.parentSessionId !== sid) continue
      if (!state.controller.signal.aborted) {
        state.controller.abort(new TurnAbortedError('user', '父级会话已取消，级联取消同机后台委派'))
        count += 1
      }
    }
    return count
  }

  cancelThreadAsks(
    chatId: string,
    threadAnchor?: string | ReadonlySet<string> | readonly (string | undefined)[],
  ): number {
    const filterAnchors = collectThreadAnchors(threadAnchor)
    let count = 0
    for (const state of this.activeAsksById.values()) {
      if (state.chatId !== chatId) continue
      if (
        filterAnchors.size > 0 &&
        state.threadAnchors.size > 0 &&
        !threadAnchorsIntersect(state.threadAnchors, filterAnchors)
      ) {
        continue
      }
      if (!state.controller.signal.aborted) {
        state.controller.abort(new TurnAbortedError('user', '话题 /cancel 级联停止同机后台委派'))
        count += 1
      }
    }
    return count
  }

  dispose(): void {
    for (const state of this.activeAsksById.values()) {
      if (!state.controller.signal.aborted) {
        state.controller.abort(new TurnAbortedError('disposed', '服务正在关闭'))
      }
    }
    this.activeAsksById.clear()
    this.activeAsksBySession.clear()
  }
}
