import {
  DEFAULT_BOT_ROUTER_CONFIG,
  DEFAULT_TIER_ROUTING_CONFIG,
  expandWorkingDir,
  leafDirectoryName,
  type LarkBotConfig,
  type LarkBotPublicView,
  type LarkGroupConfig,
  type RouterBypassConfig,
  type RouterScopeMode,
  type TierRoutingConfig,
} from './types.js'

export function buildGroupKey(botId: string, chatId: string): string {
  return `${botId}:${chatId}`
}

export interface EffectiveAgentRuntime {
  readonly source: 'bot' | 'group'
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

export function resolveEffectiveAgentRuntime(
  bot: Pick<
    LarkBotConfig,
    'agentPreset' | 'runtimeProfileId' | 'provider' | 'model' | 'reasoningEffort'
  >,
  group?: Pick<
    LarkGroupConfig,
    'runtimeMode' | 'agentPreset' | 'runtimeProfileId' | 'model' | 'reasoningEffort'
  >,
): EffectiveAgentRuntime {
  const botProfileId = bot.runtimeProfileId?.trim() || undefined
  if (!group || group.runtimeMode === 'inherit') {
    return {
      source: 'bot',
      agentPreset: bot.agentPreset,
      ...(botProfileId ? { runtimeProfileId: botProfileId } : {}),
      ...(bot.provider ? { provider: bot.provider } : {}),
      ...(bot.model ? { model: bot.model } : {}),
      ...(bot.reasoningEffort ? { reasoningEffort: bot.reasoningEffort } : {}),
    }
  }

  const groupPreset = group.agentPreset.trim()
  const groupProfileId = group.runtimeProfileId?.trim() || undefined
  const groupModel = group.model.trim()
  const groupEffort = group.reasoningEffort.trim()

  if (groupPreset) {
    const provider = groupPreset === bot.agentPreset ? bot.provider : undefined
    return {
      source: 'group',
      agentPreset: groupPreset,
      ...(groupProfileId ? { runtimeProfileId: groupProfileId } : {}),
      ...(provider ? { provider } : {}),
      ...(groupModel ? { model: groupModel } : {}),
      ...(groupEffort ? { reasoningEffort: groupEffort } : {}),
    }
  }

  // Partial override (e.g. API caller supplied profile/model/reasoningEffort without agentPreset)
  const effectiveProfileId = groupProfileId ?? botProfileId
  const profileChanged = Boolean(groupProfileId && groupProfileId !== botProfileId)
  const effectiveModel = groupModel || (profileChanged ? undefined : bot.model)
  const effectiveEffort = groupEffort || (profileChanged ? undefined : bot.reasoningEffort)
  return {
    source: groupProfileId || groupModel || groupEffort ? 'group' : 'bot',
    agentPreset: bot.agentPreset,
    ...(effectiveProfileId ? { runtimeProfileId: effectiveProfileId } : {}),
    ...(bot.provider ? { provider: bot.provider } : {}),
    ...(effectiveModel ? { model: effectiveModel } : {}),
    ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
  }
}

export function resolveEffectiveWorkspaceName(
  bot: {
    readonly name: string
    readonly workspaceName: string
    readonly defaultWorkingDir?: string
  },
  group?: {
    readonly workspaceName?: string
    readonly workingDir?: string
  },
): string {
  const fromGroup = group?.workspaceName?.trim()
  if (fromGroup) return fromGroup

  const rawGroupDir = group?.workingDir?.trim() ?? ''
  const rawBotDir = bot.defaultWorkingDir?.trim() ?? ''
  const groupDir = rawGroupDir ? expandWorkingDir(rawGroupDir) : ''
  const botDir = rawBotDir ? expandWorkingDir(rawBotDir) : ''

  if (groupDir && groupDir !== botDir) {
    return leafDirectoryName(groupDir) || bot.workspaceName.trim() || bot.name.trim()
  }

  const fromBot = bot.workspaceName.trim()
  if (fromBot) return fromBot

  return leafDirectoryName(botDir) || bot.name.trim()
}

export function resolveEffectiveWorkingDir(
  bot: Pick<LarkBotConfig, 'defaultWorkingDir'>,
  group?: Pick<LarkGroupConfig, 'workingDir'>,
): string {
  const raw = group?.workingDir?.trim() || bot.defaultWorkingDir.trim()
  return expandWorkingDir(raw) || raw
}

export function resolveEffectiveReactionEmoji(
  bot: Pick<LarkBotConfig, 'receivedReactionEmoji'>,
  group?: Pick<LarkGroupConfig, 'receivedReactionEmoji'>,
): string | undefined {
  const raw =
    group && group.receivedReactionEmoji && group.receivedReactionEmoji !== 'inherit'
      ? group.receivedReactionEmoji.trim()
      : bot.receivedReactionEmoji.trim()
  return raw && raw !== 'NONE' ? raw : undefined
}

export function resolveEffectiveUseCard(
  bot: Pick<LarkBotConfig, 'useInteractiveCard'>,
  group?: Pick<LarkGroupConfig, 'replyFormat'>,
): boolean {
  if (group?.replyFormat === 'card') return true
  if (group?.replyFormat === 'text') return false
  return bot.useInteractiveCard
}

export function resolveEffectiveCardBot(
  bot: LarkBotConfig,
  group?: Pick<
    LarkGroupConfig,
    | 'dshSessionLinkInCard'
    | 'replyFooterModel'
    | 'replyFooterTopicTitle'
    | 'signatureMode'
    | 'signature'
  >,
): LarkBotConfig {
  const dshSessionLinkInCard =
    group?.dshSessionLinkInCard === 'on'
      ? true
      : group?.dshSessionLinkInCard === 'off'
        ? false
        : bot.dshSessionLinkInCard
  const showModel =
    group?.replyFooterModel === 'on'
      ? true
      : group?.replyFooterModel === 'off'
        ? false
        : Boolean(bot.replyFooterEnabled && bot.replyFooterModel)
  const showTopicTitle =
    group?.replyFooterTopicTitle === 'on'
      ? true
      : group?.replyFooterTopicTitle === 'off'
        ? false
        : bot.replyFooterTopicTitle !== false
  const effectiveSignature =
    !group || group.signatureMode === 'inherit'
      ? bot.replyFooterEnabled && bot.replyFooterSignature
        ? bot.signature.trim()
        : ''
      : group.signatureMode === 'off'
        ? ''
        : group.signature.trim()
  const hasSignature = Boolean(effectiveSignature)
  return {
    ...bot,
    dshSessionLinkInCard,
    replyFooterEnabled: showModel || hasSignature,
    replyFooterModel: showModel,
    replyFooterSignature: hasSignature,
    replyFooterTopicTitle: showTopicTitle,
    signature: effectiveSignature,
  }
}

export function resolveEffectiveTopicStatusReaction(
  bot: Pick<LarkBotConfig, 'topicStatusReaction'>,
  group?: Pick<LarkGroupConfig, 'topicStatusReaction'>,
): boolean {
  if (group?.topicStatusReaction === 'on') return true
  if (group?.topicStatusReaction === 'off') return false
  return bot.topicStatusReaction !== false
}

export function resolveEffectiveLiveEnabled(
  bot: Pick<LarkBotConfig, 'experimental'>,
  group?: Pick<LarkGroupConfig, 'liveEnabled'>,
): boolean {
  if (group?.liveEnabled === 'on') return true
  if (group?.liveEnabled === 'off') return false
  return bot.experimental?.live === true
}

export function resolveEffectiveTopicBoardEnabled(
  bot: Pick<LarkBotConfig, 'topicBoardEnabled'>,
  group?: Pick<LarkGroupConfig, 'topicBoardEnabled'>,
): boolean {
  if (group?.topicBoardEnabled === 'on') return true
  if (group?.topicBoardEnabled === 'off') return false
  return Boolean(bot.topicBoardEnabled)
}

export function resolveEffectiveTopicChatTabEnabled(
  bot: Pick<LarkBotConfig, 'topicChatTabEnabled'>,
  group?: Pick<LarkGroupConfig, 'topicChatTabEnabled'>,
): boolean {
  if (group?.topicChatTabEnabled === 'on') return true
  if (group?.topicChatTabEnabled === 'off') return false
  return Boolean(bot.topicChatTabEnabled)
}

export function resolveEffectiveGuestReadOnly(
  bot: Pick<LarkBotConfig, 'dshSessionLinkInCard' | 'sessionLinkGuestReadOnly'>,
  group?: Pick<LarkGroupConfig, 'dshSessionLinkInCard' | 'sessionLinkGuestReadOnly'>,
): boolean {
  const linkEnabled =
    group?.dshSessionLinkInCard === 'on'
      ? true
      : group?.dshSessionLinkInCard === 'off'
        ? false
        : bot.dshSessionLinkInCard
  if (!linkEnabled) return false
  if (group?.sessionLinkGuestReadOnly === 'on') return true
  if (group?.sessionLinkGuestReadOnly === 'off') return false
  return bot.sessionLinkGuestReadOnly
}

export interface EffectiveRouterConfig {
  readonly source: 'bot' | 'group'
  readonly enabled: boolean
  readonly provider: string
  readonly model: string
  readonly scope: RouterScopeMode
  readonly bypass: RouterBypassConfig
  readonly timeoutMs: number
  readonly maxTriageImages: number
  readonly systemPrompt: string
  readonly recentMessageCount: number
  readonly contextTtlMinutes: number
  readonly includeLastReply: boolean
  readonly coalesceQueuedMessages: boolean
  readonly tierRouting: TierRoutingConfig
}

export type EffectiveRouterGroupInput = Pick<LarkGroupConfig, 'router'> &
  Partial<
    Pick<
      LarkGroupConfig,
      'runtimeMode' | 'agentPreset' | 'runtimeProfileId' | 'model' | 'reasoningEffort'
    >
  >

function hasGroupPrimaryRuntimeOverride(group?: EffectiveRouterGroupInput): boolean {
  if (!group || group.runtimeMode === 'inherit') return false
  if (group.runtimeMode === 'override') return true
  return Boolean(
    group.agentPreset?.trim() ||
      group.runtimeProfileId?.trim() ||
      group.model?.trim() ||
      group.reasoningEffort?.trim(),
  )
}

export function resolveEffectiveRouterConfig(
  bot: Pick<LarkBotConfig, 'router'>,
  group?: EffectiveRouterGroupInput,
): EffectiveRouterConfig {
  const base = bot.router ?? DEFAULT_BOT_ROUTER_CONFIG
  const baseTierRouting = base.tierRouting ?? DEFAULT_TIER_ROUTING_CONFIG
  const groupRouter = group?.router
  if (!groupRouter || groupRouter.mode === 'inherit') {
    const suppressBotTierRouting = hasGroupPrimaryRuntimeOverride(group)
    return {
      source: 'bot',
      enabled: base.enabled,
      provider: base.provider.trim(),
      model: base.model.trim(),
      scope: base.scope,
      bypass: base.bypass,
      timeoutMs: base.timeoutMs,
      maxTriageImages: base.maxTriageImages,
      systemPrompt: base.systemPrompt.trim(),
      recentMessageCount: base.recentMessageCount,
      contextTtlMinutes: base.contextTtlMinutes,
      includeLastReply: base.includeLastReply,
      coalesceQueuedMessages: base.enabled && base.coalesceQueuedMessages,
      tierRouting: suppressBotTierRouting
        ? { ...baseTierRouting, enabled: false }
        : baseTierRouting,
    }
  }
  if (groupRouter.mode === 'off') {
    return {
      source: 'group',
      enabled: false,
      provider: base.provider.trim(),
      model: base.model.trim(),
      scope: base.scope,
      bypass: base.bypass,
      timeoutMs: base.timeoutMs,
      maxTriageImages: base.maxTriageImages,
      systemPrompt: '',
      recentMessageCount: base.recentMessageCount,
      contextTtlMinutes: base.contextTtlMinutes,
      includeLastReply: base.includeLastReply,
      coalesceQueuedMessages: false,
      tierRouting: DEFAULT_TIER_ROUTING_CONFIG,
    }
  }
  const groupProvider = groupRouter.provider.trim()
  const groupModel = groupRouter.model.trim()
  const provider = groupProvider || base.provider.trim()
  const model = groupModel || (groupProvider ? '' : base.model.trim())
  return {
    source: 'group',
    enabled: true,
    provider,
    model,
    scope: groupRouter.scope,
    bypass: groupRouter.bypass,
    timeoutMs: groupRouter.timeoutMs,
    maxTriageImages: groupRouter.maxTriageImages,
    systemPrompt: groupRouter.systemPrompt.trim(),
    recentMessageCount: groupRouter.recentMessageCount,
    contextTtlMinutes: groupRouter.contextTtlMinutes,
    includeLastReply: groupRouter.includeLastReply,
    coalesceQueuedMessages: groupRouter.coalesceQueuedMessages,
    tierRouting: groupRouter.tierRouting ?? DEFAULT_TIER_ROUTING_CONFIG,
  }
}

export interface EffectiveCotConfig {
  readonly enabled: boolean
  readonly toolResultEnabled: boolean
  readonly source: 'bot' | 'group'
}

export function resolveEffectiveCotConfig(
  bot: Pick<LarkBotConfig, 'cotEnabled' | 'cotToolResultEnabled'>,
  group?: Pick<LarkGroupConfig, 'cotEnabled' | 'cotToolResultEnabled'>,
): EffectiveCotConfig {
  const groupOverride = group?.cotEnabled === 'on' || group?.cotEnabled === 'off'
  const enabled =
    group?.cotEnabled === 'on'
      ? true
      : group?.cotEnabled === 'off'
        ? false
        : Boolean(bot.cotEnabled)
  const toolResultEnabled =
    group?.cotToolResultEnabled === 'on'
      ? true
      : group?.cotToolResultEnabled === 'off'
        ? false
        : bot.cotToolResultEnabled !== false
  return {
    enabled,
    toolResultEnabled,
    source: groupOverride ? 'group' : 'bot',
  }
}

export function resolveEffectiveAutoSteer(
  bot: Pick<LarkBotConfig, 'autoSteerRunningTurn'>,
  group?: Pick<LarkGroupConfig, 'autoSteerRunningTurn'>,
): boolean {
  if (group?.autoSteerRunningTurn === 'on') return true
  if (group?.autoSteerRunningTurn === 'off') return false
  return Boolean(bot.autoSteerRunningTurn)
}

export function toPublicBotView(bot: LarkBotConfig): LarkBotPublicView {
  const { larkAppSecret, ...rest } = bot
  return {
    ...rest,
    hasSecret: Boolean(larkAppSecret),
  }
}
