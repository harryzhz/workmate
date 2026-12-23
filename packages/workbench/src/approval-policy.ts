import type { Context } from '@deepseek-ai/cordis'
import type {
  LarkApprovalDecision,
  LarkApprovalResolutionStatus,
  LarkBotConfig,
  LarkReminderOrigin,
} from '@workmate/channel-lark'
import type { ExecutingTurnContext } from './inbound-pipeline.js'
import type { LarkBridgeStore } from './store.js'

export type ApprovalBridgeOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

/**
 * Shared SSOT predicate for high-risk console-admin and identity-sandbox approval tools.
 * Protected tools must never be decided by Agent CLI sessions and must never accept
 * session-wide `allow_session` grant caching (strict one-shot `allow_once` only).
 */
export function isProtectedAdminApprovalTool(toolName: string): boolean {
  const clean = toolName.trim()
  return clean.startsWith('console-admin:') || clean.startsWith('workmate_identity_')
}

export interface PendingToolApprovalView {
  readonly id: string
  readonly sessionId: string
  readonly botId: string
  readonly botName: string
  readonly chatId: string
  readonly chatName?: string
  readonly chatType: 'p2p' | 'group'
  readonly toolName: string
  readonly allowSessionGrant: boolean
  readonly callId?: string
  readonly reason: string
  readonly requesterOpenId?: string
  readonly requesterName?: string
  readonly cardMessageId?: string
  readonly cardDeliveryError?: string
  readonly sessionUrl?: string
  readonly createdAtMs: number
  readonly expiresAtMs: number
}

export interface ResolvedToolApprovalView extends PendingToolApprovalView {
  readonly status: LarkApprovalResolutionStatus
  readonly resolvedAtMs: number
  readonly decidedBy?: string
}

export interface ApprovalCardActionResult {
  readonly toast: string
  readonly toastType: 'info' | 'success' | 'warning'
}

export interface ResolvedFeishuApprovalOrigin {
  readonly bot: LarkBotConfig
  readonly origin: LarkReminderOrigin
  readonly requesterOpenId?: string
  readonly requesterName?: string
}

export function hasPendingTopicInteraction(
  records: Iterable<{ readonly origin: LarkReminderOrigin }>,
  chatId: string,
  rootMessageId: string,
): boolean {
  for (const { origin } of records) {
    if (origin.chatId === chatId && origin.replyToMessageId === rootMessageId) return true
  }
  return false
}

export interface FeishuApprovalServiceHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly defaultTimeoutMs?: number
  readonly sessionWebUrl: (sessionId: string) => string | undefined
  readonly getExecutingTurnContext: (sessionId: string) => ExecutingTurnContext | undefined
  readonly getActiveScheduleContext?: (sessionId: string) =>
    | {
        readonly botId: string
        readonly chatId: string
        readonly deliveryMode: 'thread' | 'chat'
        readonly replyToMessageId?: string
      }
    | undefined
  readonly sendOriginCard: (
    origin: LarkReminderOrigin,
    card: Record<string, unknown>,
  ) => Promise<{ readonly messageId?: string }>
  readonly patchOriginCard: (
    botId: string,
    messageId: string,
    card: Record<string, unknown>,
  ) => Promise<void>
  readonly resolveMemberName?: (
    botId: string,
    chatId: string,
    openId: string,
  ) => Promise<string | undefined>
  readonly onInteractionPending?: (input: {
    readonly sessionId: string
    readonly botId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly replyToMessageId?: string
    readonly kind: 'approval' | 'ask_user'
  }) => void
  readonly onInteractionSettled?: (input: {
    readonly sessionId: string
    readonly botId: string
    readonly chatId: string
    readonly chatType: 'p2p' | 'group'
    readonly replyToMessageId?: string
    readonly kind: 'approval' | 'ask_user'
  }) => void
  /**
   * Synchronous lifecycle hook fired immediately when a session enters or exits a
   * foreground human-wait state (approval / ask-user card), allowing callers such as
   * `LocalPeerBus` to pause and resume wall-clock deadlines without losing budget.
   */
  readonly onHumanWaitChanged?: (input: {
    readonly sessionId: string
    readonly interactionId: string
    readonly waiting: boolean
    readonly kind: 'approval' | 'ask_user'
  }) => void
}

export function formatApprovalClock(ms: number): string {
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function normalizeApprovalDecision(raw: unknown): LarkApprovalDecision | undefined {
  if (raw === 'allow_once' || raw === 'allow') return 'allow_once'
  if (raw === 'allow_session' || raw === 'allow_always') return 'allow_session'
  if (raw === 'reject' || raw === 'deny') return 'reject'
  return undefined
}

export function extractApprovalReplyAnchor(
  routeKey: string,
  aliasRouteKeys?: readonly string[],
): string | undefined {
  if (aliasRouteKeys) {
    for (let i = aliasRouteKeys.length - 1; i >= 0; i -= 1) {
      const scope = aliasRouteKeys[i]!.split(':').slice(2).join(':')
      if (scope.startsWith('om_')) return scope
    }
  }
  const scope = routeKey.split(':').slice(2).join(':')
  return scope.startsWith('om_') ? scope : undefined
}

export function isOperatorAuthorizedForApproval(input: {
  readonly operatorOpenId: string | undefined
  readonly bot: LarkBotConfig
  readonly chatType: 'p2p' | 'group'
  readonly requesterOpenId?: string
  readonly p2pUserOpenId?: string
}): boolean {
  const op = input.operatorOpenId?.trim() ?? ''
  if (!op) return false
  if (input.bot.adminUsers.includes(op)) return true
  if (input.chatType === 'p2p') {
    const peer = input.p2pUserOpenId?.trim() || input.requesterOpenId?.trim() || ''
    return Boolean(peer && op === peer)
  }
  const req = input.requesterOpenId?.trim() ?? ''
  if (req) {
    return op === req
  }
  // Background / scheduled group turn without an interactive turn sender:
  // require adminUsers when configured, otherwise allowedUsers (or any group member if unrestricted).
  if (input.bot.adminUsers.length > 0) return false
  if (input.bot.allowedUsers.length > 0) return input.bot.allowedUsers.includes(op)
  return true
}

export function resolveFeishuApprovalOrigin(
  host: Pick<
    FeishuApprovalServiceHost,
    'store' | 'getExecutingTurnContext' | 'getActiveScheduleContext'
  >,
  sessionId: string,
): ResolvedFeishuApprovalOrigin | null {
  const sid = sessionId.trim()
  if (!sid) return null

  const execTurn = host.getExecutingTurnContext(sid)
  if (execTurn) {
    const bot = host.store.getBot(execTurn.botId)
    if (!bot) return null
    const chatName =
      execTurn.chatName || host.store.resolveChatName(execTurn.botId, execTurn.chatId)
    const isBotSender = execTurn.senderType === 'bot'
    const effectiveRequesterOpenId = isBotSender
      ? execTurn.originHumanOpenId
      : execTurn.senderOpenId
    const effectiveRequesterName = isBotSender
      ? execTurn.originHumanName
      : execTurn.senderName
    return {
      bot,
      origin: {
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        chatType: execTurn.chatType,
        deliveryMode:
          execTurn.chatType === 'p2p'
            ? 'p2p'
            : execTurn.replyInThread && execTurn.replyToMessageId
              ? 'thread'
              : 'chat',
        chatId: execTurn.chatId,
        ...(chatName ? { chatName } : {}),
        ...(execTurn.chatType === 'p2p' && !isBotSender && execTurn.senderOpenId
          ? { userOpenId: execTurn.senderOpenId }
          : {}),
        ...(execTurn.replyToMessageId ? { replyToMessageId: execTurn.replyToMessageId } : {}),
      },
      ...(effectiveRequesterOpenId ? { requesterOpenId: effectiveRequesterOpenId } : {}),
      ...(effectiveRequesterName ? { requesterName: effectiveRequesterName } : {}),
    }
  }

  const schedCtx = host.getActiveScheduleContext?.(sid)
  if (schedCtx) {
    const bot = host.store.getBot(schedCtx.botId)
    if (!bot) return null
    const chatName = host.store.resolveChatName(bot.id, schedCtx.chatId)
    return {
      bot,
      origin: {
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        chatType: 'group',
        deliveryMode: schedCtx.deliveryMode,
        chatId: schedCtx.chatId,
        ...(chatName ? { chatName } : {}),
        ...(schedCtx.replyToMessageId ? { replyToMessageId: schedCtx.replyToMessageId } : {}),
      },
    }
  }

  const binding = host.store.listBindings().find((b) => b.sessionId === sid)
  if (binding) {
    const bot = host.store.getBot(binding.botId)
    if (!bot) return null
    const isP2p = binding.chatType === 'p2p' || binding.trigger === 'p2p'
    const replyAnchor = extractApprovalReplyAnchor(binding.routeKey, binding.aliasRouteKeys)
    return {
      bot,
      origin: {
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        chatType: isP2p ? 'p2p' : 'group',
        deliveryMode: isP2p ? 'p2p' : replyAnchor ? 'thread' : 'chat',
        chatId: binding.chatId,
        ...(binding.chatName ? { chatName: binding.chatName } : {}),
        ...(isP2p && binding.userOpenId ? { userOpenId: binding.userOpenId } : {}),
        ...(isP2p && binding.userName ? { userName: binding.userName } : {}),
        ...(replyAnchor ? { replyToMessageId: replyAnchor } : {}),
      },
      ...(binding.userOpenId ? { requesterOpenId: binding.userOpenId } : {}),
      ...(binding.userName ? { requesterName: binding.userName } : {}),
    }
  }

  const reminder = host.store.listReminders('all').find((r) => r.lastSessionId === sid)
  if (reminder) {
    const bot = host.store.getBot(reminder.origin.botId)
    if (!bot) return null
    return {
      bot,
      origin: reminder.origin,
      ...(reminder.origin.userOpenId ? { requesterOpenId: reminder.origin.userOpenId } : {}),
      ...(reminder.origin.userName ? { requesterName: reminder.origin.userName } : {}),
    }
  }

  return null
}
