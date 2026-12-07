import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { validateMemberSlug, type SandboxPaths } from './types.js'

const IDENTITIES_DIRNAME = 'identities'
export const IDENTITY_PLUGINS_DIRNAME = 'identity-plugins'

/**
 * Returns `<workmateHome>/identities` (parent of `dataDir`, which is `<workmateHome>/workmate`).
 * Keeping member sandboxes directly under `<workmateHome>/identities/` ensures isolated E2E
 * instances (`WORKMATE_HOME=~/.workmate-e2e`) never share or touch production sandboxes.
 */
export function resolveIdentitiesRoot(dataDir: string): string {
  return resolve(dirname(resolve(dataDir)), IDENTITIES_DIRNAME)
}

/**
 * Returns `<workmateHome>/identity-plugins`, the trusted directory holding executable
 * identity tool adapter plugins (isolated per `WORKMATE_HOME`).
 */
export function resolveIdentityPluginsRoot(dataDir: string): string {
  return resolve(dirname(resolve(dataDir)), IDENTITY_PLUGINS_DIRNAME)
}

export function ensureIdentityPluginsDir(dataDir: string): string {
  const pluginsRoot = resolveIdentityPluginsRoot(dataDir)
  ensurePrivateDir(pluginsRoot)
  return pluginsRoot
}

function assertInsideRoot(rootDir: string, candidate: string): string {
  const absRoot = resolve(rootDir)
  const absTarget = resolve(candidate)
  const rel = relative(absRoot, absTarget)
  if (!rel || rel.startsWith('..') || rel.includes(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error(`Refusing path outside identities root: ${candidate}`)
  }
  return absTarget
}

/**
 * Derive a deterministic, filesystem-safe member slug from display name and canonical unionId.
 * Falls back to a short SHA-256 hash prefix when the name has no ASCII alphanumerics.
 */
export function deriveMemberSlug(
  unionId: string,
  displayName?: string,
  existingSlugs?: ReadonlySet<string>,
): string {
  const hashSuffix = createHash('sha256').update(unionId.trim()).digest('hex').slice(0, 8)
  const asciiBase = (displayName ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)

  const candidates = asciiBase
    ? [asciiBase, `${asciiBase}-${hashSuffix.slice(0, 4)}`, `${asciiBase}-${hashSuffix}`]
    : [`u-${hashSuffix}`]

  for (const raw of candidates) {
    const slug = validateMemberSlug(raw)
    if (!existingSlugs || !existingSlugs.has(slug)) {
      return slug
    }
  }
  return validateMemberSlug(`u-${hashSuffix}-${Date.now().toString(36).slice(-4)}`)
}

export function getMemberSandboxPaths(dataDir: string, slug: string): SandboxPaths {
  const safeSlug = validateMemberSlug(slug)
  const identitiesRoot = resolveIdentitiesRoot(dataDir)
  const rootDir = assertInsideRoot(identitiesRoot, join(identitiesRoot, safeSlug))
  const homeDir = join(rootDir, 'home')
  const xdgConfigDir = join(rootDir, 'xdg-config')
  const xdgDataDir = join(rootDir, 'xdg-data')
  const xdgCacheDir = join(rootDir, 'xdg-cache')
  const gitDir = join(rootDir, 'git')
  const gitConfigPath = join(gitDir, 'gitconfig')
  const sshDir = join(rootDir, 'ssh')
  const browserDir = join(rootDir, 'browser')
  return {
    rootDir,
    homeDir,
    xdgConfigDir,
    xdgDataDir,
    xdgCacheDir,
    gitDir,
    gitConfigPath,
    sshDir,
    browserDir,
  }
}

function ensurePrivateDir(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(dirPath, 0o700)
    } catch {
      // Ignore chmod failure on unsupported filesystems.
    }
  }
}

export function ensureMemberSandboxDirs(dataDir: string, slug: string): SandboxPaths {
  const identitiesRoot = resolveIdentitiesRoot(dataDir)
  ensurePrivateDir(identitiesRoot)
  const paths = getMemberSandboxPaths(dataDir, slug)
  for (const dir of [
    paths.rootDir,
    paths.homeDir,
    paths.xdgConfigDir,
    paths.xdgDataDir,
    paths.xdgCacheDir,
    paths.gitDir,
    paths.sshDir,
    paths.browserDir,
  ]) {
    ensurePrivateDir(dir)
  }
  return paths
}

export function writePrivateFileAtomic(filePath: string, content: string, mode = 0o600): void {
  ensurePrivateDir(dirname(filePath))
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode })
  if (process.platform !== 'win32') {
    try {
      chmodSync(tmpPath, mode)
    } catch {
      // Ignore chmod failure on unsupported filesystems.
    }
  }
  renameSync(tmpPath, filePath)
}

/**
 * Remove stored credential directories inside a member sandbox.
 * When `toolSubpaths` is provided, only those relative subpaths under `paths.rootDir`
 * are cleared; otherwise the full sandbox directory is wiped and re-initialized empty.
 */
export function resetMemberSandboxFiles(
  dataDir: string,
  slug: string,
  toolSubpaths?: readonly string[],
): SandboxPaths {
  const paths = getMemberSandboxPaths(dataDir, slug)
  if (toolSubpaths && toolSubpaths.length > 0) {
    for (const rel of toolSubpaths) {
      const target = assertInsideRoot(paths.rootDir, join(paths.rootDir, rel))
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true })
      }
    }
    return ensureMemberSandboxDirs(dataDir, slug)
  }
  if (existsSync(paths.rootDir)) {
    rmSync(paths.rootDir, { recursive: true, force: true })
  }
  return ensureMemberSandboxDirs(dataDir, slug)
}
