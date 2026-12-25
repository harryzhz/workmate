import type { ResolvedCliSessionIdentity } from '../agent-tool-facade.js'
import type { ExecutingTurnContext } from '../inbound/turn-state-registry.js'
import type { BridgeDatabase } from '../storage/database.js'
import { IdentityAdapterRegistry } from './adapter-registry.js'
import {
  AuthAutoCompleter,
  type AuthAutoCompleterOptions,
  type WatchPendingAuthInput,
} from './auth-auto-completer.js'
import { IdentityAuthFlow, type LarkAppBootstrapCredentials } from './auth-flow.js'
import {
  IdentityExecutionResolver,
  type IdentityExecutionResolverHost,
  type ResolveExecutionIdentityInput,
  type SessionIdentityInspectionResult,
} from './execution-resolver.js'
import { IdentityRepo, type ListIdentityAuditOptions } from './identity-repo.js'
import {
  PluginToolDriver,
  listDiscoveredIdentityPlugins,
  type DiscoveredIdentityPlugin,
  type IdentityPluginManifest,
  type PluginInspectionResult,
} from './plugin-protocol.js'
import {
  deriveMemberSlug,
  ensureMemberSandboxDirs,
  getMemberSandboxPaths,
  resetMemberSandboxFiles,
  resolveIdentitiesRoot,
  resolveIdentityPluginsRoot,
} from './sandbox-fs.js'
import {
  resolveIdentityShimsDir,
  syncIdentityShims,
  type SyncIdentityShimsReport,
} from './shim-installer.js'
import {
  ToolAdapterEngine,
  defaultSandboxCommandRunner,
  syncSandboxGitConfig,
  type SandboxCommandRunner,
} from './tool-adapters.js'
import {
  IdentitySandboxConfigSchema,
  IdentityToolConfigSchema,
  MemberGitRuleSchema,
  validateMemberSlug,
  validateToolName,
  type AutomationSessionIdentityContext,
  type BatchToolAuthBeginItem,
  type BatchToolAuthBeginResult,
  type BatchToolAuthVerifyResult,
  type IdentityAuditEventRecord,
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

export type { ResolveExecutionIdentityInput, SessionIdentityInspectionResult }

const DEFAULT_LINKED_VERIFY_RETRY_DELAY_MS = 2_000

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false)
  if (ms <= 0) return Promise.resolve(true)
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export interface MemberIdentityServiceHost {
  readonly dataDir: string
  readonly endpointFile: string
  readonly db: BridgeDatabase
  readonly cliEntry?: string
  readonly commandRunner?: SandboxCommandRunner
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly autoComplete?: AuthAutoCompleterOptions
  /** Delay before retrying a newly-authorized source tool's linked token-exchange verify (default 2000ms). */
  readonly linkedVerifyRetryDelayMs?: number
  readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
  resolveCliSessionIdentity(
    rawSessionId?: string,
    externalSessionId?: string,
  ): ResolvedCliSessionIdentity
  getExecutingTurnContext(sessionId: string): ExecutingTurnContext | undefined
  readonly resolveQuestionMember?: IdentityExecutionResolverHost['resolveQuestionMember']
  resolveAutomationSessionContext?(sessionId: string): AutomationSessionIdentityContext | undefined
  getBotAdminUsers?(
    botId: string,
  ): { readonly botName?: string; readonly adminUsers: readonly string[] } | undefined
  resolveUserUnionId?(
    botId: string,
    openId: string,
  ): Promise<{ readonly unionId?: string; readonly displayName?: string } | undefined>
  resolveLarkAppCredentials?(botId?: string): LarkAppBootstrapCredentials | undefined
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
  readonly pluginsRoot: string
  private readonly adapters: ToolAdapterEngine
  private readonly authFlow: IdentityAuthFlow
  private readonly plugins: PluginToolDriver
  readonly registry: IdentityAdapterRegistry
  private readonly autoCompleter: AuthAutoCompleter
  private readonly executionResolver: IdentityExecutionResolver

  constructor(private readonly host: MemberIdentityServiceHost) {
    this.repo = new IdentityRepo(host.db)
    this.shimsDir = resolveIdentityShimsDir(host.dataDir)
    this.identitiesRoot = resolveIdentitiesRoot(host.dataDir)
    this.pluginsRoot = resolveIdentityPluginsRoot(host.dataDir)
    const runner = host.commandRunner ?? defaultSandboxCommandRunner
    const baseEnv = host.baseEnv ?? process.env
    this.adapters = new ToolAdapterEngine(this.shimsDir, runner, baseEnv)
    this.authFlow = new IdentityAuthFlow(this.adapters, runner)
    this.plugins = new PluginToolDriver({
      pluginsRoot: this.pluginsRoot,
      shimsDir: this.shimsDir,
      adapters: this.adapters,
      runner,
      baseEnv,
    })
    this.registry = new IdentityAdapterRegistry(this.adapters, this.authFlow, this.plugins)
    this.autoCompleter = new AuthAutoCompleter(
      {
        getToolConfig: (toolName) => this.getConfig().tools.find((t) => t.name === toolName),
        getPollProfile: (tool, grant) =>
          tool ? this.registry.getPollProfile(tool, grant) : { mode: 'poll' },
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
          return this.verifyLinkedTools(member, signal, sourceToolName)
        },
        ...(host.logger ? { logger: host.logger } : {}),
      },
      host.autoComplete,
    )
    this.executionResolver = new IdentityExecutionResolver({
      dataDir: host.dataDir,
      repo: this.repo,
      registry: this.registry,
      plugins: this.plugins,
      getConfig: () => this.getConfig(),
      findMember: (unionIdOrSlug) => this.findMember(unionIdOrSlug),
      ensureMember: (input) => this.ensureMember(input),
      getMemberView: (unionIdOrSlug) => this.getMemberView(unionIdOrSlug),
      resolveCanonicalMemberId: (input) => this.resolveCanonicalMemberId(input),
      resolveCliSessionIdentity: (rawSessionId, externalSessionId) =>
        host.resolveCliSessionIdentity(rawSessionId, externalSessionId),
      getExecutingTurnContext: (sessionId) => host.getExecutingTurnContext(sessionId),
      resolveQuestionMember: host.resolveQuestionMember,
      ...(host.resolveAutomationSessionContext
        ? {
            resolveAutomationSessionContext: (sessionId: string) =>
              host.resolveAutomationSessionContext!(sessionId),
          }
        : {}),
      ...(host.getBotAdminUsers
        ? { getBotAdminUsers: (botId: string) => host.getBotAdminUsers!(botId) }
        : {}),
      ...(host.resolveUserUnionId
        ? {
            resolveUserUnionId: (botId: string, openId: string) =>
              host.resolveUserUnionId!(botId, openId),
          }
        : {}),
    })
  }

  listPlugins(): DiscoveredIdentityPlugin[] {
    return listDiscoveredIdentityPlugins(this.pluginsRoot)
  }

  async inspectPlugin(input: {
    readonly plugin: string
    readonly toolName?: string
    readonly pluginArgs?: readonly string[]
    readonly pluginConfig?: Readonly<Record<string, unknown>>
    readonly pluginTimeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<PluginInspectionResult> {
    return this.plugins.inspectPlugin(input)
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

  updateConfig(
    patch: Partial<Omit<IdentitySandboxConfig, 'serviceIdentityUnionId'>> & {
      readonly serviceIdentityUnionId?: string | null
    },
  ): {
    readonly config: IdentitySandboxConfig
    readonly shims: SyncIdentityShimsReport
  } {
    const current = this.getConfig()
    const merged: Record<string, unknown> = {
      ...current,
      ...patch,
      ...(patch.tools !== undefined ? { tools: patch.tools } : { tools: current.tools }),
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'serviceIdentityUnionId')) {
      const rawSvc =
        typeof patch.serviceIdentityUnionId === 'string' ? patch.serviceIdentityUnionId.trim() : ''
      if (!rawSvc || rawSvc.toLowerCase() === 'none') {
        delete merged.serviceIdentityUnionId
      } else {
        const matched = this.findMember(rawSvc)
        merged.serviceIdentityUnionId = matched ? matched.unionId : rawSvc
      }
    }
    const next = IdentitySandboxConfigSchema.parse(merged)
    if (patch.tools !== undefined) {
      for (const tool of next.tools) {
        if (tool.mode === 'plugin' && tool.enabled) {
          this.plugins.validateToolExecutable(tool)
        }
      }
    }
    const saved = this.repo.saveConfig(next)
    this.registry.clearAllCaches()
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
    const config = this.getConfig()
    if (
      input.gitName !== undefined ||
      input.gitEmail !== undefined ||
      input.gitRules !== undefined
    ) {
      this.syncMemberGitConfig(record, paths, config)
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
      const config = this.getConfig()
      const tool = config.tools.find((t) => t.name === cleanTool)
      const subpaths = tool ? this.registry.getStaticResetSubpaths(tool) : undefined
      return this.finalizeSingleToolReset(member, config, cleanTool, tool, subpaths)
    }

    resetMemberSandboxFiles(this.host.dataDir, member.slug)
    this.registry.invalidateMemberCaches(member.unionId)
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

  async resetMemberAsync(
    unionIdOrSlug: string,
    toolName?: string,
    signal?: AbortSignal,
  ): Promise<{ readonly member: MemberIdentityView; readonly clearedGrants: number }> {
    const cleanTool = toolName?.trim() || undefined
    if (!cleanTool) {
      return this.resetMember(unionIdOrSlug)
    }
    const member = this.findMember(unionIdOrSlug)
    if (!member) {
      throw new Error(`Member identity "${unionIdOrSlug}" not found`)
    }
    this.autoCompleter.cancelMember(member.unionId)
    const config = this.getConfig()
    const tool = config.tools.find((t) => t.name === cleanTool)
    let subpaths = tool ? this.registry.getStaticResetSubpaths(tool) : undefined
    if (tool) {
      const adapter = this.registry.get(tool.mode)
      if (adapter.resetTool) {
        const paths = ensureMemberSandboxDirs(this.host.dataDir, member.slug)
        try {
          subpaths = await adapter.resetTool({
            config,
            tool,
            member,
            paths,
            ...(signal ? { signal } : {}),
          })
        } catch (err) {
          this.host.logger?.warn?.(
            `[workmate-identity] plugin reset hook failed for "${tool.name}": ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
        }
      }
    }
    return this.finalizeSingleToolReset(member, config, cleanTool, tool, subpaths)
  }

  private finalizeSingleToolReset(
    member: MemberIdentityRecord,
    config: IdentitySandboxConfig,
    cleanTool: string,
    tool: IdentityToolConfig | undefined,
    subpaths: readonly string[] | undefined,
  ): { readonly member: MemberIdentityView; readonly clearedGrants: number } {
    if (subpaths && subpaths.length > 0) {
      resetMemberSandboxFiles(this.host.dataDir, member.slug, subpaths)
    }
    this.registry.invalidateMemberCaches(member.unionId, cleanTool)
    let clearedGrants = this.repo.deleteGrants(member.unionId, cleanTool)
    for (const dep of config.tools) {
      if (this.registry.getDependencies(dep).includes(cleanTool)) {
        this.registry.invalidateMemberCaches(member.unionId, dep.name)
        clearedGrants += this.repo.deleteGrants(member.unionId, dep.name)
      }
    }
    this.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: cleanTool,
      action: 'reset',
      outcome: 'allowed',
      reason: 'single_tool_reset',
    })
    if (tool?.mode === 'gh' || tool?.mode === 'git') {
      this.syncMemberGitConfig(member, ensureMemberSandboxDirs(this.host.dataDir, member.slug), config)
    }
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
    return this.executionResolver.resolveForExecution(input)
  }

  /**
   * Inspects the effective member identity for the current CLI session (`workmate identity me`)
   * using the exact same human, bot-listener admin, schedule/reminder creator, and dreaming rules.
   */
  async inspectSessionIdentity(input: {
    readonly sessionId?: string
    readonly externalSessionId?: string
  }): Promise<SessionIdentityInspectionResult> {
    return this.executionResolver.inspectSessionIdentity(input)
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
    const { result, authMeta } = await this.registry.get(tool.mode).beginAuth({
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
    if (tool.mode === 'gh' && result.status === 'authorized') {
      this.syncMemberGitConfig(member, paths, config)
    }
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
    const { result, authMeta } = await this.registry.get(tool.mode).completeAuth({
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
    if (tool.mode === 'gh') {
      this.syncMemberGitConfig(member, paths, config)
    }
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
    const { result, authMeta } = await this.registry.get(tool.mode).verifyAuth({
      config,
      tool,
      member,
      paths,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    if (!result.authorized) {
      this.registry.invalidateMemberCaches(member.unionId)
    }
    this.repo.upsertGrant({
      unionId: member.unionId,
      toolName: tool.name,
      status: result.status,
      authMeta,
    })
    if (tool.mode === 'gh') {
      this.syncMemberGitConfig(member, paths, config)
    }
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
    const { manifests, errors: manifestErrors } = await this.preloadPluginManifests(
      enabledTools,
      input.signal,
    )
    const items: BatchToolAuthBeginItem[] = []
    const toStart: IdentityToolConfig[] = []

    for (const tool of enabledTools) {
      const manifestErr = manifestErrors.get(tool.name)
      if (manifestErr) {
        items.push({
          kind: 'failed',
          toolName: tool.name,
          mode: tool.mode,
          message: manifestErr,
        })
        continue
      }
      const manifest = manifests.get(tool.name)
      const classified = this.registry.get(tool.mode).classifyBatchBegin({
        tool,
        member,
        grantMap,
        force: Boolean(input.force),
        ...(manifest ? { manifest } : {}),
      })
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
        const kind =
          res.status === 'authorized'
            ? 'already_authorized'
            : res.sourceTool
              ? 'linked'
              : res.manual
                ? 'manual'
                : 'started'
        items.push({
          kind,
          toolName: tool.name,
          mode: tool.mode,
          ...(res.sourceTool ? { sourceTool: res.sourceTool } : {}),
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
    const { manifests } = await this.preloadPluginManifests(enabledTools, input.signal)

    const pendingPrimary = enabledTools.filter(
      (tool) =>
        !this.registry.isLinkedOnlyTool(tool, manifests.get(tool.name)) &&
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

    // Auto-verify downstream linked tools (token-exchange or dependent plugins) whose upstream is authorized.
    const linkedResults = await this.verifyLinkedTools(member, input.signal)

    return this.summarizeVerifyBatch(member, [...primaryResults, ...linkedResults], true)
  }

  private async preloadPluginManifests(
    tools: readonly IdentityToolConfig[],
    signal?: AbortSignal,
  ): Promise<{
    readonly manifests: Map<string, IdentityPluginManifest>
    readonly errors: Map<string, string>
  }> {
    const manifests = new Map<string, IdentityPluginManifest>()
    const errors = new Map<string, string>()
    const pluginTools = tools.filter((t) => t.mode === 'plugin')
    if (pluginTools.length === 0) return { manifests, errors }
    const settled = await Promise.allSettled(
      pluginTools.map((tool) => this.plugins.getManifest(tool, signal)),
    )
    for (let i = 0; i < pluginTools.length; i += 1) {
      const tool = pluginTools[i]!
      const outcome = settled[i]!
      if (outcome.status === 'fulfilled') {
        manifests.set(tool.name, outcome.value)
      } else {
        errors.set(
          tool.name,
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
        )
      }
    }
    return { manifests, errors }
  }

  private async verifyLinkedTools(
    member: MemberIdentityRecord,
    signal?: AbortSignal,
    onlySourceToolName?: string,
  ): Promise<ToolAuthVerifyResult[]> {
    const enabledTools = this.getConfig().tools.filter((t) => t.enabled)
    const { manifests } = await this.preloadPluginManifests(enabledTools, signal)
    const refreshedGrants = new Map(
      this.repo.listGrantsForMember(member.unionId).map((g) => [g.toolName, g]),
    )
    const linkedToVerify = enabledTools.filter((tool) => {
      const manifest = manifests.get(tool.name)
      if (!this.registry.isLinkedOnlyTool(tool, manifest)) return false
      const deps = this.registry.getDependencies(tool, manifest)
      if (deps.length === 0) return false
      if (onlySourceToolName && !deps.includes(onlySourceToolName)) return false
      if (refreshedGrants.get(tool.name)?.status === 'authorized') return false
      return deps.every((depName) => refreshedGrants.get(depName)?.status === 'authorized')
    })
    const retryDelayMs =
      this.host.linkedVerifyRetryDelayMs ?? DEFAULT_LINKED_VERIFY_RETRY_DELAY_MS
    return this.settleVerifyBatch(member, linkedToVerify, async (tool) => {
      const first = await this.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(signal ? { signal } : {}),
      })
      if (first.authorized || signal?.aborted) {
        return first
      }
      // Freshly completed source credentials (e.g. profile-env CLI logins) can lag briefly
      // before downstream token-exchange/plugin endpoints accept them; retry once after a short backoff.
      const waited = await sleepAbortable(retryDelayMs, signal)
      if (!waited || signal?.aborted) {
        return first
      }
      return this.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(signal ? { signal } : {}),
      })
    })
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
    const { manifests } = await this.preloadPluginManifests(enabledTools, input.signal)
    const primaryTools = enabledTools.filter(
      (t) => !this.registry.isLinkedOnlyTool(t, manifests.get(t.name)),
    )
    const linkedTools = enabledTools.filter((t) =>
      this.registry.isLinkedOnlyTool(t, manifests.get(t.name)),
    )

    const primaryResults = await this.settleVerifyBatch(member, primaryTools, (tool) =>
      this.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    )
    const linkedResults = await this.settleVerifyBatch(member, linkedTools, (tool) =>
      this.verifyAuth({
        unionIdOrSlug: member.unionId,
        toolName: tool.name,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    )
    return this.summarizeVerifyBatch(member, [...primaryResults, ...linkedResults], false)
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
    const grant = this.repo.upsertGrant({
      unionId: member.unionId,
      toolName: cleanTool,
      status: 'authorized',
      authMeta: {
        ...(input.accountLabel ? { accountLabel: input.accountLabel } : {}),
        lastMessage: '管理员标记为已授权',
      },
    })
    const config = this.getConfig()
    if (config.tools.some((t) => t.name === cleanTool && t.mode === 'gh')) {
      this.syncMemberGitConfig(member, ensureMemberSandboxDirs(this.host.dataDir, member.slug), config)
    }
    this.repo.recordAudit({
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: cleanTool,
      action: 'grant',
      outcome: 'allowed',
      reason: input.accountLabel
        ? `管理员手动标记为已授权（${input.accountLabel}）`
        : '管理员手动标记为已授权',
    })
    return grant
  }

  listAuditEvents(options?: ListIdentityAuditOptions): IdentityAuditEventRecord[] {
    return this.repo.listAuditEvents(options)
  }

  purgeExpiredPendingAuthMeta(nowMs = Date.now()): number {
    return this.repo.purgeExpiredPendingAuthMeta(nowMs)
  }

  dispose(): void {
    this.autoCompleter.dispose()
    this.registry.clearAllCaches()
  }

  private toMemberView(record: MemberIdentityRecord): MemberIdentityView {
    return {
      ...record,
      sandboxDir: getMemberSandboxPaths(this.host.dataDir, record.slug).rootDir,
      grants: this.repo.listGrantsForMember(record.unionId),
    }
  }

  private syncMemberGitConfig(
    member: MemberIdentityRecord,
    paths: ReturnType<typeof ensureMemberSandboxDirs>,
    config: IdentitySandboxConfig,
  ): void {
    const gitTool = config.tools.find((t) => t.mode === 'git')
    if (!gitTool) return
    const ghCredential = this.adapters.resolveGhGitCredentialBinding(
      config,
      paths,
      this.executionResolver.isGhToolAuthorized(member.unionId, config),
    )
    syncSandboxGitConfig(member, paths, gitTool, {
      ...(ghCredential ? { ghCredential } : {}),
    })
  }
}
