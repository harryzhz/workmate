import {
  accessSync,
  constants as fsConstants,
  existsSync,
  readdirSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import {
  expandSandboxPlaceholders,
  resolveRealBinaryOnPath,
  type ResolvedAdapterEnv,
  type SandboxCommandRunner,
  type ToolAdapterEngine,
} from './tool-adapters.js'
import {
  ENV_KEY_REGEX,
  IDENTITY_AUTH_POLL_MODES,
  type IdentityAuthPollMode,
  type IdentityToolConfig,
  type MemberIdentityRecord,
  type MemberToolGrantRecord,
  type SandboxPaths,
} from './types.js'

export const IDENTITY_PLUGIN_PROTOCOL_VERSION = 1
export const IDENTITY_PLUGIN_ACTIONS = [
  'manifest',
  'resolve',
  'begin',
  'complete',
  'verify',
  'reset',
] as const

export type IdentityPluginAction = (typeof IDENTITY_PLUGIN_ACTIONS)[number]

const DEFAULT_PLUGIN_TIMEOUT_MS = 25_000
const MAX_MANIFEST_CACHE_ENTRIES = 64
const MAX_RESOLVE_CACHE_ENTRIES = 256
const MAX_CACHE_TTL_SEC = 86_400

const EnvKeySchema = z.string().regex(ENV_KEY_REGEX, 'Invalid environment variable name')
const ToolNameRefSchema = z.string().trim().min(1).max(64)

const SafeRelativeSubpathSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (val) => !isAbsolute(val) && !val.includes('\0') && !val.split(/[\\/]/).includes('..'),
    'Reset subpath must be relative to the member sandbox root without ".."',
  )

export const PluginManifestResponseSchema = z.object({
  protocolVersion: z.literal(IDENTITY_PLUGIN_PROTOCOL_VERSION).optional(),
  requireAuth: z.boolean().optional(),
  isolateHome: z.boolean().optional(),
  dependsOn: z.array(ToolNameRefSchema).max(8).optional(),
  supportsBegin: z.boolean().optional(),
  supportsComplete: z.boolean().optional(),
  supportsVerify: z.boolean().optional(),
  supportsAnonymous: z.boolean().optional(),
  supportsReset: z.boolean().optional(),
  resetSubpaths: z.array(SafeRelativeSubpathSchema).max(16).optional(),
  pollMode: z.enum(IDENTITY_AUTH_POLL_MODES).optional(),
  pollIntervalMs: z.number().int().min(500).max(60_000).optional(),
  cacheKeyFlags: z.array(z.string().trim().min(1).max(64)).max(16).optional(),
  description: z.string().trim().max(240).optional(),
})

export type IdentityPluginManifest = z.infer<typeof PluginManifestResponseSchema>

export const PluginResolveResponseSchema = z.object({
  allowed: z.boolean().optional(),
  envSet: z.record(EnvKeySchema, z.string()).optional(),
  envUnset: z.array(EnvKeySchema).max(64).optional(),
  prependArgs: z.array(z.string()).max(32).optional(),
  cacheTtlSec: z.number().int().min(0).max(MAX_CACHE_TTL_SEC).optional(),
  reason: z.string().trim().max(300).optional(),
  authHint: z.string().trim().max(160).optional(),
})

export type PluginResolveResponse = z.infer<typeof PluginResolveResponseSchema>

export const PluginBeginResponseSchema = z.object({
  status: z.enum(['authorized', 'pending', 'manual', 'linked', 'failed']),
  verificationUrl: z.string().trim().min(1).max(2048).optional(),
  userCode: z.string().trim().min(1).max(128).optional(),
  deviceCode: z.string().trim().min(1).max(512).optional(),
  completeToken: z.string().trim().min(1).max(1024).optional(),
  stateToken: z.string().trim().min(1).max(2048).optional(),
  expiresAtMs: z.number().finite().positive().optional(),
  expiresInSec: z.number().finite().positive().max(86_400).optional(),
  accountLabel: z.string().trim().min(1).max(240).optional(),
  sourceTool: ToolNameRefSchema.optional(),
  pollMode: z.enum(IDENTITY_AUTH_POLL_MODES).optional(),
  pollIntervalMs: z.number().int().min(500).max(60_000).optional(),
  message: z.string().trim().max(600).optional(),
})

export type PluginBeginResponse = z.infer<typeof PluginBeginResponseSchema>

export const PluginCompleteResponseSchema = z.object({
  status: z.enum(['authorized', 'pending', 'expired', 'revoked', 'failed']),
  accountLabel: z.string().trim().min(1).max(240).optional(),
  message: z.string().trim().max(600).optional(),
})

export type PluginCompleteResponse = z.infer<typeof PluginCompleteResponseSchema>

export const PluginVerifyResponseSchema = z.object({
  authorized: z.boolean(),
  status: z.enum(['authorized', 'pending', 'expired', 'revoked']).optional(),
  accountLabel: z.string().trim().min(1).max(240).optional(),
  message: z.string().trim().max(600).optional(),
})

export type PluginVerifyResponse = z.infer<typeof PluginVerifyResponseSchema>

export const PluginResetResponseSchema = z.object({
  ok: z.boolean().optional(),
  subpaths: z.array(SafeRelativeSubpathSchema).max(16).optional(),
  message: z.string().trim().max(400).optional(),
})

export type PluginResetResponse = z.infer<typeof PluginResetResponseSchema>

export interface TrustedPluginExecutable {
  readonly executablePath: string
  readonly realPath: string
  readonly relativePath: string
  readonly mtimeMs: number
}

export interface DiscoveredIdentityPlugin {
  readonly name: string
  readonly path: string
  readonly trusted: boolean
  readonly error?: string
}

export interface PluginInspectionResult {
  readonly ok: boolean
  readonly plugin: string
  readonly executablePath: string
  readonly relativePath: string
  readonly manifest: IdentityPluginManifest
}

interface CachedResolveEntry {
  readonly value: ResolvedAdapterEnv
  readonly expiresAtMs: number
}

function isStrictlyInsideDir(rootDir: string, candidate: string): boolean {
  const rel = relative(rootDir, candidate)
  if (!rel || rel === '.') return false
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    return false
  }
  return !isAbsolute(rel)
}

function assertNotGroupOrWorldWritable(targetPath: string, label: string, platform: NodeJS.Platform): void {
  if (platform === 'win32') return
  const st = statSync(targetPath)
  if ((st.mode & 0o022) !== 0) {
    const perm = (st.mode & 0o777).toString(8).padStart(3, '0')
    throw new Error(
      `Identity plugin ${label} "${targetPath}" has unsafe permissions (${perm}); must not be group/world-writable (run chmod 700 or 755)`,
    )
  }
}

/**
 * Resolve and validate an identity plugin executable against the trusted
 * `<workmateHome>/identity-plugins/` root:
 * - rejects path traversal (`..`) and symlink escapes outside the root,
 * - requires a regular executable file,
 * - on POSIX, rejects group-writable or world-writable plugin files and parent dirs.
 */
export function resolveTrustedPluginExecutable(
  pluginsRoot: string,
  rawPlugin: string,
  platform: NodeJS.Platform = process.platform,
): TrustedPluginExecutable {
  const clean = rawPlugin.trim()
  if (!clean || /[\r\n\0]/.test(clean)) {
    throw new Error('Identity plugin path must be a non-empty string without control characters')
  }
  const absRoot = resolve(pluginsRoot)
  if (!existsSync(absRoot)) {
    throw new Error(
      `Identity plugins directory "${absRoot}" does not exist; place executable adapters inside it first`,
    )
  }
  const realRoot = realpathSync(absRoot)
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`Identity plugins root "${realRoot}" is not a directory`)
  }
  assertNotGroupOrWorldWritable(realRoot, 'directory', platform)

  const candidate = isAbsolute(clean) ? resolve(clean) : resolve(absRoot, clean)
  if (!isStrictlyInsideDir(absRoot, candidate)) {
    throw new Error(
      `Refusing identity plugin "${rawPlugin}": must reside inside trusted directory "${absRoot}"`,
    )
  }
  if (!existsSync(candidate)) {
    throw new Error(`Identity plugin executable not found: "${candidate}"`)
  }
  const realTarget = realpathSync(candidate)
  if (!isStrictlyInsideDir(realRoot, realTarget)) {
    throw new Error(
      `Refusing identity plugin "${rawPlugin}": symlink resolves outside trusted directory "${realRoot}"`,
    )
  }

  // Validate intermediate directories between root and target against tampering.
  let curDir = dirname(realTarget)
  while (curDir !== realRoot && isStrictlyInsideDir(realRoot, curDir)) {
    assertNotGroupOrWorldWritable(curDir, 'parent directory', platform)
    const nextDir = dirname(curDir)
    if (nextDir === curDir) break
    curDir = nextDir
  }

  const st = statSync(realTarget)
  if (!st.isFile()) {
    throw new Error(`Identity plugin "${candidate}" is not a regular file`)
  }
  assertNotGroupOrWorldWritable(realTarget, 'file', platform)
  if (platform !== 'win32') {
    try {
      accessSync(realTarget, fsConstants.X_OK)
    } catch {
      throw new Error(
        `Identity plugin "${candidate}" is not executable (run chmod 700 "${candidate}")`,
      )
    }
  }

  return {
    executablePath: candidate,
    realPath: realTarget,
    relativePath: relative(realRoot, realTarget).replace(/\\/g, '/'),
    mtimeMs: st.mtimeMs,
  }
}

export function listDiscoveredIdentityPlugins(
  pluginsRoot: string,
  platform: NodeJS.Platform = process.platform,
): DiscoveredIdentityPlugin[] {
  const absRoot = resolve(pluginsRoot)
  if (!existsSync(absRoot)) return []
  const entries = readdirSync(absRoot).sort()
  const out: DiscoveredIdentityPlugin[] = []
  for (const name of entries) {
    if (name.startsWith('.') || name.includes('.tmp.')) continue
    const full = join(absRoot, name)
    let isDir = false
    try {
      isDir = statSync(full).isDirectory()
    } catch {
      // Fall through to validator for explicit error message.
    }
    if (isDir) continue
    try {
      const resolved = resolveTrustedPluginExecutable(absRoot, name, platform)
      out.push({ name, path: resolved.executablePath, trusted: true })
    } catch (err) {
      out.push({
        name,
        path: full,
        trusted: false,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return out
}

/**
 * Extract a deterministic cache key slice from CLI arguments for flags declared
 * in a plugin manifest's `cacheKeyFlags` (supports both `--flag value` and `--flag=value`).
 */
export function extractFlagCacheKey(
  toolArgs: readonly string[] | undefined,
  cacheKeyFlags: readonly string[] | undefined,
): string {
  if (!toolArgs || toolArgs.length === 0 || !cacheKeyFlags || cacheKeyFlags.length === 0) {
    return ''
  }
  const flagSet = new Set(cacheKeyFlags.map((f) => f.trim()).filter(Boolean))
  if (flagSet.size === 0) return ''

  const matched = new Map<string, string>()
  for (let i = 0; i < toolArgs.length; i += 1) {
    const arg = toolArgs[i]!
    if (arg === '--') break
    const eqIdx = arg.indexOf('=')
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx)
      if (flagSet.has(flag)) {
        matched.set(flag, arg.slice(eqIdx + 1))
      }
      continue
    }
    if (flagSet.has(arg)) {
      const next = toolArgs[i + 1]
      if (next !== undefined && !next.startsWith('-')) {
        matched.set(arg, next)
        i += 1
      } else {
        matched.set(arg, '1')
      }
    }
  }
  if (matched.size === 0) return ''
  return [...flagSet]
    .sort()
    .filter((flag) => matched.has(flag))
    .map((flag) => `${flag}=${matched.get(flag)}`)
    .join('\0')
}

function parseStrictPluginJson<T>(
  toolName: string,
  action: IdentityPluginAction,
  stdout: string,
  stderr: string,
  exitCode: number,
  schema: z.ZodType<T>,
): T {
  const trimmed = stdout.trim()
  if (exitCode !== 0) {
    const detail = (stderr || trimmed).trim().slice(0, 300)
    throw new Error(
      `Identity plugin for "${toolName}" failed during "${action}" (exit ${exitCode})${detail ? `: ${detail}` : ''}`,
    )
  }
  if (!trimmed) {
    throw new Error(`Identity plugin for "${toolName}" returned empty stdout for "${action}"`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch (err) {
    throw new Error(
      `Identity plugin for "${toolName}" returned invalid JSON for "${action}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
  const validated = schema.safeParse(parsed)
  if (!validated.success) {
    const issue = validated.error.issues[0]
    const path = issue?.path?.length ? `${issue.path.join('.')}: ` : ''
    throw new Error(
      `Identity plugin for "${toolName}" violated "${action}" schema (${path}${issue?.message ?? 'invalid payload'})`,
    )
  }
  return validated.data
}

function setLruEntry<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number): void {
  if (map.has(key)) {
    map.delete(key)
  } else if (map.size >= maxEntries) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

export interface PluginToolDriverOptions {
  readonly pluginsRoot: string
  readonly shimsDir: string
  readonly adapters: ToolAdapterEngine
  readonly runner: SandboxCommandRunner
  readonly baseEnv?: NodeJS.ProcessEnv
  readonly platform?: NodeJS.Platform
}

export class PluginToolDriver {
  private readonly manifestCache = new Map<string, IdentityPluginManifest>()
  private readonly resolveCache = new Map<string, CachedResolveEntry>()
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly platform: NodeJS.Platform

  constructor(private readonly options: PluginToolDriverOptions) {
    this.baseEnv = options.baseEnv ?? process.env
    this.platform = options.platform ?? process.platform
  }

  get pluginsRoot(): string {
    return this.options.pluginsRoot
  }

  clearAllCaches(): void {
    this.manifestCache.clear()
    this.resolveCache.clear()
  }

  invalidateMember(unionId: string, toolName?: string): void {
    const prefix = toolName ? `${unionId}\0${toolName}\0` : `${unionId}\0`
    for (const key of this.resolveCache.keys()) {
      if (key.startsWith(prefix)) {
        this.resolveCache.delete(key)
      }
    }
  }

  validateToolExecutable(tool: IdentityToolConfig): TrustedPluginExecutable {
    if (!tool.plugin?.trim()) {
      throw new Error(`Identity tool "${tool.name}" is in plugin mode without a "plugin" path`)
    }
    return resolveTrustedPluginExecutable(this.options.pluginsRoot, tool.plugin, this.platform)
  }

  private buildExecutableCacheScope(
    trusted: TrustedPluginExecutable,
    pluginArgs?: readonly string[],
  ): string {
    return `${trusted.realPath}\0${trusted.mtimeMs}\0${(pluginArgs ?? []).join('\u0001')}`
  }

  private getCachedManifestSync(trusted: TrustedPluginExecutable, pluginArgs?: readonly string[]): IdentityPluginManifest | undefined {
    return this.manifestCache.get(this.buildExecutableCacheScope(trusted, pluginArgs))
  }

  getCachedManifestForTool(tool: IdentityToolConfig): IdentityPluginManifest | undefined {
    if (tool.mode !== 'plugin' || !tool.plugin?.trim()) return undefined
    try {
      const trusted = this.validateToolExecutable(tool)
      return this.getCachedManifestSync(trusted, tool.pluginArgs)
    } catch {
      // Unreadable or removed plugin file; caller will fail closed during async action.
      return undefined
    }
  }

  async getManifest(tool: IdentityToolConfig, signal?: AbortSignal): Promise<IdentityPluginManifest> {
    const trusted = this.validateToolExecutable(tool)
    const cacheKey = this.buildExecutableCacheScope(trusted, tool.pluginArgs)
    const cached = this.manifestCache.get(cacheKey)
    if (cached) {
      setLruEntry(this.manifestCache, cacheKey, cached, MAX_MANIFEST_CACHE_ENTRIES)
      return cached
    }
    const manifest = await this.invokePlugin({
      trusted,
      tool,
      action: 'manifest',
      payload: this.buildBasePayload('manifest', tool),
      schema: PluginManifestResponseSchema,
      ...(signal ? { signal } : {}),
    })
    setLruEntry(this.manifestCache, cacheKey, manifest, MAX_MANIFEST_CACHE_ENTRIES)
    return manifest
  }

  async inspectPlugin(input: {
    readonly plugin: string
    readonly toolName?: string
    readonly pluginArgs?: readonly string[]
    readonly pluginConfig?: Readonly<Record<string, unknown>>
    readonly pluginTimeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<PluginInspectionResult> {
    const trusted = resolveTrustedPluginExecutable(
      this.options.pluginsRoot,
      input.plugin,
      this.platform,
    )
    const syntheticTool: IdentityToolConfig = {
      name: input.toolName?.trim() || 'inspect',
      enabled: true,
      mode: 'plugin',
      plugin: trusted.relativePath,
      ...(input.pluginArgs ? { pluginArgs: [...input.pluginArgs] } : {}),
      ...(input.pluginConfig ? { pluginConfig: { ...input.pluginConfig } } : {}),
      ...(input.pluginTimeoutMs ? { pluginTimeoutMs: input.pluginTimeoutMs } : {}),
    }
    const manifest = await this.invokePlugin({
      trusted,
      tool: syntheticTool,
      action: 'manifest',
      payload: this.buildBasePayload('manifest', syntheticTool),
      schema: PluginManifestResponseSchema,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return {
      ok: true,
      plugin: input.plugin,
      executablePath: trusted.executablePath,
      relativePath: trusted.relativePath,
      manifest,
    }
  }

  async resolveEnv(input: {
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly manifest?: IdentityPluginManifest
    readonly toolArgs?: readonly string[]
    readonly depEnvs?: Readonly<Record<string, ResolvedAdapterEnv>>
    readonly bypassCache?: boolean
    readonly signal?: AbortSignal
  }): Promise<ResolvedAdapterEnv> {
    const { tool, member, paths, toolArgs, depEnvs, signal } = input
    const trusted = this.validateToolExecutable(tool)
    const execScope = this.buildExecutableCacheScope(trusted, tool.pluginArgs)
    const manifest =
      input.manifest ??
      this.getCachedManifestSync(trusted, tool.pluginArgs) ??
      (await this.getManifest(tool, signal))
    const flagKey = extractFlagCacheKey(toolArgs, manifest.cacheKeyFlags)
    const cacheKey = `${member.unionId}\0${tool.name}\0${execScope}\0${flagKey}`

    if (!input.bypassCache) {
      const hit = this.resolveCache.get(cacheKey)
      if (hit) {
        if (Date.now() < hit.expiresAtMs) {
          setLruEntry(this.resolveCache, cacheKey, hit, MAX_RESOLVE_CACHE_ENTRIES)
          return hit.value
        }
        this.resolveCache.delete(cacheKey)
      }
    }

    const res = await this.invokePlugin({
      trusted,
      tool,
      action: 'resolve',
      payload: {
        ...this.buildBasePayload('resolve', tool),
        member: this.serializeMember(member),
        sandbox: paths,
        toolArgs: toolArgs ? [...toolArgs] : [],
        depEnvs: depEnvs ?? {},
      },
      schema: PluginResolveResponseSchema,
      ...(signal ? { signal } : {}),
    })

    if (res.allowed === false) {
      throw new Error(
        res.reason || `Identity plugin denied execution of "${tool.name}" for member "${member.slug}"`,
      )
    }

    const merged = this.mergeToolStaticOverrides(tool, member, paths, manifest, res)
    if (res.cacheTtlSec && res.cacheTtlSec > 0) {
      setLruEntry(
        this.resolveCache,
        cacheKey,
        { value: merged, expiresAtMs: Date.now() + res.cacheTtlSec * 1000 },
        MAX_RESOLVE_CACHE_ENTRIES,
      )
    }
    return merged
  }

  async resolveAnonymous(input: {
    readonly tool: IdentityToolConfig
    readonly toolArgs?: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<{ readonly allowed: true; readonly env: ResolvedAdapterEnv; readonly reason?: string } | undefined> {
    const { tool, toolArgs, signal } = input
    const manifest = await this.getManifest(tool, signal)
    if (!manifest.supportsAnonymous) return undefined
    const trusted = this.validateToolExecutable(tool)
    const res = await this.invokePlugin({
      trusted,
      tool,
      action: 'resolve',
      payload: {
        ...this.buildBasePayload('resolve', tool),
        anonymous: true,
        toolArgs: toolArgs ? [...toolArgs] : [],
        depEnvs: {},
      },
      schema: PluginResolveResponseSchema,
      ...(signal ? { signal } : {}),
    })
    if (res.allowed !== true) return undefined
    const envSet: Record<string, string> = { ...(res.envSet ?? {}) }
    const envUnset = new Set<string>([...(tool.stripEnvKeys ?? []), ...(res.envUnset ?? [])])
    for (const key of Object.keys(envSet)) envUnset.delete(key)
    const prependArgs = [...(tool.prependArgs ?? []), ...(res.prependArgs ?? [])]
    return {
      allowed: true,
      env: { envSet, envUnset: [...envUnset], prependArgs },
      ...(res.reason ? { reason: res.reason } : {}),
    }
  }

  async beginAuth(input: {
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly depEnvs?: Readonly<Record<string, ResolvedAdapterEnv>>
    readonly signal?: AbortSignal
  }): Promise<PluginBeginResponse> {
    const trusted = this.validateToolExecutable(input.tool)
    return this.invokePlugin({
      trusted,
      tool: input.tool,
      action: 'begin',
      payload: {
        ...this.buildBasePayload('begin', input.tool),
        member: this.serializeMember(input.member),
        sandbox: input.paths,
        depEnvs: input.depEnvs ?? {},
      },
      schema: PluginBeginResponseSchema,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  async completeAuth(input: {
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly existingGrant?: MemberToolGrantRecord
    readonly token?: string
    readonly depEnvs?: Readonly<Record<string, ResolvedAdapterEnv>>
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<PluginCompleteResponse> {
    const trusted = this.validateToolExecutable(input.tool)
    const stateToken =
      input.token?.trim() ||
      input.existingGrant?.authMeta?.stateToken?.trim() ||
      input.existingGrant?.authMeta?.completeToken?.trim() ||
      input.existingGrant?.authMeta?.deviceCode?.trim() ||
      undefined
    const timeoutMs = input.timeoutMs ?? input.tool.pluginTimeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS
    return this.invokePlugin({
      trusted,
      tool: input.tool,
      action: 'complete',
      timeoutMs,
      payload: {
        ...this.buildBasePayload('complete', input.tool),
        member: this.serializeMember(input.member),
        sandbox: input.paths,
        depEnvs: input.depEnvs ?? {},
        timeoutMs,
        auth: {
          ...(stateToken ? { stateToken, token: stateToken } : {}),
          ...(input.existingGrant?.authMeta?.deviceCode
            ? { deviceCode: input.existingGrant.authMeta.deviceCode }
            : {}),
          ...(input.existingGrant?.authMeta?.completeToken
            ? { completeToken: input.existingGrant.authMeta.completeToken }
            : {}),
          ...(input.existingGrant?.authMeta?.userCode
            ? { userCode: input.existingGrant.authMeta.userCode }
            : {}),
          ...(input.existingGrant?.authMeta?.verificationUrl
            ? { verificationUrl: input.existingGrant.authMeta.verificationUrl }
            : {}),
          ...(input.existingGrant?.authMeta?.expiresAtMs !== undefined
            ? { expiresAtMs: input.existingGrant.authMeta.expiresAtMs }
            : {}),
        },
      },
      schema: PluginCompleteResponseSchema,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  async verifyAuth(input: {
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly depEnvs?: Readonly<Record<string, ResolvedAdapterEnv>>
    readonly signal?: AbortSignal
  }): Promise<PluginVerifyResponse> {
    const trusted = this.validateToolExecutable(input.tool)
    return this.invokePlugin({
      trusted,
      tool: input.tool,
      action: 'verify',
      payload: {
        ...this.buildBasePayload('verify', input.tool),
        member: this.serializeMember(input.member),
        sandbox: input.paths,
        depEnvs: input.depEnvs ?? {},
      },
      schema: PluginVerifyResponseSchema,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  async resetTool(input: {
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly depEnvs?: Readonly<Record<string, ResolvedAdapterEnv>>
    readonly signal?: AbortSignal
  }): Promise<PluginResetResponse> {
    const trusted = this.validateToolExecutable(input.tool)
    return this.invokePlugin({
      trusted,
      tool: input.tool,
      action: 'reset',
      payload: {
        ...this.buildBasePayload('reset', input.tool),
        member: this.serializeMember(input.member),
        sandbox: input.paths,
        depEnvs: input.depEnvs ?? {},
      },
      schema: PluginResetResponseSchema,
      ...(input.signal ? { signal: input.signal } : {}),
    })
  }

  private mergeToolStaticOverrides(
    tool: IdentityToolConfig,
    member: MemberIdentityRecord,
    paths: SandboxPaths,
    manifest: IdentityPluginManifest | undefined,
    res: PluginResolveResponse,
  ): ResolvedAdapterEnv {
    const envSet: Record<string, string> = {}
    const isolateHome = tool.isolateHome ?? manifest?.isolateHome ?? false
    if (isolateHome) {
      envSet.HOME = paths.homeDir
      envSet.XDG_CONFIG_HOME = paths.xdgConfigDir
      envSet.XDG_DATA_HOME = paths.xdgDataDir
      envSet.XDG_CACHE_HOME = paths.xdgCacheDir
    }
    if (res.envSet) {
      Object.assign(envSet, res.envSet)
    }
    if (tool.extraEnv) {
      for (const [k, v] of Object.entries(tool.extraEnv)) {
        envSet[k] = expandSandboxPlaceholders(v, member, paths)
      }
    }
    const envUnset = new Set<string>([...(tool.stripEnvKeys ?? []), ...(res.envUnset ?? [])])
    for (const k of Object.keys(envSet)) {
      envUnset.delete(k)
    }
    const prependArgs = [...(tool.prependArgs ?? []), ...(res.prependArgs ?? [])]
    return {
      envSet,
      envUnset: [...envUnset],
      prependArgs,
    }
  }

  private buildBasePayload(action: IdentityPluginAction, tool: IdentityToolConfig): Record<string, unknown> {
    const realBinary = resolveRealBinaryOnPath(tool.name, this.baseEnv.PATH, this.options.shimsDir)
    return {
      protocolVersion: IDENTITY_PLUGIN_PROTOCOL_VERSION,
      action,
      tool: {
        name: tool.name,
        mode: tool.mode,
        ...(tool.description ? { description: tool.description } : {}),
        ...(tool.requireAuth !== undefined ? { requireAuth: tool.requireAuth } : {}),
        ...(tool.isolateHome !== undefined ? { isolateHome: tool.isolateHome } : {}),
        ...(tool.dependsOn ? { dependsOn: [...tool.dependsOn] } : {}),
        ...(tool.pluginConfig ? { pluginConfig: tool.pluginConfig } : {}),
      },
      host: {
        workmateHome: dirname(this.options.pluginsRoot),
        pluginsDir: this.options.pluginsRoot,
        shimsDir: this.options.shimsDir,
        ...(realBinary ? { realBinary } : {}),
      },
    }
  }

  private serializeMember(member: MemberIdentityRecord): Record<string, unknown> {
    return {
      unionId: member.unionId,
      slug: member.slug,
      displayName: member.displayName,
      ...(member.gitName ? { gitName: member.gitName } : {}),
      ...(member.gitEmail ? { gitEmail: member.gitEmail } : {}),
    }
  }

  private async invokePlugin<T>(input: {
    readonly trusted: TrustedPluginExecutable
    readonly tool: IdentityToolConfig
    readonly action: IdentityPluginAction
    readonly payload: Record<string, unknown>
    readonly schema: z.ZodType<T>
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  }): Promise<T> {
    const env = this.options.adapters.buildHelperProcessEnv({
      envSet: {},
      envUnset: [],
      prependArgs: [],
    })
    const args = [...(input.tool.pluginArgs ?? []), input.action]
    const timeoutMs = input.timeoutMs ?? input.tool.pluginTimeoutMs ?? DEFAULT_PLUGIN_TIMEOUT_MS
    const res = await this.options.runner(input.trusted.executablePath, args, {
      env,
      stdin: `${JSON.stringify(input.payload)}\n`,
      timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
    })
    return parseStrictPluginJson(
      input.tool.name,
      input.action,
      res.stdout,
      res.stderr,
      res.exitCode,
      input.schema,
    )
  }
}

export function resolvePollProfileFromMeta(input: {
  readonly tool: IdentityToolConfig
  readonly grant?: MemberToolGrantRecord
  readonly manifest?: IdentityPluginManifest
}): { readonly mode: IdentityAuthPollMode; readonly intervalMs?: number } {
  const mode: IdentityAuthPollMode =
    input.grant?.authMeta?.pollMode ??
    input.manifest?.pollMode ??
    (input.tool.mode === 'lark-cli' ? 'blocking' : 'poll')
  const intervalMs = input.grant?.authMeta?.pollIntervalMs ?? input.manifest?.pollIntervalMs
  return {
    mode,
    ...(intervalMs !== undefined ? { intervalMs } : {}),
  }
}
