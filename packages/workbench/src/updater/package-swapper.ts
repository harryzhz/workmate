import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import * as nodeModule from 'node:module'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import {
  INSTALLED_PACKAGES_CACHE_TTL_MS,
  LOOPBACK_MIRROR_RE,
  atomicWriteText,
  type HostBundleInfoLike,
  type HostChangeResultLike,
  type HostHmrLike,
  type HostPluginManagerLike,
  type HostProfileContextLike,
  type InstalledProfilePackage,
  type ManagedPluginId,
  type ManagedPluginSpec,
} from './types.js'

const GLOBAL_RELOCATOR_KEY = Symbol.for('workmate.esm-relocator')

const MISSING_TARBALL_INTEGRITY_RE =
  /ERR_PNPM_(?:MISSING_TARBALL_INTEGRITY|LOCKFILE_MISSING_INTEGRITY)|lockfile entry has no ["']?integrity["']? field|has no ["']?integrity["']? field,?\s+so\s+(?:its\s+downloaded\s+tarball|pnpm\s+cannot\s+verify)/i

const CANONICAL_PROFILE_PNPM_WORKSPACE = `packages:
  - .

nodeLinker: hoisted
autoInstallPeers: false
`

interface HostClientModulesLike {
  sources: Map<string, { readonly packageName?: string }>
  dirty: Set<string>
  reconcilePackage(packageName: string): boolean
  flush(onError: (err: unknown) => void): void
}

interface GlobalEsmRelocatorState {
  installed: boolean
  /** Maps previous real package dirs (trailing sep) -> live profile node_modules symlink path. */
  readonly staleDirToSymlink: Map<string, string>
}

export function getProfileContext(ctx: Context): HostProfileContextLike | undefined {
  return ctx.get('profileContext' as never) as HostProfileContextLike | undefined
}

export function getPluginManager(ctx: Context): HostPluginManagerLike | undefined {
  const pm = ctx.get('pluginManager' as never) as Partial<HostPluginManagerLike> | undefined
  if (
    pm &&
    typeof pm.listBundles === 'function' &&
    typeof pm.removeBundle === 'function' &&
    typeof pm.installBundle === 'function'
  ) {
    return pm as HostPluginManagerLike
  }
  return undefined
}

export function getHmr(ctx: Context): HostHmrLike | undefined {
  const hmr = ctx.get('hmr' as never) as Partial<HostHmrLike> | undefined
  if (hmr && typeof hmr.runExclusive === 'function' && typeof hmr.reconcileProfile === 'function') {
    return hmr as HostHmrLike
  }
  return undefined
}

/**
 * Hold intermediate client-module removal broadcasts while self-updating WorkMate.
 * Without this guard, `removeBundle` emits a graph frame deleting the UI bundle, immediately
 * unmounting the WorkMate panel & sidebar icon for 8-15 seconds until `installBundle` finishes.
 * Holding only deletion (while still allowing the newly installed source to publish) makes the
 * browser receive ONE atomic `graph` update with a changed `rev`, triggering `entries.replace()`
 * which prefetches the new `client.js` before swapping in ~15ms.
 */
export function holdClientModulesDuringSwap(
  ctx: Context,
  packageNames: readonly string[],
): () => Promise<void> {
  const raw = ctx.get('clientModules' as never) as Partial<HostClientModulesLike> | undefined
  if (
    !raw ||
    typeof raw.reconcilePackage !== 'function' ||
    !(raw.sources instanceof Map) ||
    !(raw.dirty instanceof Set) ||
    typeof raw.flush !== 'function'
  ) {
    return async () => {}
  }
  const cm = raw as HostClientModulesLike
  const held = new Set(packageNames.filter(Boolean))
  if (held.size === 0) return async () => {}

  const hasOwnReconcile = Object.prototype.hasOwnProperty.call(cm, 'reconcilePackage')
  const origReconcile = cm.reconcilePackage

  const hasActiveSource = (pkgName: string): boolean => {
    for (const source of cm.sources.values()) {
      if (source?.packageName === pkgName) return true
    }
    return false
  }

  const wrapped = function (this: HostClientModulesLike, packageName: string): boolean {
    if (held.has(packageName) && !hasActiveSource(packageName)) {
      return false
    }
    return origReconcile.call(this, packageName)
  }

  cm.reconcilePackage = wrapped
  let released = false

  return async () => {
    if (released) return
    released = true
    // Allow any microtask flush queued by `installBundle`'s fiber activation to settle first.
    await Promise.resolve()
    if (cm.reconcilePackage === wrapped) {
      if (hasOwnReconcile) {
        cm.reconcilePackage = origReconcile
      } else {
        delete (cm as Partial<HostClientModulesLike>).reconcilePackage
      }
    }
    // If swap & rollback both left a held package genuinely absent, converge `clientModules` to truth.
    let needConverge = false
    for (const pkgName of held) {
      if (!hasActiveSource(pkgName)) {
        cm.dirty.add(pkgName)
        needConverge = true
      }
    }
    if (needConverge) {
      try {
        cm.flush(() => {})
      } catch {
        // Non-fatal fallback convergence.
      }
    }
  }
}

function getGlobalEsmRelocatorState(): GlobalEsmRelocatorState {
  const g = globalThis as Record<PropertyKey, unknown>
  let state = g[GLOBAL_RELOCATOR_KEY] as GlobalEsmRelocatorState | undefined
  if (!state) {
    state = {
      installed: false,
      staleDirToSymlink: new Map(),
    }
    g[GLOBAL_RELOCATOR_KEY] = state
  }
  return state
}

export function clearEsmRelocatorState(): void {
  getGlobalEsmRelocatorState().staleDirToSymlink.clear()
}

function realDirSpellings(targetPath: string): string[] {
  const results = new Set<string>()
  try {
    results.add(realpathSync(targetPath))
  } catch {
    // Ignore missing symlink target.
  }
  const nativeRealpath = (realpathSync as { native?: (p: string) => string }).native
  if (typeof nativeRealpath === 'function') {
    try {
      results.add(nativeRealpath(targetPath))
    } catch {
      // Ignore missing symlink target.
    }
  }
  return [...results]
}

/**
 * Node's ESM resolver retains an internal realpath cache for symlinked `node_modules` packages
 * (such as pnpm's `.pnpm/` package store). When a profile bundle is updated in-place via
 * `removeBundle` -> `installBundle`, Node keeps resolving the symlink to the previous `.pnpm/`
 * directory even after `dsh-hmr` clears `ResolveCache`. Relocating stale `file:` URLs to the
 * live symlink target ensures both server modules (`cordis-plugin-loader`) and client bundles
 * (`dsh-client-modules`) evaluate the newly installed version without restarting DSH Web.
 */
export function relocateStaleModuleUrl(
  url: string,
  parentURL: string | undefined,
  staleDirToSymlink: ReadonlyMap<string, string>,
): string | undefined {
  if (!url.startsWith('file:') || staleDirToSymlink.size === 0) return undefined
  let filename: string
  try {
    filename = fileURLToPath(url)
  } catch {
    return undefined
  }
  let matchedOldDir = ''
  let matchedSymlink = ''
  for (const [oldDir, symlinkPath] of staleDirToSymlink) {
    if (filename.startsWith(oldDir) && oldDir.length > matchedOldDir.length) {
      matchedOldDir = oldDir
      matchedSymlink = symlinkPath
    }
  }
  if (!matchedOldDir) return undefined
  if (parentURL?.startsWith('file:')) {
    try {
      if (fileURLToPath(parentURL).startsWith(matchedOldDir)) return undefined
    } catch {
      // Ignore malformed parent URL.
    }
  }
  try {
    const currentReal = realpathSync(matchedSymlink) + sep
    if (currentReal === matchedOldDir) return undefined
    const relocated = currentReal + filename.slice(matchedOldDir.length)
    if (!existsSync(relocated)) return undefined
    const parsedUrl = new URL(url)
    parsedUrl.pathname = pathToFileURL(relocated).pathname
    return parsedUrl.href
  } catch {
    return undefined
  }
}

function ensureGlobalEsmRelocatorInstalled(): void {
  const state = getGlobalEsmRelocatorState()
  if (state.installed) return
  type RegisterHooksFn = (hooks: {
    resolve?: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (specifier: string, context?: { parentURL?: string }) => { url?: string },
    ) => { url?: string }
  }) => unknown
  const registerHooks = (nodeModule as { registerHooks?: RegisterHooksFn }).registerHooks
  if (typeof registerHooks !== 'function') return
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const res = nextResolve(specifier, context)
      if (!res?.url) return res
      const relocated = relocateStaleModuleUrl(res.url, context?.parentURL, state.staleDirToSymlink)
      return relocated ? { ...res, url: relocated } : res
    },
  })
  state.installed = true
}

export function recordManagedPackageMove(
  profileDir: string,
  installedPackageName: string,
  targetPackageName: string,
): void {
  const oldSymlink = join(profileDir, 'node_modules', ...installedPackageName.split('/'))
  const newSymlink = join(profileDir, 'node_modules', ...targetPackageName.split('/'))
  const spellings = realDirSpellings(oldSymlink)
  if (spellings.length === 0) return
  const state = getGlobalEsmRelocatorState()
  for (const dir of spellings) {
    state.staleDirToSymlink.set(dir.endsWith(sep) ? dir : dir + sep, newSymlink)
  }
  ensureGlobalEsmRelocatorInstalled()
}

export function readProfileManifest(profileDir: string): {
  readonly dependencies: Record<string, string>
  readonly bundles: readonly string[]
} {
  const manifestPath = join(profileDir, 'package.json')
  if (!existsSync(manifestPath)) {
    return { dependencies: {}, bundles: [] }
  }
  try {
    const doc = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      dependencies?: Record<string, string>
      dsh?: { profile?: { bundles?: unknown } }
    }
    const dependencies =
      doc.dependencies && typeof doc.dependencies === 'object' ? doc.dependencies : {}
    const bundles = Array.isArray(doc.dsh?.profile?.bundles)
      ? doc.dsh.profile.bundles.filter((item): item is string => typeof item === 'string')
      : []
    return { dependencies, bundles }
  } catch {
    return { dependencies: {}, bundles: [] }
  }
}

export function readInstalledVersionFromDisk(profileDir: string, pkgName: string): string | undefined {
  const pkgPath = join(profileDir, 'node_modules', ...pkgName.split('/'), 'package.json')
  if (!existsSync(pkgPath)) return undefined
  try {
    const doc = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown }
    return typeof doc.version === 'string' && doc.version.trim() ? doc.version.trim() : undefined
  } catch {
    return undefined
  }
}

/**
 * Ensure `<profileDir>/pnpm-workspace.yaml` sets `nodeLinker: hoisted` and
 * `autoInstallPeers: false` (matching DSH's `initProfile`) so online plugin updates
 * never install duplicate `@deepseek-ai/*` peer packages inside the profile directory.
 */
export function ensureProfilePnpmWorkspaceConfig(profileDir: string): boolean {
  const wsPath = join(profileDir, 'pnpm-workspace.yaml')
  if (!existsSync(wsPath)) {
    writeFileSync(wsPath, CANONICAL_PROFILE_PNPM_WORKSPACE, 'utf8')
    return true
  }
  const current = readFileSync(wsPath, 'utf8')
  let next = current
  if (/^[ \t]*nodeLinker[ \t]*:/m.test(next)) {
    next = next.replace(/^[ \t]*nodeLinker[ \t]*:.*$/m, 'nodeLinker: hoisted')
  } else {
    next = `${next.replace(/\s*$/, '')}\nnodeLinker: hoisted\n`
  }
  if (/^[ \t]*autoInstallPeers[ \t]*:/m.test(next)) {
    next = next.replace(/^[ \t]*autoInstallPeers[ \t]*:.*$/m, 'autoInstallPeers: false')
  } else {
    next = `${next.replace(/\s*$/, '')}\nautoInstallPeers: false\n`
  }
  if (next !== current) {
    writeFileSync(wsPath, next, 'utf8')
    return true
  }
  return false
}

export function isMissingTarballIntegrityError(result: HostChangeResultLike | undefined): boolean {
  if (!result) return false
  const haystack = [result.error?.code, result.error?.diagnostic, result.packageResult?.output]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n')
  return haystack.length > 0 && MISSING_TARBALL_INTEGRITY_RE.test(haystack)
}

function isRemoteTarballUrl(url: string): boolean {
  return /^https:\/\/\S+/i.test(url) || LOOPBACK_MIRROR_RE.test(url)
}

function extractTarballUrlFromInlineBody(body: string): string | undefined {
  if (/\bintegrity\s*:/i.test(body)) return undefined
  const match = /\btarball\s*:\s*(?:'([^']+)'|"([^"]+)"|([^,\s}]+))/i.exec(body)
  const url = (match?.[1] ?? match?.[2] ?? match?.[3])?.trim()
  return url && isRemoteTarballUrl(url) ? url : undefined
}

interface ResolutionBlockScan {
  readonly nextIndex: number
  readonly blockLines: readonly string[]
  readonly hasIntegrity: boolean
  readonly tarballLineIdx: number
  readonly tarballIndent: string
  readonly blockUrl?: string
}

function scanResolutionBlock(
  lines: readonly string[],
  headerIndex: number,
  baseIndent: number,
): ResolutionBlockScan {
  const blockLines: string[] = []
  let hasIntegrity = false
  let tarballLineIdx = -1
  let tarballIndent = ''
  let blockUrl: string | undefined
  let j = headerIndex + 1
  for (; j < lines.length; j += 1) {
    const sub = lines[j]!
    if (!sub.trim()) break
    const indentMatch = /^(\s*)/.exec(sub)
    const subIndent = indentMatch ? indentMatch[1]!.length : 0
    if (subIndent <= baseIndent) break
    blockLines.push(sub)
    if (/^\s+integrity\s*:/i.test(sub)) {
      hasIntegrity = true
      continue
    }
    const urlMatch = /^(\s+)tarball\s*:\s*(?:'([^']+)'|"([^"]+)"|([^\s#]+))\s*$/i.exec(sub)
    const candidate = (urlMatch?.[2] ?? urlMatch?.[3] ?? urlMatch?.[4])?.trim()
    if (urlMatch && candidate && isRemoteTarballUrl(candidate)) {
      blockUrl = candidate
      tarballLineIdx = blockLines.length - 1
      tarballIndent = urlMatch[1]!
    }
  }
  return { nextIndex: j - 1, blockLines, hasIntegrity, tarballLineIdx, tarballIndent, blockUrl }
}

/**
 * Scan a pnpm lockfile for remote tarball `resolution:` entries that omit an `integrity:` field.
 * pnpm >=10.34 / >=11.4 fails closed with `ERR_PNPM_MISSING_TARBALL_INTEGRITY` on such entries.
 */
export function findLockfileEntriesMissingTarballIntegrity(lockfileContent: string): string[] {
  const missing = new Set<string>()
  const lines = lockfileContent.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const inlineMatch = /^(\s*resolution:\s*\{)([^}]*)(\}\s*)$/.exec(line)
    if (inlineMatch) {
      const url = extractTarballUrlFromInlineBody(inlineMatch[2]!)
      if (url) missing.add(url)
      continue
    }
    const blockMatch = /^(\s*)resolution:\s*$/.exec(line)
    if (!blockMatch) continue
    const block = scanResolutionBlock(lines, i, blockMatch[1]!.length)
    if (!block.hasIntegrity && block.blockUrl) {
      missing.add(block.blockUrl)
    }
    i = block.nextIndex
  }
  return [...missing]
}

/**
 * Backfill `integrity: sha512-...` into matching remote tarball `resolution:` entries in a pnpm
 * lockfile while preserving surrounding YAML structure and existing integrity fields untouched.
 */
export function patchLockfileTarballIntegrities(
  lockfileContent: string,
  urlToIntegrity: ReadonlyMap<string, string>,
): { readonly content: string; readonly patchedCount: number } {
  if (urlToIntegrity.size === 0) {
    return { content: lockfileContent, patchedCount: 0 }
  }
  const eol = lockfileContent.includes('\r\n') ? '\r\n' : '\n'
  const lines = lockfileContent.split(/\r?\n/)
  const out: string[] = []
  let patchedCount = 0

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    const inlineMatch = /^(\s*resolution:\s*\{)([^}]*)(\}\s*)$/.exec(line)
    if (inlineMatch) {
      const url = extractTarballUrlFromInlineBody(inlineMatch[2]!)
      const integrity = url ? urlToIntegrity.get(url) : undefined
      if (integrity) {
        out.push(`${inlineMatch[1]}integrity: ${integrity}, ${inlineMatch[2]!.trim()}${inlineMatch[3]}`)
        patchedCount += 1
      } else {
        out.push(line)
      }
      continue
    }

    const blockMatch = /^(\s*)resolution:\s*$/.exec(line)
    if (!blockMatch) {
      out.push(line)
      continue
    }
    const block = scanResolutionBlock(lines, i, blockMatch[1]!.length)
    out.push(line)
    const integrity = !block.hasIntegrity && block.blockUrl ? urlToIntegrity.get(block.blockUrl) : undefined
    if (integrity && block.tarballLineIdx >= 0) {
      for (let k = 0; k < block.blockLines.length; k += 1) {
        if (k === block.tarballLineIdx) {
          out.push(`${block.tarballIndent}integrity: ${integrity}`)
        }
        out.push(block.blockLines[k]!)
      }
      patchedCount += 1
    } else {
      out.push(...block.blockLines)
    }
    i = block.nextIndex
  }

  return { content: out.join(eol), patchedCount }
}

/**
 * Inspect the profile's `pnpm-lock.yaml` for direct remote tarball dependencies missing an
 * `integrity` field (stripped by older pnpm <=10.33 and rejected by pnpm >=10.34 / >=11.4 with
 * `ERR_PNPM_MISSING_TARBALL_INTEGRITY`) and backfill verified `sha512-...` hashes in-place.
 */
export async function repairProfileLockfileIntegrity(
  profileDir: string,
  computeIntegrity: (tarballUrl: string) => Promise<string | undefined>,
): Promise<{ readonly repairedCount: number; readonly remainingMissing: number }> {
  const lockfilePath = join(profileDir, 'pnpm-lock.yaml')
  if (!existsSync(lockfilePath)) {
    return { repairedCount: 0, remainingMissing: 0 }
  }
  let lockContent: string
  try {
    lockContent = readFileSync(lockfilePath, 'utf8')
  } catch {
    return { repairedCount: 0, remainingMissing: 0 }
  }
  const missingUrls = findLockfileEntriesMissingTarballIntegrity(lockContent)
  if (missingUrls.length === 0) {
    return { repairedCount: 0, remainingMissing: 0 }
  }

  // Fail-closed allowlist: only fetch and backfill URLs explicitly declared in profile `package.json`.
  const manifest = readProfileManifest(profileDir)
  const declaredUrls = new Set(
    Object.values(manifest.dependencies)
      .filter((spec): spec is string => typeof spec === 'string')
      .map((spec) => spec.trim()),
  )

  const urlToIntegrity = new Map<string, string>()
  for (const url of missingUrls) {
    if (!declaredUrls.has(url)) continue
    try {
      const integrity = await computeIntegrity(url)
      if (integrity) urlToIntegrity.set(url, integrity)
    } catch {
      // Leave unverified entries untouched so fallback retry can handle them cleanly.
    }
  }

  if (urlToIntegrity.size === 0) {
    return { repairedCount: 0, remainingMissing: missingUrls.length }
  }
  const patched = patchLockfileTarballIntegrities(lockContent, urlToIntegrity)
  if (patched.patchedCount > 0) {
    atomicWriteText(lockfilePath, patched.content)
  }
  const remaining = findLockfileEntriesMissingTarballIntegrity(patched.content).length
  return { repairedCount: patched.patchedCount, remainingMissing: remaining }
}

export function readLockfileBackup(lockfilePath: string | undefined): string | undefined {
  if (!lockfilePath || !existsSync(lockfilePath)) return undefined
  try {
    return readFileSync(lockfilePath, 'utf8')
  } catch {
    return undefined
  }
}

export function restoreLockfileBackup(lockfilePath: string | undefined, backup: string | undefined): void {
  if (!lockfilePath || backup === undefined) return
  try {
    atomicWriteText(lockfilePath, backup)
  } catch {
    // Non-fatal lockfile backup restore failure.
  }
}

export function tryRemoveLockfile(lockfilePath: string): boolean {
  try {
    rmSync(lockfilePath, { force: true })
    return true
  } catch {
    // Non-fatal unlink failure; caller proceeds to rollback or failure reporting.
    return false
  }
}

export function isFailedOrCancelledChange(result: HostChangeResultLike | undefined): boolean {
  return !result || result.application === 'failed' || result.application === 'cancelled'
}

export async function retryOnMissingTarballIntegrity<T extends HostChangeResultLike | undefined>(
  action: () => Promise<T>,
  lockfilePath: string | undefined,
  allowRetry = true,
): Promise<{ readonly result: T; readonly clearedLockfile: boolean }> {
  const first = await action()
  if (
    !allowRetry ||
    !lockfilePath ||
    !isFailedOrCancelledChange(first) ||
    !isMissingTarballIntegrityError(first) ||
    !existsSync(lockfilePath)
  ) {
    return { result: first, clearedLockfile: false }
  }
  if (!tryRemoveLockfile(lockfilePath)) {
    return { result: first, clearedLockfile: false }
  }
  return { result: await action(), clearedLockfile: true }
}

export interface ProfilePackageTrackerOptions {
  readonly ctx: Context
  readonly plugins: readonly ManagedPluginSpec[]
  readonly runningBridgeVersion?: string
}

export class ProfilePackageTracker {
  private readonly ctx: Context
  private readonly plugins: readonly ManagedPluginSpec[]
  private readonly runningBridgeVersion?: string
  private installedCache?: {
    readonly fetchedAtMs: number
    readonly value: Map<ManagedPluginId, InstalledProfilePackage>
  }
  private installedInFlight?: Promise<Map<ManagedPluginId, InstalledProfilePackage>>
  private installedCacheEpoch = 0

  constructor(options: ProfilePackageTrackerOptions) {
    this.ctx = options.ctx
    this.plugins = options.plugins
    this.runningBridgeVersion = options.runningBridgeVersion
  }

  invalidateCache(): void {
    this.installedCacheEpoch += 1
    this.installedCache = undefined
    this.installedInFlight = undefined
  }

  async resolveInstalledPackages(force = false): Promise<Map<ManagedPluginId, InstalledProfilePackage>> {
    if (
      !force &&
      this.installedCache &&
      Date.now() - this.installedCache.fetchedAtMs < INSTALLED_PACKAGES_CACHE_TTL_MS
    ) {
      return this.installedCache.value
    }
    if (!force && this.installedInFlight) {
      return this.installedInFlight
    }
    const epoch = this.installedCacheEpoch
    const task = this.loadInstalledPackagesUncached().then((result) => {
      if (this.installedCacheEpoch === epoch) {
        this.installedCache = { fetchedAtMs: Date.now(), value: result }
      }
      return result
    })
    this.installedInFlight = task
    try {
      return await task
    } finally {
      if (this.installedInFlight === task) {
        this.installedInFlight = undefined
      }
    }
  }

  private async loadInstalledPackagesUncached(): Promise<Map<ManagedPluginId, InstalledProfilePackage>> {
    const map = new Map<ManagedPluginId, InstalledProfilePackage>()
    const profileDir = getProfileContext(this.ctx)?.dir
    const manifest = profileDir ? readProfileManifest(profileDir) : { dependencies: {}, bundles: [] }
    const pm = getPluginManager(this.ctx)
    let bundles: readonly HostBundleInfoLike[] = []
    if (pm) {
      try {
        bundles = await pm.listBundles()
      } catch {
        // Degrade to manifest/disk inspection if host bundle listing fails.
        bundles = []
      }
    }
    const bundleMap = new Map(bundles.map((b) => [b.name, b]))

    for (const spec of this.plugins) {
      const candidates = [spec.packageName, ...spec.legacyPackageNames]
      const matchedName = candidates.find(
        (name) =>
          Object.prototype.hasOwnProperty.call(manifest.dependencies, name) ||
          bundleMap.has(name) ||
          manifest.bundles.includes(name),
      )
      if (!matchedName) {
        if (spec.id === 'workmate' && this.runningBridgeVersion) {
          map.set(spec.id, {
            installedPackageName: spec.packageName,
            installedVersion: this.runningBridgeVersion,
            enabled: true,
            installed: true,
          })
        }
        continue
      }
      const bundleInfo = bundleMap.get(matchedName)
      const rawSpec = manifest.dependencies[matchedName] ?? bundleInfo?.source
      const diskVersion = profileDir ? readInstalledVersionFromDisk(profileDir, matchedName) : undefined
      const installedVersion = diskVersion ?? bundleInfo?.version
      const enabled = bundleInfo ? bundleInfo.enabled : manifest.bundles.includes(matchedName)
      map.set(spec.id, {
        installedPackageName: matchedName,
        ...(rawSpec ? { rawSpec } : {}),
        ...(installedVersion ? { installedVersion } : {}),
        enabled,
        installed: true,
      })
    }

    return map
  }
}
