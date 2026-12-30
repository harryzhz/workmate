import {
  buildRouteKey,
  decideLarkRouting,
  findAllowedCollabHandoffPeer,
  hasConfiguredTierRouting,
  isLarkMessageRecalledError,
  isLarkApiRejection,
  normalizeReplyText,
  replaceMentionKeysWithNames,
  resolveEffectiveRouterConfig,
  sanitizeHistoryImageKeys,
  selectRecentContextImages,
  selectWeightedTierTarget,
  shouldFastBypassTriage,
  type EffectiveRouterConfig,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkBotTransport,
  type LarkGroupConfig,
  type RecentContextImageRef,
  type SendLarkReplyResult,
  type TaskDifficultyTier,
  type TierRoutingTarget,
  type TriageHistoryEntry,
} from '@workmate/channel-lark'
import {
  quoteRecalled,
  type ImageRefTarget,
  type InboundMediaCache,
  type PrefetchedQuotedMessage,
} from '../media-intake.js'
import type { PeerHopTracker } from '../peer/hop-tracker.js'
import { buildRuntimeConcurrencyKey } from '../runtime-concurrency.js'
import { bindingHasNativeThread, type AgentDecision } from '../session-coordinator.js'
import { resolveExistingBindingDecision } from '../session-resume-policy.js'
import { TRIAGE_AGENT_KEY } from '../storage/observability-repo.js'
import type { LlmTriageService } from '../triage-service.js'
import type { LarkPendingTurn, LarkSessionBinding } from '../types.js'
import type { InboundPayloadHydrator } from './payload-hydrator.js'
import { confirmedReplyId } from './confirmed-reply.js'
import { threadParticipation } from './thread-participation.js'
import { routedPeerTrigger } from './topic-settlement.js'
import type { TurnReplyDelivery } from './reply-delivery.js'
import {
  disabledCancelSummary,
  linkAbortSignals,
  type InboundPipelineHost,
  type TurnStateRegistry,
} from './turn-state-registry.js'

const TIER_TARGET_COOLDOWN_MS = 60_000

export interface RoutedTierSelection {
  readonly tier: TaskDifficultyTier
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly summary: string
}

export interface EvaluateAndHandleTriageInput {
  readonly bot: LarkBotConfig
  readonly transport: LarkBotTransport
  readonly msg: InboundLarkMessage
  readonly decision: AgentDecision
  readonly groupConfig?: LarkGroupConfig
  readonly routerConfig: EffectiveRouterConfig
  readonly mediaCache: InboundMediaCache
  readonly extraImageTargets?: readonly ImageRefTarget[]
  readonly prefetchedQuote?: PrefetchedQuotedMessage
  readonly senderName?: string
  readonly resolvedChatName?: string
  readonly chatScopeKey: string
  readonly traceId: string
  readonly startedMs: number
  readonly cancelSignal?: AbortSignal
}

export interface EvaluateAndHandleTriageResult {
  readonly handled: boolean
  readonly triageNote?: string
  readonly triageSessionId?: string
  readonly routedRuntime?: RoutedTierSelection
  readonly recentContextImages?: readonly RecentContextImageRef[]
}

type TriageEvaluationOutput = Awaited<ReturnType<LlmTriageService['evaluate']>>
type TelemetrySender = ReturnType<InboundPayloadHydrator['resolveTelemetrySender']>

interface TriageImageBundle {
  readonly quotedImageTargets: readonly ImageRefTarget[]
  readonly extraImageTargets: readonly ImageRefTarget[]
  readonly allTriageImageTargets: readonly ImageRefTarget[]
}

function collectTriageImageBundle(
  msg: InboundLarkMessage,
  prefetchedQuote?: PrefetchedQuotedMessage,
  extraImageTargets: readonly ImageRefTarget[] = [],
): TriageImageBundle {
  const quotedImageTargets: ImageRefTarget[] =
    prefetchedQuote?.imageKeys.map((imageKey) => ({
      messageId: prefetchedQuote.messageId,
      imageKey,
    })) ?? []
  const currentImageTargets: ImageRefTarget[] = msg.imageKeys.map((imageKey) => ({
    messageId: msg.messageId,
    imageKey,
  }))
  return {
    quotedImageTargets,
    extraImageTargets,
    allTriageImageTargets: [
      ...quotedImageTargets,
      ...extraImageTargets,
      ...currentImageTargets,
    ],
  }
}

function formatTriageFallbackDiag(result: TriageEvaluationOutput): string {
  if (!result.verdict.fallback) return ''
  const modelRef = [result.provider, result.model].filter(Boolean).join('/')
  const head = [result.errorCode, modelRef].filter(Boolean).join(' · ')
  const body = result.errorMessage?.trim()
  if (head && body) return ` [${head}: ${body}]`
  if (head) return ` [${head}]`
  if (body) return ` [${body}]`
  return ''
}

function tierDisplayName(tier: TaskDifficultyTier): string {
  if (tier === 'lite') return '轻量'
  if (tier === 'standard') return '标准'
  return '深度'
}

function tierTargetCooldownKey(
  agentPreset: string,
  runtimeProfileId?: string,
  model?: string,
): string {
  return `${agentPreset.trim().toLowerCase()}::${(runtimeProfileId ?? '').trim().toLowerCase()}::${(model ?? '').trim().toLowerCase()}`
}

/**
 * Applies persisted binding routeKey & bound runtime identity (including `/model`,
 * 3-tier routing, and existing-session runtime/profile lock across default config edits)
 * onto a turn's effective `AgentDecision`.
 */
export function applyPinnedBindingRuntime(
  decision: AgentDecision,
  acquiredRouteKey: string,
  activeBinding: LarkSessionBinding | undefined,
): AgentDecision {
  if (!activeBinding) {
    return acquiredRouteKey === decision.routeKey
      ? decision
      : { ...decision, routeKey: acquiredRouteKey }
  }
  const bound = resolveExistingBindingDecision(decision, activeBinding)
  return bound.routeKey === acquiredRouteKey ? bound : { ...bound, routeKey: acquiredRouteKey }
}

export const MAX_TIER_TARGET_COOLDOWNS = 256

/**
 * Coordinates rule-based routing decisions, Smart Triage evaluation, quick-reply
 * handoffs, and 3-tier weighted runtime routing with failure cooldowns.
 */
export class TurnRoutingCoordinator {
  private readonly tierTargetCooldowns = new Map<string, number>()

  constructor(
    private readonly host: InboundPipelineHost,
    private readonly registry: TurnStateRegistry,
    private readonly hydrator: InboundPayloadHydrator,
    private readonly delivery: TurnReplyDelivery,
    private readonly peerHops?: PeerHopTracker,
  ) {}

  resolveDecisionForMessage(
    bot: LarkBotConfig,
    msg: InboundLarkMessage,
    groupConfig: LarkGroupConfig | undefined,
    knownChatName: string | undefined,
    options?: { readonly remotePriorHops?: number; readonly recovering?: readonly LarkPendingTurn[] },
  ) {
    // A native message can probe both root and thread aliases. Read each at most once per decision.
    const bindings = new Map<string, LarkSessionBinding | undefined>()
    const bindingFor = (key: string) => {
      if (!bindings.has(key)) bindings.set(key, this.host.store.getBinding(key))
      return bindings.get(key)
    }
    const rawDecision = decideLarkRouting(bot, msg, {
      groupConfig,
      ...(knownChatName ? { chatName: knownChatName } : {}),
      hasActiveSessionForRoute: (key) => !!bindingFor(key),
      isRouteBoundToNativeThread: (key) => {
        const binding = bindingFor(key)
        return Boolean(binding && bindingHasNativeThread(binding))
      },
      hasEphemeralRouterThread: (key) => Boolean(this.host.triage?.context.hasEphemeralThread(key)),
      getRouteTrigger: (key) => bindingFor(key)?.trigger ?? this.host.triage?.context.getEphemeralThreadTrigger(key),
      hasRouteReplied: (key) => bindingFor(key)?.hasReplied !== false,
      hasOtherGroupBot: () => this.host.store.hasOtherGroupBot?.(bot, msg.chatId) ?? false,
      getThreadRouteOwner: (key) => bindingFor(key)?.routeKey ?? this.host.triage?.context.resolveEphemeralPrimary(key),
      getThreadParticipation: (key) => {
        const binding = bindingFor(key)
        const quick = binding ? undefined : this.host.triage?.context.getEphemeralThread(key)
        return threadParticipation(bot, msg, key, binding, quick, this.registry, options?.recovering)
      },
      ...(this.peerHops || options?.remotePriorHops !== undefined
        ? {
            getPeerCollabHopCount: (threadAnchor: string) =>
              Math.max(
                this.peerHops?.getHopCount(msg.chatId, threadAnchor) ?? 0,
                options?.remotePriorHops ?? 0,
              ),
          }
        : {}),
    })
    return rawDecision.action !== 'ignore'
      ? {
          ...rawDecision,
          workspaceName:
            msg.chatType === 'group'
              ? this.host.store.resolveGroupWorkspaceName(bot, groupConfig, knownChatName)
              : this.host.store.resolveBotWorkspaceName(bot),
        }
      : rawDecision
  }

  recordIgnoredGroupContext(
    bot: LarkBotConfig,
    transport: LarkBotTransport,
    msg: InboundLarkMessage,
    groupConfig: LarkGroupConfig | undefined,
  ): void {
    if (!this.host.triage) return
    const routerConfig = resolveEffectiveRouterConfig(bot, groupConfig)
    if (!routerConfig.enabled) return

    const text =
      replaceMentionKeysWithNames(msg.text, msg.mentions).trim() ||
      (msg.imageKeys.length > 0 ? '[图片消息]' : `[${msg.msgType}]`)
    if (!text) return

    const chatScopeKey = `chat:${bot.id}:${msg.chatId}`
    let threadRouteKey: string | undefined
    const scopeId = msg.rootId ?? msg.threadId
    if (scopeId) {
      const candidate = buildRouteKey(bot.larkAppId, msg.chatId, scopeId)
      if (
        this.host.store.getBinding(candidate) ||
        this.host.triage.context.hasEphemeralThread(candidate)
      ) {
        threadRouteKey = candidate
      }
    }

    const cachedName =
      typeof transport.getCachedUserName === 'function'
        ? transport.getCachedUserName(msg.senderOpenId)
        : undefined
    const imageKeys = sanitizeHistoryImageKeys(msg.imageKeys)
    const timestampMs = msg.createTimeMs || Date.now()
    this.host.triage.context.recordChatMessage(
      chatScopeKey,
      {
        role: 'user',
        ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
        ...(cachedName ? { senderName: cachedName } : {}),
        text,
        timestampMs,
        messageId: msg.messageId,
        ...(imageKeys ? { imageKeys } : {}),
      },
      { ...(threadRouteKey ? { routeKey: threadRouteKey } : {}), now: timestampMs },
    )

    if (!cachedName && msg.senderOpenId) {
      void this.hydrator.resolveSenderName(bot.id, transport, msg).then((resolvedName) => {
        if (!resolvedName || this.host.isDisposed()) return
        this.host.triage?.context.recordChatMessage(
          chatScopeKey,
          {
            role: 'user',
            senderOpenId: msg.senderOpenId,
            senderName: resolvedName,
            text,
            timestampMs,
            messageId: msg.messageId,
            ...(imageKeys ? { imageKeys } : {}),
          },
          { ...(threadRouteKey ? { routeKey: threadRouteKey } : {}), now: timestampMs },
        )
      })
    }
  }

  markTierTargetCooldown(
    agentPreset: string,
    runtimeProfileId?: string,
    model?: string,
    now = Date.now(),
  ): void {
    for (const [existingKey, until] of this.tierTargetCooldowns) {
      if (now >= until) {
        this.tierTargetCooldowns.delete(existingKey)
      }
    }
    const key = tierTargetCooldownKey(agentPreset, runtimeProfileId, model)
    if (this.tierTargetCooldowns.has(key)) {
      this.tierTargetCooldowns.delete(key)
    }
    this.tierTargetCooldowns.set(key, now + TIER_TARGET_COOLDOWN_MS)
    while (this.tierTargetCooldowns.size > MAX_TIER_TARGET_COOLDOWNS) {
      const oldest = this.tierTargetCooldowns.keys().next().value
      if (oldest === undefined) break
      this.tierTargetCooldowns.delete(oldest)
    }
  }

  isTierTargetInCooldown(target: TierRoutingTarget, now = Date.now()): boolean {
    const key = tierTargetCooldownKey(target.agentPreset, target.runtimeProfileId, target.model)
    const until = this.tierTargetCooldowns.get(key)
    if (!until) return false
    if (now >= until) {
      this.tierTargetCooldowns.delete(key)
      return false
    }
    return true
  }

  async selectTierRoutedTarget(
    tier: TaskDifficultyTier,
    routerConfig: EffectiveRouterConfig,
    options?: { readonly requireSwarm?: boolean },
  ): Promise<RoutedTierSelection | undefined> {
    if (!hasConfiguredTierRouting(routerConfig)) return undefined
    const runtimeList = await this.host.runtimes.list().catch(() => [])
    const availableById = new Map(runtimeList.map((r) => [r.id, r]))
    const picked = selectWeightedTierTarget({
      tier,
      tierRouting: routerConfig.tierRouting,
      isAvailable: (target) => {
        if (availableById.size === 0) return true
        const rt = availableById.get(target.agentPreset)
        if (!rt || rt.broken) return false
        if (options?.requireSwarm && rt.swarmCapability?.supported === false) return false
        return true
      },
      hasConcurrencyCapacity: (target) => {
        if (!this.host.runtimeLimiter) return true
        const key =
          typeof this.host.runtimes.resolveConcurrencyKey === 'function'
            ? this.host.runtimes.resolveConcurrencyKey(
                target.agentPreset,
                target.runtimeProfileId || undefined,
              )
            : buildRuntimeConcurrencyKey(
                target.agentPreset,
                target.runtimeProfileId || undefined,
              )
        return this.host.runtimeLimiter.hasCapacity(key)
      },
      isInCooldown: (target) => this.isTierTargetInCooldown(target),
    })
    if (!picked) return undefined

    const { target } = picked
    const rt = availableById.get(target.agentPreset)
    const rtName = rt?.name ?? target.agentPreset
    const profName = target.runtimeProfileId
      ? rt?.profiles?.find((p) => p.id === target.runtimeProfileId)?.name ?? target.runtimeProfileId
      : ''
    const runtimeDesc = profName ? `${rtName} (${profName})` : rtName
    const modelDesc = target.model
      ? target.reasoningEffort
        ? `${target.model} (${target.reasoningEffort})`
        : target.model
      : target.reasoningEffort
        ? `默认模型 (${target.reasoningEffort})`
        : '默认模型'
    const hints: string[] = []
    if (picked.avoidedBusy) hints.push('避让繁忙')
    if (picked.avoidedCooldown) hints.push('避让冷却')
    const hintSuffix = hints.length > 0 ? ` · ${hints.join('/')}` : ''

    return {
      tier,
      agentPreset: target.agentPreset,
      ...(target.runtimeProfileId ? { runtimeProfileId: target.runtimeProfileId } : {}),
      ...(target.model ? { model: target.model } : {}),
      ...(target.reasoningEffort ? { reasoningEffort: target.reasoningEffort } : {}),
      summary: `${tierDisplayName(tier)}档 [${tier}] → ${runtimeDesc} · ${modelDesc}${hintSuffix}`,
    }
  }

  selectRecentContextImagesForTurn(input: {
    readonly msg: InboundLarkMessage
    readonly decision: AgentDecision
    readonly routerConfig: EffectiveRouterConfig
    readonly chatScopeKey: string
    readonly nowMs: number
    readonly senderName?: string
    readonly recentMessages?: readonly TriageHistoryEntry[]
    readonly extraImageTargets?: readonly ImageRefTarget[]
    readonly prefetchedQuote?: PrefetchedQuotedMessage
    readonly excludeMessageIds?: ReadonlySet<string>
    readonly maxImages?: number
  }): readonly RecentContextImageRef[] {
    if (!this.host.triage || input.msg.chatType !== 'group') return []
    const currentHasImages =
      input.msg.imageKeys.length > 0 ||
      input.msg.msgType === 'image' ||
      (input.extraImageTargets?.length ?? 0) > 0 ||
      (input.prefetchedQuote?.imageKeys.length ?? 0) > 0
    if (currentHasImages || Boolean(input.msg.parentId)) return []

    const recentMessages =
      input.recentMessages ??
      this.host.triage.context.getRecentMessages(input.decision.routeKey, input.chatScopeKey, {
        ttlMs: input.routerConfig.contextTtlMinutes * 60_000,
        maxCount: input.routerConfig.recentMessageCount,
        now: input.nowMs,
        excludeMessageId: input.msg.messageId,
      })
    if (recentMessages.length === 0) return []

    const excludeIds = new Set<string>(input.excludeMessageIds ?? [])
    excludeIds.add(input.msg.messageId)
    if (input.prefetchedQuote?.messageId) excludeIds.add(input.prefetchedQuote.messageId)
    for (const target of input.extraImageTargets ?? []) {
      excludeIds.add(target.messageId)
    }

    return selectRecentContextImages({
      recentMessages,
      nowMs: input.nowMs,
      trigger: input.decision.trigger,
      ...(input.msg.senderOpenId ? { currentSenderOpenId: input.msg.senderOpenId } : {}),
      ...(input.senderName ? { currentSenderName: input.senderName } : {}),
      currentHasImages,
      hasExplicitQuote: Boolean(input.msg.parentId),
      excludeMessageIds: excludeIds,
      ...(input.maxImages !== undefined ? { maxImages: input.maxImages } : {}),
    })
  }

  async evaluateAndHandleTriage(
    input: EvaluateAndHandleTriageInput,
  ): Promise<EvaluateAndHandleTriageResult> {
    const { bot, transport, msg, decision, routerConfig, chatScopeKey } = input
    const imageBundle = collectTriageImageBundle(
      msg,
      quoteRecalled(transport, input.prefetchedQuote) ? undefined : input.prefetchedQuote,
      input.extraImageTargets,
    )
    const initialBinding = this.host.store.getBinding(decision.routeKey)
    const fastBypass = shouldFastBypassTriage(msg, decision, routerConfig.bypass, {
      maxTriageImages: routerConfig.maxTriageImages,
      extraImageCount: imageBundle.quotedImageTargets.length + imageBundle.extraImageTargets.length,
    })
    const bypass = fastBypass.bypass
      ? fastBypass
      : decision.trigger === 'mention' && Boolean(initialBinding)
        ? {
            bypass: true,
            reason: '显式 @ 智能体且话题已有活跃会话，直通主运行时',
          }
        : fastBypass
    if (bypass.bypass) {
      return this.handleFastBypassTriage(input, bypass.reason, initialBinding)
    }

    await this.hydrator.hydrateTriageContextIfNeeded({
      bot,
      transport,
      msg,
      decision,
      routerConfig,
      chatScopeKey,
    })
    if (this.checkAndRecordTriageCancellation(input, { actionSuffix: '已取消分流并停止执行' })) {
      return { handled: true }
    }

    const { result, hasActiveWorker, candidateRecentContextImages } =
      await this.runTriageEvaluation(input, imageBundle)
    if (
      this.checkAndRecordTriageCancellation(input, {
        actionSuffix: '已取消分流并停止执行',
        ...(result.triageSessionId ? { sessionId: result.triageSessionId } : {}),
        durationMs: result.durationMs,
      })
    ) {
      return { handled: true }
    }
    if (this.host.isDisposed()) return { handled: true }

    const triageSender = this.recordTriageTelemetry(input, result)
    if (decision.trigger !== 'mention' && result.verdict.action === 'silent') {
      this.recordTriageSilentSkip(input, result, triageSender)
      return { handled: true }
    }

    if (
      result.verdict.action === 'quick_reply' &&
      !hasActiveWorker &&
      result.verdict.replyText
    ) {
      const delivered = await this.deliverTriageQuickReply(input, result, triageSender)
      if (delivered) return { handled: true }
    }

    return this.finalizeTriageHandoff(input, result, hasActiveWorker, candidateRecentContextImages)
  }

  private checkAndRecordTriageCancellation(
    input: EvaluateAndHandleTriageInput,
    options: {
      readonly actionSuffix: string
      readonly sessionId?: string
      readonly durationMs?: number
    },
  ): boolean {
    const { bot, msg, decision, resolvedChatName, traceId, cancelSignal } = input
    const disabledScope = this.registry.getDisabledScope(bot.id, msg.chatType, msg.chatId)
    let summary: string | undefined
    if (disabledScope) {
      summary = disabledCancelSummary(disabledScope, options.actionSuffix)
    } else if (this.registry.isSignalUserCancelled(cancelSignal)) {
      summary = `用户手动停止，${options.actionSuffix}`
    } else if (
      this.registry.isMessageRecalled(bot.id, msg.messageId, Date.now(), msg.chatId) ||
      (Boolean(cancelSignal?.aborted) &&
        !this.registry.isSignalDisabled(cancelSignal) &&
        !this.registry.isSignalUserCancelled(cancelSignal))
    ) {
      summary = `原消息已撤回，${options.actionSuffix}`
    }
    if (!summary) return false

    this.host.store.recordEvent({
      botId: bot.id,
      chatId: msg.chatId,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      routeKey: decision.routeKey,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
      traceId,
      ...(options.durationMs !== undefined ? { durationMs: options.durationMs } : {}),
      kind: 'lifecycle',
      summary,
    })
    return true
  }

  private recordTriageInboundMessage(input: EvaluateAndHandleTriageInput): void {
    const { msg, decision, senderName, chatScopeKey, startedMs } = input
    const inboundImageKeys = sanitizeHistoryImageKeys(msg.imageKeys)
    this.host.triage?.context.recordInboundMessage(chatScopeKey, decision.routeKey, {
      role: 'user',
      ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
      ...(senderName ? { senderName } : {}),
      text: decision.userText,
      timestampMs: startedMs,
      messageId: msg.messageId,
      ...(inboundImageKeys ? { imageKeys: inboundImageKeys } : {}),
    })
  }

  private async handleFastBypassTriage(
    input: EvaluateAndHandleTriageInput,
    bypassReason: string | undefined,
    initialBinding: LarkSessionBinding | undefined,
  ): Promise<EvaluateAndHandleTriageResult> {
    if (this.checkAndRecordTriageCancellation(input, { actionSuffix: '已取消当前轮次并停止执行' })) {
      return { handled: true }
    }
    const {
      bot,
      msg,
      decision,
      routerConfig,
      extraImageTargets = [],
      prefetchedQuote,
      senderName,
      resolvedChatName,
      chatScopeKey,
      traceId,
      startedMs,
    } = input
    const bypassExcludeIds = initialBinding
      ? this.hydrator.collectRouteSessionMessageIds(decision.routeKey)
      : undefined
    const bypassRecentContextImages = this.selectRecentContextImagesForTurn({
      msg,
      decision,
      routerConfig,
      chatScopeKey,
      nowMs: startedMs,
      ...(senderName ? { senderName } : {}),
      ...(extraImageTargets.length > 0 ? { extraImageTargets } : {}),
      ...(prefetchedQuote ? { prefetchedQuote } : {}),
      ...(bypassExcludeIds ? { excludeMessageIds: bypassExcludeIds } : {}),
    })
    this.recordTriageInboundMessage(input)

    let bypassRouted: RoutedTierSelection | undefined
    if (
      !initialBinding &&
      hasConfiguredTierRouting(routerConfig) &&
      routerConfig.tierRouting.bypassTier !== 'default'
    ) {
      bypassRouted = await this.selectTierRoutedTarget(
        routerConfig.tierRouting.bypassTier,
        routerConfig,
      )
    }
    const bypassSummary = bypassRouted
      ? `规则直通：${bypassReason || '直通主运行时'}（${bypassRouted.summary}）`
      : `规则直通：${bypassReason || '直通主运行时'}`
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: msg.chatId,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      routeKey: decision.routeKey,
      traceId,
      kind: 'triage',
      summary: bypassSummary,
    })
    return {
      handled: false,
      ...(bypassReason ? { triageNote: bypassSummary } : {}),
      ...(bypassRouted ? { routedRuntime: bypassRouted } : {}),
      ...(bypassRecentContextImages.length > 0
        ? { recentContextImages: bypassRecentContextImages }
        : {}),
    }
  }

  private prepareTriageMediaInput(
    input: EvaluateAndHandleTriageInput,
    imageBundle: TriageImageBundle,
    existingBinding: LarkSessionBinding | undefined,
    recentMessages: readonly TriageHistoryEntry[],
  ) {
    const { msg, decision, routerConfig, prefetchedQuote, senderName, chatScopeKey, startedMs } =
      input
    const totalImageCount =
      Math.max(msg.imageKeys.length, msg.msgType === 'image' ? 1 : 0) +
      imageBundle.quotedImageTargets.length +
      imageBundle.extraImageTargets.length
    const sessionExcludeIds = existingBinding
      ? this.hydrator.collectRouteSessionMessageIds(decision.routeKey)
      : undefined
    const candidateRecentContextImages = this.selectRecentContextImagesForTurn({
      msg,
      decision,
      routerConfig,
      chatScopeKey,
      nowMs: startedMs,
      ...(senderName ? { senderName } : {}),
      recentMessages,
      ...(imageBundle.extraImageTargets.length > 0
        ? { extraImageTargets: imageBundle.extraImageTargets }
        : {}),
      ...(prefetchedQuote ? { prefetchedQuote } : {}),
      ...(sessionExcludeIds ? { excludeMessageIds: sessionExcludeIds } : {}),
    })
    const triageRecentImageBudget = Math.max(
      0,
      Math.floor(routerConfig.maxTriageImages) - totalImageCount,
    )
    const triageRecentContextImages =
      totalImageCount === 0 && triageRecentImageBudget > 0
        ? candidateRecentContextImages.slice(0, triageRecentImageBudget)
        : []

    if (totalImageCount > 0) {
      return {
        candidateRecentContextImages,
        mediaOptions: {
          totalImageCount,
          loadImages: (sig?: AbortSignal, omitQuote?: boolean) =>
            input.mediaCache.admitImages(
              this.host.ctx,
              input.transport,
              omitQuote
                ? imageBundle.allTriageImageTargets.slice(imageBundle.quotedImageTargets.length)
                : imageBundle.allTriageImageTargets,
              {
                maxCount: routerConfig.maxTriageImages,
                ...(sig ? { signal: sig } : {}),
              },
            ),
        },
      }
    }
    if (triageRecentContextImages.length > 0) {
      return {
        candidateRecentContextImages,
        mediaOptions: {
          recentContextImageCount: triageRecentContextImages.length,
          loadRecentContextImages: (sig?: AbortSignal) =>
            input.mediaCache.admitImages(this.host.ctx, input.transport, triageRecentContextImages, {
              maxCount: triageRecentContextImages.length,
              ...(sig ? { signal: sig } : {}),
            }),
        },
      }
    }
    return { candidateRecentContextImages, mediaOptions: {} }
  }

  private async runTriageEvaluation(
    input: EvaluateAndHandleTriageInput,
    imageBundle: TriageImageBundle,
  ): Promise<{
    readonly result: TriageEvaluationOutput
    readonly hasActiveWorker: boolean
    readonly candidateRecentContextImages: readonly RecentContextImageRef[]
  }> {
    const {
      bot,
      msg,
      decision,
      groupConfig,
      routerConfig,
      prefetchedQuote,
      senderName,
      resolvedChatName,
      chatScopeKey,
      traceId,
      startedMs,
      cancelSignal,
    } = input
    const existingBinding = this.host.store.getBinding(decision.routeKey)
    const hasActiveWorker = Boolean(existingBinding)
    const workerBusy = existingBinding
      ? this.host.sessions.getActorState(existingBinding.sessionId) === 'running'
      : false
    const activeChatListeners =
      decision.trigger === 'listener'
        ? this.registry.listActiveChatListeners(bot.id, msg.chatId, msg.messageId)
        : []

    const recentMessages = this.host.triage!.context.getRecentMessages(
      decision.routeKey,
      chatScopeKey,
      {
        ttlMs: routerConfig.contextTtlMinutes * 60_000,
        maxCount: routerConfig.recentMessageCount,
        now: startedMs,
        excludeMessageId: msg.messageId,
      },
    )
    // Record inbound context immediately after snapshotting prior history so a rapid
    // follow-up message arriving while this triage call is in flight still sees it.
    this.recordTriageInboundMessage(input)

    const source = prefetchedQuote ?? (msg.parentId ? { messageId: msg.parentId } : undefined)
    const recalledQuoteIds = () => source && quoteRecalled(input.transport, source)
      ? [source.messageId, ...(prefetchedQuote?.forwardedMessageIds ?? [])]
      : undefined
    const recalled = recalledQuoteIds()
    const { candidateRecentContextImages, mediaOptions } = this.prepareTriageMediaInput(
      input,
      recalled ? collectTriageImageBundle(msg, undefined, input.extraImageTargets) : imageBundle,
      existingBinding,
      recentMessages,
    )
    const quotedMessage = prefetchedQuote && !recalled
      ? {
          messageId: prefetchedQuote.messageId,
          msgType: prefetchedQuote.msgType,
          ...(prefetchedQuote.senderName ? { senderName: prefetchedQuote.senderName } : {}),
          ...(prefetchedQuote.text ? { text: prefetchedQuote.text } : {}),
          imageCount: prefetchedQuote.imageKeys.length,
        }
      : undefined
    const linkedTriageSignal = linkAbortSignals([this.host.shutdownSignal, cancelSignal])
    let result: TriageEvaluationOutput
    try {
      result = await this.host.triage!.evaluate({
        bot,
        ...(groupConfig ? { group: groupConfig } : {}),
        msg,
        decision,
        routerConfig,
        ...(senderName ? { senderName } : {}),
        ...(resolvedChatName ? { resolvedChatName } : {}),
        recentMessages,
        ...(quotedMessage ? { quotedMessage } : {}),
        ...(source ? { recalledQuoteIds } : {}),
        ...mediaOptions,
        hasActiveWorker,
        workerBusy,
        ...(activeChatListeners.length > 0 ? { activeChatListeners } : {}),
        traceId,
        signal: linkedTriageSignal.signal,
      })
    } finally {
      linkedTriageSignal.dispose()
    }
    return { result, hasActiveWorker, candidateRecentContextImages }
  }

  private recordTriageTelemetry(
    input: EvaluateAndHandleTriageInput,
    result: TriageEvaluationOutput,
  ): TelemetrySender {
    const { bot, transport, msg, decision, senderName, traceId } = input
    const triageSender = this.hydrator.resolveTelemetrySender(bot.id, transport, msg, senderName)
    this.host.onTriageRecorded?.({
      botId: bot.id,
      chatId: msg.chatId,
      chatType: msg.chatType === 'p2p' ? 'p2p' : 'group',
      ...(result.triageSessionId ? { triageSessionId: result.triageSessionId } : {}),
      traceId,
      ...(msg.senderOpenId ? { senderOpenId: msg.senderOpenId } : {}),
      ...(msg.senderUnionId ? { senderUnionId: msg.senderUnionId } : {}),
      ...(triageSender.senderName ? { senderName: triageSender.senderName } : {}),
      ...(triageSender.senderType ? { senderType: triageSender.senderType } : {}),
      ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
      action: result.verdict.action,
      ...(result.verdict.fallback ? { fallback: true } : {}),
      ...(result.errorCode ? { errorCode: result.errorCode } : {}),
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.model ? { model: result.model } : {}),
      durationMs: result.durationMs,
      ...(result.usage ? { usage: result.usage } : {}),
    })
    return triageSender
  }

  // Called only from the four definitive native peer exits. Neither cancellation
  // nor a generic ignore is evidence of what happened to a particular dispatch.
  endPeerHandoff(
    bot: LarkBotConfig, transport: LarkBotTransport, msg: InboundLarkMessage,
    group: LarkGroupConfig | undefined, route: AgentDecision | 'peer_collab_hop_limit',
  ): void {
    if (!this.host.topics || msg.localBusSynthetic || msg.unverifiedEventContext || !msg.messageId) return
    if (route !== 'peer_collab_hop_limit' && !routedPeerTrigger(bot, msg, route)) return
    if (msg.senderType !== 'bot' || msg.chatType !== 'group' || bot.id !== msg.botId || bot.larkAppId !== msg.larkAppId) return
    if (!msg.botOpenId || transport.state?.botOpenId !== msg.botOpenId ||
        !msg.mentions.some(m => m.openId === msg.botOpenId)) return
    if (group?.chatId !== msg.chatId || group.botId !== bot.id) return
    const peer = findAllowedCollabHandoffPeer(group.collab, msg.senderOpenId)
    if (!peer) return
    const sender = peer.localBotId ? this.host.store.getBot(peer.localBotId)
      : peer.larkAppId && this.host.store.listBots().find(b => b.larkAppId === peer.larkAppId)
    if (!sender || (peer.larkAppId && peer.larkAppId !== sender.larkAppId)) return
    this.host.topics.endPeerHandoff(msg, sender.id)
  }

  private recordTriageSilentSkip(
    input: EvaluateAndHandleTriageInput,
    result: TriageEvaluationOutput,
    triageSender: TelemetrySender,
  ): void {
    const { bot, msg, decision, resolvedChatName, traceId } = input
    this.endPeerHandoff(bot, input.transport, msg, input.groupConfig, decision)
    const silentLatencyMs = Math.max(0, result.durationMs)
    this.host.store.recordMetric({
      botId: bot.id,
      chatId: msg.chatId,
      chatType: msg.chatType,
      ...(result.triageSessionId ? { sessionId: result.triageSessionId } : {}),
      trigger: decision.trigger,
      ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
      silenceSource: 'triage',
      agentPreset: TRIAGE_AGENT_KEY,
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.model ? { model: result.model } : {}),
      ...triageSender,
      kind: 'silent_skip',
      latencyMs: silentLatencyMs,
      queueWaitMs: 0,
      execMs: silentLatencyMs,
    })
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: msg.chatId,
      ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
      routeKey: decision.routeKey,
      ...(result.triageSessionId ? { sessionId: result.triageSessionId } : {}),
      traceId,
      durationMs: result.durationMs,
      kind: 'silent_skip',
      summary: `智能分流静默：${result.verdict.reason}`,
    })
  }

  private async sendTriageAnswer(input: EvaluateAndHandleTriageInput, text: string) {
    const { bot, transport, msg, decision, startedMs, cancelSignal } = input
    const execution = msg.chatType === 'group' && decision.sessionMode === 'thread'
      ? this.host.topics?.beginExecution({
          msg, startedAtMs: startedMs, sessionMode: decision.sessionMode,
          routedPeerTrigger: routedPeerTrigger(bot, msg, decision),
          replyMode: decision.replyMode, routeKey: decision.routeKey,
        })
      : undefined
    try {
      const sent = await transport.sendReply({
        chatId: msg.chatId, replyToMessageId: msg.messageId, replyMode: decision.replyMode, text,
      })
      if (!execution?.isLive()) return sent
      if (cancelSignal?.aborted || this.host.isDisposed() || this.registry.isThreadRetired(cancelSignal) ||
          this.registry.isMessageRecalled(bot.id, msg.messageId, Date.now(), msg.chatId) ||
          this.registry.getDisabledScope(bot.id, msg.chatType, msg.chatId)) {
        execution.outcome = 'interrupted'
      } else if (!confirmedReplyId(msg, sent)) {
        execution.outcome = 'unconfirmed'
      } else {
        // A triage session is not a worker session and must not replace its binding.
        execution.outcome = 'delivered'
        await this.host.topics?.recordReplyDelivery({
          bot, msg, sent, execution, sessionMode: decision.sessionMode, replyMode: decision.replyMode,
          routeKey: decision.routeKey, userText: decision.userText, senderName: input.senderName,
        }).catch(error => {
          this.host.ctx.logger.warn(`[workmate][topics] quick reply recording failed: ${String(error)}`)
        })
      }
      return sent
    } catch (error) {
      if (execution) {
        execution.outcome = isLarkMessageRecalledError(error) || cancelSignal?.aborted
          ? 'interrupted' : isLarkApiRejection(error) ? 'failed' : 'unconfirmed'
      }
      throw error
    } finally {
      await execution?.finish()
    }
  }

  private async deliverTriageQuickReply(
    input: EvaluateAndHandleTriageInput,
    result: TriageEvaluationOutput,
    triageSender: TelemetrySender,
  ): Promise<boolean> {
    const replyText = normalizeReplyText(result.verdict.replyText ?? '', {
      allowSilentSentinel: true,
    })
    if (!replyText) return false

    const { bot, msg, decision, senderName, resolvedChatName, chatScopeKey, traceId, startedMs } =
      input
    const chatName = resolvedChatName ? { chatName: resolvedChatName } : {}
    let sent: SendLarkReplyResult | undefined
    try {
      sent = await this.sendTriageAnswer(input, replyText)
    } catch (err) {
      if (!isLarkMessageRecalledError(err)) throw err
      this.registry.markMessageRecalled(bot.id, msg.messageId)
      this.host.store.recordEvent({
        botId: bot.id,
        chatId: msg.chatId,
        ...chatName,
        routeKey: decision.routeKey,
        ...(result.triageSessionId ? { sessionId: result.triageSessionId } : {}),
        traceId,
        durationMs: Date.now() - startedMs,
        kind: 'lifecycle',
        summary: '目标消息已撤回（230006），已取消分流快回',
      })
      return true
    }

    if (decision.sessionMode === 'thread' && !this.registry.isThreadRetired(input.cancelSignal)) {
      const aliasRouteKeys = this.delivery.collectReplyAliasKeys(bot, msg, decision, sent)
      this.host.triage!.context.recordEphemeralQuickReply({
        ...(confirmedReplyId(msg, sent) ? { confirmedBotId: bot.id } : {}),
        routeKey: decision.routeKey,
        chatScopeKey,
        aliasRouteKeys,
        trigger: decision.trigger,
        ...(senderName ? { senderName } : {}),
        userText: decision.userText,
        routerReply: replyText,
      })
    } else {
      this.host.triage!.context.recordChatMessage(chatScopeKey, {
        role: 'router',
        text: replyText,
        timestampMs: Date.now(),
        ...(sent?.messageId ? { messageId: sent.messageId } : {}),
      })
    }
    const latencyMs = Date.now() - startedMs
    this.host.store.recordMetric({
      botId: bot.id,
      chatId: msg.chatId,
      chatType: msg.chatType,
      ...(result.triageSessionId ? { sessionId: result.triageSessionId } : {}),
      trigger: 'triage',
      ...(decision.listenerName ? { listenerName: decision.listenerName } : {}),
      agentPreset: TRIAGE_AGENT_KEY,
      ...(result.provider ? { provider: result.provider } : {}),
      ...(result.model ? { model: result.model } : {}),
      ...triageSender,
      ...chatName,
      kind: 'replied',
      latencyMs,
      queueWaitMs: 0,
      execMs: latencyMs,
    })
    this.host.store.recordEvent({
      botId: bot.id,
      chatId: msg.chatId,
      ...chatName,
      routeKey: decision.routeKey,
      ...(result.triageSessionId ? { sessionId: result.triageSessionId } : {}),
      traceId,
      durationMs: latencyMs,
      kind: 'reply',
      summary: `智能分流快回（${replyText.length} 字）：${result.verdict.reason}`,
    })
    return true
  }

  private async finalizeTriageHandoff(
    input: EvaluateAndHandleTriageInput,
    result: TriageEvaluationOutput,
    hasActiveWorker: boolean,
    candidateRecentContextImages: readonly RecentContextImageRef[],
  ): Promise<EvaluateAndHandleTriageResult> {
    const { bot, msg, decision, routerConfig, resolvedChatName, traceId } = input
    let routedRuntime: RoutedTierSelection | undefined
    if (
      !hasActiveWorker &&
      !result.verdict.fallback &&
      hasConfiguredTierRouting(routerConfig)
    ) {
      const targetTier: TaskDifficultyTier = result.verdict.tier ?? 'standard'
      routedRuntime = await this.selectTierRoutedTarget(targetTier, routerConfig)
    }

    const prefix = result.verdict.fallback ? '分流回退直通' : '分流转交'
    const fallbackDiag = formatTriageFallbackDiag(result)
    const routedSuffix = routedRuntime ? `（${routedRuntime.summary}）` : ''
    if (result.triageSessionId || fallbackDiag || routedRuntime) {
      this.host.store.recordEvent({
        botId: bot.id,
        chatId: msg.chatId,
        ...(resolvedChatName ? { chatName: resolvedChatName } : {}),
        routeKey: decision.routeKey,
        ...(result.triageSessionId ? { sessionId: result.triageSessionId } : {}),
        traceId,
        durationMs: result.durationMs,
        kind: 'triage',
        summary: `${prefix}：${result.verdict.reason}${routedSuffix}${fallbackDiag}`,
      })
    }
    return {
      handled: false,
      triageNote: `${prefix}：${result.verdict.reason}${routedSuffix}${fallbackDiag}（${result.durationMs}ms）`,
      ...(result.triageSessionId ? { triageSessionId: result.triageSessionId } : {}),
      ...(routedRuntime ? { routedRuntime } : {}),
      ...(candidateRecentContextImages.length > 0
        ? { recentContextImages: candidateRecentContextImages }
        : {}),
    }
  }
}
