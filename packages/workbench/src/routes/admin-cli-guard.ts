import type { LarkBotConfig } from '@workmate/channel-lark'
import type { LarkBridgeManager } from '../bridge-manager.js'
import type { LarkApiRequest, LarkApiResponse } from '../http-api.js'

const ALLOWED_ADMIN_CLI_TRIGGERS = new Set(['p2p', 'mention', 'active-thread'])

export type AdminCliErrorCode =
  | 'admin_cli_session_required'
  | 'admin_cli_unresolved_session'
  | 'admin_cli_no_active_turn'
  | 'admin_cli_control_disabled'
  | 'admin_cli_trigger_forbidden'
  | 'admin_cli_not_admin'
  | 'admin_cli_approval_unavailable'
  | 'admin_cli_approval_denied'
  | 'admin_cli_privilege_escalation_forbidden'

export interface AdminCliPrincipal {
  readonly sessionId: string
  readonly botId: string
  readonly senderOpenId: string
}

export type AdminCliAccessOutcome =
  | { readonly ok: true; readonly principal: AdminCliPrincipal }
  | { readonly ok: false; readonly response: LarkApiResponse }

export interface DestructiveApprovalDescriptor {
  readonly toolName: string
  readonly reason: string
}

function deny(code: AdminCliErrorCode, error: string, extra?: Record<string, unknown>): LarkApiResponse {
  return {
    status: 403,
    payload: {
      ok: false,
      code,
      error,
      ...(extra ?? {}),
    },
  }
}

/**
 * Evaluates whether an interactive Agent CLI session is authorized to execute
 * console-admin operations. Strictly fail-closed across 5 invariants:
 * 1. Valid canonical session context (`X-Workmate-Session-Id` / external session).
 * 2. Live executing turn context (`ExecutingTurnContext`) exists on the server.
 * 3. Session's bot is enabled and explicitly opted in via `adminCliControlEnabled === true`.
 * 4. Turn was explicitly triggered by human interaction (`p2p` | `mention` | `active-thread`),
 *    never passive listener, substitute, peer-collab, peer-ask, schedule, reminder, or dreaming.
 * 5. Every message in the executing turn/batch came from a human user in `bot.adminUsers`.
 */
export function evaluateAdminCliAccess(
  manager: LarkBridgeManager,
  request: Pick<LarkApiRequest, 'sessionId' | 'externalSessionId'>,
): AdminCliAccessOutcome {
  const rawSessionId = request.sessionId?.trim() || undefined
  const extSessionId = request.externalSessionId?.trim() || undefined

  if (!rawSessionId && !extSessionId) {
    return {
      ok: false,
      response: deny(
        'admin_cli_session_required',
        '该控制台管理接口仅允许 Owner 网页会话、本机终端运维凭证，或已开启管理权限的管理员交互会话调用',
      ),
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
        }

  const canonicalSessionId = identity.canonicalSessionId?.trim()
  if (identity.unresolved || !canonicalSessionId) {
    return {
      ok: false,
      response: deny(
        'admin_cli_unresolved_session',
        '无法解析当前会话上下文，已拒绝执行控制台管理操作',
      ),
    }
  }

  const execTurn = manager.inbound?.getExecutingTurnContext?.(canonicalSessionId)
  if (!execTurn) {
    return {
      ok: false,
      response: deny(
        'admin_cli_no_active_turn',
        '仅允许在人类管理员发起的活跃交互回合内执行控制台管理操作',
      ),
    }
  }

  const bot = manager.store?.getBot?.(execTurn.botId)
  if (!bot || !bot.enabled || !bot.adminCliControlEnabled) {
    return {
      ok: false,
      response: deny(
        'admin_cli_control_disabled',
        '当前数字伙伴未开启「允许管理员通过 CLI 管理控制台」权限开关，请在控制台「权限与代答」中为主力运维伙伴开启',
      ),
    }
  }

  if (!execTurn.trigger || !ALLOWED_ADMIN_CLI_TRIGGERS.has(execTurn.trigger)) {
    return {
      ok: false,
      response: deny(
        'admin_cli_trigger_forbidden',
        '仅限管理员直接 @、私聊或活跃话题触发的交互回合执行控制台管理操作，禁止在监听、代答或智能体协作回合中执行',
      ),
    }
  }

  if (execTurn.senderType !== 'user' || execTurn.batchAllHuman === false) {
    return {
      ok: false,
      response: deny(
        'admin_cli_not_admin',
        '仅数字伙伴管理员（adminUsers）可在会话中调用控制台管理 CLI',
      ),
    }
  }

  const senders =
    execTurn.batchSenderOpenIds && execTurn.batchSenderOpenIds.length > 0
      ? execTurn.batchSenderOpenIds
      : execTurn.senderOpenId?.trim()
        ? [execTurn.senderOpenId.trim()]
        : []

  if (
    senders.length === 0 ||
    bot.adminUsers.length === 0 ||
    !senders.every((openId) => bot.adminUsers.includes(openId))
  ) {
    return {
      ok: false,
      response: deny(
        'admin_cli_not_admin',
        '仅数字伙伴管理员（adminUsers）可在会话中调用控制台管理 CLI',
      ),
    }
  }

  return {
    ok: true,
    principal: {
      sessionId: canonicalSessionId,
      botId: bot.id,
      senderOpenId: execTurn.senderOpenId?.trim() || senders[0]!,
    },
  }
}

/**
 * Enforces live Feishu human-admin approval before allowing an Admin CLI Agent
 * session to perform irreversible / destructive console mutations.
 */
export async function requireDestructiveAdminCliApproval(
  manager: LarkBridgeManager,
  principal: AdminCliPrincipal,
  descriptor: DestructiveApprovalDescriptor,
  signal?: AbortSignal,
): Promise<LarkApiResponse | undefined> {
  if (typeof manager.agentRequestApproval !== 'function') {
    return deny(
      'admin_cli_approval_unavailable',
      '当前实例不支持飞书高危审批卡片，已拒绝在会话内执行不可逆控制台操作（请在控制台网页或本机终端执行）',
    )
  }

  const result = await manager.agentRequestApproval(
    {
      sessionId: principal.sessionId,
      toolName: descriptor.toolName,
      reason: descriptor.reason,
      ...(signal ? { signal } : {}),
    },
    { enforceCliScope: true },
  )

  if (result.outcome !== 'allowed-once') {
    return deny(
      'admin_cli_approval_denied',
      `该高危控制台操作未获得管理员审批确认（${result.outcome}），已取消执行`,
      { outcome: result.outcome },
    )
  }

  manager.store?.recordEvent?.({
    botId: principal.botId,
    sessionId: principal.sessionId,
    kind: 'lifecycle',
    summary: `管理员已审批通过会话内高危 CLI 操作：${descriptor.toolName}（${descriptor.reason}）`,
  })
  return undefined
}

function normalizeOpenIdList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const set = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      set.add(item.trim())
    }
  }
  return [...set].sort()
}

function normalizeProfileOpenIds(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const set = new Set<string>()
  for (const item of raw) {
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      const openId = (item as { openId?: unknown }).openId
      if (typeof openId === 'string' && openId.trim()) {
        set.add(openId.trim())
      }
    }
  }
  return [...set].sort()
}

function sameSortedIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Prevents an Admin CLI Agent session from escalating privileges by toggling
 * `adminCliControlEnabled` or modifying `adminUsers` / `adminUserProfiles`.
 */
export function checkAdminCliBotPrivilegeEscalation(
  prevBot: LarkBotConfig | undefined,
  body: Record<string, unknown>,
): LarkApiResponse | undefined {
  if (!prevBot) {
    if (body.adminCliControlEnabled === true) {
      return deny(
        'admin_cli_privilege_escalation_forbidden',
        '禁止在 Agent 会话中开启「允许管理员通过 CLI 管理控制台」权限开关，请在控制台网页或本机终端操作',
      )
    }
    const requestedAdmins = normalizeOpenIdList(body.adminUsers)
    const requestedProfiles = normalizeProfileOpenIds(body.adminUserProfiles)
    if (
      (requestedAdmins && requestedAdmins.length > 0) ||
      (requestedProfiles && requestedProfiles.length > 0)
    ) {
      return deny(
        'admin_cli_privilege_escalation_forbidden',
        '禁止在 Agent 会话中自定义 adminUsers 列表，新智能体将自动继承创建人管理员身份',
      )
    }
    return undefined
  }

  if (
    'adminCliControlEnabled' in body &&
    Boolean(body.adminCliControlEnabled) !== Boolean(prevBot.adminCliControlEnabled)
  ) {
    return deny(
      'admin_cli_privilege_escalation_forbidden',
      '禁止在 Agent 会话中修改「允许管理员通过 CLI 管理控制台」权限开关，请在控制台网页或本机终端操作',
    )
  }

  const prevAdmins = [...new Set(prevBot.adminUsers.map((id) => id.trim()).filter(Boolean))].sort()
  if ('adminUsers' in body) {
    const nextAdmins = normalizeOpenIdList(body.adminUsers)
    if (!nextAdmins || !sameSortedIds(prevAdmins, nextAdmins)) {
      return deny(
        'admin_cli_privilege_escalation_forbidden',
        '禁止在 Agent 会话中修改数字伙伴管理员（adminUsers）名单，请在控制台网页或本机终端操作',
      )
    }
  }

  if ('adminUserProfiles' in body) {
    const prevSet = new Set(prevAdmins)
    const nextProfileIds = normalizeProfileOpenIds(body.adminUserProfiles)
    if (!nextProfileIds || nextProfileIds.some((id) => !prevSet.has(id))) {
      return deny(
        'admin_cli_privilege_escalation_forbidden',
        '禁止在 Agent 会话中修改数字伙伴管理员（adminUsers）名单，请在控制台网页或本机终端操作',
      )
    }
  }

  return undefined
}
