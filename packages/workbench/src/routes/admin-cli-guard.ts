import {
  LarkBotConfigSchema,
  type LarkBotConfig,
  type SubstituteTarget,
} from '@workmate/channel-lark'
import { isProtectedAdminApprovalTool } from '../approval-policy.js'
import type { IdentityToolConfig } from '../identity/types.js'
import type { LarkBridgeManager } from '../bridge-manager.js'
import type { LarkApiRequest, LarkApiResponse } from '../http-api.js'

export { isProtectedAdminApprovalTool }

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
  | 'admin_cli_self_approval_forbidden'
  | 'admin_cli_self_answer_forbidden'

export interface AdminCliPrincipal {
  readonly sessionId: string
  readonly botId: string
  readonly senderOpenId: string
}

export interface EvaluateAdminCliAccessOptions {
  /**
   * When true, passes even if `bot.adminCliControlEnabled === false` so a route
   * with an explicit bootstrap approval gate can verify the remaining 4 invariants.
   */
  readonly allowControlDisabled?: boolean
}

export type AdminCliAccessOutcome =
  | {
      readonly ok: true
      readonly principal: AdminCliPrincipal
      readonly controlDisabled: boolean
    }
  | { readonly ok: false; readonly code: AdminCliErrorCode; readonly response: LarkApiResponse }

export interface DestructiveApprovalDescriptor {
  readonly toolName: string
  readonly reason: string
}

function deny(
  code: AdminCliErrorCode,
  error: string,
  extra?: Record<string, unknown>,
): LarkApiResponse {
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

function failAccess(
  code: AdminCliErrorCode,
  error: string,
): Extract<AdminCliAccessOutcome, { ok: false }> {
  return { ok: false, code, response: deny(code, error) }
}

/**
 * Evaluates whether an interactive Agent CLI session is authorized to execute
 * console-admin operations. Strictly fail-closed across 5 invariants:
 * 1. Valid canonical session context (`X-Workmate-Session-Id` / external session).
 * 2. Live executing turn context (`ExecutingTurnContext`) exists on the server.
 * 3. Session's bot is enabled and opted in via `adminCliControlEnabled === true`
 *    (unless `options.allowControlDisabled` is set for single-field bootstrap).
 * 4. Turn was explicitly triggered by human interaction (`p2p` | `mention` | `active-thread`),
 *    never passive listener, substitute, peer-collab, peer-ask, schedule, reminder, or dreaming.
 * 5. Every message in the executing turn/batch came from a human user in `bot.adminUsers`.
 */
export function evaluateAdminCliAccess(
  manager: LarkBridgeManager,
  request: Pick<LarkApiRequest, 'sessionId' | 'externalSessionId'>,
  options: EvaluateAdminCliAccessOptions = {},
): AdminCliAccessOutcome {
  const rawSessionId = request.sessionId?.trim() || undefined
  const extSessionId = request.externalSessionId?.trim() || undefined

  if (!rawSessionId && !extSessionId) {
    return failAccess(
      'admin_cli_session_required',
      '该控制台管理接口仅允许 Owner 网页会话、本机终端运维凭证，或已开启管理权限的管理员交互会话调用',
    )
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
    return failAccess(
      'admin_cli_unresolved_session',
      '无法解析当前会话上下文，已拒绝执行控制台管理操作',
    )
  }

  const execTurn = manager.inbound?.getExecutingTurnContext?.(canonicalSessionId)
  if (!execTurn) {
    return failAccess(
      'admin_cli_no_active_turn',
      '仅允许在人类管理员发起的活跃交互回合内执行控制台管理操作',
    )
  }

  const bot = manager.store?.getBot?.(execTurn.botId)
  if (!bot || !bot.enabled) {
    return failAccess(
      'admin_cli_control_disabled',
      '当前数字伙伴不存在或已停用，已拒绝执行控制台管理操作',
    )
  }
  if (!bot.adminCliControlEnabled && !options.allowControlDisabled) {
    return failAccess(
      'admin_cli_control_disabled',
      '当前数字伙伴未开启「允许管理员通过 CLI 管理控制台」权限开关，请由管理员发送 /admin-cli on 或在控制台开启',
    )
  }

  if (!execTurn.trigger || !ALLOWED_ADMIN_CLI_TRIGGERS.has(execTurn.trigger)) {
    return failAccess(
      'admin_cli_trigger_forbidden',
      '仅限管理员直接 @、私聊或活跃话题触发的交互回合执行控制台管理操作，禁止在监听、代答或智能体协作回合中执行',
    )
  }

  if (execTurn.senderType !== 'user' || execTurn.batchAllHuman === false) {
    return failAccess(
      'admin_cli_not_admin',
      '仅数字伙伴管理员（adminUsers）可在会话中调用控制台管理 CLI',
    )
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
    return failAccess(
      'admin_cli_not_admin',
      '仅数字伙伴管理员（adminUsers）可在会话中调用控制台管理 CLI',
    )
  }

  return {
    ok: true,
    controlDisabled: !bot.adminCliControlEnabled,
    principal: {
      sessionId: canonicalSessionId,
      botId: bot.id,
      senderOpenId: execTurn.senderOpenId?.trim() || senders[0]!,
    },
  }
}

/**
 * Enforces live Feishu human-admin approval before allowing an Admin CLI Agent
 * session to perform sensitive / irreversible console mutations.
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

  if (
    result.outcome !== 'allowed-once' ||
    result.grantScope === 'session' ||
    result.autoApproved === true
  ) {
    return deny(
      'admin_cli_approval_denied',
      result.grantScope === 'session' || result.autoApproved === true
        ? '该高危控制台操作仅支持逐次人工审批（allow_once），禁止通过本会话缓存自动放行'
        : `该高危控制台操作未获得管理员审批确认（${result.outcome}），已取消执行`,
      {
        outcome: result.outcome,
        ...(result.grantScope ? { grantScope: result.grantScope } : {}),
        ...(result.autoApproved !== undefined ? { autoApproved: result.autoApproved } : {}),
      },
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

/**
 * Shared SSOT predicate for privileged console callers across scope-restricted
 * endpoints (`/memory`, `/reminders`, `/schedules`, `/agent/schedules`):
 * Web Owner, Host Terminal Operator, or an authorized Admin CLI Agent session.
 */
export function isPrivilegedConsoleCaller(
  manager: LarkBridgeManager,
  request: Pick<LarkApiRequest, 'sessionId' | 'externalSessionId'>,
  auth: {
    readonly isOwnerWebSession: boolean
    readonly isHostOperator: boolean
    readonly isAdminCliSession: boolean
    readonly isCliAuthenticated: boolean
  },
): boolean {
  if (auth.isOwnerWebSession || auth.isHostOperator || auth.isAdminCliSession) {
    return true
  }
  return auth.isCliAuthenticated && evaluateAdminCliAccess(manager, request).ok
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

export interface BotPrivilegeApprovalOptions {
  /**
   * True for manual `POST /bots` with caller-supplied `larkAppId`/`larkAppSecret`,
   * which automatically trusts that external Feishu app's creator as bot admin.
   */
  readonly manualCredentials?: boolean
  /**
   * Whether a create-flow request actually creates a new bot (default `true`).
   * Set to `false` for `POST /collab-teams/create` when all members reuse existing bots.
   */
  readonly createsNewBot?: boolean
}

/**
 * Resolves whether an Admin CLI bot create/update payload introduces or mutates
 * privileged bot permissions (`adminCliControlEnabled`, `adminUsers`, `adminUserProfiles`,
 * or manual external Feishu credentials), evaluated strictly against the actual
 * persisted semantics of `buildDefaultNewBotSettings` / `LarkBotConfigSchema` + `upsertBot`.
 * Returns a live Feishu approval descriptor when confirmation is required.
 */
export function resolveAdminCliBotPrivilegeApproval(
  prevBot: LarkBotConfig | undefined,
  body: Record<string, unknown>,
  options: BotPrivilegeApprovalOptions = {},
): DestructiveApprovalDescriptor | undefined {
  if (!prevBot) {
    const createsNewBot = options.createsNewBot !== false
    const effectiveAdminCli = createsNewBot
      ? body.adminCliControlEnabled !== false
      : body.adminCliControlEnabled === true
    const changes: string[] = []
    if (options.manualCredentials === true) {
      changes.push('手动接入外部飞书应用凭证（将自动信任该应用创建人为管理员）')
    }
    if (effectiveAdminCli) {
      changes.push(
        body.adminCliControlEnabled === true
          ? '显式开启 CLI 控制台管理权限'
          : '默认开启 CLI 控制台管理权限',
      )
    }
    const requestedAdmins = normalizeOpenIdList(body.adminUsers)
    const requestedProfiles = normalizeProfileOpenIds(body.adminUserProfiles)
    if (
      (requestedAdmins && requestedAdmins.length > 0) ||
      (requestedProfiles && requestedProfiles.length > 0)
    ) {
      changes.push('指定自定义管理员名单（adminUsers）')
    }
    if (changes.length === 0) return undefined
    const targetName =
      (typeof body.name === 'string' && body.name.trim()) ||
      (typeof body.teamName === 'string' && body.teamName.trim()) ||
      (typeof body.id === 'string' && body.id.trim()) ||
      '新数字伙伴'
    return {
      toolName: 'console-admin:update-bot-permissions',
      reason: `新建/导入「${targetName}」涉及管理权限：${changes.join('、')}`,
    }
  }

  // Evaluate against the exact persisted state produced by `LarkBotConfigSchema` + `upsertBot`
  // so omitting `adminCliControlEnabled` or `adminUsers` on a full-replace PUT/POST cannot
  // silently disable admin CLI control or wipe configured admins.
  const changes: string[] = []
  if (
    typeof body.larkAppId === 'string' &&
    body.larkAppId.trim() &&
    body.larkAppId.trim() !== prevBot.larkAppId
  ) {
    changes.push('更换绑定的飞书应用凭证（larkAppId）')
  }
  const nextAdminCli =
    'adminCliControlEnabled' in body && body.adminCliControlEnabled !== undefined
      ? Boolean(body.adminCliControlEnabled)
      : false
  if (nextAdminCli !== Boolean(prevBot.adminCliControlEnabled)) {
    changes.push(nextAdminCli ? '开启 CLI 控制台管理权限' : '关闭 CLI 控制台管理权限')
  }

  const prevAdmins = [...new Set(prevBot.adminUsers.map((id) => id.trim()).filter(Boolean))].sort()
  let nextAdmins: string[] | undefined
  if (Array.isArray(body.adminUsers)) {
    nextAdmins = normalizeOpenIdList(body.adminUsers)
  } else if ('adminUsers' in body && body.adminUsers !== undefined) {
    nextAdmins = undefined
  } else if (Array.isArray(body.adminUserProfiles)) {
    nextAdmins = normalizeProfileOpenIds(body.adminUserProfiles)
  } else {
    nextAdmins = []
  }

  let adminsChanged = false
  if (!nextAdmins || !sameSortedIds(prevAdmins, nextAdmins)) {
    adminsChanged = true
    changes.push(
      nextAdmins && nextAdmins.length === 0 && prevAdmins.length > 0
        ? '清空管理员名单（adminUsers）'
        : '修改管理员名单（adminUsers）',
    )
  }

  if (!adminsChanged && 'adminUserProfiles' in body && body.adminUserProfiles !== undefined) {
    const prevSet = new Set(prevAdmins)
    const nextProfileIds = normalizeProfileOpenIds(body.adminUserProfiles)
    if (!nextProfileIds || nextProfileIds.some((id) => !prevSet.has(id))) {
      changes.push('修改管理员资料（adminUserProfiles）')
    }
  }

  if (changes.length === 0) return undefined
  return {
    toolName: 'console-admin:update-bot-permissions',
    reason: `修改数字伙伴「${prevBot.name}」（${prevBot.id}）管理权限：${changes.join('、')}`,
  }
}

function normalizeProfilesForBootstrapDiff(
  profiles: readonly SubstituteTarget[],
  allowedIds: readonly string[],
): SubstituteTarget[] {
  const idSet = new Set(allowedIds)
  return profiles
    .filter((p) => {
      if (!idSet.has(p.openId)) return false
      const isPlaceholder = p.name === p.openId && !p.avatarUrl && !p.email && !p.note
      return !isPlaceholder
    })
    .sort((a, b) => a.openId.localeCompare(b.openId))
}

function normalizeBotForBootstrapDiff(bot: LarkBotConfig, liveAvatarUrl?: string): unknown {
  const normalizedAvatar =
    !bot.avatarUrl && liveAvatarUrl ? liveAvatarUrl : bot.avatarUrl
  return {
    ...bot,
    avatarUrl: normalizedAvatar,
    adminCliControlEnabled: false,
    adminUsersInitialized: undefined,
    allowedUserProfiles: normalizeProfilesForBootstrapDiff(
      bot.allowedUserProfiles,
      bot.allowedUsers,
    ),
    adminUserProfiles: normalizeProfilesForBootstrapDiff(
      bot.adminUserProfiles,
      bot.adminUsers,
    ),
    substituteMode: {
      ...bot.substituteMode,
      senderProfiles: normalizeProfilesForBootstrapDiff(
        bot.substituteMode.senderProfiles,
        bot.substituteMode.senderOpenIds,
      ),
    },
  }
}

/**
 * Checks whether a `PUT /bots/:botId` payload exclusively flips
 * `adminCliControlEnabled` from `false` to `true` without bundling any other
 * configuration edits. Enables human-confirmed bootstrap out of a disabled state.
 */
export function resolveAdminCliBootstrapApproval(
  prevBot: LarkBotConfig | undefined,
  body: Record<string, unknown>,
  options: { readonly liveAvatarUrl?: string } = {},
): DestructiveApprovalDescriptor | undefined {
  if (!prevBot || prevBot.adminCliControlEnabled !== false) return undefined
  if (body.adminCliControlEnabled !== true) return undefined

  if (
    typeof body.larkAppSecret === 'string' &&
    body.larkAppSecret.trim() !== '' &&
    body.larkAppSecret !== prevBot.larkAppSecret
  ) {
    return undefined
  }

  const nonIdKeys = Object.keys(body).filter((k) => k !== 'id')
  if (nonIdKeys.length === 1 && nonIdKeys[0] === 'adminCliControlEnabled') {
    return {
      toolName: 'console-admin:enable-admin-cli',
      reason: `为数字伙伴「${prevBot.name}」（${prevBot.id}）开启「允许管理员通过 CLI 管理控制台」权限开关`,
    }
  }

  const candidate: Record<string, unknown> = {
    ...body,
    id: prevBot.id,
    larkAppSecret: prevBot.larkAppSecret,
  }
  if (!candidate.avatarUrl && prevBot.avatarUrl) {
    candidate.avatarUrl = prevBot.avatarUrl
  }
  const parsed = LarkBotConfigSchema.safeParse(candidate)
  if (!parsed.success || parsed.data.adminCliControlEnabled !== true) {
    return undefined
  }

  const prevNorm = stableJson(normalizeBotForBootstrapDiff(prevBot, options.liveAvatarUrl))
  const nextNorm = stableJson(normalizeBotForBootstrapDiff(parsed.data, options.liveAvatarUrl))
  if (prevNorm !== nextNorm) {
    return undefined
  }

  return {
    toolName: 'console-admin:enable-admin-cli',
    reason: `为数字伙伴「${prevBot.name}」（${prevBot.id}）开启「允许管理员通过 CLI 管理控制台」权限开关`,
  }
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(',')}}`
}

function isPluginToolPayload(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  return (
    rec.mode === 'plugin' ||
    rec.plugin !== undefined ||
    rec.pluginArgs !== undefined ||
    rec.pluginTimeoutMs !== undefined ||
    rec.pluginConfig !== undefined
  )
}

/**
 * Returns a live Feishu approval descriptor whenever an Admin CLI Agent session
 * registers or mutates an executable `mode: "plugin"` identity tool adapter.
 */
export function resolveAdminCliIdentityPluginUpsertApproval(
  prevTool: IdentityToolConfig | undefined,
  candidate: Record<string, unknown>,
): DestructiveApprovalDescriptor | undefined {
  if (!isPluginToolPayload(candidate) && prevTool?.mode !== 'plugin') {
    return undefined
  }
  if (
    prevTool &&
    prevTool.mode === 'plugin' &&
    candidate.mode === 'plugin' &&
    stableJson(prevTool) === stableJson(candidate)
  ) {
    return undefined
  }
  const toolName =
    (typeof candidate.name === 'string' && candidate.name.trim()) || prevTool?.name || 'unknown'
  const pluginRef =
    (typeof candidate.plugin === 'string' && candidate.plugin.trim()) ||
    prevTool?.plugin ||
    undefined
  const action = prevTool?.mode === 'plugin' ? '修改' : '注册'
  return {
    toolName: 'console-admin:mutate-identity-plugin',
    reason: `${action}可执行身份插件工具 "${toolName}"${pluginRef ? `（plugin=${pluginRef}）` : ''}`,
  }
}

export function resolveAdminCliIdentityPluginConfigPatchApproval(
  prevTools: readonly IdentityToolConfig[],
  rawNextTools: unknown,
): DestructiveApprovalDescriptor | undefined {
  if (!Array.isArray(rawNextTools)) return undefined
  const prevMap = new Map(prevTools.map((t) => [t.name, t]))
  const seenPrevPlugins = new Set<string>()
  const descriptions: string[] = []

  for (const item of rawNextTools) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const name = typeof rec.name === 'string' ? rec.name.trim() : ''
    const prev = name ? prevMap.get(name) : undefined
    if (prev?.mode === 'plugin') seenPrevPlugins.add(prev.name)
    const approval = resolveAdminCliIdentityPluginUpsertApproval(prev, rec)
    if (approval) descriptions.push(approval.reason)
  }

  const removedPlugins: string[] = []
  for (const prev of prevTools) {
    if (prev.mode === 'plugin' && !seenPrevPlugins.has(prev.name)) {
      removedPlugins.push(prev.name)
    }
  }
  if (removedPlugins.length > 0) {
    descriptions.push(`移除可执行身份插件工具 "${removedPlugins.join('、')}"`)
  }

  if (descriptions.length === 0) return undefined
  return {
    toolName: 'console-admin:mutate-identity-plugin',
    reason: descriptions.join('；'),
  }
}
