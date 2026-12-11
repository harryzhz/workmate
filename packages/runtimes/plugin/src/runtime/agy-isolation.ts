import { createHash, randomBytes } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const AGY_DATA_DIR_FLAGS = new Set([
  '--app-data-dir',
  '--app_data_dir',
  '--gemini-dir',
  '--gemini_dir',
])
const AGY_OAUTH_TOKEN_FILENAME = 'antigravity-oauth-token'
const AGY_OAUTH_METHOD_RE = /^oauth(?:[-_]|$)/i
const SAFE_AGY_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface AgyIsolationTarget {
  readonly geminiDir: string
  readonly appDataDirName: string
}

/** True when args already configure an explicit Antigravity data or gemini directory. */
export function hasAgyDataDirFlag(args: readonly string[]): boolean {
  for (const raw of args) {
    const token = raw.trim()
    if (AGY_DATA_DIR_FLAGS.has(token)) return true
    const eqIdx = token.indexOf('=')
    if (eqIdx > 0 && AGY_DATA_DIR_FLAGS.has(token.slice(0, eqIdx))) return true
  }
  return false
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
  return cleaned || 'default'
}

/**
 * Build a relative `--app-data-dir` subdirectory name under `~/.gemini/` scoped
 * to `(instanceScope, profileId)` so each pooled Antigravity ACP server owns an
 * exclusive trajectory/summary store without cross-process revival collisions.
 */
export function buildAgyIsolatedAppDataDirName(
  scopeKey: string,
  profileId?: string,
  ephemeralTag?: string,
): string {
  const normalizedScope = resolve(scopeKey)
  const scopeHash = createHash('sha256').update(normalizedScope).digest('hex').slice(0, 8)
  const profileSlug = sanitizeSegment(profileId ?? 'default')
  if (ephemeralTag) {
    return `dsh-agy-probe-${scopeHash}-${profileSlug}-${sanitizeSegment(ephemeralTag)}`
  }
  return `dsh-agy-${scopeHash}-${profileSlug}`
}

export function resolveAgyGeminiDir(env: NodeJS.ProcessEnv = process.env): string {
  const userHome = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  return join(userHome, '.gemini')
}

/**
 * Mirror host `~/.gemini/antigravity-cli/settings.json` into an isolated pool's
 * `appDataDir` (read-only copy) so global permissions, `allowNonWorkspaceAccess`,
 * and `trustedWorkspaces` stay intact while profile `--settings` overlays cleanly.
 */
export function syncAgyBaseSettings(geminiDir: string, appDataDirName: string): void {
  const hostSettingsPath = join(geminiDir, 'antigravity-cli', 'settings.json')
  if (!existsSync(hostSettingsPath)) return
  try {
    const sourceContent = readFileSync(hostSettingsPath, 'utf8')
    const targetDir = join(geminiDir, appDataDirName)
    const targetPath = join(targetDir, 'settings.json')
    if (existsSync(targetPath)) {
      const existing = readFileSync(targetPath, 'utf8')
      if (existing === sourceContent) return
    }
    mkdirSync(targetDir, { recursive: true })
    writeFileSync(targetPath, sourceContent, { mode: 0o600 })
  } catch {
    // Non-fatal: Antigravity falls back to defaults if settings cannot be mirrored.
  }
}

export function shouldSyncAgyOAuthToken(authMethodId?: string): boolean {
  const clean = authMethodId?.trim()
  return !clean || AGY_OAUTH_METHOD_RE.test(clean)
}

function isRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile()
  } catch {
    return false
  }
}

function isDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory()
  } catch {
    return false
  }
}

/**
 * Atomically mirror host `~/.gemini/antigravity-cli/antigravity-oauth-token` into
 * an isolated OAuth `agy` app-data-dir when the isolated copy is missing, empty, or
 * older than the host token. Preserves the source `mtime` so newer tokens refreshed
 * inside the isolated pool are never overwritten by an older host copy.
 */
export function syncAgyOAuthToken(geminiDir: string, appDataDirName: string): boolean {
  if (!appDataDirName || appDataDirName === 'antigravity-cli') return false
  const hostTokenPath = join(geminiDir, 'antigravity-cli', AGY_OAUTH_TOKEN_FILENAME)
  if (!isRegularFile(hostTokenPath)) return false

  let tmpPath: string | undefined
  try {
    const sourceStat = statSync(hostTokenPath)
    if (sourceStat.size === 0) return false
    const sourceBuf = readFileSync(hostTokenPath)
    if (sourceBuf.length === 0) return false

    const targetDir = join(geminiDir, appDataDirName)
    const targetPath = join(targetDir, AGY_OAUTH_TOKEN_FILENAME)
    if (isRegularFile(targetPath)) {
      const targetStat = statSync(targetPath)
      const targetBuf = readFileSync(targetPath)
      if (targetBuf.equals(sourceBuf)) return false
      if (targetBuf.length > 0 && targetStat.mtimeMs >= sourceStat.mtimeMs) return false
    }

    mkdirSync(targetDir, { recursive: true })
    tmpPath = join(
      targetDir,
      `.${AGY_OAUTH_TOKEN_FILENAME}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
    )
    writeFileSync(tmpPath, sourceBuf, { mode: 0o600 })
    chmodSync(tmpPath, 0o600)
    try {
      utimesSync(tmpPath, sourceStat.atime, sourceStat.mtime)
    } catch {
      // Non-fatal: keep file synced even on filesystems that reject utimes.
    }
    renameSync(tmpPath, targetPath)
    tmpPath = undefined
    return true
  } catch {
    // Non-fatal: Antigravity falls back to OS keyring or reports auth_required.
    if (tmpPath) {
      rmSync(tmpPath, { force: true })
    }
    return false
  }
}

function copyFileAtomicallyIfMissing(srcPath: string, dstPath: string, mode?: number): boolean {
  if (existsSync(dstPath) || !isRegularFile(srcPath)) return false
  const tmpPath = `${dstPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    copyFileSync(srcPath, tmpPath)
    if (mode !== undefined) {
      chmodSync(tmpPath, mode)
    }
    try {
      linkSync(tmpPath, dstPath)
      unlinkSync(tmpPath)
      return true
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'EEXIST') {
        rmSync(tmpPath, { force: true })
        return false
      }
      if (!existsSync(dstPath)) {
        renameSync(tmpPath, dstPath)
        return true
      }
      rmSync(tmpPath, { force: true })
      return false
    }
  } catch (err) {
    rmSync(tmpPath, { force: true })
    throw err
  }
}

function copyDirectoryIfMissing(srcDir: string, dstDir: string): void {
  if (existsSync(dstDir) || !isDirectory(srcDir)) return
  const tmpDir = `${dstDir}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  try {
    cpSync(srcDir, tmpDir, {
      recursive: true,
      force: false,
      errorOnExist: true,
      verbatimSymlinks: true,
    })
    if (existsSync(dstDir)) {
      rmSync(tmpDir, { recursive: true, force: true })
      return
    }
    renameSync(tmpDir, dstDir)
  } catch (err) {
    rmSync(tmpDir, { recursive: true, force: true })
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'EEXIST' || code === 'ENOTEMPTY') return
    throw err
  }
}

/**
 * Copy a single legacy Antigravity session from `~/.gemini/antigravity-cli/`
 * into an isolated pool `appDataDir` on demand when resuming a pre-isolation
 * session. Leaves host originals untouched, skips active WAL-locked DBs, and
 * never overwrites an existing session in the target pool directory.
 */
export function migrateLegacyAgySession(
  geminiDir: string,
  appDataDirName: string,
  sessionId: string,
  logger?: (message: string) => void,
): boolean {
  const cleanId = sessionId.trim()
  if (!SAFE_AGY_SESSION_ID_RE.test(cleanId) || cleanId.includes('..')) return false

  const legacyDir = resolve(geminiDir, 'antigravity-cli')
  const targetDir = resolve(geminiDir, appDataDirName)
  if (legacyDir === targetDir) return false

  const srcDb = join(legacyDir, 'conversations', `${cleanId}.db`)
  const dstDb = join(targetDir, 'conversations', `${cleanId}.db`)
  if (existsSync(dstDb) || !isRegularFile(srcDb)) return false

  if (existsSync(`${srcDb}-wal`) || existsSync(`${srcDb}-shm`)) {
    logger?.(
      `agy pool skipped migrating legacy session ${cleanId}: source database has active WAL/SHM files`,
    )
    return false
  }

  try {
    mkdirSync(join(targetDir, 'conversations'), { recursive: true })
    const copiedDb = copyFileAtomicallyIfMissing(srcDb, dstDb, 0o600)
    if (!copiedDb) return false

    const srcAnnotation = join(legacyDir, 'annotations', `${cleanId}.pbtxt`)
    const dstAnnotation = join(targetDir, 'annotations', `${cleanId}.pbtxt`)
    if (isRegularFile(srcAnnotation) && !existsSync(dstAnnotation)) {
      mkdirSync(join(targetDir, 'annotations'), { recursive: true })
      copyFileAtomicallyIfMissing(srcAnnotation, dstAnnotation)
    }

    const srcBrain = join(legacyDir, 'brain', cleanId)
    const dstBrain = join(targetDir, 'brain', cleanId)
    if (isDirectory(srcBrain) && !existsSync(dstBrain)) {
      mkdirSync(join(targetDir, 'brain'), { recursive: true })
      copyDirectoryIfMissing(srcBrain, dstBrain)
    }

    logger?.(
      `agy pool migrated legacy session ${cleanId} into isolated app-data-dir ${appDataDirName}`,
    )
    return true
  } catch (err) {
    logger?.(
      `agy pool failed to migrate legacy session ${cleanId}: ${err instanceof Error ? err.message : String(err)}`,
    )
    return false
  }
}

export function resolveDefaultInstanceScopeKey(
  dataDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = dataDir?.trim()
  if (explicit) return resolve(explicit)
  const homeBase = env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
  const workmateHome =
    env.WORKMATE_HOME?.trim() || env.DSH_HOME?.trim() || join(homeBase, '.workmate')
  return resolve(workmateHome, 'external-agents')
}
