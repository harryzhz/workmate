import { redactSecretsAndPii, type LarkMessageDetail } from '@workmate/channel-lark'
import { SessionIdentityError, type AgentCliSendInput } from '../agent-tool-facade.js'
import type { LarkBridgeManager } from '../bridge-manager.js'
import type { LarkApiRequest, LarkApiResponse } from '../http-api.js'
import type { IdentitySandboxConfig, IdentityToolConfig } from '../identity/types.js'
import type { RuntimeProfileSummary } from '../runtime-catalog.js'
import type { CollabTaskDetail } from '../storage/collab-task-query.js'
import type {
  LarkAuditEvent,
  LarkDreamSession,
  LarkGroupView,
  LarkSessionBinding,
  LarkTriageSession,
} from '../types.js'
import { isPrivilegedConsoleCaller } from './admin-cli-guard.js'
import { bodyRecord, ok, type ResolvedCallerAuth } from './router.js'

const REDACTED_SECRET_MASK = '***'
const SENSITIVE_KEY_RE = /(?:token|secret|password|passwd|api[_-]?key|credential|auth|cookie|private[_-]?key)/i

export interface ResolvedCliCallerScope {
  /** True when the caller is a non-privileged CLI session whose scope must be enforced. */
  readonly enforced: boolean
  readonly isPrivileged: boolean
  readonly isDreaming: boolean
  readonly providedSession: boolean
  readonly unresolved: boolean
  readonly rawSessionId?: string
  readonly sessionId?: string
  readonly botId?: string
  readonly chatId?: string
  readonly chatType?: 'group' | 'p2p'
  readonly p2pUserOpenId?: string
  readonly replyToMessageId?: string
  readonly threadId?: string
  readonly rootId?: string
  readonly source?: string
  readonly scheduleTargets?: readonly {
    readonly botId: string
    readonly chatId: string
    readonly userOpenId?: string
  }[]
}

export interface SessionOwnershipSummary {
  readonly botId?: string
  readonly chatId?: string
  readonly isDream?: boolean
}

/**
 * Console-admin configuration routes where `body.sessionId` denotes a managed
 * resource target (e.g. binding a schedule rule to a session) rather than the
 * calling CLI's own session identity.
 */
const CONFIG_TARGET_SESSION_ID_ROUTE_RE = /^schedules\/[^/]+\/rule$/

function extractBodySessionId(pathname: string, body: unknown): string | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  if (CONFIG_TARGET_SESSION_ID_ROUTE_RE.test(pathname)) return undefined
  const raw = (body as { sessionId?: unknown }).sessionId
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined
}

/**
 * Resolves a CLI request's session identity and enforces per-session proof & consistency invariants:
 * 1. If `x-workmate-session-proof` is supplied, it MUST pass HMAC-SHA256 verification.
 * 2. If the canonical session has an `external_session_links` binding (external runtime),
 *    bare `sessionId` spoofing without either a matching `externalSessionId` (`ext:` / header)
 *    or a valid `x-workmate-session-proof` is rejected fail-closed with `403 session_proof_required`.
 * 3. Non-privileged CLI callers MUST NOT override `x-workmate-session-id` (or mix conflicting
 *    `query.sessionId` / `body.sessionId` values), rejected upfront with `403 session_identity_mismatch`.
 * 4. A text-only Apps turn cannot invoke session tools, even with administrator privileges.
 */
export function verifyCliSessionProofGuard(
  manager: LarkBridgeManager,
  request: LarkApiRequest,
  parsed: { readonly url: URL; readonly pathname: string },
  auth: ResolvedCallerAuth,
): LarkApiResponse | undefined {
  if (auth.isOwnerWebSession || auth.isHostOperator || !auth.isValidCaller) return undefined

  const headerSessionId = request.sessionId?.trim() || undefined
  const extSessionId = request.externalSessionId?.trim() || undefined
  const querySessionId = parsed.url.searchParams.get('sessionId')?.trim() || undefined
  const bodySessionId = extractBodySessionId(parsed.pathname, request.body)
  const rawSessionId = headerSessionId ?? querySessionId ?? bodySessionId
  const sessionProof = request.sessionProof?.trim() || undefined

  if (!rawSessionId && !extSessionId) {
    if (sessionProof) {
      return ok(
        {
          ok: false,
          code: 'session_proof_invalid',
          error: '携带了会话证明（x-workmate-session-proof）但缺少会话标识，已拒绝请求',
        },
        403,
      )
    }
    return undefined
  }

  const resolveIdentity =
    typeof manager.resolveCliSessionIdentity === 'function'
      ? (raw?: string, ext?: string) => manager.resolveCliSessionIdentity(raw, ext)
      : undefined
  const identity = resolveIdentity
    ? resolveIdentity(rawSessionId, extSessionId)
    : {
        ...(rawSessionId && !rawSessionId.startsWith('ext:')
          ? { canonicalSessionId: rawSessionId }
          : {}),
        provided: true,
        unresolved: !rawSessionId || rawSessionId.startsWith('ext:'),
      }

  const canonicalSessionId = identity.canonicalSessionId?.trim()
  if (auth.isPureOperatorSession) return denyAppsTools(manager, canonicalSessionId)
  if (canonicalSessionId) {
    let proofVerified = false
    if (sessionProof) {
      const verifyFn = manager.cliAuth?.verifySessionProof
      if (typeof verifyFn !== 'function' || !verifyFn(canonicalSessionId, sessionProof)) {
        return ok(
          {
            ok: false,
            code: 'session_proof_invalid',
            error: '会话身份证明（x-workmate-session-proof）无效或与会话不匹配，已拒绝请求',
          },
          403,
        )
      }
      proofVerified = true
    }

    const hasExternalLink =
      typeof manager.store?.hasExternalSessionLinkForSession === 'function' &&
      manager.store.hasExternalSessionLinkForSession(canonicalSessionId)

    if (hasExternalLink && !proofVerified) {
      let hasMatchingExternalIdentity = false
      if (extSessionId && resolveIdentity) {
        const extOnly = resolveIdentity(undefined, extSessionId)
        if (extOnly.canonicalSessionId === canonicalSessionId) {
          hasMatchingExternalIdentity = true
        }
      } else if (
        rawSessionId?.startsWith('ext:') &&
        identity.canonicalSessionId === canonicalSessionId
      ) {
        hasMatchingExternalIdentity = true
      }

      if (!hasMatchingExternalIdentity) {
        return ok(
          {
            ok: false,
            code: 'session_proof_required',
            error:
              '外置运行时会话禁止仅凭裸 sessionId 调用 CLI，请提供有效的外部会话映射（x-workmate-external-session-id）或会话身份证明（x-workmate-session-proof）',
          },
          403,
        )
      }
    }
  }

  const hasSessionIdConflict = Boolean(
    (headerSessionId && querySessionId && headerSessionId !== querySessionId) ||
      (headerSessionId && bodySessionId && headerSessionId !== bodySessionId) ||
      (!headerSessionId && querySessionId && bodySessionId && querySessionId !== bodySessionId),
  )
  if (hasSessionIdConflict && !isPrivilegedConsoleCaller(manager, request, auth)) {
    return ok(
      {
        ok: false,
        code: 'session_identity_mismatch',
        error: '禁止通过 query/body 参数覆盖当前 CLI 会话标识（sessionId）',
      },
      403,
    )
  }

  return denyAppsTools(manager, canonicalSessionId)
}

// Generation runs outside the agent and never needs a CLI route. Check the
// executing turn after proof verification, before any approval or side effect.
// The public Apps reader and the offline validator do not use this session.
function denyAppsTools(manager: LarkBridgeManager, sessionId?: string): LarkApiResponse | undefined {
  if (!sessionId || !manager.inbound?.getExecutingTurnContext?.(sessionId)?.appsTextOnly) return
  return ok({
    ok: false,
    allowed: false,
    code: 'apps_text_only',
    error: '本轮只生成 Apps 的文字答复，已停用会话工具。',
  }, 403)
}

/**
 * Resolves the effective session ID from header + explicit param(s) for CLI callers,
 * rejecting cross-session mismatch when a non-privileged CLI session tries to override
 * its authenticated `x-workmate-session-id` header with a different body/query `sessionId`.
 */
export function resolveScopedRequestSessionId(
  request: Pick<LarkApiRequest, 'sessionId' | 'externalSessionId'>,
  explicitSessionId: string | undefined,
  options: { readonly isPrivileged: boolean; readonly isCliAuthenticated: boolean },
  secondaryExplicitSessionId?: string,
): string | undefined {
  const headerSid = request.sessionId?.trim() || undefined
  const explicitA = explicitSessionId?.trim() || undefined
  const explicitB = secondaryExplicitSessionId?.trim() || undefined
  if (options.isCliAuthenticated && !options.isPrivileged) {
    if (headerSid && ((explicitA && headerSid !== explicitA) || (explicitB && headerSid !== explicitB))) {
      throw new SessionIdentityError(
        'session_identity_mismatch',
        '禁止通过参数覆盖当前 CLI 会话标识（sessionId）',
        403,
      )
    }
    if (!headerSid && explicitA && explicitB && explicitA !== explicitB) {
      throw new SessionIdentityError(
        'session_identity_mismatch',
        '请求 query 与 body 中的会话标识（sessionId）不一致，已拒绝请求',
        403,
      )
    }
    return headerSid ?? explicitA ?? explicitB
  }
  return explicitA ?? explicitB ?? headerSid
}

/**
 * Resolves the calling CLI session's bound `(botId, chatId, chatType, isDreaming, scheduleTargets)`
 * scope for fail-closed authorization checks across agent & read-only list routes.
 */
export function resolveCliCallerScope(
  manager: LarkBridgeManager,
  request: Pick<LarkApiRequest, 'sessionId' | 'externalSessionId'>,
  auth: ResolvedCallerAuth,
  extra?: { readonly rawSessionId?: string },
): ResolvedCliCallerScope {
  const isPrivileged = isPrivilegedConsoleCaller(manager, request, auth)
  if (!auth.isCliAuthenticated || isPrivileged) {
    return {
      enforced: false,
      isPrivileged: true,
      isDreaming: false,
      providedSession: Boolean(request.sessionId?.trim() || request.externalSessionId?.trim()),
      unresolved: false,
    }
  }

  const rawSessionId = resolveScopedRequestSessionId(request, extra?.rawSessionId, {
    isPrivileged: false,
    isCliAuthenticated: true,
  })
  const extSessionId = request.externalSessionId?.trim() || undefined
  if (!rawSessionId && !extSessionId) {
    return {
      enforced: false,
      isPrivileged: false,
      isDreaming: false,
      providedSession: false,
      unresolved: false,
    }
  }

  const identity =
    typeof manager.resolveCliSessionIdentity === 'function'
      ? manager.resolveCliSessionIdentity(rawSessionId, extSessionId)
      : {
          ...(rawSessionId && !rawSessionId.startsWith('ext:')
            ? { canonicalSessionId: rawSessionId }
            : {}),
          provided: true,
          unresolved: !rawSessionId || rawSessionId.startsWith('ext:'),
          rawSessionId: rawSessionId ?? `ext:${extSessionId!}`,
        }

  const canonicalSessionId = identity.canonicalSessionId?.trim()
  const ctxInfo =
    typeof manager.resolveAgentContext === 'function'
      ? manager.resolveAgentContext(rawSessionId, extSessionId)
      : undefined

  const isDreaming = Boolean(
    canonicalSessionId &&
      (ctxInfo?.source === 'dreaming_session' ||
        manager.store?.hasDreamSession?.(canonicalSessionId)),
  )

  const executingTurn = canonicalSessionId
    ? manager.inbound?.getExecutingTurnContext?.(canonicalSessionId)
    : undefined
  const binding = canonicalSessionId
    ? manager.store?.getBindingBySessionId?.(canonicalSessionId) ??
      manager.store?.listBindings?.().find((b) => b.sessionId === canonicalSessionId)
    : undefined
  const managedSession = canonicalSessionId
    ? manager.store?.getManagedSession?.(canonicalSessionId)
    : undefined
  const reminder =
    canonicalSessionId && ctxInfo?.source === 'reminder_session'
      ? manager.store?.listReminders?.('all').find((r) => r.lastSessionId === canonicalSessionId)
      : undefined

  const botId =
    ctxInfo?.botId ?? executingTurn?.botId ?? binding?.botId ?? managedSession?.botId ?? undefined
  const chatId =
    ctxInfo?.chatId ??
    executingTurn?.chatId ??
    binding?.chatId ??
    managedSession?.chatId ??
    undefined

  const isP2p =
    executingTurn?.chatType === 'p2p' ||
    binding?.chatType === 'p2p' ||
    binding?.trigger === 'p2p' ||
    managedSession?.trigger === 'p2p' ||
    reminder?.origin.chatType === 'p2p' ||
    Boolean(chatId?.startsWith('p2p:'))
  const chatType: 'group' | 'p2p' | undefined = isP2p ? 'p2p' : chatId ? 'group' : undefined

  const p2pUserOpenId = isP2p
    ? executingTurn?.senderOpenId?.trim() ||
      binding?.userOpenId?.trim() ||
      reminder?.origin.userOpenId?.trim() ||
      undefined
    : undefined

  const scheduleTargets = ctxInfo?.scheduleContext?.targets?.map((t) => ({
    botId: t.botId,
    chatId: t.chatId,
    ...(t.userOpenId ? { userOpenId: t.userOpenId } : {}),
  }))

  const replyToMessageId =
    ctxInfo?.replyToMessageId?.trim() || executingTurn?.replyToMessageId?.trim() || undefined
  const threadId = ctxInfo?.threadId?.trim() || executingTurn?.threadId?.trim() || undefined
  const rootId = ctxInfo?.rootId?.trim() || executingTurn?.rootId?.trim() || undefined

  return {
    enforced: true,
    isPrivileged: false,
    isDreaming,
    providedSession: true,
    unresolved: Boolean(identity.unresolved || (!botId && !chatId)),
    ...(identity.rawSessionId ? { rawSessionId: identity.rawSessionId } : {}),
    ...(canonicalSessionId ? { sessionId: canonicalSessionId } : {}),
    ...(botId ? { botId } : {}),
    ...(chatId ? { chatId } : {}),
    ...(chatType ? { chatType } : {}),
    ...(p2pUserOpenId ? { p2pUserOpenId } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(rootId ? { rootId } : {}),
    ...(ctxInfo?.source ? { source: ctxInfo.source } : {}),
    ...(scheduleTargets && scheduleTargets.length > 0 ? { scheduleTargets } : {}),
  }
}

async function fetchReplyTargetMessageDetail(
  manager: LarkBridgeManager,
  botId: string,
  messageId: string,
): Promise<LarkMessageDetail | undefined> {
  const bot = manager.store?.getBot?.(botId)
  if (bot && typeof manager.connections?.transportFor === 'function') {
    const transport = manager.connections.transportFor(bot)
    if (typeof transport?.getMessageDetail === 'function') {
      return await transport.getMessageDetail(messageId, { downloadResources: false })
    }
  }
  if (typeof manager.agentGetMessage === 'function') {
    return await manager.agentGetMessage({
      botId,
      messageId,
      downloadResources: false,
    })
  }
  return undefined
}

/**
 * Verifies that an explicit `replyToMessageId` on `POST /agent/send` from a
 * restricted non-Dreaming CLI session belongs to the caller's authorized chat
 * (or bound schedule target chat), preventing cross-chat reply smuggling when
 * `chatId` is omitted or mismatched.
 */
export async function assertCliSendReplyTargetScope(
  manager: LarkBridgeManager,
  scope: ResolvedCliCallerScope,
  input: AgentCliSendInput,
): Promise<void> {
  if (!scope.enforced || scope.isDreaming || !scope.botId) return
  const replyToMessageId = input.replyToMessageId?.trim() || undefined
  if (!replyToMessageId) return

  if (
    replyToMessageId === scope.replyToMessageId ||
    replyToMessageId === scope.threadId ||
    (scope.rootId && replyToMessageId === scope.rootId)
  ) {
    return
  }

  const targetBotId = input.botId?.trim() || scope.botId
  let detail: LarkMessageDetail | undefined
  try {
    detail = await fetchReplyTargetMessageDetail(manager, targetBotId, replyToMessageId)
  } catch {
    throw new SessionIdentityError(
      'cross_scope_send_forbidden',
      `无法校验回复目标消息 "${replyToMessageId}" 的所属会话，已按 fail-closed 原则拒绝发送`,
      403,
    )
  }

  const targetChatId = detail?.chatId?.trim() || ''
  if (!targetChatId) {
    throw new SessionIdentityError(
      'cross_scope_send_forbidden',
      `回复目标消息 "${replyToMessageId}" 不存在或缺少所属群聊信息，已拒绝发送`,
      403,
    )
  }

  const allowedSameChat = Boolean(scope.chatId) && targetChatId === scope.chatId
  const allowedScheduleTarget = Boolean(
    scope.scheduleTargets?.some((t) => t.botId === targetBotId && t.chatId === targetChatId),
  )
  if (!allowedSameChat && !allowedScheduleTarget) {
    throw new SessionIdentityError(
      'cross_scope_send_forbidden',
      `回复目标消息 "${replyToMessageId}" 归属其他会话，禁止跨群回复`,
      403,
    )
  }
}

export function assertCliSendScope(scope: ResolvedCliCallerScope, input: AgentCliSendInput): void {
  if (!scope.enforced || !scope.botId) return

  const explicitBotId = input.botId?.trim() || undefined
  const explicitChatId = input.chatId?.trim() || undefined
  const explicitUserOpenId = input.userOpenId?.trim() || undefined

  if (explicitBotId && explicitBotId !== scope.botId) {
    throw new SessionIdentityError(
      'cross_scope_send_forbidden',
      `当前会话归属数字伙伴 "${scope.botId}"，禁止跨伙伴以 "${explicitBotId}" 发送消息`,
      403,
    )
  }

  if (scope.isDreaming) {
    return
  }

  const targetBotId = explicitBotId || scope.botId
  const matchesScheduleTarget = (target: { readonly chatId?: string; readonly userOpenId?: string }): boolean => {
    if (!scope.scheduleTargets || scope.scheduleTargets.length === 0) return false
    return scope.scheduleTargets.some((t) => {
      if (t.botId !== targetBotId) return false
      if (target.userOpenId) {
        return t.userOpenId === target.userOpenId
      }
      if (target.chatId) {
        return t.chatId === target.chatId
      }
      return false
    })
  }

  if (explicitUserOpenId) {
    const allowedP2pSelf =
      scope.chatType === 'p2p' &&
      Boolean(scope.p2pUserOpenId) &&
      explicitUserOpenId === scope.p2pUserOpenId
    if (!allowedP2pSelf && !matchesScheduleTarget({ userOpenId: explicitUserOpenId })) {
      throw new SessionIdentityError(
        'cross_scope_send_forbidden',
        '当前受限会话禁止向非当前对话成员私聊发送消息',
        403,
      )
    }
    return
  }

  if (explicitChatId) {
    const allowedSameChat = Boolean(scope.chatId) && explicitChatId === scope.chatId
    if (!allowedSameChat && !matchesScheduleTarget({ chatId: explicitChatId })) {
      throw new SessionIdentityError(
        'cross_scope_send_forbidden',
        `当前会话归属会话 "${scope.chatId ?? ''}"，禁止跨群发送消息到 "${explicitChatId}"`,
        403,
      )
    }
  }
}

export function assertCliHistoryScope(
  scope: ResolvedCliCallerScope,
  input: { readonly botId?: string; readonly chatId?: string },
): void {
  if (!scope.enforced || !scope.botId) return
  const explicitBotId = input.botId?.trim() || undefined
  const explicitChatId = input.chatId?.trim() || undefined

  if (explicitBotId && explicitBotId !== scope.botId) {
    throw new SessionIdentityError(
      'cross_scope_history_forbidden',
      `当前会话归属数字伙伴 "${scope.botId}"，禁止跨伙伴读取 "${explicitBotId}" 的历史消息`,
      403,
    )
  }

  if (!scope.isDreaming && explicitChatId && scope.chatId && explicitChatId !== scope.chatId) {
    throw new SessionIdentityError(
      'cross_scope_history_forbidden',
      `当前会话归属 "${scope.chatId}"，禁止跨群读取 "${explicitChatId}" 的历史消息`,
      403,
    )
  }
}

export function assertCliMessageScopeBefore(
  scope: ResolvedCliCallerScope,
  explicitBotId?: string,
): void {
  if (!scope.enforced || !scope.botId) return
  const cleanBot = explicitBotId?.trim() || undefined
  if (cleanBot && cleanBot !== scope.botId) {
    throw new SessionIdentityError(
      'cross_scope_history_forbidden',
      `当前会话归属数字伙伴 "${scope.botId}"，禁止跨伙伴读取消息`,
      403,
    )
  }
}

export function assertCliMessageScopeAfter(
  scope: ResolvedCliCallerScope,
  detail: LarkMessageDetail | undefined,
): void {
  if (!scope.enforced || scope.isDreaming || !detail) return
  const messageChatId = detail.chatId?.trim()
  if (messageChatId && scope.chatId && messageChatId !== scope.chatId) {
    throw new SessionIdentityError(
      'cross_scope_history_forbidden',
      '目标消息不属于当前会话所在群聊，已拒绝读取正文与附件',
      403,
    )
  }
}

export function resolveTargetSessionOwnership(
  manager: LarkBridgeManager,
  targetSessionId: string,
): SessionOwnershipSummary | undefined {
  const sid = targetSessionId.trim()
  if (!sid) return undefined

  const binding =
    manager.store?.getBindingBySessionId?.(sid) ??
    manager.store?.listBindings?.().find((b) => b.sessionId === sid)
  if (binding) {
    return { botId: binding.botId, chatId: binding.chatId }
  }

  const managed = manager.store?.getManagedSession?.(sid)
  if (managed) {
    return {
      botId: managed.botId,
      ...(managed.chatId ? { chatId: managed.chatId } : {}),
      ...(managed.trigger === 'dreaming' ? { isDream: true } : {}),
    }
  }

  const collabOwnership = manager.store?.collabTaskRepo?.findLatestSessionOwnership?.(sid)
  if (collabOwnership) {
    return { botId: collabOwnership.botId, chatId: collabOwnership.chatId }
  }

  const dream = manager.store?.listDreamSessions?.().find((s) => s.sessionId === sid)
  if (dream) {
    return { botId: dream.botId, isDream: true }
  }

  const triage = manager.store?.listTriageSessions?.().find((s) => s.sessionId === sid)
  if (triage) {
    return { botId: triage.botId, ...(triage.chatId ? { chatId: triage.chatId } : {}) }
  }

  const reminderOrigin = manager.store?.findReminderOriginBySessionId?.(sid)
  if (reminderOrigin) {
    return {
      botId: reminderOrigin.botId,
      ...(reminderOrigin.chatId ? { chatId: reminderOrigin.chatId } : {}),
    }
  }

  return undefined
}

/**
 * Authorizes read-only access to `GET /sessions/:id/preview` and `POST /sessions/batch-preview`:
 * - Owner Web / Host Operator / Admin CLI: unrestricted read-only access.
 * - Dreaming CLI session: allowed for any session owned by the same `botId`.
 * - Group/P2P CLI session: allowed only for sessions sharing the exact same `chatId`.
 * - Unbound / cross-scope / non-owner callers: fail-closed `403`.
 */
export function assertScopedSessionPreviewAccess(
  manager: LarkBridgeManager,
  request: LarkApiRequest,
  auth: ResolvedCallerAuth,
  targetSessionIds: readonly string[],
): LarkApiResponse | undefined {
  if (auth.isPureOperatorSession && !auth.isHostOperator) {
    return ok({ ok: false, error: 'operator_scope_forbidden' }, 403)
  }
  if (isPrivilegedConsoleCaller(manager, request, auth)) {
    return undefined
  }
  if (!auth.isCliAuthenticated) {
    return ok({ ok: false, error: 'owner_web_session_required' }, 403)
  }

  const scope = resolveCliCallerScope(manager, request, auth)
  if (!scope.enforced || scope.unresolved || !scope.botId) {
    return ok(
      {
        ok: false,
        code: 'session_preview_forbidden',
        error: '缺少有效会话作用域，禁止预览其他会话内容',
      },
      403,
    )
  }

  for (const targetSid of targetSessionIds) {
    const cleanTarget = targetSid.trim()
    if (!cleanTarget) continue
    if (scope.sessionId && cleanTarget === scope.sessionId) {
      continue
    }
    const ownership = resolveTargetSessionOwnership(manager, cleanTarget)
    if (!ownership) {
      return ok(
        {
          ok: false,
          code: 'session_preview_forbidden',
          error: `无法确认会话 "${cleanTarget}" 的作用域归属，已拒绝预览`,
        },
        403,
      )
    }
    if (scope.isDreaming) {
      if (ownership.botId !== scope.botId) {
        return ok(
          {
            ok: false,
            code: 'session_preview_forbidden',
            error: `Dreaming 会话仅允许预览同数字伙伴 "${scope.botId}" 下的会话`,
          },
          403,
        )
      }
      continue
    }
    if (!scope.chatId || !ownership.chatId || ownership.chatId !== scope.chatId) {
      return ok(
        {
          ok: false,
          code: 'session_preview_forbidden',
          error: '仅允许预览当前群聊/对话作用域内的会话内容，禁止跨群或跨私聊读取',
        },
        403,
      )
    }
  }

  return undefined
}

/**
 * Authorizes and narrows `GET /collab/tasks` filters for non-privileged CLI callers.
 */
export function resolveScopedCollabTaskListAccess(
  manager: LarkBridgeManager,
  request: LarkApiRequest,
  auth: ResolvedCallerAuth,
  requested: { readonly botId?: string; readonly chatId?: string },
):
  | { readonly ok: true; readonly botId?: string; readonly chatId?: string }
  | { readonly ok: false; readonly response: LarkApiResponse } {
  if (auth.isPureOperatorSession && !auth.isHostOperator) {
    return { ok: false, response: ok({ ok: false, error: 'operator_scope_forbidden' }, 403) }
  }
  if (isPrivilegedConsoleCaller(manager, request, auth)) {
    return {
      ok: true,
      ...(requested.botId ? { botId: requested.botId } : {}),
      ...(requested.chatId ? { chatId: requested.chatId } : {}),
    }
  }
  if (!auth.isCliAuthenticated) {
    return { ok: false, response: ok({ ok: false, error: 'owner_web_session_required' }, 403) }
  }

  const scope = resolveCliCallerScope(manager, request, auth)
  if (!scope.enforced || scope.unresolved || !scope.botId) {
    return {
      ok: false,
      response: ok(
        {
          ok: false,
          code: 'collab_task_forbidden',
          error: '缺少有效会话作用域，禁止查询协作任务列表',
        },
        403,
      ),
    }
  }

  if (scope.isDreaming) {
    if (requested.botId && requested.botId !== scope.botId) {
      return {
        ok: false,
        response: ok(
          {
            ok: false,
            code: 'collab_task_forbidden',
            error: `Dreaming 会话仅允许查询同数字伙伴 "${scope.botId}" 参与的协作任务`,
          },
          403,
        ),
      }
    }
    return {
      ok: true,
      botId: scope.botId,
      ...(requested.chatId ? { chatId: requested.chatId } : {}),
    }
  }

  if (scope.chatType === 'group' && scope.chatId) {
    if (requested.chatId && requested.chatId !== scope.chatId) {
      return {
        ok: false,
        response: ok(
          {
            ok: false,
            code: 'collab_task_forbidden',
            error: `仅允许查询当前群聊 "${scope.chatId}" 的协作任务，禁止跨群访问`,
          },
          403,
        ),
      }
    }
    return {
      ok: true,
      ...(requested.botId ? { botId: requested.botId } : {}),
      chatId: scope.chatId,
    }
  }

  return {
    ok: false,
    response: ok(
      {
        ok: false,
        code: 'collab_task_forbidden',
        error: '仅群聊或 Dreaming 会话可在自身作用域内查询协作任务',
      },
      403,
    ),
  }
}

export function assertScopedCollabTaskDetailAccess(
  manager: LarkBridgeManager,
  request: LarkApiRequest,
  auth: ResolvedCallerAuth,
  taskKey: string,
  task: CollabTaskDetail | undefined,
): LarkApiResponse | undefined {
  if (auth.isPureOperatorSession && !auth.isHostOperator) {
    return ok({ ok: false, error: 'operator_scope_forbidden' }, 403)
  }
  if (isPrivilegedConsoleCaller(manager, request, auth)) {
    return undefined
  }
  if (!auth.isCliAuthenticated) {
    return ok({ ok: false, error: 'owner_web_session_required' }, 403)
  }

  const scope = resolveCliCallerScope(manager, request, auth)
  if (!scope.enforced || scope.unresolved || !scope.botId) {
    return ok(
      {
        ok: false,
        code: 'collab_task_forbidden',
        error: '缺少有效会话作用域，禁止查询协作任务详情',
      },
      403,
    )
  }

  const keyChatId = taskKey.includes(':') ? taskKey.slice(0, taskKey.indexOf(':')).trim() : ''
  if (scope.isDreaming) {
    if (!task) return undefined
    const participant =
      task.participants.some((p) => p.botId === scope.botId) ||
      task.collabEvents.some((e) => e.fromBotId === scope.botId || e.toBotId === scope.botId)
    if (!participant) {
      return ok(
        {
          ok: false,
          code: 'collab_task_forbidden',
          error: `Dreaming 会话仅允许查看同数字伙伴 "${scope.botId}" 参与的协作任务`,
        },
        403,
      )
    }
    return undefined
  }

  if (scope.chatType === 'group' && scope.chatId) {
    const effectiveTaskChatId = task?.chatId || keyChatId
    if (effectiveTaskChatId && effectiveTaskChatId !== scope.chatId) {
      return ok(
        {
          ok: false,
          code: 'collab_task_forbidden',
          error: '目标协作任务不属于当前群聊，已拒绝读取',
        },
        403,
      )
    }
    return undefined
  }

  return ok(
    {
      ok: false,
      code: 'collab_task_forbidden',
      error: '仅群聊或 Dreaming 会话可查询协作任务详情',
    },
    403,
  )
}

export function filterBindingsForCliScope<
  TB extends LarkSessionBinding,
  TD extends LarkDreamSession,
  TT extends LarkTriageSession,
>(
  scope: ResolvedCliCallerScope,
  input: {
    readonly bindings: readonly TB[]
    readonly dreamSessions: readonly TD[]
    readonly triageSessions: readonly TT[]
    readonly archivedSessionIds: readonly string[]
  },
): {
  readonly bindings: readonly TB[]
  readonly dreamSessions: readonly TD[]
  readonly triageSessions: readonly TT[]
  readonly archivedSessionIds: readonly string[]
} {
  if (!scope.enforced) return input
  if (scope.unresolved || !scope.botId) {
    return { bindings: [], dreamSessions: [], triageSessions: [], archivedSessionIds: [] }
  }
  if (scope.isDreaming) {
    const bindings = input.bindings.filter((b) => b.botId === scope.botId)
    const dreamSessions = input.dreamSessions.filter((s) => s.botId === scope.botId)
    const triageSessions = input.triageSessions.filter((s) => s.botId === scope.botId)
    const allowedIds = new Set<string>([
      ...bindings.map((b) => b.sessionId),
      ...dreamSessions.map((s) => s.sessionId),
      ...triageSessions.map((s) => s.sessionId),
    ])
    return {
      bindings,
      dreamSessions,
      triageSessions,
      archivedSessionIds: input.archivedSessionIds.filter((id) => allowedIds.has(id)),
    }
  }
  if (scope.chatType === 'p2p') {
    const bindings = scope.sessionId
      ? input.bindings.filter((b) => b.sessionId === scope.sessionId)
      : []
    const allowedIds = new Set(bindings.map((b) => b.sessionId))
    return {
      bindings,
      dreamSessions: [],
      triageSessions: [],
      archivedSessionIds: input.archivedSessionIds.filter((id) => allowedIds.has(id)),
    }
  }
  if (scope.chatId) {
    const bindings = input.bindings.filter((b) => b.chatId === scope.chatId)
    const allowedIds = new Set(bindings.map((b) => b.sessionId))
    return {
      bindings,
      dreamSessions: [],
      triageSessions: [],
      archivedSessionIds: input.archivedSessionIds.filter((id) => allowedIds.has(id)),
    }
  }
  const bindings = input.bindings.filter((b) => b.botId === scope.botId)
  const allowedIds = new Set(bindings.map((b) => b.sessionId))
  return {
    bindings,
    dreamSessions: [],
    triageSessions: [],
    archivedSessionIds: input.archivedSessionIds.filter((id) => allowedIds.has(id)),
  }
}

export function filterEventsForCliScope(
  scope: ResolvedCliCallerScope,
  events: readonly LarkAuditEvent[],
): LarkAuditEvent[] {
  if (!scope.enforced) return [...events]
  if (scope.unresolved || !scope.botId) return []
  return events.filter((e) => {
    if (e.botId !== scope.botId) return false
    if (!scope.isDreaming && scope.chatId) {
      return e.chatId === scope.chatId
    }
    return true
  })
}

export function filterGroupsForCliScope(
  scope: ResolvedCliCallerScope,
  groups: readonly LarkGroupView[],
): LarkGroupView[] {
  if (!scope.enforced) return [...groups]
  if (scope.unresolved || !scope.botId) return []
  return groups.filter((g) => g.botId === scope.botId)
}

export function assertCliGroupReadScope(
  scope: ResolvedCliCallerScope,
  params: { readonly botId: string; readonly chatId: string; readonly requireSameChat: boolean },
): LarkApiResponse | undefined {
  if (!scope.enforced) return undefined
  if (scope.unresolved || !scope.botId || params.botId !== scope.botId) {
    return ok(
      {
        ok: false,
        code: 'cross_scope_group_forbidden',
        error: `当前会话仅允许读取所属数字伙伴 "${scope.botId ?? ''}" 的群信息，禁止跨伙伴查询`,
      },
      403,
    )
  }
  if (
    params.requireSameChat &&
    !scope.isDreaming &&
    scope.chatId &&
    params.chatId !== scope.chatId
  ) {
    return ok(
      {
        ok: false,
        code: 'cross_scope_group_forbidden',
        error: `当前会话仅允许查询所在群聊 "${scope.chatId}" 的成员列表，禁止跨群枚举成员`,
      },
      403,
    )
  }
  return undefined
}

function maskStringRecord(
  record: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!record) return undefined
  const masked: Record<string, string> = {}
  for (const key of Object.keys(record)) {
    masked[key] = REDACTED_SECRET_MASK
  }
  return masked
}

function maskSensitiveObjectValues(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || value === undefined) return value
  if (Array.isArray(value)) {
    return value.map((item) => maskSensitiveObjectValues(item, depth + 1))
  }
  if (typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_RE.test(key) && typeof val === 'string' && val.length > 0) {
      out[key] = REDACTED_SECRET_MASK
    } else if (val && typeof val === 'object') {
      out[key] = maskSensitiveObjectValues(val, depth + 1)
    } else {
      out[key] = val
    }
  }
  return out
}

/**
 * Masks environment variable values on a single runtime profile for Admin CLI
 * sessions so API keys/secrets cannot leak into chat LLM context while preserving key names.
 */
export function maskRuntimeProfileForAdminCli(
  profile: RuntimeProfileSummary,
): RuntimeProfileSummary & { readonly hasSecret?: boolean } {
  const envKeys = profile.env ? Object.keys(profile.env) : []
  const hasSecret =
    envKeys.length > 0 || Boolean(profile.secretEnvKeys && profile.secretEnvKeys.length > 0)
  return {
    ...profile,
    ...(profile.env ? { env: maskStringRecord(profile.env) } : {}),
    ...(hasSecret ? { hasSecret: true } : {}),
  }
}

/**
 * Masks environment variable values on runtime profiles for Admin CLI sessions
 * so API keys/secrets cannot leak into chat LLM context while preserving key names.
 */
export function maskRuntimeProfilesForAdminCli(
  profiles: readonly RuntimeProfileSummary[],
): Array<RuntimeProfileSummary & { readonly hasSecret?: boolean }> {
  return profiles.map(maskRuntimeProfileForAdminCli)
}

export function maskIdentityToolForAdminCli(tool: IdentityToolConfig): IdentityToolConfig {
  return {
    ...tool,
    ...(tool.extraEnv ? { extraEnv: maskStringRecord(tool.extraEnv) } : {}),
    ...(tool.serviceIdentityOverride
      ? { serviceIdentityOverride: maskStringRecord(tool.serviceIdentityOverride) }
      : {}),
    ...(tool.pluginConfig
      ? {
          pluginConfig: maskSensitiveObjectValues(tool.pluginConfig) as Record<string, unknown>,
        }
      : {}),
    ...(tool.credentialHelperCommand
      ? { credentialHelperCommand: redactSecretsAndPii(tool.credentialHelperCommand) }
      : {}),
  }
}

/**
 * Masks `extraEnv`, `serviceIdentityOverride`, and secret fields in `pluginConfig`
 * when returning `GET /identity/config` to an Admin CLI session.
 */
export function maskIdentityConfigForAdminCli(config: IdentitySandboxConfig): IdentitySandboxConfig {
  return {
    ...config,
    tools: config.tools.map(maskIdentityToolForAdminCli),
  }
}

/** Helper exported for tests & route handlers parsing request body cleanly. */
export { bodyRecord }
