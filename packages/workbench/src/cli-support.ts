import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { atomicWriteTextFile } from './atomic-fs.js'

export interface CliAuthEndpoint {
  readonly endpointFile: string
  readonly apiBaseUrl: string
  readonly token: string
  verify(candidateHeaderOrToken: string | undefined): boolean
  signSessionProof(sessionId: string): string
  verifySessionProof(sessionId: string, proof: string | undefined): boolean
  updateBaseUrl(
    nextPublicBaseUrl: string,
    extra?: { readonly ambientSessionEnvKeys?: readonly string[] },
  ): void
}

export interface OperatorAuthToken {
  readonly tokenFile: string
  readonly token: string
  verify(candidateHeaderOrToken: string | undefined): boolean
}

export const OPERATOR_TOKEN_FILENAME = 'operator-token'
export const OPERATOR_TOKEN_HEADER = 'x-workmate-operator'
export const CLI_SESSION_ID_HEADER = 'x-workmate-session-id'
export const EXTERNAL_SESSION_ID_HEADER = 'x-workmate-external-session-id'
export const CLI_SESSION_PROOF_HEADER = 'x-workmate-session-proof'
export const WORKMATE_SESSION_PROOF_ENV = 'WORKMATE_SESSION_PROOF'

const CLI_SESSION_PROOF_DOMAIN = 'workmate-cli-session:v1:'

export function signCliSessionProof(token: string, sessionId: string): string {
  const cleanSessionId = sessionId.trim()
  if (!token || !cleanSessionId) return ''
  return createHmac('sha256', token)
    .update(`${CLI_SESSION_PROOF_DOMAIN}${cleanSessionId}`, 'utf8')
    .digest('base64url')
}

export function verifyCliSessionProof(
  token: string,
  sessionId: string,
  proof: string | undefined,
): boolean {
  const cleanSessionId = sessionId.trim()
  const cleanProof = proof?.trim() ?? ''
  if (!token || !cleanSessionId || !cleanProof) return false
  const expected = signCliSessionProof(token, cleanSessionId)
  if (!expected) return false
  const expectedBuf = Buffer.from(expected, 'utf8')
  const candidateBuf = Buffer.from(cleanProof, 'utf8')
  if (expectedBuf.length !== candidateBuf.length) return false
  return timingSafeEqual(expectedBuf, candidateBuf)
}

/**
 * Separate host-operator secret (`0600`) for maintenance operations like graceful
 * drain/resume-intake. Kept strictly out of `cli-endpoint.json` and Agent environment
 * variables so sandboxed/session-scoped Agent CLI calls cannot drain the bridge.
 */
export function ensureOperatorAuth(dataDir: string): OperatorAuthToken {
  const tokenFile = join(dataDir, OPERATOR_TOKEN_FILENAME)
  let token = ''
  if (existsSync(tokenFile)) {
    try {
      const existing = readFileSync(tokenFile, 'utf8').trim()
      if (existing.length >= 32) token = existing
    } catch {
      // Regenerate below.
    }
  }
  if (!token) {
    token = randomBytes(32).toString('hex')
    atomicWrite(tokenFile, `${token}\n`, 0o600)
  }
  const tokenBuf = Buffer.from(token, 'utf8')
  return {
    tokenFile,
    token,
    verify(candidate: string | undefined): boolean {
      if (!candidate) return false
      const trimmed = candidate.replace(/^Bearer\s+/i, '').trim()
      if (!trimmed) return false
      const candBuf = Buffer.from(trimmed, 'utf8')
      if (candBuf.length !== tokenBuf.length) return false
      return timingSafeEqual(candBuf, tokenBuf)
    },
  }
}

const __dirname = dirname(fileURLToPath(import.meta.url))

function atomicWrite(filePath: string, content: string, mode?: number): void {
  atomicWriteTextFile(filePath, content, mode !== undefined ? { mode } : {})
}

function normalizeHttpOrigin(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '')
  return /^https?:\/\//i.test(trimmed) ? trimmed : ''
}

export interface EnsureCliAuthOptions {
  readonly deferWrite?: boolean
}

export function ensureCliAuthEndpoint(
  dataDir: string,
  publicBaseUrl: string,
  options?: EnsureCliAuthOptions,
): CliAuthEndpoint {
  const endpointFile = join(dataDir, 'cli-endpoint.json')
  let token = ''
  let persistedBaseUrl = ''
  if (existsSync(endpointFile)) {
    try {
      const parsed = JSON.parse(readFileSync(endpointFile, 'utf8')) as {
        token?: unknown
        publicBaseUrl?: unknown
      }
      if (typeof parsed.token === 'string' && parsed.token.length >= 32) {
        token = parsed.token
      }
      if (typeof parsed.publicBaseUrl === 'string') {
        persistedBaseUrl = normalizeHttpOrigin(parsed.publicBaseUrl)
      }
    } catch {
      // Regenerate below.
    }
  }
  if (!token) {
    token = randomBytes(32).toString('hex')
  }

  let currentBase = normalizeHttpOrigin(publicBaseUrl) || persistedBaseUrl
  let currentAmbientEnvKeys: readonly string[] = []
  const persistEndpoint = (
    base: string,
    extra?: { readonly ambientSessionEnvKeys?: readonly string[] },
  ): void => {
    const cleanBase = normalizeHttpOrigin(base)
    if (!cleanBase) return
    currentBase = cleanBase
    if (extra?.ambientSessionEnvKeys) {
      currentAmbientEnvKeys = extra.ambientSessionEnvKeys
    }
    const apiBaseUrl = `${cleanBase}/api/workmate`
    atomicWrite(
      endpointFile,
      `${JSON.stringify(
        {
          apiBaseUrl,
          publicBaseUrl: cleanBase,
          token,
          ...(currentAmbientEnvKeys.length > 0
            ? { ambientSessionEnvKeys: currentAmbientEnvKeys }
            : {}),
          updatedAtMs: Date.now(),
        },
        null,
        2,
      )}\n`,
      0o600,
    )
  }

  if (currentBase && !options?.deferWrite) {
    persistEndpoint(currentBase)
  }

  const tokenBuf = Buffer.from(token, 'utf8')
  return {
    endpointFile,
    get apiBaseUrl(): string {
      return currentBase ? `${currentBase}/api/workmate` : ''
    },
    token,
    verify(candidate: string | undefined): boolean {
      if (!candidate) return false
      const trimmed = candidate.replace(/^Bearer\s+/i, '').trim()
      if (!trimmed) return false
      const candBuf = Buffer.from(trimmed, 'utf8')
      if (candBuf.length !== tokenBuf.length) return false
      return timingSafeEqual(candBuf, tokenBuf)
    },
    signSessionProof(sessionId: string): string {
      return signCliSessionProof(token, sessionId)
    },
    verifySessionProof(sessionId: string, proof: string | undefined): boolean {
      return verifyCliSessionProof(token, sessionId, proof)
    },
    updateBaseUrl(
      nextPublicBaseUrl: string,
      extra?: { readonly ambientSessionEnvKeys?: readonly string[] },
    ): void {
      persistEndpoint(nextPublicBaseUrl, extra)
    },
  }
}

export interface BundledAssetPaths {
  readonly cliEntry?: string
  readonly skillSource?: string
}

/**
 * Locate bundled `workmate.mjs` and `SKILL.md` in both standalone npm/bundle
 * installations (`dist/index.js` -> `./workmate.mjs`) and monorepo
 * development checkouts (`packages/workbench/dist/` -> `../../cli/bin/workmate.mjs`).
 */
export function resolveBundledAssetPaths(baseDir = __dirname): BundledAssetPaths {
  const cliCandidates = [
    resolve(baseDir, './workmate.mjs'),
    resolve(baseDir, '../bin/workmate.mjs'),
    resolve(baseDir, './bin/workmate.mjs'),
    resolve(baseDir, '../../cli/bin/workmate.mjs'),
    resolve(baseDir, '../../../packages/cli/bin/workmate.mjs'),
  ]
  const skillCandidates = [
    resolve(baseDir, '../skills/workmate/SKILL.md'),
    resolve(baseDir, './skills/workmate/SKILL.md'),
    resolve(baseDir, '../../../skills/workmate/SKILL.md'),
  ]
  const cliEntry = cliCandidates.find((p) => existsSync(p))
  const skillSource = skillCandidates.find((p) => existsSync(p))
  return {
    ...(cliEntry ? { cliEntry } : {}),
    ...(skillSource ? { skillSource } : {}),
  }
}

export function isDefaultDshHomeDataDir(dataDir: string, homeDir = homedir()): boolean {
  const resolved = resolve(dataDir)
  return resolved === resolve(homeDir, '.workmate', 'workmate')
}

export interface InstallLocalCliOptions {
  readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
  readonly baseDir?: string
  readonly homeDir?: string
  readonly agentsHome?: string
  /**
   * Additional agent-specific global skills root directories (e.g. `~/.claude/skills`
   * or `$CLAUDE_CONFIG_DIR/skills`) declared by external runtimes that do not discover
   * skills from `$AGENTS_HOME/skills`. Synced as directory symlinks (falling back to
   * atomic file copy when symlinks are unavailable) only when global sync is enabled.
   */
  readonly extraSkillDirs?: readonly string[]
  /**
   * Mirror CLI wrapper into `~/.local/bin` and Agent skill into `$AGENTS_HOME/skills/workmate`
   * (plus any declared `extraSkillDirs`). Defaults to `isDefaultDshHomeDataDir(dataDir, homeDir)`
   * so secondary isolated `WORKMATE_HOME` instances (e.g. E2E/staging) still install
   * `<dataDir>/bin/workmate` without overwriting host-global CLI/skill paths.
   */
  readonly syncGlobalPaths?: boolean
}

export function buildCliWrapperContent(options: {
  readonly endpointFile: string
  readonly cliEntry: string
  readonly execPath?: string
  readonly isElectron?: boolean
  readonly platform?: NodeJS.Platform
  /**
   * When true (used for host-global `~/.local/bin/workmate`), yield to caller's `WORKMATE_HOME`
   * or `WORKMATE_ENDPOINT_FILE` so `WORKMATE_HOME=~/.workmate-e2e workmate ...` targets that home.
   * When false (default, used for instance-local `<dataDir>/bin/workmate`), bind to this
   * instance unless `WORKMATE_ENDPOINT_FILE` is explicitly set.
   */
  readonly respectDshHome?: boolean
}): { readonly fileName: string; readonly content: string } {
  const execPath = options.execPath ?? process.execPath
  const isElectron = options.isElectron ?? 'electron' in process.versions
  const platform = options.platform ?? process.platform
  const respectDshHome = options.respectDshHome ?? false

  if (platform === 'win32') {
    const endpointLine = respectDshHome
      ? `if not defined WORKMATE_ENDPOINT_FILE if not defined WORKMATE_HOME set "WORKMATE_ENDPOINT_FILE=${options.endpointFile}"`
      : `if not defined WORKMATE_ENDPOINT_FILE set "WORKMATE_ENDPOINT_FILE=${options.endpointFile}"`
    const lines = [
      '@echo off',
      'setlocal',
      endpointLine,
      ...(isElectron ? ['set "ELECTRON_RUN_AS_NODE=1"'] : []),
      `"${execPath}" "${options.cliEntry}" %*`,
      '',
    ]
    return { fileName: 'workmate.cmd', content: lines.join('\r\n') }
  }

  const endpointLines = respectDshHome
    ? [
        'if [ -z "${WORKMATE_ENDPOINT_FILE:-}" ] && [ -z "${WORKMATE_HOME:-}" ]; then',
        `  export WORKMATE_ENDPOINT_FILE="${options.endpointFile}"`,
        'fi',
      ]
    : [
        'if [ -z "${WORKMATE_ENDPOINT_FILE:-}" ]; then',
        `  export WORKMATE_ENDPOINT_FILE="${options.endpointFile}"`,
        'fi',
      ]

  const lines = [
    '#!/bin/sh',
    ...endpointLines,
    ...(isElectron ? ['export ELECTRON_RUN_AS_NODE=1'] : []),
    `exec "${execPath}" "${options.cliEntry}" "$@"`,
    '',
  ]
  return { fileName: 'workmate', content: lines.join('\n') }
}

function writeWrapperFile(
  binDir: string,
  fileName: string,
  content: string,
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void },
): void {
  try {
    const targetBin = join(binDir, fileName)
    if (!existsSync(targetBin) || readFileSync(targetBin, 'utf8') !== content) {
      atomicWrite(targetBin, content, 0o755)
      if (process.platform !== 'win32') {
        chmodSync(targetBin, 0o755)
      }
    }
  } catch (err) {
    logger?.warn?.(
      `[workmate] skipped CLI wrapper in ${binDir}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

function expandSkillRootPath(rawPath: string, homeDir: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homeDir
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(homeDir, trimmed.slice(2))
  }
  return resolve(trimmed)
}

function safeRealpath(targetPath: string): string | undefined {
  try {
    return realpathSync(targetPath)
  } catch {
    // Non-existent path or dangling symlink.
    return undefined
  }
}

interface SkillReferenceAsset {
  readonly relativePath: string
  readonly content: string
}

function readSkillReferenceMarkdownAssets(skillSourceFile: string): SkillReferenceAsset[] {
  const refsRoot = join(dirname(skillSourceFile), 'references')
  if (!existsSync(refsRoot)) return []
  const assets: SkillReferenceAsset[] = []
  const walk = (absDir: string, relPrefix: string): void => {
    for (const entry of readdirSync(absDir, { withFileTypes: true })) {
      const absPath = join(absDir, entry.name)
      const relPath = relPrefix ? join(relPrefix, entry.name) : entry.name
      if (entry.isDirectory()) {
        walk(absPath, relPath)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        assets.push({ relativePath: relPath, content: readFileSync(absPath, 'utf8') })
      }
    }
  }
  walk(refsRoot, '')
  return assets
}

function syncSkillReferencesDir(
  targetSkillDir: string,
  referenceAssets: readonly SkillReferenceAsset[],
  logger?: { info?: (msg: string) => void; warn?: (msg: string) => void },
): void {
  if (referenceAssets.length === 0) return
  const destRefsRoot = join(targetSkillDir, 'references')
  for (const asset of referenceAssets) {
    const destFile = join(destRefsRoot, asset.relativePath)
    if (!existsSync(destFile) || readFileSync(destFile, 'utf8') !== asset.content) {
      atomicWrite(destFile, asset.content)
      logger?.info?.(`[workmate] synced skill reference -> ${destFile}`)
    }
  }
}

function tryLinkOrWriteSkill(options: {
  readonly skillRoot: string
  readonly destDir: string
  readonly destSkill: string
  readonly canonicalDir: string
  readonly skillBody: string
  readonly referenceAssets: readonly SkillReferenceAsset[]
  readonly platform: NodeJS.Platform
  readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
}): void {
  const {
    skillRoot,
    destDir,
    destSkill,
    canonicalDir,
    skillBody,
    referenceAssets,
    platform,
    logger,
  } = options
  mkdirSync(skillRoot, { recursive: true })
  const rawRel = platform === 'win32' ? canonicalDir : relative(skillRoot, canonicalDir)
  const linkTarget = rawRel || canonicalDir
  const symlinkType = platform === 'win32' ? 'junction' : 'dir'
  try {
    symlinkSync(linkTarget, destDir, symlinkType)
    logger?.info?.(`[workmate] linked skill -> ${destDir} -> ${linkTarget}`)
  } catch (err) {
    // Fall back to atomic copy when OS policy or filesystem disallows symlinks/junctions.
    atomicWrite(destSkill, skillBody)
    syncSkillReferencesDir(destDir, referenceAssets, logger)
    logger?.info?.(
      `[workmate] synced skill -> ${destSkill} (symlink fallback: ${
        err instanceof Error ? err.message : String(err)
      })`,
    )
  }
}

function syncExtraSkillRoot(options: {
  readonly skillRoot: string
  readonly canonicalDir: string
  readonly canonicalRealDir: string
  readonly skillBody: string
  readonly referenceAssets: readonly SkillReferenceAsset[]
  readonly platform: NodeJS.Platform
  readonly logger?: { info?: (msg: string) => void; warn?: (msg: string) => void }
}): void {
  const {
    skillRoot,
    canonicalDir,
    canonicalRealDir,
    skillBody,
    referenceAssets,
    platform,
    logger,
  } = options
  const destDir = join(skillRoot, 'workmate')
  const destSkill = join(destDir, 'SKILL.md')

  let stat: ReturnType<typeof lstatSync> | undefined
  try {
    stat = lstatSync(destDir)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
  }

  if (!stat) {
    tryLinkOrWriteSkill({
      skillRoot,
      destDir,
      destSkill,
      canonicalDir,
      skillBody,
      referenceAssets,
      platform,
      logger,
    })
    return
  }

  if (stat.isSymbolicLink()) {
    if (safeRealpath(destDir) === canonicalRealDir) return
    unlinkSync(destDir)
    tryLinkOrWriteSkill({
      skillRoot,
      destDir,
      destSkill,
      canonicalDir,
      skillBody,
      referenceAssets,
      platform,
      logger,
    })
    return
  }

  if (stat.isDirectory()) {
    if (safeRealpath(destDir) === canonicalRealDir) return
    if (!existsSync(destSkill) || readFileSync(destSkill, 'utf8') !== skillBody) {
      atomicWrite(destSkill, skillBody)
      logger?.info?.(`[workmate] synced skill -> ${destSkill}`)
    }
    syncSkillReferencesDir(destDir, referenceAssets, logger)
    return
  }

  logger?.warn?.(
    `[workmate] skipped syncing skill to ${destDir}: path exists and is not a directory or symlink`,
  )
}

export function installLocalCliAndSkill(
  dataDir: string,
  endpointFile: string,
  loggerOrOptions?:
    | { info?: (msg: string) => void; warn?: (msg: string) => void }
    | InstallLocalCliOptions,
  baseDir?: string,
): void {
  const isOptionsBag =
    Boolean(loggerOrOptions) &&
    typeof loggerOrOptions === 'object' &&
    ('syncGlobalPaths' in loggerOrOptions ||
      'homeDir' in loggerOrOptions ||
      'agentsHome' in loggerOrOptions ||
      'extraSkillDirs' in loggerOrOptions ||
      'baseDir' in loggerOrOptions ||
      'logger' in loggerOrOptions)
  const opts: InstallLocalCliOptions = isOptionsBag
    ? (loggerOrOptions as InstallLocalCliOptions)
    : {
        logger: loggerOrOptions as
          | { info?: (msg: string) => void; warn?: (msg: string) => void }
          | undefined,
        baseDir,
      }

  const homeDir = opts.homeDir ?? homedir()
  const syncGlobal = opts.syncGlobalPaths ?? isDefaultDshHomeDataDir(dataDir, homeDir)
  const { cliEntry, skillSource } = resolveBundledAssetPaths(opts.baseDir)

  if (cliEntry) {
    const instanceWrapper = buildCliWrapperContent({
      endpointFile,
      cliEntry,
      respectDshHome: false,
    })
    writeWrapperFile(join(dataDir, 'bin'), instanceWrapper.fileName, instanceWrapper.content, opts.logger)

    if (syncGlobal) {
      const globalWrapper = buildCliWrapperContent({
        endpointFile,
        cliEntry,
        respectDshHome: true,
      })
      writeWrapperFile(
        join(homeDir, '.local', 'bin'),
        globalWrapper.fileName,
        globalWrapper.content,
        opts.logger,
      )
    }
  }

  if (skillSource && syncGlobal) {
    try {
      const skillBody = readFileSync(skillSource, 'utf8')
      const referenceAssets = readSkillReferenceMarkdownAssets(skillSource)
      const agentsHome =
        opts.agentsHome?.trim() || process.env.AGENTS_HOME?.trim() || join(homeDir, '.agents')
      const canonicalSkillsRoot = join(agentsHome, 'skills')
      const canonicalDir = join(canonicalSkillsRoot, 'workmate')
      const destSkill = join(canonicalDir, 'SKILL.md')
      if (!existsSync(destSkill) || readFileSync(destSkill, 'utf8') !== skillBody) {
        atomicWrite(destSkill, skillBody)
        opts.logger?.info?.(`[workmate] synced skill -> ${destSkill}`)
      }
      syncSkillReferencesDir(canonicalDir, referenceAssets, opts.logger)

      const canonicalRealDir = safeRealpath(canonicalDir) ?? resolve(canonicalDir)
      const seenRoots = new Set<string>([
        safeRealpath(canonicalSkillsRoot) ?? resolve(canonicalSkillsRoot),
      ])
      for (const rawRoot of opts.extraSkillDirs ?? []) {
        const skillRoot = expandSkillRootPath(rawRoot, homeDir)
        if (!skillRoot) continue
        const rootKey = safeRealpath(skillRoot) ?? skillRoot
        if (seenRoots.has(rootKey)) continue
        seenRoots.add(rootKey)
        try {
          syncExtraSkillRoot({
            skillRoot,
            canonicalDir,
            canonicalRealDir,
            skillBody,
            referenceAssets,
            platform: process.platform,
            logger: opts.logger,
          })
        } catch (err) {
          opts.logger?.warn?.(
            `[workmate] failed to sync workmate skill to ${skillRoot}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          )
        }
      }
    } catch (err) {
      opts.logger?.warn?.(
        `[workmate] failed to sync workmate skill: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
  }
}
