import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  attachCardCallbackGuideIfNeeded,
  buildLarkPostPayload,
  buildReplyCard,
  buildRouteKey,
  expandWorkingDir,
  formatReminderOutputWithMentions,
  hasInteractiveCallbackElements,
  requiresThreadParticipation,
  resolveEffectiveAgentRuntime,
  resolveEffectiveCardBot,
  resolveEffectiveWorkingDir,
  trimInvisibleText,
  type LarkBotConfig,
  type LarkBotStatus,
  type LarkGroupConfig,
  type LarkHistoryMessage,
  type LarkMessageDetail,
  type LarkReminderItem,
  type LarkReminderOrigin,
  type ReplyCardImage,
  type SendLarkReplyResult,
} from '@workmate/channel-lark'
import type { BotConnectionPool } from './bot-connection-pool.js'
import { classifyExecutingTurnActor } from './identity/turn-actor.js'
import { confirmedReplyId } from './inbound/thread-participation.js'
import type { InboundPipeline } from './inbound-pipeline.js'
import type { ProactiveReminderService } from './reminder-service.js'
import type {
  ScheduleCreateInputLike,
  ScheduleNotifier,
  SentScheduleMessageRef,
} from './schedule-notifier.js'
import type { SessionCoordinator } from './session-coordinator.js'
import { resolveCanonicalTaskAnchor } from './storage/collab-task-repo.js'
import type { LarkBridgeStore } from './store.js'
import type {
  LarkScheduleDeliveryMode,
  LarkScheduleNotifyOn,
  LarkScheduleTarget,
  LarkSessionBinding,
} from './types.js'

export type SessionIdentityErrorCode =
  | 'session_identity_mismatch'
  | 'session_proof_required'
  | 'session_proof_invalid'
  | 'unresolved_session_context'
  | 'cross_scope_send_forbidden'
  | 'cross_scope_history_forbidden'
  | 'cross_scope_group_forbidden'
  | 'cross_scope_schedule_forbidden'
  | 'cross_scope_reminder_forbidden'
  | 'session_preview_forbidden'
  | 'collab_task_forbidden'
  | 'run_as_override_forbidden'
  | 'delegate_identity_requires_explicit_member'
  | 'approval_missing_session'
  | 'approval_cross_session_forbidden'
  | 'approval_unbound_session'
  | 'ask_user_missing_session'
  | 'ask_user_cross_session_forbidden'
  | 'ask_user_unbound_session'

export const DELEGATE_IDENTITY_REQUIRES_EXPLICIT_MEMBER_ERROR =
  '开启同机协作透传执行身份时，须显式指定执行身份或具备任务创建人记录（不会自动回退到智能体管理员）'

export class SessionIdentityError extends Error {
  readonly code: SessionIdentityErrorCode
  readonly status: number

  constructor(
    code: SessionIdentityErrorCode,
    message: string,
    status: number,
  ) {
    super(message)
    this.name = 'SessionIdentityError'
    this.code = code
    this.status = status
  }
}

export interface ResolvedCliSessionIdentity {
  readonly canonicalSessionId?: string
  readonly provided: boolean
  readonly unresolved: boolean
  readonly rawSessionId?: string
  readonly externalSessionId?: string
}

export interface AgentCliSendInput {
  readonly sessionId?: string
  readonly externalSessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly userOpenId?: string
  readonly replyToMessageId?: string
  readonly replyInThread?: boolean
  readonly title?: string
  readonly text?: string
  readonly textOnly?: boolean
  readonly card?: Record<string, unknown>
  readonly mentions?: readonly { openId: string; name?: string }[]
  readonly images?: readonly {
    fileName?: string
    dataBase64: string
    alt?: string
    mode?: ReplyCardImage['mode']
  }[]
  readonly files?: readonly { fileName: string; dataBase64: string }[]
}

export interface AgentToolFacadeHost {
  readonly ctx: Context
  readonly store: LarkBridgeStore
  readonly connections: BotConnectionPool
  readonly sessions: SessionCoordinator
  readonly inbound: InboundPipeline
  readonly getSchedules: () => ScheduleNotifier
  readonly getReminders: () => ProactiveReminderService
  readonly sessionWebUrl: (sessionId: string) => string
  readonly resolveExternalSessionId?: (externalId: string) => string | undefined
  readonly resolveCanonicalMemberId?: (input: {
    readonly botId?: string
    readonly openId?: string
    readonly unionId?: string
    readonly displayName?: string
  }) => { readonly unionId?: string; readonly displayName?: string }
  readonly resolveMemberUnionId?: (unionIdOrSlug: string) => string | undefined
}

function extractMessageScope(routeKey: string): string | undefined {
  const parts = routeKey.split(':')
  const scope = parts.slice(2).join(':')
  return scope.startsWith('om_') ? scope : undefined
}

function extractBindingReplyAnchor(
  binding: Pick<LarkSessionBinding, 'routeKey' | 'aliasRouteKeys'>,
): string | undefined {
  if (binding.aliasRouteKeys) {
    for (let i = binding.aliasRouteKeys.length - 1; i >= 0; i -= 1) {
      const candidate = extractMessageScope(binding.aliasRouteKeys[i]!)
      if (candidate) return candidate
    }
  }
  return extractMessageScope(binding.routeKey)
}

/**
 * Serves `workmate` CLI / HTTP agent endpoints and proactive outbound delivery
 * for scheduled jobs and reminders.
 */
export class AgentToolFacade {
  constructor(private readonly host: AgentToolFacadeHost) {}

  /**
   * Normalize CLI-supplied session identifiers, translating `ext:<externalId>`
   * tokens (emitted by multiplexed external runtimes) into canonical DSH
   * `sessionId` values via `externalRuntimes` / durable SQLite index.
   */
  canonicalizeSessionId(rawSessionId?: string): string | undefined {
    const trimmed = rawSessionId?.trim()
    if (!trimmed) return undefined
    if (trimmed.startsWith('ext:')) {
      const externalId = trimmed.slice(4).trim()
      if (!externalId) return undefined
      return this.host.resolveExternalSessionId?.(externalId)
    }
    return trimmed
  }

  /**
   * Resolve and cross-validate CLI session identity (`DSH_SESSION_ID` / `ext:<id>`
   * vs ambient `ANTIGRAVITY_CONVERSATION_ID` header). Fails closed with HTTP 409
   * when both identities resolve to different canonical DSH sessions so cross-process
   * environment hijacks can never route messages or writes into another conversation.
   */
  resolveCliSessionIdentity(
    rawSessionId?: string,
    externalSessionId?: string,
  ): ResolvedCliSessionIdentity {
    const trimmedRaw = rawSessionId?.trim() || undefined
    const trimmedExtHeader = externalSessionId?.trim() || undefined
    const provided = Boolean(trimmedRaw || trimmedExtHeader)
    if (!provided) {
      return { provided: false, unresolved: false }
    }

    const effectiveRaw = trimmedRaw ?? `ext:${trimmedExtHeader!}`
    let primaryCanonical: string | undefined
    let rawExtToken: string | undefined
    if (trimmedRaw) {
      if (trimmedRaw.startsWith('ext:')) {
        rawExtToken = trimmedRaw.slice(4).trim() || undefined
        primaryCanonical = rawExtToken
          ? this.host.resolveExternalSessionId?.(rawExtToken)
          : undefined
      } else {
        primaryCanonical = trimmedRaw
      }
    }

    const extCanonical = trimmedExtHeader
      ? trimmedExtHeader === rawExtToken
        ? primaryCanonical
        : this.host.resolveExternalSessionId?.(trimmedExtHeader)
      : undefined

    if (primaryCanonical && extCanonical && primaryCanonical !== extCanonical) {
      const boundBotId =
        this.host.store.getBindingBySessionId?.(primaryCanonical)?.botId ??
        this.host.store.getBindingBySessionId?.(extCanonical)?.botId ??
        'system'
      this.host.store.recordEvent?.({
        botId: boundBotId,
        sessionId: primaryCanonical,
        kind: 'error',
        summary: `拦截到会话身份冲突（防串路）：sessionId=${primaryCanonical} 与外部会话 ${trimmedExtHeader}（归属 ${extCanonical}）不一致`,
      })
      throw new SessionIdentityError(
        'session_identity_mismatch',
        `会话身份冲突（防串路已拦截）：当前环境 sessionId (${primaryCanonical}) 与外部运行时会话 (${trimmedExtHeader} -> ${extCanonical}) 不一致，已拒绝执行`,
        409,
      )
    }

    const canonicalSessionId = primaryCanonical ?? extCanonical
    return {
      ...(canonicalSessionId ? { canonicalSessionId } : {}),
      provided: true,
      unresolved: !canonicalSessionId,
      rawSessionId: effectiveRaw,
      ...(trimmedExtHeader ? { externalSessionId: trimmedExtHeader } : {}),
    }
  }

  resolveAgentContext(sessionId?: string, externalSessionId?: string): {
    readonly sessionId?: string
    readonly unresolvedSessionId?: string
    readonly bound: boolean
    readonly source?:
      | 'session_binding'
      | 'schedule_session'
      | 'reminder_session'
      | 'dreaming_session'
      | 'default_bot'
    readonly botId?: string
    readonly botName?: string
    readonly larkAppId?: string
    readonly botOpenId?: string
    readonly chatId?: string
    readonly chatName?: string
    readonly workingDir?: string
    readonly routeKey?: string
    readonly replyToMessageId?: string
    readonly replyInThread?: boolean
    readonly threadId?: string
    readonly rootId?: string
    readonly scheduleContext?: ReturnType<ScheduleNotifier['getActiveSessionContext']>
    readonly bots: readonly LarkBotStatus[]
    readonly groups: ReturnType<LarkBridgeStore['listGroupViews']>
  } {
    const bots = this.host.connections.listBotStatuses()
    const groups = this.host.store.listGroupViews()
    const identity = this.resolveCliSessionIdentity(sessionId, externalSessionId)
    const sid = identity.canonicalSessionId

    if (sid) {
      // Ground truth during an active interactive turn: anchor CLI sends/history/reminders
      // to the exact currently executing turn rather than guessing from static binding aliases.
      const executingTurn = this.host.inbound.getExecutingTurnContext?.(sid)
      if (executingTurn) {
        const bot = this.host.store.getBot(executingTurn.botId)
        const botStatus = bots.find((b) => b.botId === executingTurn.botId)
        const chatName =
          executingTurn.chatName ||
          this.host.store.resolveChatName(executingTurn.botId, executingTurn.chatId)
        const workingDir = this.resolveContextWorkingDir(
          executingTurn.botId,
          executingTurn.chatId,
          executingTurn.workingDir,
        )
        return {
          sessionId: sid,
          bound: true,
          source: 'session_binding',
          botId: executingTurn.botId,
          botName: bot?.name ?? executingTurn.botId,
          larkAppId: bot?.larkAppId ?? executingTurn.larkAppId,
          ...(botStatus?.botOpenId ? { botOpenId: botStatus.botOpenId } : {}),
          chatId: executingTurn.chatId,
          ...(chatName ? { chatName } : {}),
          ...(workingDir ? { workingDir } : {}),
          routeKey: executingTurn.routeKey,
          ...(executingTurn.replyToMessageId
            ? { replyToMessageId: executingTurn.replyToMessageId }
            : {}),
          replyInThread: executingTurn.replyInThread,
          ...(executingTurn.threadId ? { threadId: executingTurn.threadId } : {}),
          ...(executingTurn.rootId ? { rootId: executingTurn.rootId } : {}),
          bots,
          groups,
        }
      }

      const schedules = this.host.getSchedules?.()
      if (schedules?.hasActiveTurn?.(sid)) {
        const activeSchedCtx = schedules.getActiveSessionContext?.(sid)
        if (activeSchedCtx && activeSchedCtx.targets.length > 0) {
          return this.buildScheduleAgentContext(sid, activeSchedCtx, bots, groups)
        }
        return {
          sessionId: sid,
          bound: false,
          bots,
          groups,
        }
      }

      const binding = this.host.store.listBindings().find((b) => b.sessionId === sid)
      if (binding) {
        const botStatus = bots.find((b) => b.botId === binding.botId)
        const replyToMessageId = extractBindingReplyAnchor(binding)
        const threadAlias = (binding.aliasRouteKeys ?? [])
          .map((k) => k.split(':').slice(2).join(':'))
          .find((scope) => scope.startsWith('omt_'))
        const workingDir = this.resolveContextWorkingDir(
          binding.botId,
          binding.chatId,
          binding.workingDir,
        )
        return {
          sessionId: sid,
          bound: true,
          source: 'session_binding',
          botId: binding.botId,
          botName: binding.botName ?? binding.botId,
          larkAppId: binding.larkAppId,
          ...(botStatus?.botOpenId ? { botOpenId: botStatus.botOpenId } : {}),
          chatId: binding.chatId,
          ...(binding.chatName ? { chatName: binding.chatName } : {}),
          ...(workingDir ? { workingDir } : {}),
          routeKey: binding.routeKey,
          ...(replyToMessageId ? { replyToMessageId } : {}),
          ...(replyToMessageId ? { replyInThread: true } : {}),
          ...(threadAlias ? { threadId: threadAlias } : {}),
          ...(replyToMessageId ? { rootId: replyToMessageId } : {}),
          bots,
          groups,
        }
      }

      const reminder = this.host.store.listReminders('all').find((r) => r.lastSessionId === sid)
      if (reminder) {
        const bot = this.host.store.getBot(reminder.origin.botId)
        const botStatus = bots.find((b) => b.botId === reminder.origin.botId)
        const chatId = reminder.origin.chatId
        const chatName =
          reminder.origin.chatName ||
          (chatId ? this.host.store.resolveChatName(reminder.origin.botId, chatId) : undefined)
        const workingDir = this.resolveContextWorkingDir(
          reminder.origin.botId,
          chatId,
          reminder.workingDir,
        )
        return {
          sessionId: sid,
          bound: true,
          source: 'reminder_session',
          botId: reminder.origin.botId,
          botName: bot?.name ?? reminder.origin.botName ?? reminder.origin.botId,
          larkAppId: bot?.larkAppId ?? reminder.origin.larkAppId,
          ...(botStatus?.botOpenId ? { botOpenId: botStatus.botOpenId } : {}),
          ...(chatId ? { chatId } : {}),
          ...(chatName ? { chatName } : {}),
          ...(workingDir ? { workingDir } : {}),
          routeKey: `reminder:${reminder.id}`,
          ...(reminder.origin.replyToMessageId
            ? { replyToMessageId: reminder.origin.replyToMessageId }
            : {}),
          bots,
          groups,
        }
      }

      const schedCtx = schedules?.getActiveSessionContext?.(sid)
      if (schedCtx && schedCtx.targets.length > 0) {
        return this.buildScheduleAgentContext(sid, schedCtx, bots, groups)
      }

      const activeDreamingBotId = this.host.getReminders?.().getActiveDreamingBotId?.(sid)
      const managedDreamSession = !activeDreamingBotId
        ? this.host.store.getManagedSession?.(sid)
        : undefined
      const dreamingBotId =
        activeDreamingBotId ??
        (managedDreamSession?.trigger === 'dreaming' ? managedDreamSession.botId : undefined)
      if (dreamingBotId) {
        const bot = this.host.store.getBot(dreamingBotId)
        const botStatus = bots.find((b) => b.botId === dreamingBotId)
        const liveSession = (
          this.host.ctx.sessions as unknown as { get?: (id: SessionId) => Agent['session'] | undefined }
        )?.get?.(brandString<SessionId>(sid))
        const workingDir = this.resolveContextWorkingDir(
          dreamingBotId,
          undefined,
          liveSession?.header.cwd,
        )
        return {
          sessionId: sid,
          bound: true,
          source: 'dreaming_session',
          botId: dreamingBotId,
          botName: bot?.name ?? dreamingBotId,
          ...(bot?.larkAppId ? { larkAppId: bot.larkAppId } : {}),
          ...(botStatus?.botOpenId ? { botOpenId: botStatus.botOpenId } : {}),
          ...(workingDir ? { workingDir } : {}),
          routeKey: `dream:${dreamingBotId}`,
          bots,
          groups,
        }
      }
    }

    // Fail-closed when a caller supplied a session identity (DSH_SESSION_ID or ext:<id>)
    // that did not resolve to any bound session/reminder/schedule: never silently attribute
    // it to `default_bot` (`bots[0]`), which causes cross-bot sends/memory/reminder leaks.
    if (identity.provided) {
      return {
        ...(sid ? { sessionId: sid } : {}),
        ...(identity.rawSessionId ? { unresolvedSessionId: identity.rawSessionId } : {}),
        bound: false,
        bots,
        groups,
      }
    }

    const defaultBot = bots.find((b) => b.enabled && b.connected) ?? bots[0]
    const defaultWorkingDir = defaultBot
      ? this.resolveContextWorkingDir(defaultBot.botId)
      : undefined
    return {
      bound: false,
      ...(defaultBot
        ? {
            source: 'default_bot',
            botId: defaultBot.botId,
            botName: defaultBot.name,
            larkAppId: defaultBot.larkAppId,
            ...(defaultBot.botOpenId ? { botOpenId: defaultBot.botOpenId } : {}),
            ...(defaultWorkingDir ? { workingDir: defaultWorkingDir } : {}),
          }
        : {}),
      bots,
      groups,
    }
  }

  private buildScheduleAgentContext(
    sid: string,
    schedCtx: NonNullable<ReturnType<ScheduleNotifier['getActiveSessionContext']>>,
    bots: readonly LarkBotStatus[],
    groups: ReturnType<LarkBridgeStore['listGroupViews']>,
  ) {
    const primary = schedCtx.targets[0]!
    const bot = this.host.store.getBot(primary.botId)
    const botStatus = bots.find((b) => b.botId === primary.botId)
    const chatName = this.host.store.resolveChatName(primary.botId, primary.chatId)
    const liveSession = (
      this.host.ctx.sessions as unknown as { get?: (id: SessionId) => Agent['session'] | undefined }
    )?.get?.(brandString<SessionId>(sid))
    const workingDir = this.resolveContextWorkingDir(
      primary.botId,
      primary.chatId,
      liveSession?.header.cwd,
    )
    return {
      sessionId: sid,
      bound: true,
      source: 'schedule_session' as const,
      botId: primary.botId,
      ...(bot ? { botName: bot.name, larkAppId: bot.larkAppId } : {}),
      ...(botStatus?.botOpenId ? { botOpenId: botStatus.botOpenId } : {}),
      chatId: primary.chatId,
      ...(chatName ? { chatName } : {}),
      ...(workingDir ? { workingDir } : {}),
      scheduleContext: schedCtx,
      bots,
      groups,
    }
  }

  private resolveContextWorkingDir(
    botId?: string,
    chatId?: string,
    explicitWorkingDir?: string,
  ): string | undefined {
    const direct = explicitWorkingDir?.trim()
    if (direct) return expandWorkingDir(direct) || direct
    if (!botId) return undefined
    const bot = this.host.store.getBot(botId)
    if (!bot) return undefined
    const group = chatId
      ? (typeof this.host.store.getEffectiveGroup === 'function'
          ? this.host.store.getEffectiveGroup(bot.id, chatId)
          : this.host.store.getGroup(bot.id, chatId))
      : undefined
    const effective = resolveEffectiveWorkingDir(bot, group).trim()
    return effective ? expandWorkingDir(effective) || effective : undefined
  }

  private buildPendingReplySilenceBlockedResult(input: {
    readonly source: 'interactive' | 'reminder' | 'schedule'
    readonly turnId?: string
    readonly unsentReplyText: string
  }): {
    readonly silenced: false
    readonly code: 'pending_reply_not_delivered'
    readonly source: 'interactive' | 'reminder' | 'schedule'
    readonly turnId?: string
    readonly pendingReplyChars: number
    readonly pendingReplyPreview: string
    readonly message: string
  } {
    const compact = input.unsentReplyText.replace(/\s+/g, ' ').trim()
    const preview = compact.length > 80 ? `${compact.slice(0, 80)}…` : compact
    const chars = input.unsentReplyText.length
    return {
      silenced: false,
      code: 'pending_reply_not_delivered',
      source: input.source,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      pendingReplyChars: chars,
      pendingReplyPreview: preview,
      message:
        `已阻止误静默：你在本轮前面输出的 ${chars} 字正文尚未发往飞书（未开启过程消息时仅在整轮结束发送最终回复）。` +
        '如果这是后台命令/子任务完成通知唤醒且前面的汇报仍有效，请直接输出完整最终答复（切勿再输出 <no_reply/>）；' +
        '仅当你确认前面正文无需发出、确实要整轮静默丢弃时，才显式追加 --force 重新运行 `workmate silence --force`。',
    }
  }

  /**
   * Structured control-plane silence command (`workmate silence --reason ...`).
   * Decouples control decision from assistant prose so silent listener/reminder turns
   * never leak accidental trailing commentary to Feishu.
   */
  agentSilenceTurn(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly reason?: string
    readonly force?: boolean
  }): {
    readonly silenced: boolean
    readonly code?: 'pending_reply_not_delivered'
    readonly source?: 'interactive' | 'reminder' | 'schedule'
    readonly turnId?: string
    readonly reason?: string
    readonly pendingReplyChars?: number
    readonly pendingReplyPreview?: string
    readonly message: string
  } {
    const identity = this.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const sid = identity.canonicalSessionId
    if (!sid) {
      throw new Error('sessionId is required (--session <id> or run inside an active DSH session)')
    }
    const reason = input.reason?.trim() || undefined
    const force = input.force === true
    const interactive = force
      ? this.host.inbound.markSessionTurnSilent(sid, reason, { force: true })
      : this.host.inbound.markSessionTurnSilent(sid, reason)
    if (interactive.matched) {
      if (!interactive.allowSilent) {
        return {
          silenced: false,
          source: 'interactive',
          ...(interactive.turnId ? { turnId: interactive.turnId } : {}),
          message: '当前轮次不允许静默跳过（非旁听/静默模式）',
        }
      }
      if (interactive.blockedByUnsentReply && interactive.unsentReplyText) {
        return this.buildPendingReplySilenceBlockedResult({
          source: 'interactive',
          ...(interactive.turnId ? { turnId: interactive.turnId } : {}),
          unsentReplyText: interactive.unsentReplyText,
        })
      }
      return {
        silenced: true,
        source: 'interactive',
        ...(interactive.turnId ? { turnId: interactive.turnId } : {}),
        ...(reason ? { reason } : {}),
        message: '已标记本轮静默跳过，不会向飞书发送回复（仅用于整轮终结静默；等待 schedule/后台任务中途切勿调用）',
      }
    }

    const reminders = this.host.getReminders()
    const unsentReminderReply = force ? undefined : reminders.getSessionUnsentSubstantiveReply?.(sid)
    if (unsentReminderReply) {
      return this.buildPendingReplySilenceBlockedResult({
        source: 'reminder',
        unsentReplyText: unsentReminderReply,
      })
    }

    const reminderMarked = reminders.markSessionSilent?.(sid, reason) ?? false
    if (reminderMarked) {
      return {
        silenced: true,
        source: 'reminder',
        ...(reason ? { reason } : {}),
        message: '已标记本次提醒无需打扰，完成后将静默归档',
      }
    }

    const schedules = this.host.getSchedules?.()
    const schedSilence = schedules?.markSessionTurnSilent?.(
      sid,
      reason,
      force ? { force: true } : undefined,
    )
    if (schedSilence?.matched) {
      if (!schedSilence.silenced && schedSilence.blockedByUnsentReply) {
        return this.buildPendingReplySilenceBlockedResult({
          source: 'schedule',
          unsentReplyText: schedSilence.unsentReplyText,
        })
      }
      return {
        silenced: true,
        source: 'schedule',
        ...(reason ? { reason } : {}),
        message: '已标记本次定时任务静默跳过，不会向飞书发送卡片或交棒',
      }
    }

    return {
      silenced: false,
      message: `未找到会话 ${sid} 对应的进行中静默轮次`,
    }
  }

  async agentSend(input: AgentCliSendInput): Promise<{
    readonly messageIds: readonly string[]
    readonly botId: string
    readonly targetId: string
    readonly sessionId?: string
    readonly routeKey?: string
    readonly replyToMessageId?: string
    readonly replyInThread?: boolean
  }> {
    const identity = this.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const ctxInfo = this.resolveAgentContext(input.sessionId, input.externalSessionId)
    const explicitBotId = input.botId?.trim() || undefined
    if (identity.provided && !ctxInfo.bound && !explicitBotId) {
      throw new SessionIdentityError(
        'unresolved_session_context',
        `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体以防止串路；请显式指定 --bot 与 --chat/--user 或检查会话绑定`,
        400,
      )
    }
    const botId = explicitBotId || ctxInfo.botId
    if (!botId) throw new Error('No botId specified and no active bot available')
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`Bot "${botId}" not found`)
    const transport = this.host.connections.transportFor(bot)

    const userOpenId = input.userOpenId?.trim() || undefined
    const chatId = userOpenId ? undefined : input.chatId?.trim() || ctxInfo.chatId
    const explicitReplyTo = input.replyToMessageId?.trim() || undefined
    const usingImplicitReplyTo = Boolean(!explicitReplyTo && !input.chatId && !userOpenId && ctxInfo.replyToMessageId)
    const replyToMessageId =
      explicitReplyTo || (usingImplicitReplyTo ? ctxInfo.replyToMessageId : undefined)
    const replyInThread =
      input.replyInThread ??
      (usingImplicitReplyTo ? (ctxInfo.replyInThread ?? true) : false)

    if (!userOpenId && !chatId && !replyToMessageId) {
      throw new Error('Target chatId (--chat), userOpenId (--user), or bound session is required')
    }

    const canonicalSessionId = identity.canonicalSessionId
    const receiveIdType: 'open_id' | 'chat_id' = userOpenId ? 'open_id' : 'chat_id'
    const receiveId = userOpenId ?? chatId
    const messageIds: string[] = []
    const markOutboundDelivered = (sent: SendLarkReplyResult | undefined) => {
      const sameTarget = usingImplicitReplyTo || (explicitReplyTo && explicitReplyTo === ctxInfo.replyToMessageId)
      if (sameTarget && canonicalSessionId && chatId && chatId === ctxInfo.chatId &&
          ctxInfo.botId === bot.id && ctxInfo.routeKey && ctxInfo.source === 'session_binding' &&
          confirmedReplyId({ larkAppId: bot.larkAppId, chatId, threadId: ctxInfo.threadId }, sent)) {
        this.host.store.markBindingReplied(ctxInfo.routeKey, Date.now(), {
          sessionId: canonicalSessionId, botId: bot.id, chatId, confirmed: true,
          threadId: sent?.threadId ?? ctxInfo.threadId,
        })
      }
      if (sent?.messageId) messageIds.push(sent.messageId)
      if (canonicalSessionId) {
        this.host.getReminders?.().markSessionOutboundSent?.(canonicalSessionId)
      }
    }

    const uploadedImages: ReplyCardImage[] = []
    for (const img of input.images ?? []) {
      const buf = Buffer.from(img.dataBase64, 'base64')
      const imgKey = await transport.uploadImageBuffer(buf)
      uploadedImages.push({
        imgKey,
        ...(img.alt || img.fileName ? { alt: img.alt || img.fileName } : {}),
        ...(img.mode ? { mode: img.mode } : {}),
      })
    }

    let markdown = trimInvisibleText(input.text ?? '')
    if (input.mentions && input.mentions.length > 0) {
      const mentionPrefix = input.mentions
        .filter((m) => m.openId.trim())
        .map((m) => `<at id="${m.openId.trim()}">${m.name?.trim() || ''}</at>`)
        .join(' ')
      if (mentionPrefix) {
        markdown = markdown ? `${mentionPrefix} ${markdown}` : mentionPrefix
      }
    }

    if (input.card) {
      const preparedCard = await this.prepareInteractiveCardForBot(bot, input.card)
      const sent = await transport.sendProactiveMessage({
        receiveIdType,
        ...(receiveId ? { receiveId } : {}),
        ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
        msgType: 'interactive',
        content: JSON.stringify(preparedCard),
      })
      markOutboundDelivered(sent)
    } else if (markdown || input.title || uploadedImages.length > 0) {
      if (!markdown && !input.title && uploadedImages.length === 1 && input.textOnly) {
        const sent = await transport.sendProactiveMessage({
          receiveIdType,
          ...(receiveId ? { receiveId } : {}),
          ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
          msgType: 'image',
          content: JSON.stringify({ image_key: uploadedImages[0]!.imgKey }),
        })
        markOutboundDelivered(sent)
      } else if (input.textOnly && uploadedImages.length === 0 && !input.title) {
        const sent = await transport.sendProactiveMessage({
          receiveIdType,
          ...(receiveId ? { receiveId } : {}),
          ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
          msgType: 'post',
          content: JSON.stringify(buildLarkPostPayload(markdown)),
        })
        markOutboundDelivered(sent)
      } else {
        const group = chatId
          ? (typeof this.host.store.getEffectiveGroup === 'function'
              ? this.host.store.getEffectiveGroup(bot.id, chatId)
              : this.host.store.getGroup(bot.id, chatId))
          : undefined
        const card = buildReplyCard({
          ...(input.title ? { title: input.title } : {}),
          markdown: markdown || ' ',
          bot: resolveEffectiveCardBot(bot, group),
          ...(canonicalSessionId ? { sessionUrl: this.host.sessionWebUrl(canonicalSessionId) } : {}),
          ...(uploadedImages.length > 0 ? { images: uploadedImages } : {}),
        })
        const sent = await transport.sendProactiveMessage({
          receiveIdType,
          ...(receiveId ? { receiveId } : {}),
          ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
          msgType: 'interactive',
          content: JSON.stringify(card),
        })
        markOutboundDelivered(sent)
      }
    }

    for (const f of input.files ?? []) {
      const buf = Buffer.from(f.dataBase64, 'base64')
      const uploaded = await transport.uploadFileBuffer(buf, f.fileName)
      const sent = await transport.sendProactiveMessage({
        receiveIdType,
        ...(receiveId ? { receiveId } : {}),
        ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
        msgType: 'file',
        content: JSON.stringify({ file_key: uploaded.fileKey }),
      })
      markOutboundDelivered(sent)
    }

    if (messageIds.length > 0) {
      const modeLabel = input.card ? 'card' : input.textOnly ? 'text' : 'reply-card'
      const targetDesc = userOpenId
        ? `user=${userOpenId}`
        : replyToMessageId
          ? `replyTo=${replyToMessageId}${replyInThread ? '(thread)' : ''}`
          : `chat=${chatId ?? ''}`
      this.host.store.recordEvent?.({
        botId: bot.id,
        ...(chatId ? { chatId } : {}),
        ...(ctxInfo.routeKey ? { routeKey: ctxInfo.routeKey } : {}),
        ...(canonicalSessionId ? { sessionId: canonicalSessionId } : {}),
        kind: 'reply',
        summary: `CLI 主动发送（${modeLabel}，${messageIds.length} 条，${targetDesc}，${markdown.length} 字）`,
      })
    }

    return {
      messageIds,
      botId: bot.id,
      targetId: receiveId ?? replyToMessageId ?? '',
      ...(canonicalSessionId ? { sessionId: canonicalSessionId } : {}),
      ...(ctxInfo.routeKey ? { routeKey: ctxInfo.routeKey } : {}),
      ...(replyToMessageId ? { replyToMessageId, replyInThread } : {}),
    }
  }

  async agentHistory(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly botId?: string
    readonly chatId?: string
    readonly threadId?: string
    readonly limit?: number
  }): Promise<{
    readonly botId: string
    readonly chatId: string
    readonly threadId?: string
    readonly messages: readonly LarkHistoryMessage[]
  }> {
    const identity = this.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const ctxInfo = this.resolveAgentContext(input.sessionId, input.externalSessionId)
    const explicitBotId = input.botId?.trim() || undefined
    if (identity.provided && !ctxInfo.bound && !explicitBotId) {
      throw new SessionIdentityError(
        'unresolved_session_context',
        `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体读取历史；请显式指定 --bot 与 --chat`,
        400,
      )
    }
    const botId = explicitBotId || ctxInfo.botId
    if (!botId) throw new Error('No botId specified and no active bot available')
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`Bot "${botId}" not found`)
    const chatId = input.chatId?.trim() || ctxInfo.chatId
    if (!chatId) {
      throw new Error('chatId is required (--chat oc_xxx or run inside a bound Lark session)')
    }
    const threadId =
      input.threadId === 'none'
        ? undefined
        : input.threadId?.trim() ||
          (!input.chatId ? (ctxInfo.threadId ?? ctxInfo.replyToMessageId) : undefined)
    const messages = await this.host.connections.transportFor(bot).listMessages({
      chatId,
      ...(threadId ? { threadId } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    })
    return {
      botId,
      chatId,
      ...(threadId ? { threadId } : {}),
      messages,
    }
  }

  async agentGetMessage(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly botId?: string
    readonly messageId: string
    readonly downloadResources?: boolean
    readonly includeRaw?: boolean
  }): Promise<LarkMessageDetail | undefined> {
    const identity = this.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const ctxInfo = this.resolveAgentContext(input.sessionId, input.externalSessionId)
    const explicitBotId = input.botId?.trim() || undefined
    if (identity.provided && !ctxInfo.bound && !explicitBotId) {
      throw new SessionIdentityError(
        'unresolved_session_context',
        `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体读取消息；请显式指定 --bot`,
        400,
      )
    }
    const botId = explicitBotId || ctxInfo.botId
    if (!botId) throw new Error('No botId specified and no active bot available')
    const bot = this.host.store.getBot(botId)
    if (!bot) throw new Error(`Bot "${botId}" not found`)
    return this.host.connections.transportFor(bot).getMessageDetail(input.messageId, {
      downloadResources: input.downloadResources,
      includeRaw: input.includeRaw,
    })
  }

  async agentCreateSchedule(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
    readonly title: string
    readonly prompt: string
    readonly timing: ScheduleCreateInputLike['timing']
    readonly cwd?: string
    readonly agentPreset?: string
    readonly botId?: string
    readonly chatId?: string
    readonly deliveryMode?: LarkScheduleDeliveryMode
    readonly notifyOn?: LarkScheduleNotifyOn
    readonly skipNonWorkdays?: boolean
    readonly runAsUnionId?: string
    readonly allowExplicitRunAs?: boolean
    readonly delegateCreatorIdentity?: boolean
    readonly bypassCliScope?: boolean
  }) {
    const identity = this.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    const ctxInfo = this.resolveAgentContext(input.sessionId, input.externalSessionId)
    const explicitBotId = input.botId?.trim() || undefined
    const explicitChatId = input.chatId?.trim() || undefined
    if (identity.provided && !ctxInfo.bound && !explicitBotId) {
      throw new SessionIdentityError(
        'unresolved_session_context',
        `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝回退到默认智能体创建定时任务；请显式指定 --bot 与 --chat`,
        400,
      )
    }
    if (!input.bypassCliScope && identity.provided && ctxInfo.bound && ctxInfo.botId) {
      if (explicitBotId && explicitBotId !== ctxInfo.botId) {
        throw new SessionIdentityError(
          'cross_scope_schedule_forbidden',
          `当前会话归属智能体 "${ctxInfo.botId}"，禁止跨智能体创建归属 "${explicitBotId}" 的定时任务`,
          403,
        )
      }
      if (explicitChatId && ctxInfo.chatId && explicitChatId !== ctxInfo.chatId) {
        throw new SessionIdentityError(
          'cross_scope_schedule_forbidden',
          `当前会话归属群聊 "${ctxInfo.chatId}"，禁止跨群创建投递到 "${explicitChatId}" 的定时任务`,
          403,
        )
      }
    }
    if (explicitBotId && !this.host.store.getBot(explicitBotId)) {
      throw new Error(`未找到智能体 "${explicitBotId}"`)
    }
    const botId = explicitBotId || ctxInfo.botId
    const chatId = explicitChatId || ctxInfo.chatId
    const bot = botId ? this.host.store.getBot(botId) : undefined
    const group =
      bot && chatId
        ? (typeof this.host.store.getEffectiveGroup === 'function'
            ? this.host.store.getEffectiveGroup(bot.id, chatId)
            : this.host.store.getGroup(bot.id, chatId))
        : undefined
    const canonicalSessionId = identity.canonicalSessionId
    const sessionBinding =
      !explicitBotId && !input.chatId?.trim() && canonicalSessionId
        ? this.host.store.listBindings().find((b) => b.sessionId === canonicalSessionId)
        : undefined
    const rawCwd =
      input.cwd?.trim() ||
      (bot ? resolveEffectiveWorkingDir(bot, group) : sessionBinding?.workingDir)
    const resolvedPreset =
      input.agentPreset?.trim() ||
      (bot ? resolveEffectiveAgentRuntime(bot, group).agentPreset : sessionBinding?.agentPreset)
    const executingTurn = canonicalSessionId
      ? this.host.inbound.getExecutingTurnContext?.(canonicalSessionId)
      : undefined
    const creator = this.extractScheduleCreatorFromTurn(executingTurn, botId)
    const explicitRunAs = input.runAsUnionId?.trim() || undefined
    if (explicitRunAs && !input.allowExplicitRunAs) {
      const normalizedSelf = creator.createdByUnionId
      const resolvedExplicit = this.host.resolveMemberUnionId?.(explicitRunAs) ?? explicitRunAs
      if (!normalizedSelf || resolvedExplicit !== normalizedSelf) {
        throw new SessionIdentityError(
          'run_as_override_forbidden',
          '普通会话中禁止冒用他人身份设置定时任务执行身份（--run-as）；请使用默认创建人身份或由管理员配置',
          403,
        )
      }
    }
    const normalizedRunAs = explicitRunAs
      ? this.host.resolveMemberUnionId?.(explicitRunAs) ?? explicitRunAs
      : undefined
    if (input.delegateCreatorIdentity === true && !normalizedRunAs && !creator.createdByUnionId) {
      throw new SessionIdentityError(
        'delegate_identity_requires_explicit_member',
        DELEGATE_IDENTITY_REQUIRES_EXPLICIT_MEMBER_ERROR,
        400,
      )
    }
    const targetHints =
      botId && chatId
        ? {
            ...(sessionBinding?.chatId === chatId &&
            (sessionBinding.chatType === 'p2p' || sessionBinding.trigger === 'p2p')
              ? {
                  chatType: 'p2p' as const,
                  ...(sessionBinding.userOpenId ? { userOpenId: sessionBinding.userOpenId } : {}),
                  ...(sessionBinding.userName ? { userName: sessionBinding.userName } : {}),
                }
              : executingTurn?.chatId === chatId && executingTurn.chatType === 'p2p'
                ? {
                    chatType: 'p2p' as const,
                    ...(executingTurn.senderOpenId ? { userOpenId: executingTurn.senderOpenId } : {}),
                    ...(executingTurn.senderName ? { userName: executingTurn.senderName } : {}),
                  }
                : {}),
          }
        : undefined
    const resolvedTarget =
      botId && chatId
        ? typeof this.host.store.resolveChatTarget === 'function'
          ? this.host.store.resolveChatTarget(botId, chatId, targetHints)
          : { botId, chatId, ...targetHints }
        : undefined
    const targets: LarkScheduleTarget[] = resolvedTarget ? [resolvedTarget] : []
    return this.host.getSchedules().createAndBind({
      title: input.title,
      prompt: input.prompt,
      timing: input.timing,
      ...(botId ? { botId } : {}),
      ...(rawCwd ? { cwd: rawCwd } : {}),
      ...(resolvedPreset ? { agentPreset: resolvedPreset } : {}),
      ...(targets.length > 0 ? { targets } : {}),
      ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
      ...(input.notifyOn ? { notifyOn: input.notifyOn } : {}),
      ...(input.skipNonWorkdays !== undefined ? { skipNonWorkdays: input.skipNonWorkdays } : {}),
      ...(creator.createdByUnionId ? { createdByUnionId: creator.createdByUnionId } : {}),
      ...(creator.createdByName ? { createdByName: creator.createdByName } : {}),
      ...(normalizedRunAs ? { runAsUnionId: normalizedRunAs } : {}),
      ...(input.delegateCreatorIdentity === true ? { delegateCreatorIdentity: true } : {}),
    })
  }

  private extractScheduleCreatorFromTurn(
    executingTurn:
      | ReturnType<NonNullable<AgentToolFacadeHost['inbound']['getExecutingTurnContext']>>
      | undefined,
    fallbackBotId?: string,
  ): { readonly createdByUnionId?: string; readonly createdByName?: string } {
    if (!executingTurn) return {}
    const classified = classifyExecutingTurnActor(executingTurn)
    if (classified.kind !== 'human') return {}
    const sourceUnionId = classified.unionId
    const sourceOpenId = classified.openId
    const sourceName = classified.displayName

    if (!sourceUnionId && !sourceOpenId) return {}

    const canonical = this.host.resolveCanonicalMemberId?.({
      botId: executingTurn.botId || fallbackBotId,
      ...(sourceUnionId ? { unionId: sourceUnionId } : {}),
      ...(sourceOpenId ? { openId: sourceOpenId } : {}),
      ...(sourceName ? { displayName: sourceName } : {}),
    })
    return {
      ...(canonical?.unionId || sourceUnionId
        ? { createdByUnionId: canonical?.unionId ?? sourceUnionId }
        : {}),
      ...(canonical?.displayName || sourceName
        ? { createdByName: canonical?.displayName ?? sourceName }
        : {}),
    }
  }

  async assertCliScheduleScope(
    scheduleId: string,
    options: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly nextTargets?: readonly LarkScheduleTarget[]
    } = {},
  ): Promise<void> {
    const identity = this.resolveCliSessionIdentity(options.sessionId, options.externalSessionId)
    if (!identity.provided) return
    const ctxInfo = this.resolveAgentContext(options.sessionId, options.externalSessionId)
    if (identity.unresolved || !ctxInfo.bound || !ctxInfo.botId) {
      throw new SessionIdentityError(
        'unresolved_session_context',
        `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝执行定时任务变更`,
        400,
      )
    }
    const checkTargets = (targets: readonly LarkScheduleTarget[]): boolean =>
      targets.length > 0 &&
      targets.every(
        (t) => t.botId === ctxInfo.botId && (!ctxInfo.chatId || t.chatId === ctxInfo.chatId),
      )

    if (options.nextTargets && !checkTargets(options.nextTargets)) {
      throw new SessionIdentityError(
        'cross_scope_schedule_forbidden',
        `禁止将定时任务绑定到其他智能体或群聊（当前会话仅授权 ${ctxInfo.botId}${ctxInfo.chatId ? `:${ctxInfo.chatId}` : ''}）`,
        403,
      )
    }

    const cleanId = scheduleId.trim()
    if (ctxInfo.scheduleContext?.scheduleId === cleanId) {
      return
    }
    const effectiveTargets = await this.host.getSchedules().resolveEffectiveTargets(cleanId)
    if (!checkTargets(effectiveTargets)) {
      throw new SessionIdentityError(
        'cross_scope_schedule_forbidden',
        `定时任务 "${cleanId}" 不属于当前会话所在群聊或智能体，禁止越权修改、删除或触发`,
        403,
      )
    }
  }

  assertCliReminderScope(
    reminderId: string,
    options: {
      readonly sessionId?: string
      readonly externalSessionId?: string
    } = {},
  ): void {
    const identity = this.resolveCliSessionIdentity(options.sessionId, options.externalSessionId)
    if (!identity.provided) return
    const ctxInfo = this.resolveAgentContext(options.sessionId, options.externalSessionId)
    if (identity.unresolved || !ctxInfo.bound || !ctxInfo.botId) {
      throw new SessionIdentityError(
        'unresolved_session_context',
        `无法解析当前会话上下文（${identity.rawSessionId}），已拒绝执行提醒事项变更`,
        400,
      )
    }
    const existing = this.host.store.getReminder(reminderId.trim())
    if (!existing) return
    if (
      identity.canonicalSessionId &&
      (existing.lastSessionId === identity.canonicalSessionId ||
        existing.origin.sourceSessionId === identity.canonicalSessionId)
    ) {
      return
    }
    const sameBot = existing.origin.botId === ctxInfo.botId
    const sameChat =
      !ctxInfo.chatId || !existing.origin.chatId || existing.origin.chatId === ctxInfo.chatId
    if (!sameBot || !sameChat) {
      throw new SessionIdentityError(
        'cross_scope_reminder_forbidden',
        `提醒事项 "${reminderId}" 归属其他智能体或群聊，禁止从当前会话越权修改、取消或删除`,
        403,
      )
    }
  }

  async agentUpdateSchedule(
    scheduleId: string,
    input: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly title?: string
      readonly prompt?: string
      readonly timing?: ScheduleCreateInputLike['timing']
      readonly cwd?: string
      readonly agentPreset?: string
      readonly active?: boolean
    },
    options?: { readonly enforceCliScope?: boolean },
  ) {
    if (options?.enforceCliScope) {
      await this.assertCliScheduleScope(scheduleId, {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.externalSessionId ? { externalSessionId: input.externalSessionId } : {}),
      })
    }
    return this.host.getSchedules().updateSchedule(scheduleId, input)
  }

  async agentDeleteSchedule(
    scheduleId: string,
    options?: {
      readonly sessionId?: string
      readonly externalSessionId?: string
      readonly enforceCliScope?: boolean
    },
  ) {
    if (options?.enforceCliScope) {
      await this.assertCliScheduleScope(scheduleId, {
        ...(options.sessionId ? { sessionId: options.sessionId } : {}),
        ...(options.externalSessionId ? { externalSessionId: options.externalSessionId } : {}),
      })
    }
    return this.host.getSchedules().deleteSchedule(scheduleId)
  }

  private async bindDeliveredRoute(
    bot: LarkBotConfig,
    group: LarkGroupConfig | undefined,
    binding: LarkSessionBinding,
    sent: SendLarkReplyResult,
  ): Promise<void> {
    const deliveredId = confirmedReplyId(binding, sent)
    const key = (scope: string) => buildRouteKey(bot.larkAppId, binding.chatId, scope)
    if (binding.chatType === 'group' && sent.threadId?.startsWith('omt_') &&
        requiresThreadParticipation(group, () => this.host.store.hasOtherGroupBot(bot, binding.chatId))) {
      if (!deliveredId) return
      await this.host.sessions.replaceRouteBinding(binding, deliveredId, {
        threadKey: key(sent.threadId),
        ...(sent.rootId?.startsWith('om_') ? { rootKey: key(sent.rootId) } : {}),
      })
      return
    }
    await this.host.sessions.replaceRouteBinding(binding, deliveredId)
    if (sent.threadId) this.host.store.bindRouteAlias(binding.routeKey, key(sent.threadId))
  }

  async sendScheduleMessage(input: {
    readonly botId: string
    readonly chatId: string
    readonly deliveryMode: LarkScheduleDeliveryMode
    readonly replyToMessageId?: string
    readonly scheduleTitle: string
    readonly markdown: string
    readonly isError: boolean
    readonly isIntermediate?: boolean
    readonly sessionId: string
  }): Promise<SentScheduleMessageRef | void> {
    const bot = this.host.store.getBot(input.botId)
    if (!bot) throw new Error(`bot "${input.botId}" not found`)
    const group =
      typeof this.host.store.getEffectiveGroup === 'function'
        ? this.host.store.getEffectiveGroup(bot.id, input.chatId)
        : this.host.store.getGroup(bot.id, input.chatId)
    const transport = this.host.connections.transportFor(bot)
    const cardTitle = input.isError
      ? `自动化任务异常 · ${input.scheduleTitle}`
      : input.isIntermediate
        ? `自动化任务进展 · ${input.scheduleTitle}`
        : `自动化任务 · ${input.scheduleTitle}`
    const cardBot = resolveEffectiveCardBot(bot, group)
    const now = Date.now()
    const idleMinutes = group?.idleCloseMinutes ?? bot.idleCloseMinutes
    if (!input.isIntermediate) {
      this.host.store.upsertManagedSession({
        sessionId: input.sessionId,
        botId: bot.id,
        chatId: input.chatId,
        routeKey: buildRouteKey(
          bot.larkAppId,
          input.chatId,
          input.replyToMessageId || `schedule:${input.sessionId}`,
        ),
        trigger: 'schedule',
        createdAtMs: now,
        lastActivityMs: now,
        ...(idleMinutes > 0 ? { idleCloseMs: idleMinutes * 60_000 } : {}),
      })
    }
    const card = buildReplyCard({
      title: cardTitle,
      template: input.isError ? 'orange' : 'blue',
      markdown: input.markdown,
      bot: input.isIntermediate
        ? { ...cardBot, dshSessionLinkInCard: false, replyFooterEnabled: false }
        : cardBot,
      ...(input.isIntermediate ? {} : { sessionUrl: this.host.sessionWebUrl(input.sessionId) }),
    })
    const inThread = Boolean(input.replyToMessageId && input.deliveryMode === 'thread')
    const sent = await transport.sendReply({
      chatId: input.chatId,
      ...(inThread
        ? { replyToMessageId: input.replyToMessageId!, replyMode: 'new-topic' as const }
        : { replyMode: 'chat' as const }),
      card,
    })
    if (input.isIntermediate) return
    const scopeId = inThread ? input.replyToMessageId! : sent.messageId
    if (scopeId) {
      const liveSession = (
        this.host.ctx.sessions as unknown as { get?: (id: SessionId) => Agent['session'] | undefined }
      ).get?.(brandString<SessionId>(input.sessionId))
      const rawDir = liveSession?.header.cwd || group?.workingDir.trim() || bot.defaultWorkingDir
      const resolvedTarget =
        typeof this.host.store.resolveChatTarget === 'function'
          ? this.host.store.resolveChatTarget(bot.id, input.chatId)
          : undefined
      const isP2p = resolvedTarget?.chatType === 'p2p'
      const chatName = isP2p
        ? undefined
        : resolvedTarget?.chatName || this.host.store.resolveChatName(bot.id, input.chatId)
      const effectiveRuntime = resolveEffectiveAgentRuntime(bot, group)
      const bindingPreset = liveSession?.header.agentPreset ?? effectiveRuntime.agentPreset
      await this.bindDeliveredRoute(bot, group, {
        routeKey: buildRouteKey(bot.larkAppId, input.chatId, scopeId),
        botId: bot.id,
        botName: bot.name,
        larkAppId: bot.larkAppId,
        chatType: isP2p ? 'p2p' : 'group',
        chatId: input.chatId,
        ...(chatName ? { chatName } : {}),
        ...(isP2p && resolvedTarget?.userOpenId ? { userOpenId: resolvedTarget.userOpenId } : {}),
        ...(isP2p && resolvedTarget?.userName ? { userName: resolvedTarget.userName } : {}),
        workspaceName: isP2p
          ? this.host.store.resolveBotWorkspaceName(bot)
          : this.host.store.resolveGroupWorkspaceName(bot, group, chatName),
        sessionId: input.sessionId,
        agentPreset: bindingPreset,
        ...(effectiveRuntime.runtimeProfileId && effectiveRuntime.agentPreset === bindingPreset
          ? { runtimeProfileId: effectiveRuntime.runtimeProfileId }
          : {}),
        ...(effectiveRuntime.model && effectiveRuntime.agentPreset === bindingPreset
          ? { model: effectiveRuntime.model }
          : {}),
        ...(effectiveRuntime.reasoningEffort && effectiveRuntime.agentPreset === bindingPreset
          ? { reasoningEffort: effectiveRuntime.reasoningEffort }
          : {}),
        workingDir: expandWorkingDir(rawDir) || rawDir,
        trigger: 'schedule',
        createdAtMs: now,
        lastActivityMs: now,
        ...(idleMinutes > 0 ? { idleCloseMs: idleMinutes * 60_000 } : {}),
      }, sent)
      if (!isP2p) {
        const sentThreadId = sent.threadId?.trim() || undefined
        if (sentThreadId?.startsWith('omt_')) {
          const oldCandidates = [
            inThread ? input.replyToMessageId : undefined,
            sent.rootId,
            sent.messageId,
          ]
          for (const rawOld of oldCandidates) {
            const cleanOld = rawOld?.trim()
            if (cleanOld && cleanOld !== sentThreadId && !cleanOld.startsWith('omt_')) {
              this.host.store.promoteCollabTaskAnchor?.(input.chatId, cleanOld, sentThreadId)
            }
          }
        }
        const resolved = resolveCanonicalTaskAnchor({
          ...(sentThreadId ? { sentThreadId } : {}),
          ...(sent.rootId ? { sentRootId: sent.rootId } : {}),
          ...(inThread && input.replyToMessageId
            ? { replyToMessageId: input.replyToMessageId }
            : {}),
          ...(sent.messageId ? { sentMessageId: sent.messageId } : {}),
        })
        if (
          resolved &&
          this.host.store.isCollabTaskSessionAdmitted?.({
            chatId: input.chatId,
            chatType: 'group',
            taskAnchor: resolved.taskAnchor,
            ...(group ? { groupConfig: group } : {}),
            trigger: 'schedule',
          })
        ) {
          this.host.store.upsertCollabTaskSession?.({
            chatId: input.chatId,
            taskAnchor: resolved.taskAnchor,
            sessionId: input.sessionId,
            botId: bot.id,
            roleKind: 'schedule',
            sessionScope: 'thread',
            ...(sent.messageId || input.replyToMessageId
              ? { triggerMessageId: sent.messageId || input.replyToMessageId }
              : {}),
            ...(resolved.threadId ? { threadId: resolved.threadId } : {}),
            title: input.scheduleTitle.trim().slice(0, 60),
            agentPreset: bindingPreset,
            ...(effectiveRuntime.model && effectiveRuntime.agentPreset === bindingPreset
              ? { model: effectiveRuntime.model }
              : {}),
            firstTurnAtMs: now,
            lastActivityMs: now,
          })
        }
      }
    }
    return {
      ...(sent.messageId ? { messageId: sent.messageId } : {}),
      ...(sent.threadId ? { threadId: sent.threadId } : {}),
      ...(sent.rootId
        ? { rootId: sent.rootId }
        : inThread && input.replyToMessageId
          ? { rootId: input.replyToMessageId }
          : {}),
    }
  }

  private async prepareInteractiveCardForBot(
    bot: LarkBotConfig,
    card: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!hasInteractiveCallbackElements(card)) {
      return card
    }
    const callbackStatus =
      (await this.host.connections.ensureFreshCardCallbackStatus?.(bot.id).catch(() => undefined)) ??
      this.host.connections.getCardCallbackStatus?.(bot.id)
    if (!callbackStatus || callbackStatus.status !== 'missing') {
      return card
    }
    return attachCardCallbackGuideIfNeeded(card, {
      larkAppId: bot.larkAppId,
      callbackStatus,
    })
  }

  async sendOriginCard(
    origin: LarkReminderOrigin,
    card: Record<string, unknown>,
    anchorMode: 'default' | 'preserve-reply' = 'default',
  ): Promise<{ readonly messageId?: string }> {
    const bot = this.host.store.getBot(origin.botId)
    if (!bot) return {}
    const preparedCard = await this.prepareInteractiveCardForBot(bot, card)
    const transport = this.host.connections.transportFor(bot)
    if (origin.chatType === 'p2p' && origin.userOpenId) {
      const sent = await transport.sendProactiveMessage({
        receiveIdType: 'open_id',
        receiveId: origin.userOpenId,
        msgType: 'interactive',
        content: JSON.stringify(preparedCard),
      })
      return { ...(sent.messageId ? { messageId: sent.messageId } : {}) }
    }
    if (!origin.chatId) return {}
    const inThread = origin.deliveryMode === 'thread'
    const anchor = inThread || anchorMode === 'preserve-reply' ? origin.replyToMessageId : undefined
    const sent = await transport.sendReply({
      chatId: origin.chatId,
      replyToMessageId: anchor,
      replyMode: anchor ? (inThread ? 'new-topic' : 'reply') : 'chat',
      card: preparedCard,
    })
    return { ...(sent.messageId ? { messageId: sent.messageId } : {}) }
  }

  async patchOriginCard(
    botId: string,
    messageId: string,
    card: Record<string, unknown>,
  ): Promise<void> {
    const bot = this.host.store.getBot(botId)
    if (!bot) return
    await this.host.connections.transportFor(bot).patchMessageCard(messageId, card)
  }

  async resolveMemberName(
    botId: string,
    _chatId: string,
    openId: string,
  ): Promise<string | undefined> {
    const cleanOpenId = openId.trim()
    if (!cleanOpenId) return undefined
    const transport = this.host.connections.getTransport(botId)
    if (!transport) return undefined
    const cached = transport.getCachedUserName?.(cleanOpenId)?.trim()
    if (cached && cached !== cleanOpenId) return cached
    const summary = await transport.resolveUserSummary?.(cleanOpenId).catch(() => undefined)
    const name = summary?.name?.trim()
    return name && name !== cleanOpenId ? name : undefined
  }

  async deliverReminderOutput(input: {
    readonly item: LarkReminderItem
    readonly sessionId: string
    readonly markdown: string
    readonly isError: boolean
  }): Promise<{ readonly messageId?: string; readonly deliveredMarkdown?: string }> {
    const { item, sessionId, isError } = input
    const bot = this.host.store.getBot(item.origin.botId)
    if (!bot) return {}
    const transport = this.host.connections.transportFor(bot)

    let effectiveMentions = item.mentions
    if (
      item.origin.chatType === 'group' &&
      effectiveMentions.length === 0 &&
      item.origin.chatId &&
      !/<at\s+(?:user_id|id)\s*=/i.test(input.markdown) &&
      bot.adminUsers.length > 0
    ) {
      // Best-effort safety net for legacy pre-upgrade group reminders created without mentions:
      // if any configured bot admin is a member of the target group, mention them instead of sending bare.
      const members = await this.host.connections
        .listGroupMembers(bot.id, item.origin.chatId)
        .catch(() => [])
      const adminInGroup = members.find((m) => bot.adminUsers.includes(m.openId))
      if (adminInGroup) {
        effectiveMentions = [{ openId: adminInGroup.openId, name: adminInGroup.name }]
      }
    }

    const markdown = formatReminderOutputWithMentions({
      chatType: item.origin.chatType,
      markdown: input.markdown,
      mentions: effectiveMentions,
      ccMentions: item.ccMentions,
    })

    const cardTitle = isError
      ? `提醒事项异常 · ${item.title}`
      : item.worktree
        ? `主动跟进与代码待审 · ${item.title}`
        : `主动跟进提醒 · ${item.title}`

    if (item.origin.chatType === 'p2p' && item.origin.userOpenId) {
      const card = buildReplyCard({
        title: cardTitle,
        template: isError ? 'orange' : 'blue',
        markdown,
        bot: resolveEffectiveCardBot(bot),
        sessionUrl: this.host.sessionWebUrl(sessionId),
      })
      const sent = await transport.sendProactiveMessage({
        receiveIdType: 'open_id',
        receiveId: item.origin.userOpenId,
        msgType: 'interactive',
        content: JSON.stringify(card),
      })
      this.host.getReminders?.().markSessionOutboundSent?.(sessionId)
      return { ...(sent.messageId ? { messageId: sent.messageId } : {}), deliveredMarkdown: markdown }
    }

    if (!item.origin.chatId) return {}
    const chatId = item.origin.chatId
    const group =
      typeof this.host.store.getEffectiveGroup === 'function'
        ? this.host.store.getEffectiveGroup(bot.id, chatId)
        : this.host.store.getGroup(bot.id, chatId)
    const card = buildReplyCard({
      title: cardTitle,
      template: isError ? 'orange' : 'blue',
      markdown,
      bot: resolveEffectiveCardBot(bot, group),
      sessionUrl: this.host.sessionWebUrl(sessionId),
    })
    const inThread = Boolean(item.origin.deliveryMode === 'thread' && item.origin.replyToMessageId)
    const sent = await transport.sendReply({
      chatId,
      ...(inThread
        ? { replyToMessageId: item.origin.replyToMessageId!, replyMode: 'new-topic' as const }
        : { replyMode: 'chat' as const }),
      card,
    })
    this.host.getReminders?.().markSessionOutboundSent?.(sessionId)

    const scopeId = inThread ? item.origin.replyToMessageId! : sent.messageId
    if (scopeId) {
      await this.bindDeliveredGroupReminderRoute({
        item,
        bot,
        group,
        chatId,
        scopeId,
        sessionId,
        sent,
      })
    }
    return { ...(sent.messageId ? { messageId: sent.messageId } : {}), deliveredMarkdown: markdown }
  }

  private async bindDeliveredGroupReminderRoute(input: {
    readonly item: LarkReminderItem
    readonly bot: LarkBotConfig
    readonly group: LarkGroupConfig | undefined
    readonly chatId: string
    readonly scopeId: string
    readonly sessionId: string
    readonly sent: SendLarkReplyResult
  }): Promise<void> {
    const { item, bot, group, chatId, scopeId, sessionId, sent } = input
    const now = Date.now()
    const idleMinutes = group?.idleCloseMinutes ?? bot.idleCloseMinutes
    const runtime = resolveEffectiveAgentRuntime(bot, group)
    const rawDir = item.workingDir || group?.workingDir.trim() || bot.defaultWorkingDir
    const chatName = this.host.store.resolveChatName(bot.id, chatId)
    const reminderRouteKey = buildRouteKey(bot.larkAppId, chatId, scopeId)
    await this.bindDeliveredRoute(bot, group, {
      routeKey: reminderRouteKey,
      botId: bot.id,
      botName: bot.name,
      larkAppId: bot.larkAppId,
      chatType: 'group',
      chatId,
      ...(chatName ? { chatName } : {}),
      workspaceName: this.host.store.resolveGroupWorkspaceName(bot, group, chatName),
      sessionId,
      agentPreset: runtime.agentPreset,
      ...(runtime.runtimeProfileId ? { runtimeProfileId: runtime.runtimeProfileId } : {}),
      ...(runtime.model ? { model: runtime.model } : {}),
      ...(runtime.reasoningEffort ? { reasoningEffort: runtime.reasoningEffort } : {}),
      workingDir: expandWorkingDir(rawDir) || rawDir,
      trigger: 'reminder',
      createdAtMs: now,
      lastActivityMs: now,
      ...(idleMinutes > 0 ? { idleCloseMs: idleMinutes * 60_000 } : {}),
    }, sent)
    // Hand off ownership of the host-rooted reminder session handle to SessionCoordinator
    // so follow-up replies on this card survive hot-reload without racing `reminders.stop()`.
    const reminderHandle = this.host.getReminders?.().releaseSessionHandle?.(sessionId)
    if (reminderHandle) {
      this.host.sessions.adoptSessionHandle?.(sessionId, reminderHandle)
    }
  }
}
