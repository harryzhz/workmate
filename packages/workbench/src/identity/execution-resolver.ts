import type { LarkContactRequest } from '@workmate/channel-lark'
import { SessionIdentityError, type ResolvedCliSessionIdentity } from '../agent-tool-facade.js'
import type { ExecutingTurnContext } from '../inbound/turn-state-registry.js'
import type { IdentityAdapterRegistry } from './adapter-registry.js'
import type { IdentityRepo } from './identity-repo.js'
import type { IdentityPluginManifest, PluginToolDriver } from './plugin-protocol.js'
import { lookupQuestionIdentity, pinQuestionUnionId, type QuestionMember } from './question-member.js'
import { ensureMemberSandboxDirs } from './sandbox-fs.js'
import { classifyExecutingTurnActor } from './turn-actor.js'
import type {
  AutomationSessionIdentityContext,
  IdentityResolutionErrorCode,
  IdentityResolutionSource,
  IdentityResolveResult,
  IdentitySandboxConfig,
  IdentityToolConfig,
  MemberIdentityRecord,
  MemberIdentityView,
  MemberToolGrantRecord,
} from './types.js'

export interface ResolveExecutionIdentityInput {
  readonly toolName: string
  readonly args?: readonly string[]
  readonly sessionId?: string
  readonly externalSessionId?: string
  readonly isHostOperator?: boolean
  readonly signal?: AbortSignal
}

export interface SessionIdentityInspectionResult {
  readonly enabled: boolean
  readonly resolved: boolean
  readonly source?: IdentityResolutionSource
  readonly unionId?: string
  readonly member?: MemberIdentityView
  readonly tools: readonly { readonly name: string; readonly mode: string; readonly enabled: boolean }[]
}

export interface IdentityExecutionResolverHost {
  readonly dataDir: string
  readonly repo: IdentityRepo
  readonly registry: IdentityAdapterRegistry
  readonly plugins: PluginToolDriver
  getConfig(): IdentitySandboxConfig
  findMember(unionIdOrSlug: string): MemberIdentityRecord | undefined
  ensureMember(input: { readonly unionId: string; readonly displayName?: string }): MemberIdentityView
  getMemberView(unionIdOrSlug: string): MemberIdentityView | undefined
  resolveCanonicalMemberId(input: {
    readonly botId?: string
    readonly openId?: string
    readonly unionId?: string
    readonly displayName?: string
  }): { readonly unionId?: string; readonly displayName?: string }
  resolveCliSessionIdentity(
    rawSessionId?: string,
    externalSessionId?: string,
  ): ResolvedCliSessionIdentity
  getExecutingTurnContext(sessionId: string): ExecutingTurnContext | undefined
  resolveQuestionMember?(sessionId: string, turn: ExecutingTurnContext): QuestionMember | undefined
  resolveAutomationSessionContext?(sessionId: string): AutomationSessionIdentityContext | undefined
  getBotAdminUsers?(
    botId: string,
  ): { readonly botName?: string; readonly adminUsers: readonly string[] } | undefined
  /** With expectedAppId, require a live match and return the actual open ID even without a union ID. */
  resolveUserUnionId?(
    botId: string,
    openId: string,
    expectedAppId?: string,
    request?: LarkContactRequest,
  ): Promise<{ readonly openId?: string; readonly unionId?: string; readonly displayName?: string } | undefined>
}

interface MemberResolveContext {
  readonly questionTurn?: ExecutingTurnContext
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityView
  readonly source?: IdentityResolutionSource
  readonly sessionId: string
  readonly botId?: string
  readonly chatId?: string
  readonly args?: readonly string[]
  readonly signal?: AbortSignal
}

interface NonHumanResolveOptions {
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly sessionId: string
  readonly botId?: string
  readonly chatId?: string
  readonly args?: readonly string[]
  readonly signal?: AbortSignal
  readonly missingAdminHint?: string
}

type ToolGateResult =
  | { readonly done: true; readonly result: IdentityResolveResult }
  | { readonly done: false; readonly tool: IdentityToolConfig }

type SessionIdGateResult =
  | { readonly done: true; readonly result: IdentityResolveResult }
  | { readonly done: false; readonly sessionId: string }

type ManifestLoadResult =
  | { readonly ok: true; readonly manifest?: IdentityPluginManifest }
  | { readonly ok: false; readonly result: IdentityResolveResult }

type GrantCheckResult =
  | { readonly ok: true; readonly grant?: MemberToolGrantRecord; readonly isLinked: boolean }
  | { readonly ok: false; readonly result: IdentityResolveResult }

function toMemberSummary(member: MemberIdentityView): {
  readonly unionId: string
  readonly slug: string
  readonly displayName: string
} {
  return {
    unionId: member.unionId,
    slug: member.slug,
    displayName: member.displayName,
  }
}

function toolSignal(turn: ExecutingTurnContext, request?: AbortSignal): AbortSignal | undefined {
  if (!turn.questionMember || !turn.cancelSignal) return request
  return request ? AbortSignal.any([request, turn.cancelSignal]) : turn.cancelSignal
}

export class IdentityExecutionResolver {
  constructor(private readonly host: IdentityExecutionResolverHost) {}

  async resolveForExecution(input: ResolveExecutionIdentityInput): Promise<IdentityResolveResult> {
    const config = this.host.getConfig()
    const toolGate = this.resolveConfiguredTool(input.toolName.trim(), config)
    if (toolGate.done) return toolGate.result

    const sessionGate = await this.resolveExecutionSessionId(toolGate.tool, input)
    if (sessionGate.done) return sessionGate.result

    const executingTurn = this.host.getExecutingTurnContext(sessionGate.sessionId)
    if (!executingTurn) {
      return this.resolveAutomationOrNonHumanTurn({
        config,
        tool: toolGate.tool,
        sessionId: sessionGate.sessionId,
        ...(input.args ? { args: input.args } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
      })
    }

    return this.resolveExecutingTurnActor({
      config,
      tool: toolGate.tool,
      sessionId: sessionGate.sessionId,
      executingTurn,
      ...(input.args ? { args: input.args } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  /**
   * Inspects the effective member identity for the current CLI session (`workmate identity me`)
   * using the exact same human, bot-listener admin, schedule/reminder creator, and dreaming rules.
   */
  async inspectSessionIdentity(input: {
    readonly signal?: AbortSignal
    readonly sessionId?: string
    readonly externalSessionId?: string
  }): Promise<SessionIdentityInspectionResult> {
    const config = this.host.getConfig()
    const tools = config.tools.map((t) => ({ name: t.name, mode: t.mode, enabled: t.enabled }))
    let identity: ResolvedCliSessionIdentity
    try {
      identity = this.host.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    } catch {
      return this.buildSessionInspectionResult(config, tools)
    }
    const sessionId = identity.canonicalSessionId
    if (!sessionId) {
      return this.buildSessionInspectionResult(config, tools)
    }

    const turn = this.host.getExecutingTurnContext(sessionId)
    const match = turn
      ? await this.resolveInspectTurnActor(sessionId, turn, toolSignal(turn, input.signal))
      : await this.resolveInspectAutomationActor(sessionId)
    if (turn?.questionMember && (!match || !this.questionIsCurrent(sessionId, turn, match.unionId, input.signal))) {
      return this.buildSessionInspectionResult(config, tools)
    }
    return this.buildSessionInspectionResult(config, tools, match ?? this.resolveConfiguredServiceIdentity(config))
  }

  isGhToolAuthorized(unionId: string, config: IdentitySandboxConfig): boolean {
    const ghTool = config.tools.find((t) => t.mode === 'gh' && t.enabled)
    if (!ghTool) return false
    return this.isMemberToolGrantSatisfied(unionId, ghTool, config)
  }

  private resolveConfiguredTool(rawToolName: string, config: IdentitySandboxConfig): ToolGateResult {
    if (!config.enabled) {
      return { done: true, result: { allowed: true, passthrough: true, toolName: rawToolName } }
    }
    const tool = config.tools.find((t) => t.name === rawToolName)
    if (!tool) {
      return {
        done: true,
        result: this.denyAndAudit({
          toolName: rawToolName,
          code: 'tool_not_configured',
          message: `工具 "${rawToolName}" 未在成员身份沙箱清单中配置。`,
        }),
      }
    }
    if (!tool.enabled) {
      return { done: true, result: { allowed: true, passthrough: true, toolName: tool.name } }
    }
    return { done: false, tool }
  }

  private async resolveExecutionSessionId(
    tool: IdentityToolConfig,
    input: ResolveExecutionIdentityInput,
  ): Promise<SessionIdGateResult> {
    let identity: ResolvedCliSessionIdentity
    try {
      identity = this.host.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        done: true,
        result: this.denyAndAudit({
          toolName: tool.name,
          code:
            err instanceof SessionIdentityError
              ? 'session_identity_mismatch'
              : 'missing_session_context',
          message: msg,
          ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        }),
      }
    }

    if (!identity.provided) {
      if (input.isHostOperator) {
        return { done: true, result: { allowed: true, passthrough: true, toolName: tool.name } }
      }
      const anonymous = await this.maybeAllowAnonymousTool(tool, input.args, undefined, input.signal)
      if (anonymous) return { done: true, result: anonymous }
      return {
        done: true,
        result: this.denyAndAudit({
          toolName: tool.name,
          code: 'missing_session_context',
          message: `拦截 "${tool.name}"：缺少有效会话身份上下文，拒绝回退宿主机默认凭证。`,
        }),
      }
    }

    if (identity.unresolved || !identity.canonicalSessionId) {
      const anonymous = await this.maybeAllowAnonymousTool(
        tool,
        input.args,
        { ...(identity.rawSessionId ? { sessionId: identity.rawSessionId } : {}) },
        input.signal,
      )
      if (anonymous) return { done: true, result: anonymous }
      return {
        done: true,
        result: this.denyAndAudit({
          toolName: tool.name,
          code: 'missing_session_context',
          message: `拦截 "${tool.name}"：无法解析会话 "${identity.rawSessionId ?? ''}"，已按 fail-closed 拒绝。`,
          ...(identity.rawSessionId ? { sessionId: identity.rawSessionId } : {}),
        }),
      }
    }

    return { done: false, sessionId: identity.canonicalSessionId }
  }

  // This exception belongs only to the identity sandbox. Schedules, reminders and peer
  // delegation must still see a bot turn, even when the original requester is an admin.
  private async resolveToolActor(sessionId: string, turn: ExecutingTurnContext, signal?: AbortSignal) {
    const actor = classifyExecutingTurnActor(turn)
    if (actor.kind === 'non_human' && turn.questionMember) {
      if (signal?.aborted) return actor
      const member = this.host.resolveQuestionMember?.(sessionId, turn)
      if (!member) return actor
      if (!member.unionId) {
        // Missing identity data is different from verifying this user has no union ID.
        const failed = { kind: 'question_lookup_failed' } as const
        const lookup = this.host.resolveUserUnionId
        if (!turn.larkAppId || !lookup) return failed
        let live
        try {
          live = await lookupQuestionIdentity(signal, request =>
            lookup(turn.botId, member.openId, turn.larkAppId, request))
        } catch {
          return signal?.aborted ? actor : failed
        }
        if (signal?.aborted) return actor
        if (live?.openId !== member.openId) return failed
        if (this.host.getExecutingTurnContext(sessionId) !== turn ||
            this.host.resolveQuestionMember?.(sessionId, turn) !== member ||
            !pinQuestionUnionId(member, live.unionId)) return actor
      }
      const unionId = member.unionId ?? `open:${member.openId}`
      return { kind: 'member', source: 'question_reply', unionId, displayName: undefined } as const
    }
    if (actor.kind !== 'human') return actor
    const resolved = await this.resolveCanonicalMemberIdAsync({
      botId: turn.botId, openId: actor.openId, unionId: actor.unionId, displayName: actor.displayName,
    })
    return { kind: 'member', source: actor.source, ...resolved } as const
  }

  private questionIsCurrent(
    sessionId: string, turn: ExecutingTurnContext, unionId: string, signal?: AbortSignal,
  ): boolean {
    if (signal?.aborted || turn.cancelSignal?.aborted || this.host.getExecutingTurnContext(sessionId) !== turn) return false
    const member = this.host.resolveQuestionMember?.(sessionId, turn)
    return !!member && (member.unionId ?? `open:${member.openId}`) === unionId
  }

  private async resolveExecutingTurnActor(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly sessionId: string
    readonly executingTurn: ExecutingTurnContext
    readonly args?: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<IdentityResolveResult> {
    const { config, tool, sessionId, executingTurn, args } = options
    const signal = toolSignal(executingTurn, options.signal)
    const classified = await this.resolveToolActor(sessionId, executingTurn, signal)
    if (classified.kind === 'ambiguous_batch') {
      return this.denyAndAudit({
        toolName: tool.name,
        code: 'ambiguous_batch_sender',
        message: '本轮合并了多位发送人的消息，已按 fail-closed 拦截身份工具调用；请由单人重新发送指令。',
        sessionId,
        botId: executingTurn.botId,
        chatId: executingTurn.chatId,
      })
    }

    if (classified.kind === 'pure_bot_listener') {
      return this.resolveBotAdminForExecution({
        config,
        tool,
        botId: executingTurn.botId,
        chatId: executingTurn.chatId,
        sessionId,
        source: 'bot_listener_admin',
        ...(args ? { args } : {}),
        ...(signal ? { signal } : {}),
      })
    }

    if (classified.kind === 'question_lookup_failed') {
      return this.denyAndAudit({
        toolName: tool.name, code: 'missing_sender_identity',
        sessionId, botId: executingTurn.botId, chatId: executingTurn.chatId,
        message: '当前应用的成员身份查询失败，已拒绝执行工具。',
      })
    }

    if (classified.kind === 'non_human') {
      if (executingTurn.questionMember) {
        return this.denyExpiredQuestion({ tool, sessionId, botId: executingTurn.botId, chatId: executingTurn.chatId })
      }
      return this.resolveNonHumanTurn({
        config,
        tool,
        sessionId,
        botId: executingTurn.botId,
        chatId: executingTurn.chatId,
        ...(args ? { args } : {}),
        ...(signal ? { signal } : {}),
      })
    }

    if (!classified.unionId) {
      return this.denyAndAudit({
        toolName: tool.name,
        code: 'missing_sender_identity',
        message: '当前轮次缺少可识别的发送人身份，已按 fail-closed 拦截。',
        sessionId,
        botId: executingTurn.botId,
        chatId: executingTurn.chatId,
      })
    }

    return this.resolveForMember({
      config,
      tool,
      unionId: classified.unionId,
      ...(classified.source === 'question_reply' ? { questionTurn: executingTurn } : {}),
      ...(classified.displayName ? { displayName: classified.displayName } : {}),
      source: classified.source,
      sessionId,
      botId: executingTurn.botId,
      chatId: executingTurn.chatId,
      ...(args ? { args } : {}),
      ...(signal ? { signal } : {}),
    })
  }

  private async resolveInspectAutomationActor(
    sessionId: string,
  ): Promise<{ readonly source: IdentityResolutionSource; readonly unionId: string } | undefined> {
    const automation = this.host.resolveAutomationSessionContext?.(sessionId)
    if (!automation) return undefined
    const picked = await this.pickAutomationMemberCandidate(automation)
    return picked ? { source: picked.source, unionId: picked.unionId } : undefined
  }

  private async resolveInspectTurnActor(
    sessionId: string,
    executingTurn: ExecutingTurnContext,
    signal?: AbortSignal,
  ): Promise<{ readonly source: IdentityResolutionSource; readonly unionId: string } | undefined> {
    const classified = await this.resolveToolActor(sessionId, executingTurn, signal)
    if (classified.kind === 'member') {
      return classified.unionId ? { source: classified.source, unionId: classified.unionId } : undefined
    }
    if (classified.kind === 'pure_bot_listener') {
      const admin = await this.pickBotAdminCandidate(executingTurn.botId)
      return admin ? { source: 'bot_listener_admin', unionId: admin.unionId } : undefined
    }
    return undefined
  }

  private resolveConfiguredServiceIdentity(
    config: IdentitySandboxConfig,
  ): { readonly source: IdentityResolutionSource; readonly unionId: string } | undefined {
    if (!config.allowNonHumanServiceIdentity || !config.serviceIdentityUnionId) return undefined
    const svcMember = this.host.findMember(config.serviceIdentityUnionId)
    return {
      source: 'service_identity',
      unionId: svcMember?.unionId ?? config.serviceIdentityUnionId,
    }
  }

  private buildSessionInspectionResult(
    config: IdentitySandboxConfig,
    tools: SessionIdentityInspectionResult['tools'],
    match?: { readonly source: IdentityResolutionSource; readonly unionId: string },
  ): SessionIdentityInspectionResult {
    if (!match) {
      return { enabled: config.enabled, resolved: false, tools }
    }
    const member = this.host.getMemberView(match.unionId)
    return {
      enabled: config.enabled,
      resolved: true,
      source: match.source,
      unionId: match.unionId,
      ...(member ? { member } : {}),
      tools,
    }
  }

  private async maybeAllowAnonymousTool(
    tool: IdentityToolConfig,
    args: readonly string[] | undefined,
    meta?: { readonly sessionId?: string; readonly botId?: string; readonly chatId?: string },
    signal?: AbortSignal,
  ): Promise<IdentityResolveResult | undefined> {
    const adapter = this.host.registry.get(tool.mode)
    if (!adapter.resolveAnonymous) return undefined
    let outcome
    try {
      outcome = await adapter.resolveAnonymous({
        tool,
        ...(args ? { args } : {}),
        ...(signal ? { signal } : {}),
      })
    } catch {
      // Fail closed whenever an anonymous adapter probe errors or times out.
      return undefined
    }
    if (!outcome) return undefined
    this.host.repo.recordAudit({
      toolName: tool.name,
      action: 'resolve',
      outcome: 'allowed',
      reason: outcome.reason,
      ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
      ...(meta?.botId ? { botId: meta.botId } : {}),
      ...(meta?.chatId ? { chatId: meta.chatId } : {}),
    })
    return {
      allowed: true,
      source: outcome.source,
      toolName: tool.name,
      envSet: outcome.env.envSet,
      envUnset: outcome.env.envUnset,
      prependArgs: outcome.env.prependArgs,
    }
  }

  private async resolveCanonicalMemberIdAsync(input: {
    readonly botId?: string
    readonly openId?: string
    readonly unionId?: string
    readonly displayName?: string
  }): Promise<{ readonly unionId?: string; readonly displayName?: string }> {
    const sync = this.host.resolveCanonicalMemberId(input)
    if (sync.unionId && !sync.unionId.startsWith('open:')) {
      return sync
    }
    const cleanOpen = input.openId?.trim()
    const cleanBot = input.botId?.trim()
    if (cleanBot && cleanOpen && this.host.resolveUserUnionId) {
      const live = await this.host.resolveUserUnionId(cleanBot, cleanOpen).catch(() => undefined)
      if (live?.unionId?.trim()) {
        const displayName = input.displayName?.trim() || live.displayName?.trim() || sync.displayName
        return {
          unionId: live.unionId.trim(),
          ...(displayName ? { displayName } : {}),
        }
      }
    }
    return sync
  }

  private isMemberToolGrantSatisfied(
    unionId: string,
    tool: IdentityToolConfig,
    config: IdentitySandboxConfig = this.host.getConfig(),
    manifest?: IdentityPluginManifest,
  ): boolean {
    if (!this.host.registry.isAuthRequired(tool, manifest)) return true
    if (this.host.registry.isLinkedOnlyTool(tool, manifest)) {
      const deps = this.host.registry.getDependencies(tool, manifest)
      return deps.every((depName) => {
        const depTool = config.tools.find((t) => t.name === depName)
        if (!depTool || this.host.registry.isAuthRequired(depTool)) {
          return this.host.repo.getGrant(unionId, depName)?.status === 'authorized'
        }
        return true
      })
    }
    return this.host.repo.getGrant(unionId, tool.name)?.status === 'authorized'
  }

  private async pickBotAdminCandidate(
    botId: string | undefined,
    tool?: IdentityToolConfig,
  ): Promise<{ readonly unionId: string; readonly displayName?: string } | undefined> {
    const cleanBotId = botId?.trim()
    if (!cleanBotId || !this.host.getBotAdminUsers) return undefined
    const botInfo = this.host.getBotAdminUsers(cleanBotId)
    if (!botInfo || botInfo.adminUsers.length === 0) return undefined

    const seen = new Set<string>()
    const candidates: Array<{ readonly unionId: string; readonly displayName?: string }> = []
    for (const rawAdmin of botInfo.adminUsers) {
      const resolved = await this.resolveBotAdminEntry(cleanBotId, rawAdmin.trim())
      if (!resolved?.unionId || seen.has(resolved.unionId)) continue
      seen.add(resolved.unionId)
      const stored = this.host.repo.getMember(resolved.unionId)
      if (stored && stored.status !== 'active') continue
      const displayName = resolved.displayName || stored?.displayName
      candidates.push({
        unionId: resolved.unionId,
        ...(displayName ? { displayName } : {}),
      })
    }

    if (candidates.length === 0) return undefined
    if (tool) {
      const authorizedAdmin = candidates.find((c) => this.isMemberToolGrantSatisfied(c.unionId, tool))
      if (authorizedAdmin) return authorizedAdmin
    }
    return candidates[0]
  }

  private async resolveBotAdminEntry(
    botId: string,
    trimmedAdminKey: string,
  ): Promise<{ readonly unionId?: string; readonly displayName?: string } | undefined> {
    if (!trimmedAdminKey) return undefined
    const existingByKey = this.host.findMember(trimmedAdminKey)
    if (existingByKey) {
      return { unionId: existingByKey.unionId, displayName: existingByKey.displayName }
    }
    if (trimmedAdminKey.startsWith('on_')) {
      return { unionId: trimmedAdminKey }
    }
    return this.resolveCanonicalMemberIdAsync({ botId, openId: trimmedAdminKey })
  }

  private async pickAutomationMemberCandidate(
    automation: AutomationSessionIdentityContext,
    tool?: IdentityToolConfig,
  ): Promise<
    | {
        readonly unionId: string
        readonly displayName?: string
        readonly source: IdentityResolutionSource
      }
    | undefined
  > {
    if (automation.kind === 'schedule' && automation.runAsUnionId?.trim()) {
      const raw = automation.runAsUnionId.trim()
      const matched = this.host.findMember(raw)
      return {
        unionId: matched ? matched.unionId : raw,
        ...(matched?.displayName ? { displayName: matched.displayName } : {}),
        source: 'schedule_run_as',
      }
    }

    if (
      (automation.kind === 'schedule' || automation.kind === 'reminder') &&
      (automation.creatorUnionId?.trim() || automation.creatorOpenId?.trim())
    ) {
      const matchedByUnion = automation.creatorUnionId?.trim()
        ? this.host.findMember(automation.creatorUnionId.trim())
        : undefined
      const resolved = matchedByUnion
        ? { unionId: matchedByUnion.unionId, displayName: matchedByUnion.displayName }
        : await this.resolveCanonicalMemberIdAsync({
            ...(automation.botId ? { botId: automation.botId } : {}),
            ...(automation.creatorUnionId ? { unionId: automation.creatorUnionId } : {}),
            ...(automation.creatorOpenId ? { openId: automation.creatorOpenId } : {}),
            ...(automation.creatorName ? { displayName: automation.creatorName } : {}),
          })
      if (resolved.unionId) {
        return {
          unionId: resolved.unionId,
          ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
          source: automation.kind === 'schedule' ? 'schedule_creator' : 'reminder_creator',
        }
      }
    }

    if (automation.botId) {
      const admin = await this.pickBotAdminCandidate(automation.botId, tool)
      if (admin) {
        const source: IdentityResolutionSource =
          automation.kind === 'schedule'
            ? 'schedule_bot_admin'
            : automation.kind === 'reminder'
              ? 'reminder_bot_admin'
              : 'dreaming_bot_admin'
        return { ...admin, source }
      }
    }

    return undefined
  }

  private async resolveAutomationOrNonHumanTurn(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly sessionId: string
    readonly args?: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<IdentityResolveResult> {
    const { config, tool, sessionId, args, signal } = options
    const automation = this.host.resolveAutomationSessionContext?.(sessionId)
    if (!automation) {
      return this.resolveNonHumanTurn({
        config,
        tool,
        sessionId,
        ...(args ? { args } : {}),
        ...(signal ? { signal } : {}),
      })
    }

    const picked = await this.pickAutomationMemberCandidate(automation, tool)
    if (picked) {
      return this.resolveForMember({
        config,
        tool,
        unionId: picked.unionId,
        ...(picked.displayName ? { displayName: picked.displayName } : {}),
        source: picked.source,
        sessionId,
        ...(automation.botId ? { botId: automation.botId } : {}),
        ...(automation.chatId ? { chatId: automation.chatId } : {}),
        ...(args ? { args } : {}),
        ...(signal ? { signal } : {}),
      })
    }

    return this.resolveNonHumanTurn({
      config,
      tool,
      sessionId,
      ...(automation.botId ? { botId: automation.botId } : {}),
      ...(automation.chatId ? { chatId: automation.chatId } : {}),
      ...(args ? { args } : {}),
      ...(signal ? { signal } : {}),
      missingAdminHint: automation.botId
        ? this.formatMissingAdminHint(automation.botId, tool.name, automation.kind)
        : undefined,
    })
  }

  private async resolveBotAdminForExecution(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly botId: string
    readonly chatId?: string
    readonly sessionId: string
    readonly source: IdentityResolutionSource
    readonly args?: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<IdentityResolveResult> {
    const { config, tool, botId, chatId, sessionId, source, args, signal } = options
    const admin = await this.pickBotAdminCandidate(botId, tool)
    if (admin) {
      return this.resolveForMember({
        config,
        tool,
        unionId: admin.unionId,
        ...(admin.displayName ? { displayName: admin.displayName } : {}),
        source,
        sessionId,
        botId,
        ...(chatId ? { chatId } : {}),
        ...(args ? { args } : {}),
        ...(signal ? { signal } : {}),
      })
    }
    return this.resolveNonHumanTurn({
      config,
      tool,
      sessionId,
      botId,
      ...(chatId ? { chatId } : {}),
      ...(args ? { args } : {}),
      ...(signal ? { signal } : {}),
      missingAdminHint: this.formatMissingAdminHint(botId, tool.name, 'listener'),
    })
  }

  private formatMissingAdminHint(
    botId: string,
    toolName: string,
    kind: 'schedule' | 'reminder' | 'dreaming' | 'listener',
  ): string {
    const botName = this.host.getBotAdminUsers?.(botId)?.botName || botId
    const label =
      kind === 'listener'
        ? '机器人监听'
        : kind === 'schedule'
          ? '定时任务'
          : kind === 'reminder'
            ? '提醒'
            : '夜间整理'
    return `智能体「${botName}」未配置有效管理员（adminUsers），无法为${label}轮次解析 "${toolName}" 身份；请在智能体配置中添加管理员或显式配置服务身份。`
  }

  private async resolveNonHumanTurn(options: NonHumanResolveOptions): Promise<IdentityResolveResult> {
    const { config, tool, sessionId, botId, chatId, args, signal } = options
    if (!config.allowNonHumanServiceIdentity) {
      return this.allowAnonymousOrDenyNonHuman(
        options,
        `定时任务或非真人轮次默认禁止调用 "${tool.name}"（fail-closed）；如需放行请显式配置服务身份。`,
      )
    }
    if (tool.serviceIdentityOverride && Object.keys(tool.serviceIdentityOverride).length > 0) {
      this.host.repo.recordAudit({
        toolName: tool.name,
        action: 'resolve',
        outcome: 'allowed',
        reason: 'service_identity_override',
        sessionId,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
      })
      return {
        allowed: true,
        source: 'service_identity',
        toolName: tool.name,
        envSet: { ...tool.serviceIdentityOverride },
        envUnset: [...(tool.stripEnvKeys ?? [])],
        prependArgs: [...(tool.prependArgs ?? [])],
      }
    }
    if (config.serviceIdentityUnionId) {
      const matched = this.host.findMember(config.serviceIdentityUnionId)
      return this.resolveForMember({
        config,
        tool,
        unionId: matched ? matched.unionId : config.serviceIdentityUnionId,
        ...(matched?.displayName ? { displayName: matched.displayName } : {}),
        source: 'service_identity',
        sessionId,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
        ...(args ? { args } : {}),
        ...(signal ? { signal } : {}),
      })
    }
    return this.allowAnonymousOrDenyNonHuman(
      options,
      `已开启非真人服务身份开关，但未给 "${tool.name}" 或全局配置具体服务身份，已拒绝执行。`,
    )
  }

  private async allowAnonymousOrDenyNonHuman(
    options: NonHumanResolveOptions,
    defaultMessage: string,
  ): Promise<IdentityResolveResult> {
    const { tool, sessionId, botId, chatId, args, signal, missingAdminHint } = options
    const anonymous = await this.maybeAllowAnonymousTool(
      tool,
      args,
      {
        sessionId,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
      },
      signal,
    )
    if (anonymous) return anonymous
    return this.denyAndAudit({
      toolName: tool.name,
      code: 'non_human_turn_denied',
      message: missingAdminHint ?? defaultMessage,
      sessionId,
      ...(botId ? { botId } : {}),
      ...(chatId ? { chatId } : {}),
    })
  }

  private async resolveForMember(options: {
    readonly questionTurn?: ExecutingTurnContext
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly unionId: string
    readonly displayName?: string
    readonly source?: IdentityResolutionSource
    readonly sessionId: string
    readonly botId?: string
    readonly chatId?: string
    readonly args?: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<IdentityResolveResult> {
    const { config, tool, unionId, displayName, source, sessionId, botId, chatId, args, signal } =
      options
    if (options.questionTurn && !this.questionIsCurrent(sessionId, options.questionTurn, unionId, signal)) {
      return this.denyExpiredQuestion(options)
    }
    const member = this.host.ensureMember({
      unionId,
      ...(displayName ? { displayName } : {}),
    })
    if (member.status !== 'active') {
      return this.denyAndAudit({
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: tool.name,
        code: 'member_disabled',
        message: `成员 "${member.displayName || member.slug}" 的身份沙箱已停用。`,
        sessionId,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
      })
    }

    const ctx: MemberResolveContext = {
      questionTurn: options.questionTurn,
      config,
      tool,
      member,
      ...(source ? { source } : {}),
      sessionId,
      ...(botId ? { botId } : {}),
      ...(chatId ? { chatId } : {}),
      ...(args ? { args } : {}),
      ...(signal ? { signal } : {}),
    }

    const manifestStep = await this.loadPluginManifestForExecution(ctx)
    if (!manifestStep.ok) return manifestStep.result

    if (ctx.questionTurn && !this.questionIsCurrent(sessionId, ctx.questionTurn, unionId, signal)) {
      return this.denyExpiredQuestion(ctx)
    }
    const grantStep = this.checkMemberToolGrant(ctx, manifestStep.manifest)
    if (!grantStep.ok) return grantStep.result

    return this.resolveMemberToolEnv(ctx, grantStep.grant, grantStep.isLinked, manifestStep.manifest)
  }

  private async loadPluginManifestForExecution(
    ctx: MemberResolveContext,
  ): Promise<ManifestLoadResult> {
    if (ctx.tool.mode !== 'plugin') {
      return { ok: true }
    }
    try {
      const manifest = await this.host.plugins.getManifest(ctx.tool, ctx.signal)
      return { ok: true, manifest }
    } catch (err) {
      return { ok: false, result: this.recordMemberResolveError(ctx, 'plugin_failed', err) }
    }
  }

  private checkMemberToolGrant(
    ctx: MemberResolveContext,
    manifest?: IdentityPluginManifest,
  ): GrantCheckResult {
    const { config, tool, member, source, sessionId, botId, chatId } = ctx
    const grant = this.host.repo.getGrant(member.unionId, tool.name)
    const isLinked = this.host.registry.isLinkedOnlyTool(tool, manifest)
    const grantSatisfied = this.isMemberToolGrantSatisfied(member.unionId, tool, config, manifest)
    if (grantSatisfied) {
      return { ok: true, ...(grant ? { grant } : {}), isLinked }
    }

    const deps = this.host.registry.getDependencies(tool, manifest)
    const missingDep = isLinked
      ? deps.find((depName) => this.host.repo.getGrant(member.unionId, depName)?.status !== 'authorized')
      : undefined
    const authTarget = missingDep ?? tool.name
    const authHint = `/auth ${authTarget}`
    this.host.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: tool.name,
      action: 'resolve',
      outcome: 'auth_required',
      reason: `grant_missing_or_${grant?.status ?? 'none'}`,
      sessionId,
      ...(botId ? { botId } : {}),
      ...(chatId ? { chatId } : {}),
    })
    return {
      ok: false,
      result: {
        allowed: false,
        ...(source ? { source } : {}),
        code: 'auth_required',
        toolName: tool.name,
        member: toMemberSummary(member),
        authHint,
        message: `成员 "${member.displayName || member.slug}" 尚未授权 "${tool.name}"。请向机器人发送 ${authHint}（私聊或群内触发后在私聊完成）完成本人授权。`,
      },
    }
  }

  private denyExpiredQuestion(ctx: Pick<MemberResolveContext, 'tool' | 'sessionId' | 'botId' | 'chatId'>) {
    return this.denyAndAudit({
      toolName: ctx.tool.name, sessionId: ctx.sessionId, botId: ctx.botId, chatId: ctx.chatId,
      code: 'non_human_turn_denied', message: '提问所属请求、轮次或成员身份已失效，已拒绝执行工具。',
    })
  }

  private async resolveMemberToolEnv(
    ctx: MemberResolveContext,
    grant: MemberToolGrantRecord | undefined,
    isLinked: boolean,
    manifest?: IdentityPluginManifest,
  ): Promise<IdentityResolveResult> {
    const { config, tool, member, source, sessionId, botId, chatId, args, signal } = ctx
    const paths = ensureMemberSandboxDirs(this.host.dataDir, member.slug)
    try {
      const ghAuthorized =
        tool.mode === 'git' ? this.isGhToolAuthorized(member.unionId, config) : undefined
      const resolved = await this.host.registry.get(tool.mode).resolveEnv({
        config,
        tool,
        member,
        paths,
        ...(args ? { args } : {}),
        ...(ghAuthorized !== undefined ? { ghAuthorized } : {}),
        ...(signal ? { signal } : {}),
      })
      // Tool setup can await a plugin or token exchange. Recheck before any grant write or allowed audit.
      if (ctx.questionTurn) {
        if (!this.questionIsCurrent(sessionId, ctx.questionTurn, member.unionId, signal) ||
            this.host.findMember(member.unionId)?.status !== 'active') return this.denyExpiredQuestion(ctx)
        const current = this.checkMemberToolGrant(ctx, manifest)
        if (!current.ok) return current.result
      }
      this.selfHealLinkedGrantIfNeeded(member, tool, grant, isLinked)
      this.host.repo.recordAudit({
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: tool.name,
        action: 'resolve',
        outcome: 'allowed',
        ...(source && source !== 'human_turn' ? { reason: source } : {}),
        sessionId,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
      })
      return {
        allowed: true,
        ...(source ? { source } : {}),
        toolName: tool.name,
        member: toMemberSummary(member),
        envSet: resolved.envSet,
        envUnset: resolved.envUnset,
        prependArgs: resolved.prependArgs,
      }
    } catch (err) {
      const errorCode: IdentityResolutionErrorCode =
        tool.mode === 'plugin'
          ? 'plugin_failed'
          : tool.mode === 'token-exchange'
            ? 'token_exchange_failed'
            : 'auth_required'
      return this.recordMemberResolveError(ctx, errorCode, err)
    }
  }

  private selfHealLinkedGrantIfNeeded(
    member: MemberIdentityView,
    tool: IdentityToolConfig,
    grant: MemberToolGrantRecord | undefined,
    isLinked: boolean,
  ): void {
    // Self-heal stale non-authorized grant records (e.g. transient `expired` from initial linked verify)
    // once runtime linked token exchange / dependent plugin resolution actually succeeds.
    if (!isLinked || grant?.status === 'authorized') return
    this.host.repo.upsertGrant({
      unionId: member.unionId,
      toolName: tool.name,
      status: 'authorized',
      authMeta: {
        ...(grant?.authMeta?.accountLabel ? { accountLabel: grant.authMeta.accountLabel } : {}),
        lastMessage: `工具 "${tool.name}" 凭证换票成功，已自动恢复授权状态。`,
      },
    })
  }

  private recordMemberResolveError(
    ctx: MemberResolveContext,
    code: IdentityResolutionErrorCode,
    err: unknown,
  ): IdentityResolveResult {
    const { tool, member, source, sessionId, botId, chatId } = ctx
    const detail = err instanceof Error ? err.message : String(err)
    this.host.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: tool.name,
      action: 'resolve',
      outcome: 'error',
      reason: detail.slice(0, 200),
      sessionId,
      ...(botId ? { botId } : {}),
      ...(chatId ? { chatId } : {}),
    })
    return {
      allowed: false,
      ...(source ? { source } : {}),
      code,
      toolName: tool.name,
      member: toMemberSummary(member),
      message: detail,
    }
  }

  private denyAndAudit(input: {
    readonly unionId?: string
    readonly memberSlug?: string
    readonly toolName: string
    readonly code: IdentityResolutionErrorCode
    readonly message: string
    readonly sessionId?: string
    readonly botId?: string
    readonly chatId?: string
  }): IdentityResolveResult {
    this.host.repo.recordAudit({
      ...(input.unionId ? { unionId: input.unionId } : {}),
      ...(input.memberSlug ? { memberSlug: input.memberSlug } : {}),
      toolName: input.toolName,
      action: 'resolve',
      outcome: 'denied',
      reason: input.code,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.chatId ? { chatId: input.chatId } : {}),
    })
    return {
      allowed: false,
      code: input.code,
      toolName: input.toolName,
      message: input.message,
    }
  }
}
