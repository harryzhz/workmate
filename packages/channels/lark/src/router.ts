import { appsRequest } from '@workmate/apps'
import {
  FEISHU_PII_COMPLIANCE_NOTE,
  composeLarkContextReminder,
  composeRoleReminder,
  composeScheduleContextReminder,
  composeSystemReminder,
  composeTurnPrompt,
  extractInjectedLarkMessageIdsFromText,
  type ComposeTurnPromptOptions,
  type LarkConversationContextInput,
  type PrefetchedQuotedMessageSummary,
  type ScheduleContextReminderInput,
  type ScheduleTargetContextItem,
} from './context-reminder.js'
import {
  isUsageCommandMessage,
  parseSlashCommand,
  replaceMentionKeysWithNames,
  stripBotMentions,
} from './message-parser.js'
import {
  isPeerAskIdTarget,
  matchesSingleAgentStopTarget,
  parseBareCollabCancelCommand,
  resolveMentionedStopCommand,
} from './peer-collab.js'
import {
  composePeerCollabTurnReminder,
  evaluateBotDirectMention,
  isCollabPeerSender,
  resolvePeerCollabThreadAnchor,
} from './peer-collab-guard.js'
import { SILENT_REPLY_SENTINEL } from './reply-text.js'
import {
  resolveEffectiveAgentRuntime,
  resolveEffectiveAutoSteer,
  resolveEffectiveCotConfig,
  resolveEffectiveReactionEmoji,
  resolveEffectiveUseCard,
  resolveEffectiveWorkingDir,
  resolveEffectiveWorkspaceName,
  type GroupListenerRule,
  type GroupReplyMode,
  type GroupSessionMode,
  type InboundLarkMessage,
  type LarkBotConfig,
  type LarkGroupConfig,
  type LarkMention,
  type MentionTriggerMode,
  type RoutingDecision,
  type RoutingRuntimeContext,
  type SubstituteMode,
  type SubstituteTarget,
} from './types.js'
import { escapeXmlAttr } from './xml-attr.js'

export {
  FEISHU_PII_COMPLIANCE_NOTE,
  composeLarkContextReminder,
  composeRoleReminder,
  composeScheduleContextReminder,
  composeSystemReminder,
  composeTurnPrompt,
  extractInjectedLarkMessageIdsFromText,
  type ComposeTurnPromptOptions,
  type LarkConversationContextInput,
  type PrefetchedQuotedMessageSummary,
  type ScheduleContextReminderInput,
  type ScheduleTargetContextItem,
}

export function buildRouteKey(
  larkAppId: string,
  chatId: string,
  scopeId: string,
): string {
  return `${larkAppId}:${chatId}:${scopeId}`
}

export function extractRouteScope(routeKey: string): string {
  const parts = routeKey.split(':')
  return parts.slice(2).join(':')
}

export function isNativeThreadRouteKey(routeKey: string): boolean {
  return extractRouteScope(routeKey).startsWith('omt_')
}

function resolveGroupReplyMode(bot: LarkBotConfig, group?: LarkGroupConfig): GroupReplyMode {
  if (group && group.replyMode !== 'inherit') return group.replyMode
  return bot.groupReplyMode
}

function resolveReplyModeInContext(
  configured: GroupReplyMode,
  msg: InboundLarkMessage,
): GroupReplyMode {
  return msg.threadId ? 'new-topic' : configured
}

interface ResolvedSessionRoute {
  readonly routeKey: string
  readonly ephemeralHandoffRouteKey?: string
}

function resolveActiveThreadLookupKey(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  runtime: RoutingRuntimeContext,
): string {
  const isRouteActive = (key: string) =>
    runtime.hasActiveSessionForRoute(key) || Boolean(runtime.hasEphemeralRouterThread?.(key))
  // Already inside a native Feishu thread (`omt_*`): match rootId first, then threadId fallback.
  if (msg.threadId) {
    const primaryAnchor = msg.rootId ?? msg.threadId
    const primaryKey = buildRouteKey(bot.larkAppId, msg.chatId, primaryAnchor)
    if (isRouteActive(primaryKey)) return primaryKey
    if (msg.rootId && msg.threadId !== msg.rootId) {
      const threadIdKey = buildRouteKey(bot.larkAppId, msg.chatId, msg.threadId)
      if (isRouteActive(threadIdKey)) return threadIdKey
    }
    return primaryKey
  }
  // Main-stream quote reply (no threadId): never match a root whose session already promoted
  // into an independent native Feishu thread, otherwise sibling quotes hijack that thread.
  if (msg.rootId) {
    const rootKey = buildRouteKey(bot.larkAppId, msg.chatId, msg.rootId)
    if (runtime.isRouteBoundToNativeThread?.(rootKey)) {
      return buildRouteKey(bot.larkAppId, msg.chatId, msg.messageId)
    }
    return rootKey
  }
  return buildRouteKey(bot.larkAppId, msg.chatId, msg.messageId)
}

function resolveSessionRoute(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  sessionMode: GroupSessionMode,
  replyMode: GroupReplyMode,
  runtime: RoutingRuntimeContext,
): ResolvedSessionRoute {
  if (sessionMode !== 'thread') {
    return {
      routeKey: buildRouteKey(bot.larkAppId, msg.chatId, routeScopeForSessionMode(sessionMode, msg)),
    }
  }
  if (msg.threadId || !msg.rootId) {
    return { routeKey: resolveActiveThreadLookupKey(bot, msg, runtime) }
  }
  const rootKey = buildRouteKey(bot.larkAppId, msg.chatId, msg.rootId)
  const selfKey = buildRouteKey(bot.larkAppId, msg.chatId, msg.messageId)
  if (runtime.isRouteBoundToNativeThread?.(rootKey)) {
    return { routeKey: selfKey }
  }
  const hasUnpromotedWorker = runtime.hasActiveSessionForRoute(rootKey)
  if (replyMode === 'new-topic' && !hasUnpromotedWorker) {
    // Replying with `reply_in_thread: true` to a main-stream quote reply unconditionally spawns a
    // brand-new Feishu thread rooted at `msg.messageId`. Bind directly to `selfKey` so concurrent
    // or repeated sibling quotes off the same root never merge into one session.
    const hasEphemeral = Boolean(runtime.hasEphemeralRouterThread?.(rootKey))
    return {
      routeKey: selfKey,
      ...(hasEphemeral ? { ephemeralHandoffRouteKey: rootKey } : {}),
    }
  }
  return { routeKey: rootKey }
}

function resolveGroupSessionMode(
  bot: LarkBotConfig,
  group?: LarkGroupConfig,
): GroupSessionMode {
  if (group && group.sessionMode !== 'inherit') return group.sessionMode
  return bot.groupSessionMode
}

function resolveMentionTriggerMode(
  bot: LarkBotConfig,
  group?: LarkGroupConfig,
): MentionTriggerMode {
  if (group && group.mentionTriggerMode !== 'inherit') return group.mentionTriggerMode
  return bot.mentionTriggerMode
}

function resolveSendIntermediateMessages(bot: LarkBotConfig, group?: LarkGroupConfig): boolean {
  if (group?.intermediateMessages === 'on') return true
  if (group?.intermediateMessages === 'off') return false
  return bot.sendIntermediateMessages
}

function resolveIdleCloseMs(bot: LarkBotConfig, group?: LarkGroupConfig): number | undefined {
  const minutes = group?.idleCloseMinutes ?? bot.idleCloseMinutes
  return minutes > 0 ? minutes * 60_000 : undefined
}

const ADMIN_LOCKOUT_EXEMPT_P2P_COMMANDS = new Set(['console', 'admin-cli'])

function isBotAdmin(bot: LarkBotConfig, senderOpenId?: string): boolean {
  const clean = senderOpenId?.trim()
  return Boolean(clean && bot.adminUsers.includes(clean))
}

export function isUserAllowedForP2p(
  bot: LarkBotConfig,
  senderOpenId?: string,
  senderType?: 'user' | 'bot',
): boolean {
  if (!bot.p2pEnabled) return false
  if (senderType !== 'bot' && isBotAdmin(bot, senderOpenId)) return true
  if (bot.allowedUsers.length === 0) return true
  if (!senderOpenId) return false
  return bot.allowedUsers.includes(senderOpenId)
}

export function isGroupEnabled(bot: LarkBotConfig, group?: LarkGroupConfig): boolean {
  if (group) return group.enabled
  return bot.groupAccessMode === 'all_joined'
}

function mentionsOpenId(msg: InboundLarkMessage, targetOpenId: string): boolean {
  return msg.mentions.some((m) => m.openId === targetOpenId)
}

/**
 * Extracts mentioned peers in a group message, excluding the bot itself, `@all`,
 * and self-mentions (delegating to oneself).
 */
export function extractPeerUserMentions(
  msg: Pick<InboundLarkMessage, 'mentions' | 'botOpenId' | 'senderOpenId'>,
  overrideBotOpenId?: string,
): LarkMention[] {
  const effectiveBotOpenId = overrideBotOpenId || msg.botOpenId
  const seen = new Set<string>()
  const out: LarkMention[] = []
  for (const m of msg.mentions) {
    const openId = m.openId?.trim()
    if (!openId) continue
    if (openId === 'all' || m.key === '@_all') continue
    if (effectiveBotOpenId && openId === effectiveBotOpenId) continue
    if (msg.senderOpenId && openId === msg.senderOpenId) continue
    if (seen.has(openId)) continue
    seen.add(openId)
    out.push(m)
  }
  return out
}

function routeScopeForSessionMode(
  sessionMode: GroupSessionMode,
  msg: InboundLarkMessage,
): string {
  if (sessionMode === 'per_message') return `msg:${msg.messageId}`
  if (sessionMode === 'chat') return 'chat'
  return msg.rootId ?? msg.threadId ?? msg.messageId
}

export function isSubstituteChatAllowed(
  sub: SubstituteMode,
  chatId: string | undefined,
): boolean {
  const cleanChatId = chatId?.trim() ?? ''
  if (sub.chatFilterMode === 'include_only') {
    return Boolean(cleanChatId && sub.chatIds.includes(cleanChatId))
  }
  return !(cleanChatId && sub.chatIds.includes(cleanChatId))
}

export function isSubstituteSenderAllowed(
  sub: SubstituteMode,
  senderOpenId: string | undefined,
  senderType: 'user' | 'bot',
): boolean {
  if (sub.senderTypes.length > 0 && !sub.senderTypes.includes(senderType)) {
    return false
  }
  const cleanSenderId = senderOpenId?.trim() ?? ''
  if (sub.senderFilterMode === 'include_only') {
    return Boolean(cleanSenderId && sub.senderOpenIds.includes(cleanSenderId))
  }
  if (cleanSenderId && sub.senderOpenIds.includes(cleanSenderId)) {
    return false
  }
  return true
}

export function matchesSubstituteTextFilters(
  sub: SubstituteMode,
  msg: Pick<InboundLarkMessage, 'text' | 'mentions'>,
  options?: { readonly checkInclude?: boolean },
): { readonly ok: boolean; readonly reason?: string } {
  const checkInclude = options?.checkInclude ?? true
  const hasInclude = checkInclude && sub.includeKeywords.length > 0
  const hasExclude = sub.excludeKeywords.length > 0
  if (!hasInclude && !hasExclude) {
    return { ok: true }
  }
  const plainText = stripBotMentions(msg.text, msg.mentions).toLowerCase()
  if (
    hasInclude &&
    !sub.includeKeywords.some((kw) => {
      const needle = kw.trim().toLowerCase()
      return needle.length > 0 && plainText.includes(needle)
    })
  ) {
    return { ok: false, reason: 'substitute_keyword_miss' }
  }
  if (
    hasExclude &&
    sub.excludeKeywords.some((kw) => {
      const needle = kw.trim().toLowerCase()
      return needle.length > 0 && plainText.includes(needle)
    })
  ) {
    return { ok: false, reason: 'substitute_keyword_excluded' }
  }
  return { ok: true }
}

export function matchesSubstituteRule(
  sub: SubstituteMode,
  msg: InboundLarkMessage,
): {
  readonly ok: boolean
  readonly matchedTarget?: SubstituteTarget
  readonly reason?: string
} {
  if (!sub.enabled || sub.targets.length === 0) {
    return { ok: false, reason: 'substitute_disabled' }
  }
  if (msg.msgType !== 'text' && msg.msgType !== 'post') {
    return { ok: false, reason: 'substitute_msg_type_excluded' }
  }
  const matchedTarget = sub.targets.find((t) => mentionsOpenId(msg, t.openId))
  if (!matchedTarget || msg.senderOpenId === matchedTarget.openId) {
    return { ok: false, reason: 'substitute_target_miss' }
  }
  if (!isSubstituteChatAllowed(sub, msg.chatId)) {
    return { ok: false, reason: 'substitute_chat_filtered' }
  }
  if (!isSubstituteSenderAllowed(sub, msg.senderOpenId, msg.senderType)) {
    return { ok: false, reason: 'substitute_sender_filtered' }
  }
  const textCheck = matchesSubstituteTextFilters(sub, msg, { checkInclude: true })
  if (!textCheck.ok) {
    return textCheck
  }
  return { ok: true, matchedTarget }
}

export function isListenerSenderEnabled(
  listener: GroupListenerRule,
  senderOpenId: string | undefined,
  senderType: 'user' | 'bot',
): boolean {
  if (senderOpenId && Object.prototype.hasOwnProperty.call(listener.memberOverrides, senderOpenId)) {
    return Boolean(listener.memberOverrides[senderOpenId])
  }
  if (listener.senderTypes.length > 0 && !listener.senderTypes.includes(senderType)) {
    return false
  }
  if (listener.senderFilterMode === 'include_only') {
    return Boolean(senderOpenId && listener.senderOpenIds.includes(senderOpenId))
  }
  if (senderOpenId && listener.senderOpenIds.includes(senderOpenId)) {
    return false
  }
  return true
}

interface MessageMentionFlags {
  readonly hasAllMention: boolean
  readonly hasPeerMention: boolean
}

function collectPostAtUserIds(node: unknown, out: string[]): void {
  if (!node) return
  if (Array.isArray(node)) {
    for (const item of node) collectPostAtUserIds(item, out)
    return
  }
  if (typeof node !== 'object') return
  const rec = node as Record<string, unknown>
  if (rec.tag === 'at' && typeof rec.user_id === 'string') {
    const uid = rec.user_id.trim()
    if (uid) out.push(uid)
    return
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') {
      collectPostAtUserIds(val, out)
    }
  }
}

function classifyListenerMentions(
  msg: Pick<InboundLarkMessage, 'mentions' | 'text' | 'rawContent' | 'botOpenId' | 'msgType'>,
): MessageMentionFlags {
  let hasAllMention = false
  let hasPeerMention = false

  for (const m of msg.mentions) {
    const id = m.openId?.trim()
    const key = m.key?.trim()
    if (key === '@_all' || id?.toLowerCase() === 'all') {
      hasAllMention = true
      continue
    }
    if (msg.botOpenId && id === msg.botOpenId) {
      continue
    }
    if (id || key) {
      hasPeerMention = true
    }
  }

  // Real Feishu `post` messages omit `@all` (and some bot-authored `at` nodes) from
  // `message.mentions`, keeping them only as `{ tag: "at", user_id: "..." }` in `rawContent`.
  if (msg.msgType === 'post' && msg.rawContent && (!hasAllMention || !hasPeerMention)) {
    try {
      const parsed: unknown = JSON.parse(msg.rawContent)
      const atIds: string[] = []
      collectPostAtUserIds(parsed, atIds)
      for (const uid of atIds) {
        if (uid === '@_all' || uid.toLowerCase() === 'all') {
          hasAllMention = true
          continue
        }
        const resolved = msg.mentions.find((m) => m.key === uid)?.openId?.trim() ?? uid
        if (msg.botOpenId && resolved === msg.botOpenId) {
          continue
        }
        hasPeerMention = true
      }
    } catch {
      // Ignore malformed rawContent; rely on structured `mentions`.
    }
  }

  // Fallback for interactive cards that embed `<at id="...">` tags without populating
  // `message.mentions`. Scoped to `interactive` so literal `<at ...>` code snippets in
  // plain `text`/`post` messages never false-positive as mentions.
  if (msg.msgType === 'interactive' && (!hasAllMention || !hasPeerMention)) {
    const atTagRe = /<at\s+(?:user_id|id)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi
    for (const match of msg.text.matchAll(atTagRe)) {
      const id = (match[1] ?? match[2] ?? match[3] ?? '').trim()
      if (!id) continue
      if (id.toLowerCase() === 'all') {
        hasAllMention = true
      } else if (!msg.botOpenId || id !== msg.botOpenId) {
        hasPeerMention = true
      }
    }
  }

  return { hasAllMention, hasPeerMention }
}

function matchesListenerRule(
  listener: GroupListenerRule,
  msg: InboundLarkMessage,
): { ok: boolean; reason?: string } {
  if (!listener.enabled) return { ok: false, reason: 'listener_disabled' }
  if (!listener.prompt.trim()) return { ok: false, reason: 'listener_empty_prompt' }

  if (listener.scope === 'top_level' && (msg.rootId || msg.parentId)) {
    return { ok: false, reason: 'listener_not_top_level' }
  }

  const mentionFilter = listener.mentionFilter ?? 'all'
  if (mentionFilter !== 'all') {
    const mentionFlags = classifyListenerMentions(msg)
    if (mentionFilter === 'exclude_all' && (mentionFlags.hasPeerMention || mentionFlags.hasAllMention)) {
      return { ok: false, reason: 'listener_mention_excluded' }
    }
    if (mentionFilter === 'exclude_peer' && mentionFlags.hasPeerMention) {
      return { ok: false, reason: 'listener_peer_mention_excluded' }
    }
  }

  if (
    listener.msgTypes.length > 0 &&
    !listener.msgTypes.includes(msg.msgType as GroupListenerRule['msgTypes'][number])
  ) {
    return { ok: false, reason: `listener_msg_type_excluded:${msg.msgType}` }
  }

  if (msg.botOpenId && msg.senderOpenId === msg.botOpenId) {
    return { ok: false, reason: 'listener_self_message' }
  }

  if (
    msg.senderOpenId &&
    Object.prototype.hasOwnProperty.call(listener.memberOverrides, msg.senderOpenId)
  ) {
    if (!listener.memberOverrides[msg.senderOpenId]) {
      return { ok: false, reason: 'listener_member_disabled' }
    }
  } else {
    if (listener.senderTypes.length > 0 && !listener.senderTypes.includes(msg.senderType)) {
      return { ok: false, reason: `listener_sender_type_excluded:${msg.senderType}` }
    }
    if (listener.senderFilterMode === 'include_only') {
      if (!msg.senderOpenId || !listener.senderOpenIds.includes(msg.senderOpenId)) {
        return { ok: false, reason: 'listener_sender_not_in_allowlist' }
      }
    } else if (msg.senderOpenId && listener.senderOpenIds.includes(msg.senderOpenId)) {
      return { ok: false, reason: 'listener_sender_excluded' }
    }
  }

  const normalized = replaceMentionKeysWithNames(msg.text, msg.mentions)
  if (
    listener.includeKeywords.length > 0 &&
    !listener.includeKeywords.some((kw) => kw && normalized.includes(kw))
  ) {
    return { ok: false, reason: 'listener_keyword_miss' }
  }
  if (listener.excludeKeywords.some((kw) => kw && normalized.includes(kw))) {
    return { ok: false, reason: 'listener_keyword_excluded' }
  }

  return { ok: true }
}

function buildListenerReminder(listener: GroupListenerRule, msg: InboundLarkMessage): string {
  const name = escapeXmlAttr(listener.name || '群消息监听')
  const trimmedPrompt = listener.prompt.trim()
  const lines = [
    `<listener name="${name}" chat_id="${escapeXmlAttr(msg.chatId)}" sender_type="${msg.senderType}" msg_type="${escapeXmlAttr(msg.msgType)}">`,
    trimmedPrompt,
  ]
  const hasInlineSilenceRule =
    trimmedPrompt.includes(SILENT_REPLY_SENTINEL) || /\bworkmate\s+silence\b/.test(trimmedPrompt)
  if (listener.allowSilentEmptyReply && !hasInlineSilenceRule) {
    lines.push(
      `静默约定：判断无需回复时，仅输出 \`${SILENT_REPLY_SENTINEL}\` 或完全不输出正文（禁止输出空格、零宽字符或解释性拒答）。`,
    )
  }
  lines.push('</listener>')
  return lines.join('\n')
}

function buildSubstituteReminder(
  targetName: string,
  disclosure: 'none' | 'subtle' | 'explicit',
  msg: InboundLarkMessage,
): string {
  const disclosureNote =
    disclosure === 'none'
      ? '以团队协作者口吻直接作答并给出依据，不提及“代答”或智能体身份。'
      : disclosure === 'subtle'
        ? `自然协助作答；涉及主观决策或拍板事项时，结尾简短说明待 ${targetName} 确认。`
        : `回复开头说明正协助 ${targetName} 先行检索作答，关键决策由其本人确认。`
  return [
    `<substitute target="${escapeXmlAttr(targetName)}" disclosure="${disclosure}" chat_id="${escapeXmlAttr(msg.chatId)}">`,
    disclosureNote,
    '</substitute>',
  ].join('\n')
}

interface ResolvedRoutingDefaults {
  readonly workingDir: string
  readonly workspaceName: string
  readonly chatName?: string
  readonly agentPreset: string
  readonly runtimeProfileId?: string
  readonly model?: string
  readonly reasoningEffort?: string
  readonly useCard: boolean
  readonly cotEnabled: boolean
  readonly cotToolResultEnabled: boolean
  readonly sendIntermediateMessages: boolean
  readonly autoSteerEnabled: boolean
  readonly receivedReactionEmoji?: string
  readonly idleCloseMs?: number
  readonly roleReminder?: string
}

interface ResolvedGroupRoutingContext {
  readonly group?: LarkGroupConfig
  readonly groupReplyMode: GroupReplyMode
  readonly effectiveGroupReplyMode: GroupReplyMode
  readonly groupSessionMode: GroupSessionMode
  readonly mentionTriggerMode: MentionTriggerMode
  readonly threadRouteKey: string
  readonly chatRouteKey: string
}

interface ActiveThreadEvaluation {
  readonly threadRouteKey: string
  readonly hasWorkerSession: boolean
  readonly hasEphemeralThread: boolean
  readonly existingThreadTrigger?: string
  readonly allowThreadFollowup: boolean
  readonly isActiveThreadContext: boolean
  readonly allowSenderInActiveThread: boolean
  readonly isBarePeerMentionOnly: boolean
  readonly isPeerTargetedSlashCommand: boolean
  readonly matchesSubstituteTarget: boolean
}

function isPeerTargetedSlashCommandMessage(msg: InboundLarkMessage): boolean {
  if (msg.mentions.length === 0 || msg.imageKeys.length > 0) return false
  const flags = classifyListenerMentions(msg)
  if (!flags.hasPeerMention || flags.hasAllMention) return false
  return Boolean(parseSlashCommand(stripBotMentions(msg.text, msg.mentions)))
}

type AgentDecisionOverrides = Omit<
  Extract<RoutingDecision, { action: 'agent' }>,
  | 'action'
  | 'workingDir'
  | 'workspaceName'
  | 'agentPreset'
  | 'runtimeProfileId'
  | 'model'
  | 'reasoningEffort'
  | 'useCard'
  | 'cotEnabled'
  | 'cotToolResultEnabled'
  | 'sendIntermediateMessages'
  | 'receivedReactionEmoji'
  | 'idleCloseMs'
  | 'roleReminder'
  | 'promptText'
> & {
  readonly useCard?: boolean
  readonly cotEnabled?: boolean
  readonly cotToolResultEnabled?: boolean
  readonly sendIntermediateMessages?: boolean
  readonly receivedReactionEmoji?: string | undefined
  readonly omitReceivedReactionEmoji?: boolean
  readonly includeChatName?: boolean
}

function resolveRoutingDefaults(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  group: LarkGroupConfig | undefined,
  runtime: RoutingRuntimeContext,
): ResolvedRoutingDefaults {
  const workingDir = resolveEffectiveWorkingDir(bot, group)
  const chatName = group?.chatName || runtime.chatName
  const workspaceName =
    msg.chatType === 'group'
      ? resolveEffectiveWorkspaceName(bot, group)
      : resolveEffectiveWorkspaceName(bot)
  const { agentPreset, runtimeProfileId, model, reasoningEffort } = resolveEffectiveAgentRuntime(
    bot,
    group,
  )
  const useCard = resolveEffectiveUseCard(bot, group)
  const effectiveCot = resolveEffectiveCotConfig(bot, group)
  const sendIntermediateMessages = resolveSendIntermediateMessages(bot, group)
  const autoSteerEnabled = resolveEffectiveAutoSteer(bot, group)
  const receivedReactionEmoji = resolveEffectiveReactionEmoji(bot, group)
  const idleCloseMs = resolveIdleCloseMs(bot, group)
  const roleReminder = composeRoleReminder(bot, group)
  return {
    workingDir,
    workspaceName,
    ...(chatName ? { chatName } : {}),
    agentPreset,
    ...(runtimeProfileId ? { runtimeProfileId } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    useCard,
    cotEnabled: effectiveCot.enabled,
    cotToolResultEnabled: effectiveCot.toolResultEnabled,
    sendIntermediateMessages,
    autoSteerEnabled,
    ...(receivedReactionEmoji ? { receivedReactionEmoji } : {}),
    ...(idleCloseMs ? { idleCloseMs } : {}),
    ...(roleReminder ? { roleReminder } : {}),
  }
}

const SWARM_CONTROL_SUBCOMMANDS = new Set(['status', 'on', 'off'])

function hasExplicitSteerPayload(args: string, msg: InboundLarkMessage): boolean {
  return Boolean(args.trim() || msg.imageKeys.length > 0 || msg.parentId)
}

function hasExplicitQuoteReference(msg: InboundLarkMessage, inActiveThread: boolean): boolean {
  if (!msg.parentId) return false
  if ((msg.threadId || inActiveThread) && msg.rootId && msg.parentId === msg.rootId) {
    return false
  }
  return true
}

function isExplicitSwarmTask(
  cmd: ReturnType<typeof parseSlashCommand>,
  msg: InboundLarkMessage,
  inActiveThread: boolean,
): boolean {
  if (cmd?.name !== 'swarm') return false
  const trimmedArgs = cmd.args.trim()
  if (trimmedArgs.length > 0) {
    return !SWARM_CONTROL_SUBCOMMANDS.has(trimmedArgs.toLowerCase())
  }
  return msg.imageKeys.length > 0 || hasExplicitQuoteReference(msg, inActiveThread)
}

function resolveAutoSteerMode(
  autoSteerEnabled: boolean,
  msg: InboundLarkMessage,
  sessionMode: 'thread' | 'per_message' | 'chat',
): 'auto' | undefined {
  if (!autoSteerEnabled) return undefined
  if (msg.senderType !== 'user') return undefined
  if (sessionMode === 'per_message') return undefined
  if (msg.chatType === 'group' && sessionMode === 'chat') return undefined
  return 'auto'
}

function buildAgentDecision(
  defaults: ResolvedRoutingDefaults,
  overrides: AgentDecisionOverrides,
): Extract<RoutingDecision, { action: 'agent' }> {
  const {
    useCard,
    cotEnabled,
    cotToolResultEnabled,
    sendIntermediateMessages,
    receivedReactionEmoji,
    omitReceivedReactionEmoji,
    includeChatName = true,
    ...rest
  } = overrides
  const effectiveReaction = omitReceivedReactionEmoji
    ? undefined
    : receivedReactionEmoji !== undefined
      ? receivedReactionEmoji
      : defaults.receivedReactionEmoji

  return {
    action: 'agent',
    workingDir: defaults.workingDir,
    workspaceName: defaults.workspaceName,
    ...(includeChatName && defaults.chatName ? { chatName: defaults.chatName } : {}),
    agentPreset: defaults.agentPreset,
    ...(defaults.runtimeProfileId ? { runtimeProfileId: defaults.runtimeProfileId } : {}),
    ...(defaults.model ? { model: defaults.model } : {}),
    ...(defaults.reasoningEffort ? { reasoningEffort: defaults.reasoningEffort } : {}),
    useCard: useCard ?? defaults.useCard,
    cotEnabled: cotEnabled ?? defaults.cotEnabled,
    cotToolResultEnabled: cotToolResultEnabled ?? defaults.cotToolResultEnabled,
    sendIntermediateMessages: sendIntermediateMessages ?? defaults.sendIntermediateMessages,
    ...(effectiveReaction ? { receivedReactionEmoji: effectiveReaction } : {}),
    ...(defaults.idleCloseMs ? { idleCloseMs: defaults.idleCloseMs } : {}),
    ...(defaults.roleReminder ? { roleReminder: defaults.roleReminder } : {}),
    ...rest,
    promptText: composeTurnPrompt(rest.turnReminders, rest.userText),
  }
}

function resolveInboundUserText(
  msg: InboundLarkMessage,
  clean: string,
  cmd: ReturnType<typeof parseSlashCommand>,
  isExplicitSteer: boolean,
  isExplicitSwarm: boolean,
): string {
  // A normalized slash command loses Markdown indentation. Only Apps requests
  // need the original line start, with no replacement space for the bot mention.
  if (appsRequest(clean)) {
    return stripBotMentions(msg.text, msg.mentions, msg.botOpenId, 'original')
  }
  const rawBody = isExplicitSteer || isExplicitSwarm ? cmd!.args : clean
  return (
    rawBody ||
    (msg.imageKeys.length > 0
      ? '[图片消息]'
      : isExplicitSteer
        ? '[引用补充]'
        : isExplicitSwarm
          ? '[引用任务]'
          : '')
  )
}

function routeP2pMessage(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  defaults: ResolvedRoutingDefaults,
): RoutingDecision {
  const clean = stripBotMentions(msg.text, msg.mentions, msg.botOpenId)
  const cmd = parseSlashCommand(clean)
  if (!isUserAllowedForP2p(bot, msg.senderOpenId, msg.senderType)) {
    const isAdminLockoutExemptCommand =
      msg.senderType === 'user' &&
      isBotAdmin(bot, msg.senderOpenId) &&
      Boolean(cmd && ADMIN_LOCKOUT_EXEMPT_P2P_COMMANDS.has(cmd.name))
    if (!isAdminLockoutExemptCommand) {
      return { action: 'ignore', reason: 'p2p_not_allowed' }
    }
    return {
      action: 'command',
      command: cmd!,
      routeKey: buildRouteKey(bot.larkAppId, msg.chatId, 'p2p'),
      workingDir: defaults.workingDir,
      workspaceName: defaults.workspaceName,
      replyMode: 'chat',
    }
  }
  const p2pScope = bot.p2pSessionMode === 'per_message' ? `msg:${msg.messageId}` : 'p2p'
  const routeKey = buildRouteKey(bot.larkAppId, msg.chatId, p2pScope)
  const isExplicitSteer = cmd?.name === 'steer' && hasExplicitSteerPayload(cmd.args, msg)
  const isExplicitSwarm = isExplicitSwarmTask(cmd, msg, false)
  if (cmd && cmd.name !== 'apps' && !isExplicitSteer && !isExplicitSwarm) {
    return {
      action: 'command',
      command: cmd,
      routeKey: buildRouteKey(bot.larkAppId, msg.chatId, 'p2p'),
      workingDir: defaults.workingDir,
      workspaceName: defaults.workspaceName,
      replyMode: 'chat',
    }
  }
  const p2pReaction = resolveEffectiveReactionEmoji(bot)
  const userText = resolveInboundUserText(msg, clean, cmd, isExplicitSteer, isExplicitSwarm)
  const steerMode = isExplicitSteer
    ? 'explicit'
    : isExplicitSwarm
      ? undefined
      : resolveAutoSteerMode(defaults.autoSteerEnabled, msg, bot.p2pSessionMode)
  return buildAgentDecision(defaults, {
    trigger: 'p2p',
    routeKey: isExplicitSteer && bot.p2pSessionMode !== 'per_message'
      ? buildRouteKey(bot.larkAppId, msg.chatId, 'p2p')
      : routeKey,
    sessionMode: bot.p2pSessionMode,
    replyMode: 'chat',
    useCard: bot.useInteractiveCard,
    cotEnabled: Boolean(bot.cotEnabled),
    cotToolResultEnabled: bot.cotToolResultEnabled !== false,
    sendIntermediateMessages: bot.sendIntermediateMessages,
    ...(p2pReaction ? { receivedReactionEmoji: p2pReaction } : { omitReceivedReactionEmoji: true }),
    includeChatName: false,
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion: bot.p2pSessionMode === 'per_message',
    turnReminders: [],
    userText,
    ...(steerMode ? { steerMode } : {}),
    ...(isExplicitSwarm ? { swarmMode: 'one-shot' as const } : {}),
  })
}

function resolveGroupRoutingContext(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  group: LarkGroupConfig | undefined,
  runtime: RoutingRuntimeContext,
): ResolvedGroupRoutingContext {
  const groupReplyMode = resolveGroupReplyMode(bot, group)
  return {
    ...(group ? { group } : {}),
    groupReplyMode,
    effectiveGroupReplyMode: resolveReplyModeInContext(groupReplyMode, msg),
    groupSessionMode: resolveGroupSessionMode(bot, group),
    mentionTriggerMode: resolveMentionTriggerMode(bot, group),
    threadRouteKey: resolveActiveThreadLookupKey(bot, msg, runtime),
    chatRouteKey: buildRouteKey(bot.larkAppId, msg.chatId, 'chat'),
  }
}

function routeBotDirectMention(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  defaults: ResolvedRoutingDefaults,
  groupCtx: ResolvedGroupRoutingContext,
  runtime: RoutingRuntimeContext,
): RoutingDecision | undefined {
  const threadAnchor = resolvePeerCollabThreadAnchor(msg)
  const hopCount = runtime.getPeerCollabHopCount?.(threadAnchor) ?? 0
  const verdict = evaluateBotDirectMention({
    ...(groupCtx.group ? { group: groupCtx.group } : {}),
    msg,
    hopCount,
  })
  if (verdict.kind === 'block') {
    return { action: 'ignore', reason: verdict.reason }
  }
  if (verdict.kind === 'fallthrough_to_listener') {
    return undefined
  }
  const clean = stripBotMentions(msg.text, msg.mentions, msg.botOpenId)
  const resolvedRoute = resolveSessionRoute(
    bot,
    msg,
    groupCtx.groupSessionMode,
    groupCtx.effectiveGroupReplyMode,
    runtime,
  )
  const userText = clean || (msg.imageKeys.length > 0 ? '[图片消息]' : '')
  return buildAgentDecision(defaults, {
    trigger: 'peer-collab',
    routeKey: resolvedRoute.routeKey,
    ...(resolvedRoute.ephemeralHandoffRouteKey
      ? { ephemeralHandoffRouteKey: resolvedRoute.ephemeralHandoffRouteKey }
      : {}),
    sessionMode: groupCtx.groupSessionMode,
    replyMode: groupCtx.effectiveGroupReplyMode,
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion: groupCtx.groupSessionMode === 'per_message',
    turnReminders: [composePeerCollabTurnReminder(verdict.meta)],
    peerCollab: verdict.meta,
    userText,
  })
}

function routeDirectMentionSlashCommand(
  msg: InboundLarkMessage,
  cmd: ReturnType<typeof parseSlashCommand>,
  defaults: ResolvedRoutingDefaults,
  groupCtx: ResolvedGroupRoutingContext,
): RoutingDecision | undefined {
  const cmdRouteKey =
    groupCtx.groupSessionMode === 'chat' ? groupCtx.chatRouteKey : groupCtx.threadRouteKey
  const collabPeerOpenIds =
    groupCtx.group?.collab?.enabled && groupCtx.group.collab.peers.length > 0
      ? new Set(groupCtx.group.collab.peers.map((p) => p.openId.trim()).filter(Boolean))
      : undefined

  if (!cmd) {
    if (msg.mentions.length <= 1) return undefined
    // Handle multi-mention stop/cancel forms such as `@Alpha @Beta /stop`,
    // `@Alpha @Beta /stop @Gamma`, and `@Lead /stop @Worker` on non-first mentions:
    // stripping only self leaves another leading mention before `/stop`, so inspect
    // the raw command when everything preceding `/stop` or `/cancel` is pure @mentions.
    const slashMatch = /\/(cancel|stop)\b(.*)$/i.exec(msg.text)
    if (!slashMatch) return undefined
    const prefix = msg.text.slice(0, slashMatch.index)
    if (stripBotMentions(prefix, msg.mentions).trim().length > 0) {
      return undefined
    }
    const cmdName = slashMatch[1]!.toLowerCase() as 'cancel' | 'stop'
    const rawTrailingArgs = slashMatch[2]?.trim() ?? ''
    const stopRes = resolveMentionedStopCommand({
      msg,
      commandArgs: rawTrailingArgs,
      ...(msg.botOpenId ? { selfBotOpenId: msg.botOpenId } : {}),
      ...(collabPeerOpenIds ? { collabPeerOpenIds } : {}),
    })
    if (stopRes.role === 'ignore_target_duplicate') {
      return { action: 'ignore', reason: 'peer_targeted_stop_delegated' }
    }
    return {
      action: 'command',
      command:
        stopRes.role === 'delegate'
          ? { name: cmdName, args: stopRes.target }
          : { name: cmdName, args: '' },
      routeKey: cmdRouteKey,
      workingDir: defaults.workingDir,
      workspaceName: defaults.workspaceName,
      replyMode: groupCtx.effectiveGroupReplyMode,
    }
  }

  if (cmd.name === 'steer' && hasExplicitSteerPayload(cmd.args, msg)) {
    return undefined
  }
  if (cmd.name === 'apps' || isExplicitSwarmTask(cmd, msg, false)) {
    return undefined
  }

  let effectiveCmd = cmd
  if (cmd.name === 'stop' || cmd.name === 'cancel') {
    const stopRes = resolveMentionedStopCommand({
      msg,
      commandArgs: cmd.args,
      ...(msg.botOpenId ? { selfBotOpenId: msg.botOpenId } : {}),
      ...(collabPeerOpenIds ? { collabPeerOpenIds } : {}),
    })
    if (stopRes.role === 'ignore_target_duplicate') {
      return { action: 'ignore', reason: 'peer_targeted_stop_delegated' }
    }
    effectiveCmd =
      stopRes.role === 'delegate'
        ? { name: cmd.name, args: stopRes.target }
        : { name: cmd.name, args: '' }
  }
  return {
    action: 'command',
    command: effectiveCmd,
    routeKey: cmdRouteKey,
    workingDir: defaults.workingDir,
    workspaceName: defaults.workspaceName,
    replyMode: groupCtx.effectiveGroupReplyMode,
  }
}

function routeDirectMention(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  defaults: ResolvedRoutingDefaults,
  groupCtx: ResolvedGroupRoutingContext,
  runtime: RoutingRuntimeContext,
): RoutingDecision | undefined {
  const mentionedBot = Boolean(msg.botOpenId && mentionsOpenId(msg, msg.botOpenId))
  if (!mentionedBot) return undefined

  if (msg.senderType === 'bot') {
    return routeBotDirectMention(bot, msg, defaults, groupCtx, runtime)
  }

  const clean = stripBotMentions(msg.text, msg.mentions, msg.botOpenId)
  const cmd = parseSlashCommand(clean)
  const commandDecision = routeDirectMentionSlashCommand(msg, cmd, defaults, groupCtx)
  if (commandDecision) return commandDecision

  const resolvedRoute = resolveSessionRoute(
    bot,
    msg,
    groupCtx.groupSessionMode,
    groupCtx.effectiveGroupReplyMode,
    runtime,
  )
  const isExplicitSteer = cmd?.name === 'steer' && hasExplicitSteerPayload(cmd.args, msg)
  const isExplicitSwarm = isExplicitSwarmTask(cmd, msg, false)
  const userText = resolveInboundUserText(msg, clean, cmd, isExplicitSteer, isExplicitSwarm)
  const explicitSteerRouteKey =
    groupCtx.groupSessionMode === 'chat' ? groupCtx.chatRouteKey : groupCtx.threadRouteKey
  const steerMode = isExplicitSteer
    ? 'explicit'
    : isExplicitSwarm
      ? undefined
      : resolveAutoSteerMode(defaults.autoSteerEnabled, msg, groupCtx.groupSessionMode)
  return buildAgentDecision(defaults, {
    trigger: 'mention',
    routeKey: isExplicitSteer ? explicitSteerRouteKey : resolvedRoute.routeKey,
    ...(!isExplicitSteer && resolvedRoute.ephemeralHandoffRouteKey
      ? { ephemeralHandoffRouteKey: resolvedRoute.ephemeralHandoffRouteKey }
      : {}),
    sessionMode: groupCtx.groupSessionMode,
    replyMode: groupCtx.effectiveGroupReplyMode,
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion: groupCtx.groupSessionMode === 'per_message',
    turnReminders: [],
    userText,
    ...(steerMode ? { steerMode } : {}),
    ...(isExplicitSwarm ? { swarmMode: 'one-shot' as const } : {}),
  })
}

export function requiresThreadParticipation(
  group: LarkGroupConfig | undefined,
  hasOtherGroupBot?: () => boolean,
): boolean {
  return Boolean((group?.collab?.enabled && group.collab.peers.length) || hasOtherGroupBot?.())
}

function evaluateActiveThreadState(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  groupCtx: ResolvedGroupRoutingContext,
  runtime: RoutingRuntimeContext,
): ActiveThreadEvaluation {
  const mainStreamRootAlreadyPromoted = Boolean(
    !msg.threadId &&
      msg.rootId &&
      runtime.isRouteBoundToNativeThread?.(buildRouteKey(bot.larkAppId, msg.chatId, msg.rootId)),
  )
  const requiresParticipation = Boolean(msg.rootId || msg.threadId) &&
    requiresThreadParticipation(groupCtx.group, runtime.hasOtherGroupBot)
  // A delivered reminder can take over the native topic while its original message root stays bound.
  const owner = requiresParticipation && msg.threadId?.startsWith('omt_')
    ? runtime.getThreadRouteOwner?.(buildRouteKey(bot.larkAppId, msg.chatId, msg.threadId))
    : undefined
  const threadRouteKey = owner ?? groupCtx.threadRouteKey
  const hasWorkerSession =
    !mainStreamRootAlreadyPromoted && runtime.hasActiveSessionForRoute(threadRouteKey)
  const hasEphemeralThread =
    !mainStreamRootAlreadyPromoted &&
    !hasWorkerSession &&
    Boolean(runtime.hasEphemeralRouterThread?.(threadRouteKey))
  const existingThreadTrigger = runtime.getRouteTrigger?.(threadRouteKey)
  const hasThreadReplied = runtime.hasRouteReplied?.(threadRouteKey) ?? true
  const allowSubstituteFollowup =
    bot.substituteMode.activeThreadFollowup &&
    isSubstituteChatAllowed(bot.substituteMode, msg.chatId) &&
    isSubstituteSenderAllowed(bot.substituteMode, msg.senderOpenId, msg.senderType) &&
    matchesSubstituteTextFilters(bot.substituteMode, msg, { checkInclude: false }).ok
  const participation = requiresParticipation && !mainStreamRootAlreadyPromoted
    ? runtime.getThreadParticipation?.(threadRouteKey)
    : undefined
  const mentionRouteKey = typeof participation === 'object' ? participation.mentionRouteKey : undefined
  const listenerReady = existingThreadTrigger !== 'listener' || hasThreadReplied || !!mentionRouteKey
  const triggerAllowsFollowup = existingThreadTrigger === 'substitute'
    ? allowSubstituteFollowup
    : listenerReady && groupCtx.mentionTriggerMode === 'mention_and_active_thread'
  const allowThreadFollowup = triggerAllowsFollowup && (!requiresParticipation || !!participation)
  const isActiveThreadContext = Boolean(
    (msg.rootId || msg.threadId) &&
      !mainStreamRootAlreadyPromoted &&
      (hasWorkerSession || hasEphemeralThread || mentionRouteKey),
  )
  const allowSenderInActiveThread =
    msg.senderType !== 'bot' ||
    (existingThreadTrigger === 'listener' &&
      Boolean(groupCtx.group?.listener?.enabled) &&
      isListenerSenderEnabled(groupCtx.group!.listener, msg.senderOpenId, 'bot'))
  const isBarePeerMentionOnly =
    msg.mentions.length > 0 &&
    msg.imageKeys.length === 0 &&
    stripBotMentions(msg.text, msg.mentions).length === 0
  const isPeerTargetedSlashCommand = isPeerTargetedSlashCommandMessage(msg)
  const matchesSubstituteTarget = matchesSubstituteRule(bot.substituteMode, msg).ok

  return {
    threadRouteKey: mentionRouteKey ?? threadRouteKey,
    hasWorkerSession,
    hasEphemeralThread,
    ...(existingThreadTrigger ? { existingThreadTrigger } : {}),
    allowThreadFollowup,
    isActiveThreadContext,
    allowSenderInActiveThread,
    isBarePeerMentionOnly,
    isPeerTargetedSlashCommand,
    matchesSubstituteTarget,
  }
}

function routeActiveThreadFollowup(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  defaults: ResolvedRoutingDefaults,
  groupCtx: ResolvedGroupRoutingContext,
  state: ActiveThreadEvaluation,
): RoutingDecision | undefined {
  if (state.isActiveThreadContext && msg.msgType === 'sticker') {
    // Standalone Feishu stickers carry no text or @mention; ignore zero-cost in unmentioned threads.
    return { action: 'ignore', reason: 'no_matching_rule' }
  }
  if (state.isActiveThreadContext && !state.allowSenderInActiveThread) {
    // Never fall through to passive listeners when a peer bot posts in an active thread
    // (otherwise a bot-enabled `scope: 'all'` listener would re-trigger a multi-bot loop).
    return { action: 'ignore', reason: 'no_matching_rule' }
  }
  if (
    state.isActiveThreadContext &&
    (state.isBarePeerMentionOnly || state.isPeerTargetedSlashCommand) &&
    !state.matchesSubstituteTarget
  ) {
    return { action: 'ignore', reason: 'no_matching_rule' }
  }
  if (
    !state.allowThreadFollowup ||
    !state.allowSenderInActiveThread ||
    state.isBarePeerMentionOnly ||
    state.isPeerTargetedSlashCommand ||
    !state.isActiveThreadContext
  ) {
    return undefined
  }

  const clean = replaceMentionKeysWithNames(msg.text, msg.mentions)
  const cmd = parseSlashCommand(clean)
  const { threadRouteKey } = state
  const activeThreadReplyMode: GroupReplyMode = msg.threadId
    ? 'new-topic'
    : state.existingThreadTrigger === 'listener' && groupCtx.group?.listener
      ? groupCtx.group.listener.replyMode
      : groupCtx.groupReplyMode
  const isExplicitSteer = cmd?.name === 'steer' && hasExplicitSteerPayload(cmd.args, msg)
  const isExplicitSwarm = isExplicitSwarmTask(cmd, msg, true)
  if (cmd && cmd.name !== 'apps' && !isExplicitSteer && !isExplicitSwarm) {
    return {
      action: 'command',
      command: cmd,
      routeKey: threadRouteKey,
      workingDir: defaults.workingDir,
      workspaceName: defaults.workspaceName,
      replyMode: activeThreadReplyMode,
    }
  }
  const userText = resolveInboundUserText(msg, clean, cmd, isExplicitSteer, isExplicitSwarm)
  const allowSilentEmptyReply = isExplicitSteer || isExplicitSwarm
    ? false
    : state.existingThreadTrigger === 'listener'
      ? (groupCtx.group?.listener?.allowSilentEmptyReply ?? true)
      : false
  const mentionFlags = classifyListenerMentions(msg)
  const mentionsOtherPeers = mentionFlags.hasPeerMention || mentionFlags.hasAllMention
  const forksEphemeralToNewTopic =
    !isExplicitSteer &&
    !msg.threadId &&
    Boolean(msg.rootId) &&
    activeThreadReplyMode === 'new-topic' &&
    !state.hasWorkerSession &&
    state.hasEphemeralThread
  const activeRouteKey = forksEphemeralToNewTopic
    ? buildRouteKey(bot.larkAppId, msg.chatId, msg.messageId)
    : threadRouteKey
  const steerMode = isExplicitSteer
    ? 'explicit'
    : isExplicitSwarm
      ? undefined
      : resolveAutoSteerMode(defaults.autoSteerEnabled, msg, 'thread')
  return buildAgentDecision(defaults, {
    trigger: 'active-thread',
    routeKey: activeRouteKey,
    ...(forksEphemeralToNewTopic ? { ephemeralHandoffRouteKey: threadRouteKey } : {}),
    sessionMode: 'thread',
    replyMode: activeThreadReplyMode,
    cotEnabled: !mentionsOtherPeers && defaults.cotEnabled,
    allowSilentEmptyReply,
    autoCloseAfterCompletion: false,
    turnReminders: [],
    userText,
    ...(steerMode ? { steerMode } : {}),
    ...(isExplicitSwarm ? { swarmMode: 'one-shot' as const } : {}),
  })
}

function routeSubstituteMode(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  defaults: ResolvedRoutingDefaults,
  groupCtx: ResolvedGroupRoutingContext,
  runtime: RoutingRuntimeContext,
): RoutingDecision | undefined {
  const sub = bot.substituteMode
  const check = matchesSubstituteRule(sub, msg)
  if (!check.ok || !check.matchedTarget) {
    return undefined
  }
  const matchedTarget = check.matchedTarget
  const effectiveSubSessionMode: GroupSessionMode =
    sub.activeThreadFollowup && groupCtx.groupSessionMode === 'per_message'
      ? 'thread'
      : groupCtx.groupSessionMode
  const resolvedSubRoute = resolveSessionRoute(
    bot,
    msg,
    effectiveSubSessionMode,
    groupCtx.effectiveGroupReplyMode,
    runtime,
  )
  const userText = replaceMentionKeysWithNames(msg.text, msg.mentions) || `[${msg.msgType}]`
  const turnReminders = [buildSubstituteReminder(matchedTarget.name, sub.disclosure, msg)]
  const steerMode = resolveAutoSteerMode(defaults.autoSteerEnabled, msg, effectiveSubSessionMode)
  return buildAgentDecision(defaults, {
    trigger: 'substitute',
    routeKey: resolvedSubRoute.routeKey,
    ...(resolvedSubRoute.ephemeralHandoffRouteKey
      ? { ephemeralHandoffRouteKey: resolvedSubRoute.ephemeralHandoffRouteKey }
      : {}),
    sessionMode: effectiveSubSessionMode,
    replyMode: groupCtx.effectiveGroupReplyMode,
    allowSilentEmptyReply: false,
    autoCloseAfterCompletion:
      !sub.activeThreadFollowup || effectiveSubSessionMode === 'per_message',
    turnReminders,
    userText,
    ...(steerMode ? { steerMode } : {}),
  })
}

function routePassiveListener(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  defaults: ResolvedRoutingDefaults,
  groupCtx: ResolvedGroupRoutingContext,
  runtime: RoutingRuntimeContext,
): { readonly decision?: RoutingDecision; readonly ignoreReason?: string } {
  const listener = groupCtx.group?.listener
  if (!listener?.enabled) return {}
  if (msg.senderType === 'bot' && isCollabPeerSender(groupCtx.group?.collab, msg.senderOpenId)) {
    return { ignoreReason: 'listener_collab_peer_excluded' }
  }
  const check = matchesListenerRule(listener, msg)
  if (!check.ok) {
    return { ignoreReason: check.reason ?? 'listener_filtered' }
  }
  const effectiveListenerReplyMode = resolveReplyModeInContext(listener.replyMode, msg)
  const resolvedListenerRoute = resolveSessionRoute(
    bot,
    msg,
    listener.sessionMode,
    effectiveListenerReplyMode,
    runtime,
  )
  const userText = replaceMentionKeysWithNames(msg.text, msg.mentions) || `[${msg.msgType}]`
  const turnReminders = [buildListenerReminder(listener, msg)]
  const steerMode = resolveAutoSteerMode(defaults.autoSteerEnabled, msg, listener.sessionMode)
  return {
    decision: buildAgentDecision(defaults, {
      trigger: 'listener',
      routeKey: resolvedListenerRoute.routeKey,
      ...(resolvedListenerRoute.ephemeralHandoffRouteKey
        ? { ephemeralHandoffRouteKey: resolvedListenerRoute.ephemeralHandoffRouteKey }
        : {}),
      sessionMode: listener.sessionMode,
      replyMode: effectiveListenerReplyMode,
      cotEnabled: defaults.cotEnabled,
      allowSilentEmptyReply: listener.allowSilentEmptyReply,
      autoCloseAfterCompletion:
        listener.autoCloseAfterCompletion || listener.sessionMode === 'per_message',
      turnReminders,
      userText,
      ...(listener.name ? { listenerName: listener.name } : {}),
      ...(!msg.threadId && listener.debounceSeconds > 0
        ? { listenerDebounceMs: listener.debounceSeconds * 1000 }
        : {}),
      ...(steerMode ? { steerMode } : {}),
    }),
  }
}

function routeInbound(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  runtime: RoutingRuntimeContext,
): RoutingDecision {
  if (!bot.enabled) {
    return { action: 'ignore', reason: 'bot_disabled' }
  }
  if (msg.botOpenId && msg.senderOpenId === msg.botOpenId) {
    return { action: 'ignore', reason: 'self_message' }
  }

  const group = msg.chatType === 'group' ? runtime.groupConfig : undefined
  const defaults = resolveRoutingDefaults(bot, msg, group, runtime)

  // 1. Direct P2P chat
  if (msg.chatType === 'p2p') {
    return routeP2pMessage(bot, msg, defaults)
  }

  // Group gate
  if (!isGroupEnabled(bot, group)) {
    return { action: 'ignore', reason: 'group_disabled' }
  }

  const groupCtx = resolveGroupRoutingContext(bot, msg, group, runtime)

  // 1.5 Group chat: bare `/cancel` or `/stop` from a human inside a collab-enabled thread
  // - No args -> emergency all-stop broadcast across the thread (`silentIfIdle: true`)
  // - With target arg (e.g. `/stop Beta`) -> targeted single-agent stop only for the matching bot
  if (group?.collab?.enabled && group.collab.peers.length > 0) {
    const bareCancel = parseBareCollabCancelCommand(msg)
    if (bareCancel?.mode === 'all') {
      return {
        action: 'command',
        command: { name: 'cancel', args: '' },
        routeKey: groupCtx.threadRouteKey,
        workingDir: defaults.workingDir,
        workspaceName: defaults.workspaceName,
        replyMode: groupCtx.effectiveGroupReplyMode,
        silentIfIdle: true,
      }
    }
    if (bareCancel?.mode === 'target') {
      if (isPeerAskIdTarget(bareCancel.target)) {
        return {
          action: 'command',
          command: { name: 'stop', args: bareCancel.target },
          routeKey: groupCtx.threadRouteKey,
          workingDir: defaults.workingDir,
          workspaceName: defaults.workspaceName,
          replyMode: groupCtx.effectiveGroupReplyMode,
          silentIfIdle: true,
        }
      }
      const matchedSelf = matchesSingleAgentStopTarget(bareCancel.target, {
        botId: bot.id,
        botName: bot.name,
        ...(msg.botOpenId ? { botOpenId: msg.botOpenId } : {}),
      })
      if (matchedSelf) {
        return {
          action: 'command',
          command: { name: 'stop', args: '' },
          routeKey: groupCtx.threadRouteKey,
          workingDir: defaults.workingDir,
          workspaceName: defaults.workspaceName,
          replyMode: groupCtx.effectiveGroupReplyMode,
        }
      }
      return { action: 'ignore', reason: 'bare_stop_other_target' }
    }
  }

  // 2. Group chat: direct @bot mention
  const mentionDecision = routeDirectMention(bot, msg, defaults, groupCtx, runtime)
  if (mentionDecision) return mentionDecision

  // 3. Group chat: active thread continuation (without re-mentioning agent)
  const activeThreadState = evaluateActiveThreadState(bot, msg, groupCtx, runtime)
  const activeThreadDecision = routeActiveThreadFollowup(
    bot,
    msg,
    defaults,
    groupCtx,
    activeThreadState,
  )
  if (activeThreadDecision) return activeThreadDecision

  // 4. Group chat: substituteMode (@target human)
  const substituteDecision = routeSubstituteMode(bot, msg, defaults, groupCtx, runtime)
  if (substituteDecision) return substituteDecision

  // Never let a passive listener wake up on a slash command explicitly aimed at another bot
  // (e.g. Feishu's native CoT stop button sending `@OtherBot /stop`).
  if (activeThreadState.isPeerTargetedSlashCommand) {
    return { action: 'ignore', reason: 'no_matching_rule' }
  }

  // 5. Group chat: passive listener rule configured on group
  const listenerResult = routePassiveListener(
    bot,
    msg,
    defaults,
    groupCtx,
    runtime,
  )
  if (listenerResult.decision) return listenerResult.decision

  return { action: 'ignore', reason: listenerResult.ignoreReason ?? 'no_matching_rule' }
}

export function decideLarkRouting(
  bot: LarkBotConfig,
  msg: InboundLarkMessage,
  runtime: RoutingRuntimeContext,
): RoutingDecision {
  const decision = routeInbound(bot, msg, runtime)
  // A compatibility default for an incomplete event must never authorize a private read.
  if (decision.action === 'command' && decision.command.name === 'usage' && (
    msg.unverifiedEventContext || msg.localBusSynthetic || msg.senderType !== 'user' ||
    !msg.senderOpenId?.trim() || msg.senderOpenId !== msg.senderOpenId.trim() ||
    (msg.chatType !== 'group' && msg.chatType !== 'p2p')
  )) {
    return { action: 'ignore', reason: 'usage_unverified_context' }
  }
  // Unaddressed and peer-origin quota commands must not become agent prompts.
  if (decision.action === 'agent' && isUsageCommandMessage(msg)) {
    return { action: 'ignore', reason: 'no_matching_rule' }
  }
  return decision
}
