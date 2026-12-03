import { SessionIdentityError, type ResolvedCliSessionIdentity } from '../agent-tool-facade.js'
import type { ExecutingTurnContext } from '../inbound/turn-state-registry.js'
import type { BridgeDatabase } from '../storage/database.js'
import {
  AuthAutoCompleter,
  type AuthAutoCompleterOptions,
  type WatchPendingAuthInput,
} from './auth-auto-completer.js'
import { IdentityAuthFlow, type LarkAppBootstrapCredentials } from './auth-flow.js'
import { IdentityRepo, type ListIdentityAuditOptions } from './identity-repo.js'
import {
  deriveMemberSlug,
  ensureMemberSandboxDirs,
  getMemberSandboxPaths,
  resetMemberSandboxFiles,
  resolveIdentitiesRoot,
} from './sandbox-fs.js'
import {
  resolveIdentityShimsDir,
  syncIdentityShims,
  type SyncIdentityShimsReport,
} from './shim-installer.js'
import {
  ToolAdapterEngine,
  defaultSandboxCommandRunner,
  isToolAuthRequired,
  resolveToolResetSubpaths,
  syncSandboxGitConfig,
  type SandboxCommandRunner,
} from './tool-adapters.js'
import {
  IdentitySandboxConfigSchema,
  IdentityToolConfigSchema,
  MemberGitRuleSchema,
  validateMemberSlug,
  validateToolName,
  type BatchToolAuthBeginItem,
  type BatchToolAuthBeginResult,
  type BatchToolAuthVerifyResult,
  type IdentityAuditEventRecord,
  type IdentityResolutionErrorCode,
  type IdentityResolveResult,
  type IdentitySandboxConfig,
  type IdentityToolConfig,
  type MemberGitRule,
  type MemberIdentityRecord,
  type MemberIdentityStatus,
  type MemberIdentityView,
  type MemberToolGrantRecord,
  type ToolAuthBeginResult,
  type ToolAuthVerifyResult,
} from './types.js'

export interface MemberIdentityServiceHost {
  readonly dataDir: string
  readonly endpointFile: string
  readonly db: BridgeDatabase
  readonly cliEntry?: string
  readonly commandRunner?: SandboxCommandRunner
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly autoComplete?: AuthAutoCompleterOptions
  readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
  resolveCliSessionIdentity(
    rawSessionId?: string,
    externalSessionId?: string,
  ): ResolvedCliSessionIdentity
  getExecutingTurnContext(sessionId: string): ExecutingTurnContext | undefined
  resolveLarkAppCredentials?(botId?: string): LarkAppBootstrapCredentials | undefined
}

export interface ResolveExecutionIdentityInput {
  readonly toolName: string
  readonly sessionId?: string
  readonly externalSessionId?: string
  readonly isHostOperator?: boolean
  readonly signal?: AbortSignal
}

export interface UpsertMemberIdentityInput {
  readonly unionId: string
  readonly slug?: string
  readonly displayName?: string
  readonly gitName?: string
  readonly gitEmail?: string
  readonly gitRules?: readonly MemberGitRule[]
  readonly status?: MemberIdentityStatus
}

export class MemberIdentityService {
  readonly repo: IdentityRepo
  readonly shimsDir: string
  readonly identitiesRoot: string
  private readonly adapters: ToolAdapterEngine
  private readonly authFlow: IdentityAuthFlow
  private readonly autoCompleter: AuthAutoCompleter

  constructor(private readonly host: MemberIdentityServiceHost) {
    this.repo = new IdentityRepo(host.db)
    this.shimsDir = resolveIdentityShimsDir(host.dataDir)
    this.identitiesRoot = resolveIdentitiesRoot(host.dataDir)
    const runner = host.commandRunner ?? defaultSandboxCommandRunner
    this.adapters = new ToolAdapterEngine(this.shimsDir, runner, host.baseEnv ?? process.env)
    this.authFlow = new IdentityAuthFlow(this.adapters, runner)
    this.autoCompleter = new AuthAutoCompleter(
      {
        getToolConfig: (toolName) => this.getConfig().tools.find((t) => t.name === toolName),
        getMemberSlug: (unionId) => this.repo.getMember(unionId)?.slug,
        getGrant: (unionId, toolName) => this.repo.getGrant(unionId, toolName),
        probeComplete: ({ unionId, toolName, signal, commandTimeoutMs }) =>
          this.completeAuth({
            unionIdOrSlug: unionId,
            toolName,
            signal,
            commandTimeoutMs,
            silentPending: true,
          }),
        verifyLinkedTools: async (unionId, sourceToolName, signal) => {
          const member = this.repo.getMember(unionId)
          if (!member) return []
          return this.verifyLinkedTokenExchangeTools(member, signal, sourceToolName)
        },
        ...(host.logger ? { logger: host.logger } : {}),
      },
      host.autoComplete,
    )
  }

  get activeAutoCompleteCount(): number {
    return this.autoCompleter.activeCount
  }

  watchPendingAuth(input: WatchPendingAuthInput): void {
    this.autoCompleter.watch(input)
  }

  getConfig(): IdentitySandboxConfig {
    return this.repo.getConfig()
  }

  syncShims(): SyncIdentityShimsReport {
    return syncIdentityShims({
      dataDir: this.host.dataDir,
      endpointFile: this.host.endpointFile,
      config: this.getConfig(),
      ...(this.host.cliEntry ? { cliEntry: this.host.cliEntry } : {}),
      ...(this.host.logger ? { logger: this.host.logger } : {}),
    })
  }

  updateConfig(patch: Partial<IdentitySandboxConfig>): {
    readonly config: IdentitySandboxConfig
    readonly shims: SyncIdentityShimsReport
  } {
    const current = this.getConfig()
    const next = IdentitySandboxConfigSchema.parse({
      ...current,
      ...patch,
      ...(patch.tools !== undefined ? { tools: patch.tools } : { tools: current.tools }),
    })
    const saved = this.repo.saveConfig(next)
    this.adapters.clearTokenCache()
    const shims = this.syncShims()
    return { config: saved, shims }
  }

  upsertTool(rawTool: unknown): {
    readonly tool: IdentityToolConfig
    readonly config: IdentitySandboxConfig
    readonly shims: SyncIdentityShimsReport
  } {
    const parsed = IdentityToolConfigSchema.parse(rawTool)
    const current = this.getConfig()
    const nextTools = current.tools.filter((t) => t.name !== parsed.name)
    nextTools.push(parsed)
    const { config, shims } = this.updateConfig({ tools: nextTools })
    return { tool: parsed, config, shims }
  }

  removeTool(rawName: string): {
    readonly removed: boolean
    readonly config: IdentitySandboxConfig
    readonly shims: SyncIdentityShimsReport
  } {
    const name = validateToolName(rawName)
    const current = this.getConfig()
    const nextTools = current.tools.filter((t) => t.name !== name)
    const removed = nextTools.length !== current.tools.length
    const { config, shims } = this.updateConfig({ tools: nextTools })
    return { removed, config, shims }
  }

  findMember(unionIdOrSlug: string): MemberIdentityRecord | undefined {
    const clean = unionIdOrSlug.trim()
    if (!clean) return undefined
    return this.repo.getMember(clean) ?? this.repo.getMemberBySlug(clean)
  }

  ensureMember(input: UpsertMemberIdentityInput): MemberIdentityView {
    const cleanUnionId = input.unionId.trim()
    if (!cleanUnionId) {
      throw new Error('unionId is required to provision a member identity sandbox')
    }
    const existing = this.repo.getMember(cleanUnionId)
    let slug: string
    if (input.slug?.trim()) {
      slug = validateMemberSlug(input.slug)
      const conflict = this.repo.getMemberBySlug(slug)
      if (conflict && conflict.unionId !== cleanUnionId) {
        throw new Error(`Member slug "${slug}" is already assigned to another member`)
      }
    } else if (existing) {
      slug = existing.slug
    } else {
      slug = deriveMemberSlug(cleanUnionId, input.displayName, this.repo.listAllSlugs())
    }

    const record = this.repo.upsertMember({
      unionId: cleanUnionId,
      slug,
      displayName: input.displayName?.trim() || existing?.displayName || slug,
      ...(input.gitName !== undefined ? { gitName: input.gitName } : {}),
      ...(input.gitEmail !== undefined ? { gitEmail: input.gitEmail } : {}),
      ...(input.gitRules !== undefined ? { gitRules: input.gitRules } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
    })
    const paths = ensureMemberSandboxDirs(this.host.dataDir, record.slug)

    // Keep sandbox gitconfig synchronized whenever git author info or repo rules change.
    const gitTool = this.getConfig().tools.find((t) => t.mode === 'git')
    if (
      gitTool &&
      (input.gitName !== undefined ||
        input.gitEmail !== undefined ||
        input.gitRules !== undefined)
    ) {
      syncSandboxGitConfig(record, paths, gitTool)
    }

    return this.toMemberView(record)
  }

  upsertMemberGitRule(
    unionIdOrSlug: string,
    rawRule: unknown,
  ): { readonly member: MemberIdentityView; readonly rule: MemberGitRule } {
    const member = this.findMember(unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${unionIdOrSlug}" not found`)
    }
    const rule = MemberGitRuleSchema.parse(rawRule)
    const nextRules = (member.gitRules ?? []).filter((r) => r.id !== rule.id)
    nextRules.push(rule)
    const updated = this.ensureMember({
      unionId: member.unionId,
      gitRules: nextRules,
    })
    return { member: updated, rule }
  }

  removeMemberGitRule(
    unionIdOrSlug: string,
    rawRuleId: string,
  ): { readonly member: MemberIdentityView; readonly removed: boolean } {
    const member = this.findMember(unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${unionIdOrSlug}" not found`)
    }
    const ruleId = rawRuleId.trim()
    if (!ruleId) {
      throw new Error('Git rule id is required')
    }
    const current = member.gitRules ?? []
    const nextRules = current.filter((r) => r.id !== ruleId)
    const removed = nextRules.length !== current.length
    const updated = this.ensureMember({
      unionId: member.unionId,
      gitRules: nextRules,
    })
    return { member: updated, removed }
  }

  listMembers(): MemberIdentityView[] {
    const members = this.repo.listMembers()
    const allGrants = this.repo.listAllGrants()
    const grantsByUnion = new Map<string, MemberToolGrantRecord[]>()
    for (const grant of allGrants) {
      const list = grantsByUnion.get(grant.unionId)
      if (list) list.push(grant)
      else grantsByUnion.set(grant.unionId, [grant])
    }
    return members.map((member) => ({
      ...member,
      sandboxDir: getMemberSandboxPaths(this.host.dataDir, member.slug).rootDir,
      grants: grantsByUnion.get(member.unionId) ?? [],
    }))
  }

  getMemberView(unionIdOrSlug: string): MemberIdentityView | undefined {
    const member = this.findMember(unionIdOrSlug)
    return member ? this.toMemberView(member) : undefined
  }

  resetMember(
    unionIdOrSlug: string,
    toolName?: string,
  ): { readonly member: MemberIdentityView; readonly clearedGrants: number } {
    const member = this.findMember(unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${unionIdOrSlug}" not found`)
    }
    const cleanTool = toolName?.trim() || undefined
    this.autoCompleter.cancelMember(member.unionId)
    if (cleanTool) {
      const tool = this.getConfig().tools.find((t) => t.name === cleanTool)
      const subpaths = tool ? resolveToolResetSubpaths(tool) : undefined
      if (subpaths) {
        resetMemberSandboxFiles(this.host.dataDir, member.slug, subpaths)
      }
      this.adapters.invalidateMemberTokens(member.unionId, cleanTool)
      const clearedGrants = this.repo.deleteGrants(member.unionId, cleanTool)
      this.repo.recordAudit({
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: cleanTool,
        action: 'reset',
        outcome: 'allowed',
        reason: 'single_tool_reset',
      })
      return { member: this.toMemberView(member), clearedGrants }
    }

    resetMemberSandboxFiles(this.host.dataDir, member.slug)
    this.adapters.invalidateMemberTokens(member.unionId)
    const clearedGrants = this.repo.deleteGrants(member.unionId)
    this.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: '*',
      action: 'reset',
      outcome: 'allowed',
      reason: 'full_sandbox_reset',
    })
    return { member: this.toMemberView(member), clearedGrants }
  }

  resolveCanonicalMemberId(input: {
    readonly botId?: string
    readonly openId?: string
    readonly unionId?: string
    readonly displayName?: string
  }): { readonly unionId?: string; readonly displayName?: string } {
    const directUnion = input.unionId?.trim()
    const cleanOpen = input.openId?.trim()
    const looked = cleanOpen ? this.repo.resolveUnionIdFromOpenId(input.botId, cleanOpen) : {}
    const resolvedName = input.displayName?.trim() || looked.name
    if (directUnion) {
      return {
        unionId: directUnion,
        ...(resolvedName ? { displayName: resolvedName } : {}),
      }
    }
    if (!cleanOpen) return {}
    if (looked.unionId) {
      return {
        unionId: looked.unionId,
        ...(resolvedName ? { displayName: resolvedName } : {}),
      }
    }
    // Fallback when tenant/event lacks union_id: namespace by `open:` so it never collides with union_id.
    return {
      unionId: `open:${cleanOpen}`,
      ...(resolvedName ? { displayName: resolvedName } : {}),
    }
  }

  async resolveForExecution(input: ResolveExecutionIdentityInput): Promise<IdentityResolveResult> {
    const rawToolName = input.toolName.trim()
    const config = this.getConfig()
    if (!config.enabled) {
      return { allowed: true, passthrough: true, toolName: rawToolName }
    }

    const tool = config.tools.find((t) => t.name === rawToolName)
    if (!tool) {
      return this.denyAndAudit({
        toolName: rawToolName,
        code: 'tool_not_configured',
        message: `工具 "${rawToolName}" 未在成员身份沙箱清单中配置。`,
      })
    }
    if (!tool.enabled) {
      return { allowed: true, passthrough: true, toolName: tool.name }
    }

    let identity: ResolvedCliSessionIdentity
    try {
      identity = this.host.resolveCliSessionIdentity(input.sessionId, input.externalSessionId)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return this.denyAndAudit({
        toolName: tool.name,
        code:
          err instanceof SessionIdentityError
            ? 'session_identity_mismatch'
            : 'missing_session_context',
        message: msg,
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      })
    }

    if (!identity.provided) {
      if (input.isHostOperator) {
        return { allowed: true, passthrough: true, toolName: tool.name }
      }
      return this.denyAndAudit({
        toolName: tool.name,
        code: 'missing_session_context',
        message: `拦截 "${tool.name}"：缺少有效会话身份上下文，拒绝回退宿主机默认凭证。`,
      })
    }

    if (identity.unresolved || !identity.canonicalSessionId) {
      return this.denyAndAudit({
        toolName: tool.name,
        code: 'missing_session_context',
        message: `拦截 "${tool.name}"：无法解析会话 "${identity.rawSessionId ?? ''}"，已按 fail-closed 拒绝。`,
        ...(identity.rawSessionId ? { sessionId: identity.rawSessionId } : {}),
      })
    }

    const sessionId = identity.canonicalSessionId
    const executingTurn = this.host.getExecutingTurnContext(sessionId)
    if (!executingTurn) {
      return this.resolveNonHumanTurn({
        config,
        tool,
        sessionId,
        ...(input.signal ? { signal: input.signal } : {}),
      })
    }

    const actor = this.extractHumanActorFromTurn(executingTurn)
    if (!actor.ok) {
      return this.denyAndAudit({
        toolName: tool.name,
        code: actor.code,
        message: actor.message,
        sessionId,
        botId: executingTurn.botId,
        chatId: executingTurn.chatId,
      })
    }

    return this.resolveForMember({
      config,
      tool,
      unionId: actor.unionId,
      ...(actor.displayName ? { displayName: actor.displayName } : {}),
      sessionId,
      botId: executingTurn.botId,
      chatId: executingTurn.chatId,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  async beginAuth(input: {
    readonly unionIdOrSlug: string
    readonly toolName: string
    readonly displayName?: string
    readonly botId?: string
    readonly signal?: AbortSignal
  }): Promise<ToolAuthBeginResult> {
    const config = this.getConfig()
    const tool = config.tools.find((t) => t.name === input.toolName.trim())
    if (!tool) {
      throw new Error(`Identity tool "${input.toolName}" is not configured`)
    }
    const existing = this.findMember(input.unionIdOrSlug)
    const member =
      existing ??
      this.ensureMember({
        unionId: input.unionIdOrSlug,
        ...(input.displayName ? { displayName: input.displayName } : {}),
      })
    const paths = ensureMemberSandboxDirs(this.host.dataDir, member.slug)
    const { result, authMeta } = await this.authFlow.beginAuth({
      config,
      tool,
      member,
      paths,
      ...(this.host.resolveLarkAppCredentials
        ? { resolveLarkApp: () => this.host.resolveLarkAppCredentials!(input.botId) }
        : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
    this.repo.upsertGrant({
      unionId: member.unionId,
      toolName: tool.name,
      status: result.status,
      authMeta,
    })
    this.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: tool.name,
      action: 'auth_begin',
      outcome: result.status === 'authorized' ? 'allowed' : 'auth_required',
      reason: result.status,
    })
    return result
  }

  async completeAuth(input: {
    readonly unionIdOrSlug: string
    readonly toolName: string
    readonly token?: string
    readonly commandTimeoutMs?: number
    readonly silentPending?: boolean
    readonly signal?: AbortSignal
  }): Promise<ToolAuthVerifyResult> {
    const config = this.getConfig()
    const tool = config.tools.find((t) => t.name === input.toolName.trim())
    if (!tool) {
      throw new Error(`Identity tool "${input.toolName}" is not configured`)
    }
    const member = this.findMember(input.unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${input.unionIdOrSlug}" not found`)
    }
    if (!input.silentPending) {
      this.autoCompleter.cancelMember(member.unionId)
    }
    const paths = ensureMemberSandboxDirs(this.host.dataDir, member.slug)
    const existingGrant = this.repo.getGrant(member.unionId, tool.name)
    const { result, authMeta } = await this.authFlow.completeAuth({
      config,
      tool,
      member,
      paths,
      ...(existingGrant ? { existingGrant } : {}),
      ...(input.token ? { token: input.token } : {}),
      ...(input.commandTimeoutMs !== undefined ? { commandTimeoutMs: input.commandTimeoutMs } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    })
    if (input.silentPending && !result.authorized) {
      return result
    }
    this.repo.upsertGrant({
      unionId: member.unionId,
      toolName: tool.name,
      status: result.status,
      authMeta,
    })
    this.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: tool.name,
      action: 'auth_complete',
      outcome: result.authorized ? 'allowed' : 'auth_required',
      reason: result.message.slice(0, 160),
    })
    return result
  }

  async verifyAuth(input: {
    readonly unionIdOrSlug: string
    readonly toolName: string
    readonly signal?: AbortSignal
  }): Promise<ToolAuthVerifyResult> {
    const config = this.getConfig()
    const tool = config.tools.find((t) => t.name === input.toolName.trim())
    if (!tool) {
      throw new Error(`Identity tool "${input.toolName}" is not configured`)
    }
    const member = this.findMember(input.unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${input.unionIdOrSlug}" not found`)
    }
    const paths = ensureMemberSandboxDirs(this.host.dataDir, member.slug)
    const { result, authMeta } = await this.authFlow.verifyAuth({
      config,
      tool,
      member,
      paths,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    this.repo.upsertGrant({
      unionId: member.unionId,
      toolName: tool.name,
      status: result.status,
      authMeta,
    })
    this.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: tool.name,
      action: 'auth_verify',
      outcome: result.authorized ? 'allowed' : 'auth_required',
      reason: result.message.slice(0, 160),
    })
    return result
  }

  async beginAuthAll(input: {
    readonly unionIdOrSlug: string
    readonly displayName?: string
    readonly botId?: string
    readonly force?: boolean
    readonly signal?: AbortSignal
  }): Promise<BatchToolAuthBeginResult> {
    const config = this.getConfig()
    const member =
      this.findMember(input.unionIdOrSlug) ??
      this.ensureMember({
        unionId: input.unionIdOrSlug,
        ...(input.displayName ? { displayName: input.displayName } : {}),
      })
    const grantMap = new Map(
      this.repo.listGrantsForMember(member.unionId).map((g) => [g.toolName, g]),
    )
    const enabledTools = config.tools.filter((t) => t.enabled)
    const items: BatchToolAuthBeginItem[] = []
    const toStart: IdentityToolConfig[] = []

    for (const tool of enabledTools) {
      const classified = this.classifyToolForBatchBegin(
        tool,
        member,
        grantMap,
        Boolean(input.force),
      )
      if (classified) items.push(classified)
      else toStart.push(tool)
    }

    const settled = await Promise.allSettled(
      toStart.map((tool) =>
        this.beginAuth({
          unionIdOrSlug: member.unionId,
          toolName: tool.name,
          displayName: member.displayName,
          ...(input.botId ? { botId: input.botId } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      ),
    )

    for (let i = 0; i < toStart.length; i += 1) {
      const tool = toStart[i]!
      const outcome = settled[i]!
      if (outcome.status === 'fulfilled') {
        const res = outcome.value
        items.push({
          kind: res.status === 'authorized' ? 'already_authorized' : 'started',
          toolName: tool.name,
          mode: tool.mode,
          ...(res.verificationUrl ? { verificationUrl: res.verificationUrl } : {}),
          ...(res.userCode ? { userCode: res.userCode } : {}),
          ...(res.deviceCode ? { deviceCode: res.deviceCode } : {}),
          ...(res.completeToken ? { completeToken: res.completeToken } : {}),
          ...(res.expiresAtMs !== undefined ? { expiresAtMs: res.expiresAtMs } : {}),
          message: res.message,
        })
      } else {
        items.push({
          kind: 'failed',
          toolName: tool.name,
          mode: tool.mode,
          message: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        })
      }
    }

    const order = new Map(enabledTools.map((t, idx) => [t.name, idx]))
    items.sort((a, b) => (order.get(a.toolName) ?? 999) - (order.get(b.toolName) ?? 999))

    const startedCount = items.filter((i) => i.kind === 'started').length
    const alreadyAuthorizedCount = items.filter((i) => i.kind === 'already_authorized').length
    const linkedCount = items.filter((i) => i.kind === 'linked').length
    const manualCount = items.filter((i) => i.kind === 'manual').length
    const failedCount = items.filter((i) => i.kind === 'failed').length

    return {
      ok: failedCount === 0 || startedCount > 0,
      unionId: member.unionId,
      memberSlug: member.slug,
      items,
      startedCount,
      alreadyAuthorizedCount,
      linkedCount,
      manualCount,
      failedCount,
    }
  }

  async completeAuthAll(input: {
    readonly unionIdOrSlug: string
    readonly signal?: AbortSignal
  }): Promise<BatchToolAuthVerifyResult> {
    const config = this.getConfig()
    const member = this.findMember(input.unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${input.unionIdOrSlug}" not found`)
    }
    this.autoCompleter.cancelMember(member.unionId)
    const grantMap = new Map(
      this.repo.listGrantsForMember(member.unionId).map((g) => [g.toolName, g]),
    )
    const enabledTools = config.tools.filter((t) => t.enabled)

    const pendingPrimary = enabledTools.filter(
      (tool) =>
        tool.mode !== 'token-exchange' &&
        tool.mode !== 'git' &&
        grantMap.get(tool.name)?.status === 'pending',
    )
    const primaryResults = await this.settleVerifyBatch(member, pendingPrimary, (tool) =>
      this.completeAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    )

    // Auto-verify downstream token-exchange tools whose source tool is now authorized.
    const linkedResults = await this.verifyLinkedTokenExchangeTools(member, input.signal)

    return this.summarizeVerifyBatch(member, [...primaryResults, ...linkedResults], true)
  }

  private async verifyLinkedTokenExchangeTools(
    member: MemberIdentityRecord,
    signal?: AbortSignal,
    onlySourceToolName?: string,
  ): Promise<ToolAuthVerifyResult[]> {
    const enabledTools = this.getConfig().tools.filter((t) => t.enabled)
    const refreshedGrants = new Map(
      this.repo.listGrantsForMember(member.unionId).map((g) => [g.toolName, g]),
    )
    const linkedToVerify = enabledTools.filter(
      (tool) =>
        tool.mode === 'token-exchange' &&
        Boolean(tool.exchangeSourceTool) &&
        (!onlySourceToolName || tool.exchangeSourceTool === onlySourceToolName) &&
        refreshedGrants.get(tool.name)?.status !== 'authorized' &&
        refreshedGrants.get(tool.exchangeSourceTool!)?.status === 'authorized',
    )
    return this.settleVerifyBatch(member, linkedToVerify, (tool) =>
      this.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(signal ? { signal } : {}),
      }),
    )
  }

  async verifyAuthAll(input: {
    readonly unionIdOrSlug: string
    readonly signal?: AbortSignal
  }): Promise<BatchToolAuthVerifyResult> {
    const config = this.getConfig()
    const member = this.findMember(input.unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${input.unionIdOrSlug}" not found`)
    }
    const enabledTools = config.tools.filter((t) => t.enabled)
    const primaryTools = enabledTools.filter((t) => t.mode !== 'token-exchange')
    const exchangeTools = enabledTools.filter((t) => t.mode === 'token-exchange')

    const primaryResults = await this.settleVerifyBatch(member, primaryTools, (tool) =>
      this.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    )
    const exchangeResults = await this.settleVerifyBatch(member, exchangeTools, (tool) =>
      this.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    )
    return this.summarizeVerifyBatch(member, [...primaryResults, ...exchangeResults], false)
  }

  private classifyToolForBatchBegin(
    tool: IdentityToolConfig,
    member: MemberIdentityRecord,
    grantMap: ReadonlyMap<string, MemberToolGrantRecord>,
    force: boolean,
  ): BatchToolAuthBeginItem | undefined {
    const grant = grantMap.get(tool.name)
    if (tool.mode === 'git') {
      const hasAuthor = Boolean(member.gitName?.trim() && member.gitEmail?.trim())
      return hasAuthor
        ? {
            kind: 'already_authorized',
            toolName: tool.name,
            mode: tool.mode,
            ...(member.gitName ? { accountLabel: member.gitName } : {}),
            message: `已配置 Git 提交身份（${member.gitName}）`,
          }
        : {
            kind: 'manual',
            toolName: tool.name,
            mode: tool.mode,
            message: '发送 /auth git <提交者姓名> <提交者邮箱> 配置提交身份',
          }
    }
    if (tool.mode === 'token-exchange' && tool.exchangeSourceTool) {
      const sourceAuthorized = grantMap.get(tool.exchangeSourceTool)?.status === 'authorized'
      return {
        kind: !force && (grant?.status === 'authorized' || sourceAuthorized)
          ? 'already_authorized'
          : 'linked',
        toolName: tool.name,
        mode: tool.mode,
        sourceTool: tool.exchangeSourceTool,
        message: `随 "${tool.exchangeSourceTool}" 授权自动联动换票生效`,
      }
    }
    if (!force && grant?.status === 'authorized') {
      return {
        kind: 'already_authorized',
        toolName: tool.name,
        mode: tool.mode,
        ...(grant.authMeta?.accountLabel ? { accountLabel: grant.authMeta.accountLabel } : {}),
        message: '已授权，无需重复操作',
      }
    }
    const supportsRemoteBegin =
      tool.mode === 'lark-cli' || Boolean(tool.authBeginArgs && tool.authBeginArgs.length > 0)
    if (!supportsRemoteBegin) {
      return {
        kind: 'manual',
        toolName: tool.name,
        mode: tool.mode,
        message: `暂不支持一键远程扫码，在沙箱完成登录后发 /auth verify ${tool.name}`,
      }
    }
    return undefined
  }

  private async settleVerifyBatch(
    member: MemberIdentityRecord,
    tools: readonly IdentityToolConfig[],
    run: (tool: IdentityToolConfig) => Promise<ToolAuthVerifyResult>,
  ): Promise<ToolAuthVerifyResult[]> {
    const settled = await Promise.allSettled(tools.map((tool) => run(tool)))
    return tools.map((tool, idx) => {
      const outcome = settled[idx]!
      if (outcome.status === 'fulfilled') return outcome.value
      return {
        ok: false,
        authorized: false,
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: tool.name,
        status: 'pending',
        message: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
      }
    })
  }

  private summarizeVerifyBatch(
    member: MemberIdentityRecord,
    items: readonly ToolAuthVerifyResult[],
    emptyIsOk: boolean,
  ): BatchToolAuthVerifyResult {
    const authorizedCount = items.filter((r) => r.authorized).length
    const pendingCount = items.filter((r) => !r.authorized && r.status === 'pending').length
    const failedCount = items.filter((r) => !r.authorized && r.status !== 'pending').length
    return {
      ok: items.length === 0 ? emptyIsOk : failedCount === 0 && pendingCount === 0,
      unionId: member.unionId,
      memberSlug: member.slug,
      items,
      authorizedCount,
      pendingCount,
      failedCount,
    }
  }

  /**
   * Mark a tool grant as authorized directly (for manual admin seeding or
   * pre-configured tools without a non-blocking status command).
   */
  markGrantAuthorized(input: {
    readonly unionIdOrSlug: string
    readonly toolName: string
    readonly accountLabel?: string
  }): MemberToolGrantRecord {
    const member = this.findMember(input.unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${input.unionIdOrSlug}" not found`)
    }
    const cleanTool = validateToolName(input.toolName)
    return this.repo.upsertGrant({
      unionId: member.unionId,
      toolName: cleanTool,
      status: 'authorized',
      authMeta: {
        ...(input.accountLabel ? { accountLabel: input.accountLabel } : {}),
        lastMessage: '管理员标记为已授权',
      },
    })
  }

  listAuditEvents(options?: ListIdentityAuditOptions): IdentityAuditEventRecord[] {
    return this.repo.listAuditEvents(options)
  }

  dispose(): void {
    this.autoCompleter.dispose()
    this.adapters.clearTokenCache()
  }

  private toMemberView(record: MemberIdentityRecord): MemberIdentityView {
    return {
      ...record,
      sandboxDir: getMemberSandboxPaths(this.host.dataDir, record.slug).rootDir,
      grants: this.repo.listGrantsForMember(record.unionId),
    }
  }

  private extractHumanActorFromTurn(
    turn: ExecutingTurnContext,
  ):
    | { readonly ok: true; readonly unionId: string; readonly displayName?: string }
    | { readonly ok: false; readonly code: IdentityResolutionErrorCode; readonly message: string } {
    // Reject mixed-sender coalesced batches or cross-sender mid-turn steers immediately.
    const distinctUnionIds = new Set(
      (turn.batchSenderUnionIds ?? []).map((id) => id.trim()).filter(Boolean),
    )
    const distinctOpenIds = new Set(
      (turn.batchSenderOpenIds ?? []).map((id) => id.trim()).filter(Boolean),
    )
    if (distinctUnionIds.size > 1 || distinctOpenIds.size > 1) {
      return {
        ok: false,
        code: 'ambiguous_batch_sender',
        message: '本轮合并了多位发送人的消息，已按 fail-closed 拦截身份工具调用；请由单人重新发送指令。',
      }
    }

    // Peer-collaboration turns (`peer ask` / local handoff) inherit the originating human actor.
    const isPeerDelegated =
      (turn.trigger === 'peer-ask' || turn.trigger === 'peer-collab') &&
      Boolean(turn.originHumanUnionId?.trim() || turn.originHumanOpenId?.trim())

    if (isPeerDelegated) {
      const resolved = this.resolveCanonicalMemberId({
        botId: turn.botId,
        ...(turn.originHumanUnionId ? { unionId: turn.originHumanUnionId } : {}),
        ...(turn.originHumanOpenId ? { openId: turn.originHumanOpenId } : {}),
        ...(turn.originHumanName ? { displayName: turn.originHumanName } : {}),
      })
      if (resolved.unionId) {
        return {
          ok: true,
          unionId: resolved.unionId,
          ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
        }
      }
    }

    if (turn.batchAllHuman === false || (turn.senderType && turn.senderType !== 'user')) {
      return {
        ok: false,
        code: 'non_human_turn_denied',
        message: '当前轮次并非纯真人触发（含机器人或自动事件），已拒绝调用个人身份工具。',
      }
    }

    const resolved = this.resolveCanonicalMemberId({
      botId: turn.botId,
      ...(turn.senderUnionId ? { unionId: turn.senderUnionId } : {}),
      ...(turn.senderOpenId ? { openId: turn.senderOpenId } : {}),
      ...(turn.senderName ? { displayName: turn.senderName } : {}),
    })
    if (!resolved.unionId) {
      return {
        ok: false,
        code: 'missing_sender_identity',
        message: '当前轮次缺少可识别的发送人身份，已按 fail-closed 拦截。',
      }
    }
    return {
      ok: true,
      unionId: resolved.unionId,
      ...(resolved.displayName ? { displayName: resolved.displayName } : {}),
    }
  }

  private async resolveNonHumanTurn(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly sessionId: string
    readonly signal?: AbortSignal
  }): Promise<IdentityResolveResult> {
    const { config, tool, sessionId, signal } = options
    if (!config.allowNonHumanServiceIdentity) {
      return this.denyAndAudit({
        toolName: tool.name,
        code: 'non_human_turn_denied',
        message: `定时任务或非真人轮次默认禁止调用 "${tool.name}"（fail-closed）；如需放行请显式配置服务身份。`,
        sessionId,
      })
    }
    if (tool.serviceIdentityOverride && Object.keys(tool.serviceIdentityOverride).length > 0) {
      this.repo.recordAudit({
        toolName: tool.name,
        action: 'resolve',
        outcome: 'allowed',
        reason: 'service_identity_override',
        sessionId,
      })
      return {
        allowed: true,
        toolName: tool.name,
        envSet: { ...tool.serviceIdentityOverride },
        envUnset: [...(tool.stripEnvKeys ?? [])],
        prependArgs: [...(tool.prependArgs ?? [])],
      }
    }
    if (config.serviceIdentityUnionId) {
      return this.resolveForMember({
        config,
        tool,
        unionId: config.serviceIdentityUnionId,
        sessionId,
        ...(signal ? { signal } : {}),
      })
    }
    return this.denyAndAudit({
      toolName: tool.name,
      code: 'non_human_turn_denied',
      message: `已开启非真人服务身份开关，但未给 "${tool.name}" 或全局配置具体服务身份，已拒绝执行。`,
      sessionId,
    })
  }

  private async resolveForMember(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly unionId: string
    readonly displayName?: string
    readonly sessionId: string
    readonly botId?: string
    readonly chatId?: string
    readonly signal?: AbortSignal
  }): Promise<IdentityResolveResult> {
    const { config, tool, unionId, displayName, sessionId, botId, chatId, signal } = options
    const member = this.ensureMember({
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

    const grant = this.repo.getGrant(member.unionId, tool.name)
    const sourceGrant =
      tool.mode === 'token-exchange' && tool.exchangeSourceTool
        ? this.repo.getGrant(member.unionId, tool.exchangeSourceTool)
        : undefined
    const grantSatisfied =
      grant?.status === 'authorized' || sourceGrant?.status === 'authorized'

    if (isToolAuthRequired(tool) && !grantSatisfied) {
      const authTarget =
        tool.mode === 'token-exchange' && tool.exchangeSourceTool
          ? tool.exchangeSourceTool
          : tool.name
      const authHint = `/auth ${authTarget}`
      this.repo.recordAudit({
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
        allowed: false,
        code: 'auth_required',
        toolName: tool.name,
        member: {
          unionId: member.unionId,
          slug: member.slug,
          displayName: member.displayName,
        },
        authHint,
        message: `成员 "${member.displayName || member.slug}" 尚未授权 "${tool.name}"。请向机器人发送 ${authHint}（私聊或群内触发后在私聊完成）完成本人授权。`,
      }
    }

    const paths = ensureMemberSandboxDirs(this.host.dataDir, member.slug)
    try {
      const resolved = await this.adapters.resolveToolEnv({
        config,
        tool,
        member,
        paths,
        ...(signal ? { signal } : {}),
      })
      this.repo.recordAudit({
        unionId: member.unionId,
        memberSlug: member.slug,
        toolName: tool.name,
        action: 'resolve',
        outcome: 'allowed',
        sessionId,
        ...(botId ? { botId } : {}),
        ...(chatId ? { chatId } : {}),
      })
      return {
        allowed: true,
        toolName: tool.name,
        member: {
          unionId: member.unionId,
          slug: member.slug,
          displayName: member.displayName,
        },
        envSet: resolved.envSet,
        envUnset: resolved.envUnset,
        prependArgs: resolved.prependArgs,
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err)
      const isExchange = tool.mode === 'token-exchange'
      this.repo.recordAudit({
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
        code: isExchange ? 'token_exchange_failed' : 'auth_required',
        toolName: tool.name,
        member: {
          unionId: member.unionId,
          slug: member.slug,
          displayName: member.displayName,
        },
        message: detail,
      }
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
    this.repo.recordAudit({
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
