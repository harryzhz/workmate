import { randomUUID } from 'node:crypto'
import {
  normalizeReplyText,
  type GroupReplyMode,
  type InboundLarkMessage,
  type LarkBotConfig,
} from '@workmate/channel-lark'
import { isExplicitApps, type AppsTurn } from '../apps/turn.js'
import { isQuestionReply } from '../ask-user-resume.js'
import { classifyExecutingTurnActor } from '../identity/turn-actor.js'
import type { PeerCollabOriginHuman } from '../peer/types.js'
import type { AgentDecision } from '../session-coordinator.js'
import {
  normalizeOriginHuman,
  resolveBatchOriginHuman,
  type BatchOriginHumanResolution,
} from './origin-human.js'

export interface ExecutingTurnContext {
  /** Server-side restriction for the Apps prose turn, including reattach and steer. */
  readonly appsTextOnly?: true
  /** Topic bookkeeping only. Does not affect attribution or permission decisions. */
  hasLiveTopicMember?: () => boolean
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
  readonly questionRequester?: InboundLarkMessage['questionRequester']
  readonly questionMember?: InboundLarkMessage['questionMember']
  readonly localBusHumanUnionId?: string
  readonly steered?: boolean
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
  /** True when `originHuman` was delegated from an explicitly whitelisted schedule. */
  readonly originHumanDelegatedFromSchedule?: boolean
  /** True when this bot turn originated from a non-interactive automation session (schedule/reminder/dreaming). */
  readonly originFromAutomation?: boolean
  /** True when a coalesced batch or mid-turn steer mixed conflicting human origins. */
  readonly originHumanAmbiguous?: boolean
  readonly questionRuntime?: Pick<AgentDecision, 'workingDir' | 'workspaceName' | 'agentPreset' | 'runtimeProfileId' | 'model' | 'reasoningEffort'>
  readonly workingDir?: string
  routeKey: string
  readonly sessionMode?: AgentDecision['sessionMode']
  readonly messageId: string
  rootId?: string
  threadId?: string
  readonly replyMode: GroupReplyMode
  replyToMessageId?: string
  replyInThread: boolean
}

export interface SilenceEligibleTurnLike {
  readonly allowSilentEmptyReply: boolean
  readonly trigger: string
  readonly silenceForbidden?: boolean
}

export interface BatchTurnItemLike {
  readonly msg: InboundLarkMessage
  readonly decision: AgentDecision
  readonly senderName?: string
  readonly originHuman?: PeerCollabOriginHuman
  readonly activeTurn: SilenceEligibleTurnLike & {
    readonly appsDelivery?: Pick<AppsTurn, 'mode'>
    readonly id: string
    readonly silencedByControl: boolean
    readonly intermediateSentCount: number
  }
}

export type ResolveCanonicalMemberUnionId = (input: {
  readonly botId: string
  readonly openId?: string
  readonly unionId?: string
}) => string | undefined

export function canSilenceTurnByControl(turn: SilenceEligibleTurnLike): boolean {
  if (turn.silenceForbidden) return false
  return turn.allowSilentEmptyReply || turn.trigger === 'active-thread' || turn.trigger === 'peer-collab'
}

export function canSilenceTurnBatch(turns: readonly SilenceEligibleTurnLike[]): boolean {
  return turns.length > 0 && turns.every((turn) => canSilenceTurnByControl(turn))
}

export function extractOriginHumanFromExecutingContext(
  ctx: ExecutingTurnContext | undefined,
): PeerCollabOriginHuman | undefined {
  if (!ctx || ctx.originHumanAmbiguous) return undefined
  if (ctx.senderType === 'bot') {
    return normalizeOriginHuman({
      ...(ctx.originHumanOpenId ? { openId: ctx.originHumanOpenId } : {}),
      ...(ctx.originHumanUnionId ? { unionId: ctx.originHumanUnionId } : {}),
      ...(ctx.originHumanName ? { name: ctx.originHumanName } : {}),
      ...(ctx.originHumanDelegatedFromSchedule === true ? { delegatedFromSchedule: true } : {}),
    })
  }
  if (ctx.senderType === 'user') {
    if (ctx.batchAllHuman === false) return undefined
    if (ctx.batchSenderUnionIds && ctx.batchSenderUnionIds.length > 1) return undefined
    if (ctx.batchSenderOpenIds && ctx.batchSenderOpenIds.length > 1) return undefined
    return normalizeOriginHuman({
      ...(ctx.senderOpenId ? { openId: ctx.senderOpenId } : {}),
      ...(ctx.senderUnionId ? { unionId: ctx.senderUnionId } : {}),
      ...(ctx.senderName ? { name: ctx.senderName } : {}),
    })
  }
  return undefined
}

export function isEligibleForNativeCot(decision: Pick<AgentDecision, 'cotEnabled'>): boolean {
  return Boolean(decision.cotEnabled)
}

/**
 * Single authoritative decision merger for a coalesced batch of inbound turns.
 * Preserves non-silent trigger semantics when a trailing `active-thread` follow-up
 * coalesces behind an explicit `@mention` (or other non-silent trigger) in the same batch.
 */
export function buildEffectiveBatchDecision<T extends { readonly decision: AgentDecision }>(
  items: readonly T[],
  fallbackItem: T,
): AgentDecision {
  const tail = items[items.length - 1] ?? fallbackItem
  if (items.length === 1) return tail.decision
  const nonSilentItem =
    items.find((i) => i.decision.trigger === 'mention') ??
    items.find((i) => !canSilenceTurnByControl(i.decision))
  const hasOneShotSwarm = items.some((i) => i.decision.swarmMode === 'one-shot')
  return {
    ...tail.decision,
    ...(nonSilentItem && canSilenceTurnByControl(tail.decision)
      ? { trigger: nonSilentItem.decision.trigger }
      : {}),
    ...(hasOneShotSwarm ? { swarmMode: 'one-shot' as const } : {}),
    allowSilentEmptyReply: items.every((i) => i.decision.allowSilentEmptyReply),
    autoCloseAfterCompletion: items.every((i) => i.decision.autoCloseAfterCompletion),
    cotEnabled: items.some((i) => i.decision.cotEnabled),
  }
}

/**
 * Evaluates whether a finished batch reply should be silently skipped without sending
 * a Feishu message (requires batch silence eligibility, empty/sentinel reply text,
 * and zero previously delivered intermediate replies).
 */
export function shouldSilentSkipBatchReply(
  turns: readonly (SilenceEligibleTurnLike & { readonly intermediateSentCount: number })[],
  replyText: string,
): boolean {
  return (
    canSilenceTurnBatch(turns) &&
    !normalizeReplyText(replyText, { allowSilentSentinel: true }) &&
    turns.every((turn) => turn.intermediateSentCount === 0)
  )
}

export function resolveBatchCotCloseStatus(input: {
  readonly isBatchCancelled: boolean
  readonly isSilenced: boolean
  readonly willSilentSkip: boolean
}): 'interrupted' | 'silent' | 'done' {
  if (input.isBatchCancelled) return 'interrupted'
  if (input.isSilenced || input.willSilentSkip) return 'silent'
  return 'done'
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
  const batchSenderOpenIds = [
    ...new Set(sourceMsgs.map((m) => m.senderOpenId?.trim() ?? '').filter(Boolean)),
  ]
  const batchSenderUnionIds = [
    ...new Set(sourceMsgs.map((m) => m.senderUnionId?.trim() ?? '').filter(Boolean)),
  ]
  const singleInternalBot = sourceMsgs.length === 1 && batchAllBot && msg.senderType === 'bot' &&
    msg.botId === bot.id && msg.larkAppId === bot.larkAppId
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
    ...(msg.senderType === 'bot' && isQuestionReply(msg.messageId) && msg.questionRequester
      ? { questionRequester: msg.questionRequester } : {}),
    ...(singleInternalBot && isQuestionReply(msg.messageId) && msg.questionMember
      ? { questionMember: msg.questionMember } : {}),
    ...(singleInternalBot && msg.localBusSynthetic && msg.localBusHumanUnionId
      ? { localBusHumanUnionId: msg.localBusHumanUnionId } : {}),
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
    ...(originHuman?.delegatedFromSchedule === true
      ? { originHumanDelegatedFromSchedule: true }
      : {}),
    ...(msg.senderType === 'bot' && msg.localBusAutomationOrigin === true
      ? { originFromAutomation: true }
      : {}),
    ...(execution?.originHumanAmbiguous ? { originHumanAmbiguous: true } : {}),
    ...(decision.workingDir ? { workingDir: decision.workingDir } : {}),
    questionRuntime: {
      workingDir: decision.workingDir, workspaceName: decision.workspaceName, agentPreset: decision.agentPreset,
      runtimeProfileId: decision.runtimeProfileId, model: decision.model, reasoningEffort: decision.reasoningEffort,
    },
    routeKey: decision.routeKey,
    sessionMode: decision.sessionMode,
    messageId: msg.messageId,
    ...(msg.rootId ? { rootId: msg.rootId } : {}),
    ...(msg.threadId ? { threadId: msg.threadId } : {}),
    replyMode: decision.replyMode,
    ...(replyToMessageId ? { replyToMessageId } : {}),
    replyInThread,
  }
}

/**
 * Immutable execution envelope shared by both live inbound execution (`InboundPipeline`)
 * and lossless hot-reload reattach (`runLiveTurnReattach`) so attribution, silence rules,
 * and CoT closure outcomes never drift between the two paths.
 */
export interface TurnExecutionEnvelope {
  readonly effectiveDecision: AgentDecision
  readonly batchOrigin: BatchOriginHumanResolution
  readonly executingTurnCtx: ExecutingTurnContext
  readonly activeTurnIds: readonly string[]
  isSilenced(): boolean
  shouldSilentSkip(replyText: string): boolean
  resolveCotCloseStatus(isBatchCancelled: boolean, replyText: string): 'interrupted' | 'silent' | 'done'
}

export interface AssembleBatchExecutionEnvelopeInput<T extends BatchTurnItemLike> {
  readonly bot: LarkBotConfig
  readonly batchItems: readonly T[]
  readonly latestItem: T
  readonly effectiveDecision: AgentDecision
  readonly resolvedChatName?: string
  readonly cancelSignal?: AbortSignal
  readonly fallbackOriginForItem?: (item: T) => PeerCollabOriginHuman | undefined
  readonly precomputedOrigin?: BatchOriginHumanResolution
  readonly forceOriginHumanConflict?: boolean
  readonly extraSourceMsgs?: readonly Pick<
    InboundLarkMessage,
    'senderType' | 'senderOpenId' | 'senderUnionId'
  >[]
  readonly resolveCanonicalUnionId?: ResolveCanonicalMemberUnionId
}

export function assembleBatchExecutionEnvelope<T extends BatchTurnItemLike>(
  input: AssembleBatchExecutionEnvelopeInput<T>,
): TurnExecutionEnvelope {
  const {
    bot,
    batchItems,
    latestItem,
    effectiveDecision,
    resolvedChatName,
    cancelSignal,
    fallbackOriginForItem,
    precomputedOrigin,
    forceOriginHumanConflict,
    extraSourceMsgs,
    resolveCanonicalUnionId,
  } = input

  const rawBatchOrigin: BatchOriginHumanResolution =
    precomputedOrigin ??
    resolveBatchOriginHuman(
      batchItems.map((bi) => bi.originHuman ?? fallbackOriginForItem?.(bi)),
      (origin) =>
        resolveCanonicalUnionId?.({
          botId: bot.id,
          ...(origin.openId ? { openId: origin.openId } : {}),
          ...(origin.unionId ? { unionId: origin.unionId } : {}),
        }),
    )
  const batchOrigin: BatchOriginHumanResolution = forceOriginHumanConflict
    ? { conflict: true }
    : rawBatchOrigin

  const activeTurnIds = batchItems.map((bi) => bi.activeTurn.id)
  const sourceMsgs =
    extraSourceMsgs && extraSourceMsgs.length > 0
      ? [...extraSourceMsgs, ...batchItems.map((bi) => bi.msg)]
      : batchItems.map((bi) => bi.msg)
  const executingTurnCtx = buildExecutingTurnContext(
    bot,
    latestItem.msg,
    effectiveDecision,
    resolvedChatName,
    latestItem.senderName,
    batchOrigin.conflict ? undefined : batchOrigin.originHuman,
    sourceMsgs,
    {
      activeTurnIds,
      ...(cancelSignal ? { cancelSignal } : {}),
      ...(batchOrigin.conflict ? { originHumanAmbiguous: true } : {}),
    },
  )

  const isSilenced = () => batchItems.some((item) => item.activeTurn.silencedByControl)
  const shouldSilentSkip = (replyText: string) =>
    shouldSilentSkipBatchReply(
      batchItems.map((item) => item.activeTurn),
      replyText,
    )

  return {
    effectiveDecision,
    batchOrigin,
    // Coalescing is disabled for Apps. If a recovered batch does contain a
    // restricted turn, a different tail item must not restore tool access.
    executingTurnCtx: batchItems.some(({ activeTurn }) => isExplicitApps(activeTurn.appsDelivery?.mode))
      ? { ...executingTurnCtx, appsTextOnly: true }
      : executingTurnCtx,
    activeTurnIds,
    isSilenced,
    shouldSilentSkip,
    resolveCotCloseStatus: (isBatchCancelled: boolean, replyText: string) =>
      resolveBatchCotCloseStatus({
        isBatchCancelled,
        isSilenced: isSilenced(),
        willSilentSkip: shouldSilentSkip(replyText),
      }),
  }
}

function isSameOriginHumanSteer(
  prev: ExecutingTurnContext,
  msg: Pick<InboundLarkMessage, 'senderType' | 'senderOpenId' | 'senderUnionId'>,
  resolveCanonicalUnionId?: ResolveCanonicalMemberUnionId,
): boolean {
  if (msg.senderType !== 'user' || prev.originHumanAmbiguous) return false
  const isPeerDelegated =
    (prev.trigger === 'peer-collab' || prev.trigger === 'peer-ask') &&
    Boolean(prev.originHumanUnionId?.trim() || prev.originHumanOpenId?.trim())
  if (!isPeerDelegated || classifyExecutingTurnActor(prev).kind !== 'human') {
    return false
  }

  const prevCanonical = resolveCanonicalUnionId?.({
    botId: prev.botId,
    ...(prev.originHumanUnionId ? { unionId: prev.originHumanUnionId } : {}),
    ...(prev.originHumanOpenId ? { openId: prev.originHumanOpenId } : {}),
  })
  const prevKey =
    prevCanonical?.trim() ||
    prev.originHumanUnionId?.trim() ||
    (prev.originHumanOpenId?.trim() ? `open:${prev.originHumanOpenId.trim()}` : '')

  const steerCanonical = resolveCanonicalUnionId?.({
    botId: prev.botId,
    ...(msg.senderUnionId ? { unionId: msg.senderUnionId } : {}),
    ...(msg.senderOpenId ? { openId: msg.senderOpenId } : {}),
  })
  const steerKey =
    steerCanonical?.trim() ||
    msg.senderUnionId?.trim() ||
    (msg.senderOpenId?.trim() ? `open:${msg.senderOpenId.trim()}` : '')

  return Boolean(prevKey && steerKey && prevKey === steerKey)
}

/**
 * Pure immutable transform tainting an `ExecutingTurnContext` before mid-turn steer
 * injection, returning both the tainted snapshot and a clean restoration function that
 * preserves any concurrent routing updates applied while steer was in flight.
 */
export function taintExecutingTurnContextForSteer(
  prev: ExecutingTurnContext,
  msg: Pick<InboundLarkMessage, 'senderType' | 'senderOpenId' | 'senderUnionId'>,
  resolveCanonicalUnionId?: ResolveCanonicalMemberUnionId,
): {
  readonly tainted: ExecutingTurnContext
  readonly restoreOn: (current: ExecutingTurnContext) => ExecutingTurnContext
} {
  const {
    batchAllHuman: prevBatchAllHuman,
    batchAllBot: prevBatchAllBot,
    batchSenderOpenIds: prevBatchSenderOpenIds,
    batchSenderUnionIds: prevBatchSenderUnionIds,
    originHumanAmbiguous: prevOriginHumanAmbiguous,
  } = prev

  const steerSenderId = msg.senderOpenId?.trim() || ''
  const steerUnionId = msg.senderUnionId?.trim() || ''
  const sameOriginPeerSteer = isSameOriginHumanSteer(prev, msg, resolveCanonicalUnionId)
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
    nextSenders = steerSenderId ? [...new Set([...existingSenders, steerSenderId])] : existingSenders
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
    steered: true,
    batchAllHuman: prevBatchAllHuman !== false && msg.senderType === 'user' && Boolean(steerSenderId),
    batchAllBot: (prevBatchAllBot ?? prev.senderType === 'bot') === true && msg.senderType === 'bot',
    batchSenderOpenIds: nextSenders,
    ...(nextUnionIds.length > 0 ? { batchSenderUnionIds: nextUnionIds } : {}),
    ...(nextOriginAmbiguous ? { originHumanAmbiguous: true } : {}),
  }

  return {
    tainted,
    restoreOn: (current: ExecutingTurnContext): ExecutingTurnContext => {
      const {
        steered: _steered,
        batchAllHuman: _h,
        batchAllBot: _b,
        batchSenderOpenIds: _o,
        batchSenderUnionIds: _u,
        originHumanAmbiguous: _a,
        ...rest
      } = current
      return {
        ...rest,
        ...(prev.steered ? { steered: true } : {}),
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
    },
  }
}
