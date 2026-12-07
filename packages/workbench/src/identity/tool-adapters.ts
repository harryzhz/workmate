import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { buildZeroCredentialGitEnvDefaults } from './git-readonly.js'
import { writePrivateFileAtomic } from './sandbox-fs.js'
import type {
  IdentitySandboxConfig,
  IdentityToolConfig,
  MemberGitRule,
  MemberIdentityRecord,
  SandboxPaths,
} from './types.js'

const MAX_TOKEN_CACHE_ENTRIES = 256
const DEFAULT_TOKEN_CACHE_TTL_SEC = 600
const DEFAULT_SUBPROCESS_TIMEOUT_MS = 20_000
const MAX_SUBPROCESS_OUTPUT_BYTES = 1024 * 1024

export interface SandboxExecResult {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export type SandboxCommandRunner = (
  command: string,
  args: readonly string[],
  options: {
    readonly env: NodeJS.ProcessEnv
    readonly stdin?: string
    readonly timeoutMs?: number
    readonly signal?: AbortSignal
  },
) => Promise<SandboxExecResult>

export interface ResolvedAdapterEnv {
  readonly envSet: Record<string, string>
  readonly envUnset: string[]
  readonly prependArgs: string[]
}

interface CachedTokenEntry {
  readonly token: string
  readonly expiresAtMs: number
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath)
  } catch {
    // Non-existent path before first shim sync.
    return resolve(targetPath)
  }
}

/**
 * Strip `identityShimsDir` from PATH so helper commands (token-exchange / auth-flow)
 * always invoke the real host binary and never recurse through a WorkMate shim.
 */
export function stripShimsDirFromPath(rawPath: string | undefined, shimsDir: string): string {
  if (!rawPath) return ''
  const targetReal = safeRealpath(shimsDir)
  const targetAbs = resolve(shimsDir)
  return rawPath
    .split(delimiter)
    .filter((segment) => {
      const clean = segment.trim()
      if (!clean) return false
      const abs = resolve(clean)
      if (abs === targetAbs) return false
      return safeRealpath(clean) !== targetReal
    })
    .join(delimiter)
}

export const defaultSandboxCommandRunner: SandboxCommandRunner = (command, args, options) =>
  new Promise<SandboxExecResult>((resolvePromise, rejectPromise) => {
    const child = execFile(
      command,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs ?? DEFAULT_SUBPROCESS_TIMEOUT_MS,
        maxBuffer: MAX_SUBPROCESS_OUTPUT_BYTES,
        encoding: 'utf8',
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const code = (err as NodeJS.ErrnoException & { code?: number | string }).code
        if (code === 'ENOENT') {
          rejectPromise(new Error(`Command "${command}" was not found on PATH`))
          return
        }
        if (err.name === 'AbortError' || code === 'ABORT_ERR') {
          rejectPromise(new Error(`Command "${command}" aborted`))
          return
        }
        const numericCode = typeof code === 'number' ? code : 1
        resolvePromise({
          exitCode: numericCode,
          stdout: stdout ?? '',
          stderr: stderr || err.message || '',
        })
      },
    )
    if (options.stdin !== undefined && child.stdin) {
      child.stdin.end(options.stdin)
    }
  })

export function expandSandboxPlaceholders(
  template: string,
  member: MemberIdentityRecord,
  paths: SandboxPaths,
): string {
  return template
    .replaceAll('${SANDBOX_DIR}', paths.rootDir)
    .replaceAll('${SANDBOX_HOME}', paths.homeDir)
    .replaceAll('${SANDBOX_CONFIG}', paths.xdgConfigDir)
    .replaceAll('${SANDBOX_DATA}', paths.xdgDataDir)
    .replaceAll('${SANDBOX_CACHE}', paths.xdgCacheDir)
    .replaceAll('${MEMBER_SLUG}', member.slug)
    .replaceAll('${MEMBER_UNION_ID}', member.unionId)
    .replaceAll('${MEMBER_NAME}', member.displayName || member.slug)
}

export function extractJsonPath(payload: unknown, dotPath: string): string | undefined {
  const parts = dotPath
    .split('.')
    .map((p) => p.trim())
    .filter(Boolean)
  let current: unknown = payload
  for (const part of parts) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[part]
  }
  if (typeof current === 'string') {
    const trimmed = current.trim()
    return trimmed || undefined
  }
  if (typeof current === 'number' || typeof current === 'boolean') {
    return String(current)
  }
  return undefined
}

function escapeGitConfigValue(val: string): string {
  return val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, ' ').trim()
}

const VALID_GH_HOST_RE = /^[a-zA-Z0-9.-]+(?::\d+)?$/

function quotePosixShellArg(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

function isExecutableFile(candidate: string): boolean {
  if (!existsSync(candidate)) return false
  if (process.platform === 'win32') return true
  try {
    accessSync(candidate, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Resolve a host binary on `PATH` after stripping `shimsDir` so helper commands
 * embedded into sandbox configs invoke the real CLI rather than recursing into a shim.
 */
export function resolveRealBinaryOnPath(
  binary: string,
  rawPath: string | undefined,
  shimsDir: string,
): string | undefined {
  const cleanBinary = binary.trim()
  if (!cleanBinary) return undefined
  if (isAbsolute(cleanBinary) || cleanBinary.includes('/') || cleanBinary.includes('\\')) {
    return isExecutableFile(cleanBinary) ? cleanBinary : undefined
  }
  const cleanPath = stripShimsDirFromPath(rawPath, shimsDir)
  if (!cleanPath) return undefined
  const suffixes =
    process.platform === 'win32'
      ? cleanBinary.includes('.')
        ? ['']
        : ['.exe', '.cmd', '.bat', '']
      : ['']
  for (const dir of cleanPath.split(delimiter)) {
    const trimmedDir = dir.trim()
    if (!trimmedDir) continue
    for (const suffix of suffixes) {
      const candidate = join(trimmedDir, `${cleanBinary}${suffix}`)
      if (isExecutableFile(candidate)) return candidate
    }
  }
  return undefined
}

/**
 * Parse authenticated hostnames from a member sandbox's `gh/hosts.yml`.
 * Returns HTTPS credential scope URLs (including `https://gist.github.com` for `github.com`).
 */
export function parseGhAuthenticatedCredentialUrls(ghConfigDir: string): string[] {
  const hostsPath = join(ghConfigDir, 'hosts.yml')
  if (!existsSync(hostsPath)) return []
  let raw: string
  try {
    raw = readFileSync(hostsPath, 'utf8')
  } catch {
    return []
  }
  const urls: string[] = []
  const seen = new Set<string>()
  const addUrl = (url: string) => {
    if (!seen.has(url)) {
      seen.add(url)
      urls.push(url)
    }
  }
  for (const rawLine of raw.split(/\r?\n/)) {
    if (!rawLine || /^\s/.test(rawLine)) continue
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---') continue
    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) continue
    const host = trimmed.slice(0, colonIdx).trim().replace(/^['"]|['"]$/g, '')
    if (!VALID_GH_HOST_RE.test(host) || host.startsWith('.') || host.endsWith('.')) continue
    addUrl(`https://${host}`)
    if (host.toLowerCase() === 'github.com') {
      addUrl('https://gist.github.com')
    }
  }
  return urls
}

export interface GhGitCredentialBinding {
  readonly ghConfigDir: string
  readonly credentialUrls: readonly string[]
  readonly helperCommand: string
}

export function buildGhGitCredentialHelperCommand(
  ghBinaryPath: string,
  ghConfigDir: string,
): string {
  return `!GH_CONFIG_DIR=${quotePosixShellArg(ghConfigDir)} GH_PROMPT_DISABLED=1 ${quotePosixShellArg(ghBinaryPath)} auth git-credential`
}

export interface SyncSandboxGitConfigOptions {
  readonly hostHomeOverride?: string
  readonly ghCredential?: GhGitCredentialBinding
}

function normalizeGitDirPattern(rawPattern: string, hostHome: string): string {
  const trimmed = rawPattern.trim()
  const expanded =
    trimmed === '~'
      ? hostHome
      : trimmed.startsWith('~/') || trimmed.startsWith('~\\')
        ? join(hostHome, trimmed.slice(2))
        : trimmed
  const canonical = existsSync(expanded) ? safeRealpath(expanded) : expanded
  const posix = canonical.replace(/\\/g, '/')
  return posix.endsWith('/') ? posix : `${posix}/`
}

function buildIncludeIfCondition(rule: MemberGitRule, hostHome: string): string {
  if (rule.matchType === 'gitdir') {
    const dirPattern = normalizeGitDirPattern(rule.pattern, hostHome)
    return `gitdir:${escapeGitConfigValue(dirPattern)}`
  }
  return `hasconfig:remote.*.url:${escapeGitConfigValue(rule.pattern)}`
}

export function syncSandboxGitConfig(
  member: MemberIdentityRecord,
  paths: SandboxPaths,
  tool: IdentityToolConfig,
  optionsOrHostHome?: string | SyncSandboxGitConfigOptions,
): string {
  const syncOptions: SyncSandboxGitConfigOptions =
    typeof optionsOrHostHome === 'string'
      ? { hostHomeOverride: optionsOrHostHome }
      : (optionsOrHostHome ?? {})
  const hostHome =
    syncOptions.hostHomeOverride?.trim() || process.env.WORKMATE_HOST_HOME?.trim() || homedir()
  const lines: string[] = [
    '# Managed by WorkMate member identity sandbox — do not edit manually.',
  ]
  const authorName = member.gitName?.trim() || member.displayName?.trim()
  const authorEmail = member.gitEmail?.trim()
  if (authorName || authorEmail) {
    lines.push('[user]')
    if (authorName) lines.push(`\tname = "${escapeGitConfigValue(authorName)}"`)
    if (authorEmail) lines.push(`\temail = "${escapeGitConfigValue(authorEmail)}"`)
  }
  // Always clear inherited credential helpers first (e.g. macOS system `osxkeychain`
  // or host global helpers) so sandboxed git never falls back to host owner credentials.
  lines.push('[credential]')
  lines.push('\thelper =')
  if (tool.credentialHelperCommand?.trim()) {
    const expandedHelper = expandSandboxPlaceholders(
      tool.credentialHelperCommand.trim(),
      member,
      paths,
    )
    lines.push(`\thelper = "${escapeGitConfigValue(expandedHelper)}"`)
  }

  const ghCredential = syncOptions.ghCredential
  if (ghCredential && ghCredential.credentialUrls.length > 0 && ghCredential.helperCommand.trim()) {
    for (const url of ghCredential.credentialUrls) {
      lines.push(`[credential "${escapeGitConfigValue(url)}"]`)
      lines.push('\thelper =')
      lines.push(`\thelper = "${escapeGitConfigValue(ghCredential.helperCommand)}"`)
    }
  }

  // Synchronize per-member conditional Git override rules (`[includeIf ...]`)
  const rulesDir = join(paths.gitDir, 'rules')
  const rules = member.gitRules ?? []
  const keepRuleFiles = new Set<string>()
  for (const rule of rules) {
    const fileName = `${rule.id}.gitconfig`
    keepRuleFiles.add(fileName)
    const ruleFilePath = join(rulesDir, fileName)
    const ruleLines: string[] = [
      `# Managed by WorkMate member identity sandbox (rule: ${rule.id})`,
    ]
    if (rule.gitName?.trim() || rule.gitEmail?.trim()) {
      ruleLines.push('[user]')
      if (rule.gitName?.trim()) ruleLines.push(`\tname = "${escapeGitConfigValue(rule.gitName)}"`)
      if (rule.gitEmail?.trim()) ruleLines.push(`\temail = "${escapeGitConfigValue(rule.gitEmail)}"`)
    }
    if (rule.credentialHelperCommand?.trim()) {
      const expandedRuleHelper = expandSandboxPlaceholders(
        rule.credentialHelperCommand.trim(),
        member,
        paths,
      )
      ruleLines.push('[credential]')
      ruleLines.push('\thelper =')
      ruleLines.push(`\thelper = "${escapeGitConfigValue(expandedRuleHelper)}"`)
      if (ghCredential && ghCredential.credentialUrls.length > 0) {
        for (const url of ghCredential.credentialUrls) {
          ruleLines.push(`[credential "${escapeGitConfigValue(url)}"]`)
          ruleLines.push('\thelper =')
          ruleLines.push(`\thelper = "${escapeGitConfigValue(expandedRuleHelper)}"`)
        }
      }
    }
    ruleLines.push('')
    writePrivateFileAtomic(ruleFilePath, ruleLines.join('\n'), 0o600)

    const condition = buildIncludeIfCondition(rule, hostHome)
    const includePath = ruleFilePath.replace(/\\/g, '/')
    lines.push(`[includeIf "${condition}"]`)
    lines.push(`\tpath = "${escapeGitConfigValue(includePath)}"`)
  }

  // Prune stale rule config files when rules are removed.
  if (existsSync(rulesDir)) {
    for (const entry of readdirSync(rulesDir)) {
      if (entry.endsWith('.gitconfig') && !keepRuleFiles.has(entry)) {
        rmSync(join(rulesDir, entry), { force: true })
      }
    }
  }

  lines.push('')
  writePrivateFileAtomic(paths.gitConfigPath, lines.join('\n'), 0o600)
  return paths.gitConfigPath
}

function buildSandboxedGitSshCommand(sshDir: string): string {
  const candidates = [join(sshDir, 'id_ed25519'), join(sshDir, 'id_rsa')]
  const memberKey = candidates.find((p) => existsSync(p))
  const identityPath = memberKey ?? (process.platform === 'win32' ? 'NUL' : '/dev/null')
  const quotedKey = identityPath.includes(' ') ? `"${identityPath.replace(/"/g, '\\"')}"` : identityPath
  return `ssh -i ${quotedKey} -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes`
}

function shouldIsolateHome(tool: IdentityToolConfig): boolean {
  if (tool.isolateHome !== undefined) return tool.isolateHome
  return tool.mode === 'isolated-home' || tool.mode === 'lark-cli'
}

export function isToolAuthRequired(tool: IdentityToolConfig): boolean {
  if (tool.requireAuth !== undefined) return tool.requireAuth
  return tool.mode !== 'git'
}

/**
 * Resolve relative subpaths under a member's sandbox root to remove on single-tool reset.
 * Returns `undefined` when the tool shares the sandbox `home/` root with other tools,
 * letting the caller wipe only known tool-specific directories safely.
 */
export function resolveToolResetSubpaths(tool: IdentityToolConfig): readonly string[] | undefined {
  switch (tool.mode) {
    case 'lark-cli':
      return ['home/.lark-cli', 'home/Library/Application Support/lark-cli', 'xdg-config/lark-cli']
    case 'gh':
      return ['xdg-config/gh']
    case 'git':
      return ['git']
    default:
      return undefined
  }
}

export type PluginEnvResolver = (options: {
  readonly config: IdentitySandboxConfig
  readonly tool: IdentityToolConfig
  readonly member: MemberIdentityRecord
  readonly paths: SandboxPaths
  readonly signal?: AbortSignal
  readonly visited?: ReadonlySet<string>
}) => Promise<ResolvedAdapterEnv>

export class ToolAdapterEngine {
  private readonly tokenCache = new Map<string, CachedTokenEntry>()
  private pluginEnvResolver: PluginEnvResolver | undefined

  constructor(
    private readonly shimsDir: string,
    private readonly runner: SandboxCommandRunner = defaultSandboxCommandRunner,
    private readonly baseEnv: NodeJS.ProcessEnv = process.env,
  ) {}

  setPluginEnvResolver(resolver: PluginEnvResolver): void {
    this.pluginEnvResolver = resolver
  }

  clearTokenCache(): void {
    this.tokenCache.clear()
  }

  invalidateMemberTokens(unionId: string, toolName?: string): void {
    const prefix = toolName ? `${unionId}\0${toolName}` : `${unionId}\0`
    for (const key of this.tokenCache.keys()) {
      if (toolName ? key === prefix : key.startsWith(prefix)) {
        this.tokenCache.delete(key)
      }
    }
  }

  private getCachedToken(key: string): string | undefined {
    const entry = this.tokenCache.get(key)
    if (!entry) return undefined
    if (Date.now() >= entry.expiresAtMs) {
      this.tokenCache.delete(key)
      return undefined
    }
    // Refresh LRU order.
    this.tokenCache.delete(key)
    this.tokenCache.set(key, entry)
    return entry.token
  }

  private putCachedToken(key: string, token: string, ttlSec: number): void {
    if (this.tokenCache.has(key)) {
      this.tokenCache.delete(key)
    } else if (this.tokenCache.size >= MAX_TOKEN_CACHE_ENTRIES) {
      const oldestKey = this.tokenCache.keys().next().value
      if (oldestKey !== undefined) this.tokenCache.delete(oldestKey)
    }
    this.tokenCache.set(key, {
      token,
      expiresAtMs: Date.now() + ttlSec * 1000,
    })
  }

  /**
   * Build the full child `process.env` used by internal Workbench helpers (auth-flow
   * and token-exchange) — strips `identity-shims` from PATH, disables shell hook
   * re-prepending, applies zero-credential Git/SSH defaults so nested git/ssh fallbacks
   * never silently authenticate with host operator keys, and then applies adapter overrides.
   */
  buildHelperProcessEnv(resolved: ResolvedAdapterEnv): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...this.baseEnv }
    const gitGuard = buildZeroCredentialGitEnvDefaults()
    for (const key of gitGuard.envUnset) {
      delete env[key]
    }
    Object.assign(env, gitGuard.envSet)
    for (const key of resolved.envUnset) {
      delete env[key]
    }
    Object.assign(env, resolved.envSet)
    env.PATH = stripShimsDirFromPath(env.PATH, this.shimsDir)
    env.WORKMATE_IDENTITY_BYPASS_SHIMS = '1'
    const identityZshDir = resolve(dirname(this.shimsDir), 'identity-shell', 'zsh')
    const identityBashFile = resolve(dirname(this.shimsDir), 'identity-shell', 'bash-env.sh')
    if (env.ZDOTDIR && resolve(env.ZDOTDIR) === identityZshDir) {
      if (env.WORKMATE_ORIG_ZDOTDIR?.trim()) {
        env.ZDOTDIR = env.WORKMATE_ORIG_ZDOTDIR.trim()
      } else {
        delete env.ZDOTDIR
      }
    }
    if (env.BASH_ENV && resolve(env.BASH_ENV) === identityBashFile) {
      if (env.WORKMATE_ORIG_BASH_ENV?.trim()) {
        env.BASH_ENV = env.WORKMATE_ORIG_BASH_ENV.trim()
      } else {
        delete env.BASH_ENV
      }
    }
    return env
  }

  /**
   * Resolves a host-scoped Git credential binding backed strictly by this member's
   * isolated `gh` sandbox directory when `gh` is enabled, authorized for the member,
   * has logged-in hosts in `hosts.yml`, and a real host `gh` binary exists on PATH.
   */
  resolveGhGitCredentialBinding(
    config: IdentitySandboxConfig,
    paths: SandboxPaths,
    ghAuthorized: boolean,
  ): GhGitCredentialBinding | undefined {
    if (!ghAuthorized) return undefined
    const ghTool = config.tools.find((t) => t.mode === 'gh' && t.enabled)
    if (!ghTool) return undefined
    const ghConfigDir = join(paths.xdgConfigDir, 'gh')
    const credentialUrls = parseGhAuthenticatedCredentialUrls(ghConfigDir)
    if (credentialUrls.length === 0) return undefined
    const ghBinaryPath = resolveRealBinaryOnPath(
      ghTool.name,
      this.baseEnv.PATH,
      this.shimsDir,
    )
    if (!ghBinaryPath) return undefined
    return {
      ghConfigDir,
      credentialUrls,
      helperCommand: buildGhGitCredentialHelperCommand(ghBinaryPath, ghConfigDir),
    }
  }

  async resolveToolEnv(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly ghAuthorized?: boolean
    readonly signal?: AbortSignal
    readonly visited?: ReadonlySet<string>
  }): Promise<ResolvedAdapterEnv> {
    const { config, tool, member, paths, signal } = options
    const visited = options.visited ?? new Set<string>()
    if (visited.has(tool.name)) {
      throw new Error(`Circular identity tool dependency detected at "${tool.name}"`)
    }
    const nextVisited = new Set(visited)
    nextVisited.add(tool.name)

    const envSet: Record<string, string> = {}
    const envUnset = new Set<string>(tool.stripEnvKeys ?? [])
    const prependArgs = [...(tool.prependArgs ?? [])]

    if (shouldIsolateHome(tool)) {
      envSet.HOME = paths.homeDir
      envSet.XDG_CONFIG_HOME = paths.xdgConfigDir
      envSet.XDG_DATA_HOME = paths.xdgDataDir
      envSet.XDG_CACHE_HOME = paths.xdgCacheDir
    }

    switch (tool.mode) {
      case 'isolated-home':
        break

      case 'lark-cli': {
        // Ensure macOS Application Support directory inside isolated HOME exists for file-backed key storage.
        const macLarkSupportDir = join(paths.homeDir, 'Library', 'Application Support', 'lark-cli')
        if (!existsSync(macLarkSupportDir)) {
          mkdirSync(macLarkSupportDir, { recursive: true, mode: 0o700 })
        }
        break
      }

      case 'gh': {
        const ghConfigDir = join(paths.xdgConfigDir, 'gh')
        if (!existsSync(ghConfigDir)) {
          mkdirSync(ghConfigDir, { recursive: true, mode: 0o700 })
        }
        envSet.GH_CONFIG_DIR = ghConfigDir
        envSet.GH_PROMPT_DISABLED = '1'
        break
      }

      case 'git': {
        const ghCredential = this.resolveGhGitCredentialBinding(
          config,
          paths,
          Boolean(options.ghAuthorized),
        )
        const gitConfigPath = syncSandboxGitConfig(member, paths, tool, {
          ...(ghCredential ? { ghCredential } : {}),
        })
        envSet.GIT_CONFIG_GLOBAL = gitConfigPath
        envSet.GIT_CONFIG_NOSYSTEM = '1'
        envSet.GIT_TERMINAL_PROMPT = '0'
        envSet.GIT_SSH_COMMAND = buildSandboxedGitSshCommand(paths.sshDir)
        if (ghCredential) {
          envSet.GH_CONFIG_DIR = ghCredential.ghConfigDir
          envSet.GH_PROMPT_DISABLED = '1'
        } else {
          envUnset.add('GH_CONFIG_DIR')
        }
        envUnset.add('SSH_AUTH_SOCK')
        // Unset inherited author/committer env vars rather than forcing them so Git follows
        // native precedence: repo-local `.git/config` > member sandbox `[includeIf ...]` rules
        // > member sandbox default `[user]` in `GIT_CONFIG_GLOBAL`.
        envUnset.add('GIT_AUTHOR_NAME')
        envUnset.add('GIT_AUTHOR_EMAIL')
        envUnset.add('GIT_COMMITTER_NAME')
        envUnset.add('GIT_COMMITTER_EMAIL')
        break
      }

      case 'profile-env': {
        const key = tool.profileEnvKey!
        const prefix = tool.profilePrefix ?? ''
        envSet[key] = `${prefix}${member.slug}`
        break
      }

      case 'token-exchange': {
        const token = await this.resolveExchangedToken({
          config,
          tool,
          member,
          paths,
          baseResolved: { envSet, envUnset: [...envUnset], prependArgs },
          ...(signal ? { signal } : {}),
          visited: nextVisited,
        })
        envSet[tool.targetEnvKey!] = token
        break
      }

      case 'plugin': {
        if (!this.pluginEnvResolver) {
          throw new Error(
            `Identity tool "${tool.name}" uses "plugin" mode but no plugin driver is registered`,
          )
        }
        return this.pluginEnvResolver({
          config,
          tool,
          member,
          paths,
          ...(signal ? { signal } : {}),
          visited: nextVisited,
        })
      }
    }

    if (tool.extraEnv) {
      for (const [k, v] of Object.entries(tool.extraEnv)) {
        envSet[k] = expandSandboxPlaceholders(v, member, paths)
      }
    }

    // Remove any key from envUnset that we explicitly populated in envSet.
    for (const k of Object.keys(envSet)) {
      envUnset.delete(k)
    }

    return {
      envSet,
      envUnset: [...envUnset],
      prependArgs,
    }
  }

  private async resolveExchangedToken(options: {
    readonly config: IdentitySandboxConfig
    readonly tool: IdentityToolConfig
    readonly member: MemberIdentityRecord
    readonly paths: SandboxPaths
    readonly baseResolved: ResolvedAdapterEnv
    readonly signal?: AbortSignal
    readonly visited: ReadonlySet<string>
  }): Promise<string> {
    const { config, tool, member, paths, signal, visited } = options
    const cacheKey = `${member.unionId}\0${tool.name}`
    const cached = this.getCachedToken(cacheKey)
    if (cached) return cached

    let sourceEnv: ResolvedAdapterEnv = options.baseResolved
    if (tool.exchangeSourceTool) {
      const sourceTool = config.tools.find((t) => t.name === tool.exchangeSourceTool)
      if (!sourceTool) {
        throw new Error(
          `Token exchange source tool "${tool.exchangeSourceTool}" is not configured`,
        )
      }
      sourceEnv = await this.resolveToolEnv({
        config,
        tool: sourceTool,
        member,
        paths,
        ...(signal ? { signal } : {}),
        visited,
      })
    }

    const command = tool.exchangeCommand?.trim() || tool.exchangeSourceTool?.trim() || ''
    const args = (tool.exchangeArgs ?? []).map((arg) =>
      expandSandboxPlaceholders(arg, member, paths),
    )
    const childEnv = this.buildHelperProcessEnv(sourceEnv)
    const res = await this.runner(command, args, {
      env: childEnv,
      timeoutMs: DEFAULT_SUBPROCESS_TIMEOUT_MS,
      ...(signal ? { signal } : {}),
    })
    if (res.exitCode !== 0) {
      const detail = (res.stderr || res.stdout).trim().slice(0, 300)
      throw new Error(
        `Token exchange failed for "${tool.name}" (exit ${res.exitCode})${detail ? `: ${detail}` : ''}`,
      )
    }

    const token = parseExchangedTokenOutput(res.stdout, tool.exchangeJsonPath)
    if (!token) {
      throw new Error(`Token exchange for "${tool.name}" returned an empty token`)
    }
    const ttlSec = tool.exchangeCacheTtlSec ?? DEFAULT_TOKEN_CACHE_TTL_SEC
    this.putCachedToken(cacheKey, token, ttlSec)
    return token
  }
}

export function parseExchangedTokenOutput(
  stdout: string,
  jsonPath?: string,
): string | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  if (jsonPath) {
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return undefined
    }
    return extractJsonPath(parsed, jsonPath)
  }
  // If stdout is JSON with a common token field, extract it gracefully; otherwise treat single line as raw token.
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>
      for (const candidate of ['token', 'jwt', 'access_token', 'data.token', 'data.jwt']) {
        const hit = extractJsonPath(parsed, candidate)
        if (hit) return hit
      }
    } catch {
      // Fall through to plain-text parsing.
    }
  }
  const firstLine = trimmed.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim()
  return firstLine || undefined
}
