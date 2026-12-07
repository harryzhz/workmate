import type { IdentityAuthFlow, LarkAppBootstrapCredentials } from './auth-flow.js'
import { buildZeroCredentialGitEnv, isSafeLocalReadOnlyGitArgs } from './git-readonly.js'
import {
  resolvePollProfileFromMeta,
  type IdentityPluginManifest,
  type PluginToolDriver,
} from './plugin-protocol.js'
import {
  isToolAuthRequired,
  resolveToolResetSubpaths,
  type ResolvedAdapterEnv,
  type ToolAdapterEngine,
} from './tool-adapters.js'
import type {
  BatchToolAuthBeginItem,
  IdentityAuthPollMode,
  IdentityResolutionSource,
  IdentitySandboxConfig,
  IdentityToolConfig,
  IdentityToolMode,
  MemberIdentityRecord,
  MemberToolAuthMeta,
  MemberToolGrantRecord,
  SandboxPaths,
  ToolAuthBeginResult,
  ToolAuthVerifyResult,
} from './types.js'

export interface AdapterPollProfile {
  readonly mode: IdentityAuthPollMode
  readonly intervalMs?: number
}

export interface AdapterAnonymousResolution {
  readonly source: IdentityResolutionSource
  readonly env: ResolvedAdapterEnv
  readonly reason: string
}

export interface AdapterResolveEnvContext {
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityRecord
  readonly paths: SandboxPaths
  readonly args?: readonly string[]
  readonly ghAuthorized?: boolean
  readonly bypassCache?: boolean
  readonly signal?: AbortSignal
  readonly visited?: ReadonlySet<string>
}

export interface AdapterBeginAuthContext {
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityRecord
  readonly paths: SandboxPaths
  readonly resolveLarkApp?: () => LarkAppBootstrapCredentials | undefined
  readonly signal?: AbortSignal
}

export interface AdapterCompleteAuthContext {
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityRecord
  readonly paths: SandboxPaths
  readonly existingGrant?: MemberToolGrantRecord
  readonly token?: string
  readonly commandTimeoutMs?: number
  readonly signal?: AbortSignal
}

export interface AdapterVerifyAuthContext {
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityRecord
  readonly paths: SandboxPaths
  readonly signal?: AbortSignal
}

export interface AdapterResetContext {
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityRecord
  readonly paths: SandboxPaths
  readonly signal?: AbortSignal
}

/**
 * Unified lifecycle contract implemented by every identity tool mode
 * (built-in `lark-cli` / `git` / `gh`, declarative `isolated-home` / `profile-env` /
 * `token-exchange`, and external executable `plugin` adapters).
 */
export interface IdentityToolAdapter {
  readonly mode: IdentityToolMode
  getDependencies(tool: IdentityToolConfig, manifest?: IdentityPluginManifest): readonly string[]
  isAuthRequired(tool: IdentityToolConfig, manifest?: IdentityPluginManifest): boolean
  getPollProfile(
    tool: IdentityToolConfig,
    grant?: MemberToolGrantRecord,
    manifest?: IdentityPluginManifest,
  ): AdapterPollProfile
  classifyBatchBegin(input: {
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly grantMap: ReadonlyMap<string, MemberToolGrantRecord>
    readonly force: boolean
    readonly manifest?: IdentityPluginManifest
  }): BatchToolAuthBeginItem | undefined
  getStaticResetSubpaths(
    tool: IdentityToolConfig,
    manifest?: IdentityPluginManifest,
  ): readonly string[] | undefined
  resolveEnv(ctx: AdapterResolveEnvContext): Promise<ResolvedAdapterEnv>
  resolveAnonymous?(input: {
    readonly tool: IdentityToolConfig
    readonly args?: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<AdapterAnonymousResolution | undefined>
  beginAuth(
    ctx: AdapterBeginAuthContext,
  ): Promise<{ readonly result: ToolAuthBeginResult; readonly authMeta: MemberToolAuthMeta }>
  completeAuth(
    ctx: AdapterCompleteAuthContext,
  ): Promise<{ readonly result: ToolAuthVerifyResult; readonly authMeta: MemberToolAuthMeta }>
  verifyAuth(
    ctx: AdapterVerifyAuthContext,
  ): Promise<{ readonly result: ToolAuthVerifyResult; readonly authMeta: MemberToolAuthMeta }>
  resetTool?(ctx: AdapterResetContext): Promise<readonly string[] | undefined>
}

function mergeDependencies(
  tool: IdentityToolConfig,
  manifest?: IdentityPluginManifest,
): readonly string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (name: string | undefined) => {
    const clean = name?.trim()
    if (!clean || clean === tool.name || seen.has(clean)) return
    seen.add(clean)
    out.push(clean)
  }
  if (tool.exchangeSourceTool) add(tool.exchangeSourceTool)
  for (const dep of tool.dependsOn ?? []) add(dep)
  for (const dep of manifest?.dependsOn ?? []) add(dep)
  return out
}

function classifyLinkedOrAuthorized(input: {
  readonly tool: IdentityToolConfig
  readonly grant: MemberToolGrantRecord | undefined
  readonly grantMap: ReadonlyMap<string, MemberToolGrantRecord>
  readonly deps: readonly string[]
  readonly supportsBegin: boolean
  readonly force: boolean
}): BatchToolAuthBeginItem | undefined {
  const { tool, grant, grantMap, deps, supportsBegin, force } = input
  if (deps.length > 0 && !supportsBegin) {
    const allDepsAuthorized = deps.every(
      (depName) => grantMap.get(depName)?.status === 'authorized',
    )
    const primarySource = deps[0]!
    return {
      kind: !force && (grant?.status === 'authorized' || allDepsAuthorized)
        ? 'already_authorized'
        : 'linked',
      toolName: tool.name,
      mode: tool.mode,
      sourceTool: primarySource,
      message: `随 "${deps.join('、')}" 授权自动联动生效`,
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
  if (!supportsBegin) {
    return {
      kind: 'manual',
      toolName: tool.name,
      mode: tool.mode,
      message: `暂不支持一键远程扫码，在沙箱完成登录后发 /auth verify ${tool.name}`,
    }
  }
  return undefined
}

function formatPluginBeginOutcome(input: {
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityRecord
  readonly manifest: IdentityPluginManifest
  readonly res: Awaited<ReturnType<PluginToolDriver['beginAuth']>>
}): { readonly result: ToolAuthBeginResult; readonly authMeta: MemberToolAuthMeta } {
  const { tool, member, manifest, res } = input
  if (res.status === 'failed') {
    throw new Error(res.message || `Starting auth for "${tool.name}" failed`)
  }
  const expiresAtMs =
    res.expiresAtMs ??
    (res.expiresInSec !== undefined ? Date.now() + res.expiresInSec * 1000 : undefined)
  const pollMode = res.pollMode ?? manifest.pollMode
  const pollIntervalMs = res.pollIntervalMs ?? manifest.pollIntervalMs
  const status = res.status === 'authorized' ? 'authorized' : 'pending'
  const defaultMsg =
    res.status === 'authorized'
      ? `工具 "${tool.name}" 已处于有效授权状态。`
      : res.status === 'linked' && res.sourceTool
        ? `工具 "${tool.name}" 自动复用 "${res.sourceTool}" 的凭证，请直接完成 "${res.sourceTool}" 授权。`
        : res.status === 'manual'
          ? `工具 "${tool.name}" 需要在沙箱内手动完成登录，完成后发送 /auth verify ${tool.name}。`
          : res.verificationUrl
            ? `请在浏览器打开专属链接完成 "${tool.name}" 授权${res.userCode ? `（验证码：${res.userCode}）` : ''}，完成后将自动生效。`
            : `已发起 "${tool.name}" 授权流程，请按提示完成验证后回复 /auth complete ${tool.name}。`
  const message = res.message || defaultMsg
  const stateToken = res.stateToken ?? res.completeToken ?? res.deviceCode
  const authMeta: MemberToolAuthMeta = {
    ...(res.accountLabel ? { accountLabel: res.accountLabel } : {}),
    ...(res.verificationUrl ? { verificationUrl: res.verificationUrl } : {}),
    ...(res.userCode ? { userCode: res.userCode } : {}),
    ...(res.deviceCode ? { deviceCode: res.deviceCode } : {}),
    ...(res.completeToken ? { completeToken: res.completeToken } : {}),
    ...(stateToken ? { stateToken } : {}),
    ...(pollMode ? { pollMode } : {}),
    ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
    ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
    lastMessage: message,
  }
  return {
    result: {
      ok: true,
      unionId: member.unionId,
      memberSlug: member.slug,
      toolName: tool.name,
      status,
      ...(res.status === 'manual' ? { manual: true } : {}),
      ...(res.sourceTool ? { sourceTool: res.sourceTool } : {}),
      ...(res.verificationUrl ? { verificationUrl: res.verificationUrl } : {}),
      ...(res.userCode ? { userCode: res.userCode } : {}),
      ...(res.deviceCode ? { deviceCode: res.deviceCode } : {}),
      ...(res.completeToken ? { completeToken: res.completeToken } : {}),
      ...(stateToken ? { stateToken } : {}),
      ...(pollMode ? { pollMode } : {}),
      ...(pollIntervalMs !== undefined ? { pollIntervalMs } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      message,
    },
    authMeta,
  }
}

export class IdentityAdapterRegistry {
  private readonly byMode = new Map<IdentityToolMode, IdentityToolAdapter>()

  constructor(
    private readonly engine: ToolAdapterEngine,
    private readonly authFlow: IdentityAuthFlow,
    readonly plugins: PluginToolDriver,
  ) {
    const builtinModes: readonly Exclude<IdentityToolMode, 'plugin'>[] = [
      'isolated-home',
      'profile-env',
      'token-exchange',
      'lark-cli',
      'git',
      'gh',
    ]
    for (const mode of builtinModes) {
      this.byMode.set(mode, this.createBuiltinAdapter(mode))
    }
    this.byMode.set('plugin', this.createPluginAdapter())
    this.engine.setPluginEnvResolver((opts) =>
      this.get('plugin').resolveEnv({
        config: opts.config,
        tool: opts.tool,
        member: opts.member,
        paths: opts.paths,
        ...(opts.signal ? { signal: opts.signal } : {}),
        ...(opts.visited ? { visited: opts.visited } : {}),
      }),
    )
  }

  get(mode: IdentityToolMode): IdentityToolAdapter {
    const adapter = this.byMode.get(mode)
    if (!adapter) {
      throw new Error(`Unsupported identity tool mode "${mode}"`)
    }
    return adapter
  }

  getCachedManifest(tool: IdentityToolConfig): IdentityPluginManifest | undefined {
    return tool.mode === 'plugin' ? this.plugins.getCachedManifestForTool(tool) : undefined
  }

  async loadManifestIfPlugin(
    tool: IdentityToolConfig,
    signal?: AbortSignal,
  ): Promise<IdentityPluginManifest | undefined> {
    if (tool.mode !== 'plugin') return undefined
    return this.plugins.getManifest(tool, signal)
  }

  getDependencies(tool: IdentityToolConfig, manifest?: IdentityPluginManifest): readonly string[] {
    const resolvedManifest = manifest ?? this.getCachedManifest(tool)
    return this.get(tool.mode).getDependencies(tool, resolvedManifest)
  }

  isAuthRequired(tool: IdentityToolConfig, manifest?: IdentityPluginManifest): boolean {
    const resolvedManifest = manifest ?? this.getCachedManifest(tool)
    return this.get(tool.mode).isAuthRequired(tool, resolvedManifest)
  }

  getPollProfile(
    tool: IdentityToolConfig,
    grant?: MemberToolGrantRecord,
    manifest?: IdentityPluginManifest,
  ): AdapterPollProfile {
    const resolvedManifest = manifest ?? this.getCachedManifest(tool)
    return this.get(tool.mode).getPollProfile(tool, grant, resolvedManifest)
  }

  getStaticResetSubpaths(
    tool: IdentityToolConfig,
    manifest?: IdentityPluginManifest,
  ): readonly string[] | undefined {
    const resolvedManifest = manifest ?? this.getCachedManifest(tool)
    return this.get(tool.mode).getStaticResetSubpaths(tool, resolvedManifest)
  }

  isLinkedOnlyTool(tool: IdentityToolConfig, manifest?: IdentityPluginManifest): boolean {
    if (tool.mode === 'token-exchange' && Boolean(tool.exchangeSourceTool)) {
      return true
    }
    if (tool.mode === 'plugin') {
      const resolvedManifest = manifest ?? this.getCachedManifest(tool)
      const deps = mergeDependencies(tool, resolvedManifest)
      return deps.length > 0 && resolvedManifest?.supportsBegin !== true
    }
    return false
  }

  clearAllCaches(): void {
    this.engine.clearTokenCache()
    this.plugins.clearAllCaches()
  }

  invalidateMemberCaches(unionId: string, toolName?: string): void {
    this.engine.invalidateMemberTokens(unionId, toolName)
    this.plugins.invalidateMember(unionId, toolName)
  }

  async resolveDependencyEnvs(input: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly deps: readonly string[]
    readonly signal?: AbortSignal
    readonly visited: ReadonlySet<string>
  }): Promise<Record<string, ResolvedAdapterEnv>> {
    const out: Record<string, ResolvedAdapterEnv> = {}
    for (const depName of input.deps) {
      if (input.visited.has(depName)) {
        throw new Error(`Circular identity tool dependency detected at "${depName}"`)
      }
      const depTool = input.config.tools.find((t) => t.name === depName)
      if (!depTool) {
        throw new Error(
          `Dependency tool "${depName}" required by "${input.tool.name}" is not configured`,
        )
      }
      const nextVisited = new Set(input.visited)
      nextVisited.add(depName)
      out[depName] = await this.get(depTool.mode).resolveEnv({
        config: input.config,
        tool: depTool,
        member: input.member,
        paths: input.paths,
        ...(input.signal ? { signal: input.signal } : {}),
        visited: nextVisited,
      })
    }
    return out
  }

  private createBuiltinAdapter(mode: Exclude<IdentityToolMode, 'plugin'>): IdentityToolAdapter {
    return {
      mode,
      getDependencies: (tool) => mergeDependencies(tool),
      isAuthRequired: (tool) => isToolAuthRequired(tool),
      getPollProfile: (tool, grant) => resolvePollProfileFromMeta({ tool, ...(grant ? { grant } : {}) }),
      getStaticResetSubpaths: (tool) => resolveToolResetSubpaths(tool),
      classifyBatchBegin: ({ tool, member, grantMap, force }) => {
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
          const grant = grantMap.get(tool.name)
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
        const supportsBegin =
          tool.mode === 'lark-cli' || Boolean(tool.authBeginArgs && tool.authBeginArgs.length > 0)
        return classifyLinkedOrAuthorized({
          tool,
          grant: grantMap.get(tool.name),
          grantMap,
          deps: mergeDependencies(tool),
          supportsBegin,
          force,
        })
      },
      resolveEnv: (ctx) =>
        this.engine.resolveToolEnv({
          config: ctx.config,
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          ...(ctx.ghAuthorized !== undefined ? { ghAuthorized: ctx.ghAuthorized } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
          ...(ctx.visited ? { visited: ctx.visited } : {}),
        }),
      ...(mode === 'git'
        ? {
            resolveAnonymous: async ({ tool, args }) => {
              if (!isSafeLocalReadOnlyGitArgs(args)) return undefined
              return {
                source: 'git_local_readonly' as const,
                env: buildZeroCredentialGitEnv(tool),
                reason: 'git_local_readonly',
              }
            },
          }
        : {}),
      beginAuth: (ctx) =>
        this.authFlow.beginAuth({
          config: ctx.config,
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          ...(ctx.resolveLarkApp ? { resolveLarkApp: ctx.resolveLarkApp } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        }),
      completeAuth: (ctx) =>
        this.authFlow.completeAuth({
          config: ctx.config,
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          ...(ctx.existingGrant ? { existingGrant: ctx.existingGrant } : {}),
          ...(ctx.token ? { token: ctx.token } : {}),
          ...(ctx.commandTimeoutMs !== undefined ? { commandTimeoutMs: ctx.commandTimeoutMs } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        }),
      verifyAuth: (ctx) =>
        this.authFlow.verifyAuth({
          config: ctx.config,
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        }),
    }
  }

  private createPluginAdapter(): IdentityToolAdapter {
    return {
      mode: 'plugin',
      getDependencies: (tool, manifest) => mergeDependencies(tool, manifest),
      isAuthRequired: (tool, manifest) => {
        if (tool.requireAuth !== undefined) return tool.requireAuth
        if (manifest?.requireAuth !== undefined) return manifest.requireAuth
        return true
      },
      getPollProfile: (tool, grant, manifest) =>
        resolvePollProfileFromMeta({
          tool,
          ...(grant ? { grant } : {}),
          ...(manifest ? { manifest } : {}),
        }),
      getStaticResetSubpaths: (_tool, manifest) => manifest?.resetSubpaths,
      classifyBatchBegin: ({ tool, grantMap, force, manifest }) =>
        classifyLinkedOrAuthorized({
          tool,
          grant: grantMap.get(tool.name),
          grantMap,
          deps: mergeDependencies(tool, manifest),
          supportsBegin: manifest?.supportsBegin === true,
          force,
        }),
      resolveEnv: async (ctx) => {
        const visited = new Set(ctx.visited ?? [])
        visited.add(ctx.tool.name)
        const manifest = await this.plugins.getManifest(ctx.tool, ctx.signal)
        const deps = mergeDependencies(ctx.tool, manifest)
        const depEnvs =
          deps.length > 0
            ? await this.resolveDependencyEnvs({
                config: ctx.config,
                tool: ctx.tool,
                member: ctx.member,
                paths: ctx.paths,
                deps,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                visited,
              })
            : {}
        return this.plugins.resolveEnv({
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          manifest,
          ...(ctx.args ? { toolArgs: ctx.args } : {}),
          depEnvs,
          ...(ctx.bypassCache ? { bypassCache: true } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
      },
      resolveAnonymous: async ({ tool, args, signal }) => {
        const res = await this.plugins.resolveAnonymous({
          tool,
          ...(args ? { toolArgs: args } : {}),
          ...(signal ? { signal } : {}),
        })
        if (!res) return undefined
        return {
          source: 'plugin_anonymous',
          env: res.env,
          reason: res.reason ?? 'plugin_anonymous',
        }
      },
      beginAuth: async (ctx) => {
        const manifest = await this.plugins.getManifest(ctx.tool, ctx.signal)
        const deps = mergeDependencies(ctx.tool, manifest)
        if (deps.length > 0 && manifest.supportsBegin !== true) {
          const primary = deps[0]!
          const msg = `工具 "${ctx.tool.name}" 自动复用 "${deps.join('、')}" 的凭证，请直接完成 "${primary}" 授权。`
          return {
            result: {
              ok: true,
              unionId: ctx.member.unionId,
              memberSlug: ctx.member.slug,
              toolName: ctx.tool.name,
              status: 'pending',
              sourceTool: primary,
              message: msg,
            },
            authMeta: { lastMessage: msg },
          }
        }
        if (manifest.supportsBegin !== true) {
          const msg = `工具 "${ctx.tool.name}" 暂不支持远程一键授权，请在沙箱内完成登录后发送 /auth verify ${ctx.tool.name}。`
          return {
            result: {
              ok: true,
              unionId: ctx.member.unionId,
              memberSlug: ctx.member.slug,
              toolName: ctx.tool.name,
              status: 'pending',
              manual: true,
              message: msg,
            },
            authMeta: { lastMessage: msg },
          }
        }
        const visited = new Set([ctx.tool.name])
        const depEnvs =
          deps.length > 0
            ? await this.resolveDependencyEnvs({
                config: ctx.config,
                tool: ctx.tool,
                member: ctx.member,
                paths: ctx.paths,
                deps,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                visited,
              })
            : {}
        const res = await this.plugins.beginAuth({
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          depEnvs,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        return formatPluginBeginOutcome({
          tool: ctx.tool,
          member: ctx.member,
          manifest,
          res,
        })
      },
      completeAuth: async (ctx) => {
        const manifest = await this.plugins.getManifest(ctx.tool, ctx.signal)
        if (manifest.supportsComplete === false) {
          return this.get('plugin').verifyAuth({
            config: ctx.config,
            tool: ctx.tool,
            member: ctx.member,
            paths: ctx.paths,
            ...(ctx.signal ? { signal: ctx.signal } : {}),
          })
        }
        const deps = mergeDependencies(ctx.tool, manifest)
        const depEnvs =
          deps.length > 0
            ? await this.resolveDependencyEnvs({
                config: ctx.config,
                tool: ctx.tool,
                member: ctx.member,
                paths: ctx.paths,
                deps,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                visited: new Set([ctx.tool.name]),
              })
            : {}
        const res = await this.plugins.completeAuth({
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          ...(ctx.existingGrant ? { existingGrant: ctx.existingGrant } : {}),
          ...(ctx.token ? { token: ctx.token } : {}),
          depEnvs,
          ...(ctx.commandTimeoutMs !== undefined ? { timeoutMs: ctx.commandTimeoutMs } : {}),
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        const authorized = res.status === 'authorized'
        if (authorized) {
          this.invalidateMemberCaches(ctx.member.unionId)
        }
        const mappedStatus =
          res.status === 'failed' ? 'pending' : res.status
        const accountLabel = res.accountLabel ?? ctx.existingGrant?.authMeta?.accountLabel
        const defaultMsg = authorized
          ? `工具 "${ctx.tool.name}" 授权已完成${accountLabel ? `（${accountLabel}）` : ''}。`
          : res.status === 'pending'
            ? `工具 "${ctx.tool.name}" 仍在等待浏览器确认授权，请先完成批准后重试。`
            : res.status === 'expired' || res.status === 'revoked'
              ? `工具 "${ctx.tool.name}" 授权链接已失效或被拒绝，请重新发起 /auth ${ctx.tool.name}。`
              : `完成 "${ctx.tool.name}" 授权失败。`
        const message = res.message || defaultMsg
        return {
          result: {
            ok: authorized,
            authorized,
            unionId: ctx.member.unionId,
            memberSlug: ctx.member.slug,
            toolName: ctx.tool.name,
            status: mappedStatus,
            ...(accountLabel ? { accountLabel } : {}),
            message,
          },
          authMeta: authorized
            ? {
                ...(accountLabel ? { accountLabel } : {}),
                lastMessage: message,
              }
            : {
                ...(ctx.existingGrant?.authMeta ?? {}),
                lastMessage: message,
              },
        }
      },
      verifyAuth: async (ctx) => {
        const manifest = await this.plugins.getManifest(ctx.tool, ctx.signal)
        const deps = mergeDependencies(ctx.tool, manifest)
        if (manifest.supportsVerify === false) {
          const msg = `工具 "${ctx.tool.name}" 插件未声明在线校验能力，跳过在线校验。`
          return {
            result: {
              ok: true,
              authorized: false,
              unionId: ctx.member.unionId,
              memberSlug: ctx.member.slug,
              toolName: ctx.tool.name,
              status: 'pending',
              message: msg,
            },
            authMeta: { lastMessage: msg },
          }
        }
        this.invalidateMemberCaches(ctx.member.unionId, ctx.tool.name)
        const depEnvs =
          deps.length > 0
            ? await this.resolveDependencyEnvs({
                config: ctx.config,
                tool: ctx.tool,
                member: ctx.member,
                paths: ctx.paths,
                deps,
                ...(ctx.signal ? { signal: ctx.signal } : {}),
                visited: new Set([ctx.tool.name]),
              })
            : {}
        const res = await this.plugins.verifyAuth({
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          depEnvs,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        const status = res.status ?? (res.authorized ? 'authorized' : 'expired')
        const defaultMsg = res.authorized
          ? `工具 "${ctx.tool.name}" 授权有效${res.accountLabel ? `（${res.accountLabel}）` : ''}。`
          : `工具 "${ctx.tool.name}" 未登录或凭证已失效。`
        const message = res.message || defaultMsg
        return {
          result: {
            ok: res.authorized || status === 'pending',
            authorized: res.authorized,
            unionId: ctx.member.unionId,
            memberSlug: ctx.member.slug,
            toolName: ctx.tool.name,
            status,
            ...(res.accountLabel ? { accountLabel: res.accountLabel } : {}),
            message,
          },
          authMeta: {
            ...(res.accountLabel ? { accountLabel: res.accountLabel } : {}),
            lastMessage: message,
          },
        }
      },
      resetTool: async (ctx) => {
        const manifest = await this.plugins.getManifest(ctx.tool, ctx.signal)
        if (!manifest.supportsReset) {
          return manifest.resetSubpaths
        }
        const deps = mergeDependencies(ctx.tool, manifest)
        let depEnvs: Record<string, ResolvedAdapterEnv> = {}
        if (deps.length > 0) {
          try {
            depEnvs = await this.resolveDependencyEnvs({
              config: ctx.config,
              tool: ctx.tool,
              member: ctx.member,
              paths: ctx.paths,
              deps,
              ...(ctx.signal ? { signal: ctx.signal } : {}),
              visited: new Set([ctx.tool.name]),
            })
          } catch {
            // Upstream dependency credentials may already be cleared during reset.
            depEnvs = {}
          }
        }
        const res = await this.plugins.resetTool({
          tool: ctx.tool,
          member: ctx.member,
          paths: ctx.paths,
          depEnvs,
          ...(ctx.signal ? { signal: ctx.signal } : {}),
        })
        const combined = [...(manifest.resetSubpaths ?? []), ...(res.subpaths ?? [])]
        return combined.length > 0 ? [...new Set(combined)] : undefined
      },
    }
  }
}
