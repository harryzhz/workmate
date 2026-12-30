import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { atomicWriteTextFile } from '../atomic-fs.js'
import type { DreamingService } from '../dreaming-service.js'
import type { BridgeSwapMarker, HotReloadRecoveryReport } from '../hot-reload-handoff.js'
import type { BridgeLifecycleStatus } from '../types.js'

export type ManagedPluginId = 'workmate'

export type PluginSourceKind =
  | 'github-release'
  | 'registry'
  | 'local-link'
  | 'local-file'
  | 'git'
  | 'unknown'
  | 'not-installed'

export interface ManagedPluginSpec {
  readonly id: ManagedPluginId
  readonly displayName: string
  readonly packageName: string
  readonly legacyPackageNames: readonly string[]
  readonly githubRepo: string
  readonly versionedAssetPrefix: string
  readonly latestAssetAlias: string
}

export const MANAGED_PLUGINS: readonly ManagedPluginSpec[] = [
  {
    id: 'workmate',
    displayName: 'WorkMate',
    packageName: '@harryzhz/workmate',
    legacyPackageNames: ['workmate'],
    githubRepo: 'harryzhz/workmate',
    versionedAssetPrefix: 'harryzhz-workmate-',
    latestAssetAlias: 'workmate.tgz',
  },
] as const

export interface ReleaseInfo {
  readonly version: string
  readonly tagName: string
  readonly publishedAt?: string
  readonly releaseUrl: string
  readonly tarballUrl: string
  readonly assetName: string
  readonly expectedSha256?: string
  readonly checksumUrl?: string
  readonly releaseNotes?: string
  readonly source: 'github-api' | 'github-redirect' | 'mirror'
}

export interface ManagedPluginStatus {
  readonly id: ManagedPluginId
  readonly displayName: string
  readonly packageName: string
  readonly installedPackageName?: string
  readonly githubRepo: string
  readonly installed: boolean
  readonly enabled: boolean
  readonly installedVersion?: string
  readonly runningVersion?: string
  readonly sourceKind: PluginSourceKind
  readonly sourceLabel: string
  readonly latest?: ReleaseInfo
  readonly updateAvailable: boolean
  readonly hotReloadSupported: boolean
  readonly updateBlockedReason?: string
  readonly checkError?: string
  readonly checkedAtMs?: number
}

export type PluginUpdateOpStatus =
  | 'queued'
  | 'verifying'
  | 'draining'
  | 'removing'
  | 'installing'
  | 'restoring'
  | 'succeeded'
  | 'failed'
  | 'rolled_back'

export interface PluginUpdateItemResult {
  readonly id: ManagedPluginId
  readonly displayName: string
  readonly packageName: string
  readonly fromVersion?: string
  readonly toVersion: string
  readonly status: 'pending' | 'running' | 'succeeded' | 'failed' | 'rolled_back'
  readonly hotReloaded: boolean
  readonly restartRequired: boolean
  readonly restartReason?: string
  readonly error?: string
  readonly rolledBack?: boolean
}

export type PluginUpdateFailureCode =
  | 'drain_timeout'
  | 'verify_failed'
  | 'install_failed'
  | 'unknown'

export interface PluginUpdateOperation {
  readonly operationId: string
  readonly status: PluginUpdateOpStatus
  readonly message: string
  readonly startedAtMs: number
  readonly updatedAtMs: number
  readonly finishedAtMs?: number
  readonly targetSelector?: ManagedPluginId | 'all'
  readonly currentTarget?: ManagedPluginId
  readonly forced?: boolean
  readonly failureCode?: PluginUpdateFailureCode
  readonly items: readonly PluginUpdateItemResult[]
  readonly hotReloaded: boolean
  readonly restartRequired: boolean
  /** Number of in-flight Feishu turns kept running in the host across bridge hot-reload. */
  readonly preservedTurns?: number
  /** True when the bridge swap ran without draining in-flight Feishu turns. */
  readonly seamlessBridgeSwap?: boolean
  /** Post-reload actual continuity breakdown (reattach / same-session resume / fallback / failed). */
  readonly recoveryReport?: HotReloadRecoveryReport
  readonly error?: string
}

export interface PluginUpdatesOverview {
  readonly ok: true
  readonly profileName?: string
  readonly hmrAvailable: boolean
  readonly pluginManagerAvailable: boolean
  readonly hotReloadSupported: boolean
  readonly hotReloadUnavailableReason?: string
  readonly checkedAtMs?: number
  readonly inFlightTurns: number
  readonly activeExternalAgents: number
  /** True when WorkMate self-updates preserve live agents and reattach seamlessly without draining. */
  readonly bridgeSeamlessReload: boolean
  readonly updatableCount: number
  readonly plugins: readonly ManagedPluginStatus[]
  readonly operation?: PluginUpdateOperation
}

export interface StartPluginUpdateOptions {
  readonly target?: ManagedPluginId | 'all'
  readonly version?: string
  readonly drainTimeoutMs?: number
  readonly force?: boolean
  readonly allowMigrateLocal?: boolean
  readonly allowRestartRequired?: boolean
}

export interface HostProfileContextLike {
  readonly name?: string
  readonly dir?: string
}

export interface HostBundleInfoLike {
  readonly name: string
  readonly version?: string
  readonly enabled: boolean
  readonly installed: boolean
  readonly source?: string
  readonly removable?: boolean
}

export interface HostChangeResultLike {
  readonly changed?: boolean
  readonly application: 'applied' | 'restart-required' | 'overridden' | 'failed' | 'cancelled'
  readonly restartReason?: string
  readonly stage?: 'install' | 'enable' | 'remove'
  readonly bundle?: string
  readonly version?: string
  readonly error?: { readonly code?: string; readonly diagnostic?: string }
  readonly packageResult?: { readonly exitCode?: number; readonly output?: string }
}

export interface HostPluginManagerLike {
  listBundles(): Promise<readonly HostBundleInfoLike[]>
  removeBundle(name: string): Promise<HostChangeResultLike>
  installBundle(
    spec: string,
    options?: {
      enabled?: boolean
      expected?: { readonly name: string; readonly version: string }
    },
  ): Promise<HostChangeResultLike>
  setBundleEnabled?(name: string, enabled: boolean): Promise<HostChangeResultLike>
}

export interface HostHmrLike {
  runExclusive<T>(fn: () => Promise<T>): Promise<T>
  reconcileProfile(requiredIds?: readonly string[]): Promise<unknown>
}

export interface PluginUpdateLifecycleHost {
  getLifecycleStatus(): BridgeLifecycleStatus
  readonly getDreamingDispatchStatus: DreamingService['getDispatchStatus']
  beginDrain(options?: { readonly reason?: string; readonly updateId?: string }): Promise<BridgeLifecycleStatus>
  waitForDrain(timeoutMs?: number, signal?: AbortSignal): Promise<BridgeLifecycleStatus>
  cancelDrain(updateId?: string): Promise<BridgeLifecycleStatus>
  prepareHotReloadSwap(operationId: string): void
  finishHotReloadSwap?(operationId: string, options?: { readonly disposeDetached?: boolean }): void
  countActiveExternalAgents?(): number
  recordUpdateEvent?(summary: string, isError?: boolean): void
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface PluginUpdateServiceOptions {
  readonly ctx: Context
  readonly dataDir: string
  readonly lifecycle: PluginUpdateLifecycleHost
  readonly fetchImpl?: FetchLike
  readonly plugins?: readonly ManagedPluginSpec[]
  readonly cacheTtlMs?: number
  readonly runningBridgeVersion?: string
}

export interface GlobalUpdateState {
  starting?: boolean
  active?: PluginUpdateOperation
  /** Shared across module reloads, never written to the operation status file. */
  bridgeSwap?: BridgeSwapMarker
  last?: PluginUpdateOperation
  drainAbort?: AbortController
  drainForceRequested?: boolean
}

export interface ReleaseCacheEntry {
  readonly info: ReleaseInfo
  readonly etag?: string
  readonly fetchedAtMs: number
}

export interface InstalledProfilePackage {
  readonly installedPackageName: string
  readonly rawSpec?: string
  readonly installedVersion?: string
  readonly enabled: boolean
  readonly installed: boolean
}

export interface PlannedUpdateTarget {
  readonly spec: ManagedPluginSpec
  readonly installedKey: string
  readonly previousSpec?: string
  readonly fromVersion?: string
  readonly wasEnabled: boolean
  readonly release: ReleaseInfo
}

export class TaggedUpdateError extends Error {
  readonly failureCode: PluginUpdateFailureCode
  constructor(message: string, failureCode: PluginUpdateFailureCode) {
    super(message)
    this.name = 'TaggedUpdateError'
    this.failureCode = failureCode
  }
}

export const GLOBAL_UPDATE_KEY = Symbol.for('workmate.plugin-update-state')
export const UPDATE_STATUS_FILENAME = 'plugin-update-status.json'
export const CHECK_CACHE_TTL_MS = 15 * 60_000
export const RELEASE_FETCH_TIMEOUT_MS = 12_000
export const TARBALL_VERIFY_TIMEOUT_MS = 90_000
export const MAX_TARBALL_VERIFY_BYTES = 80 * 1024 * 1024
export const INSTALLED_PACKAGES_CACHE_TTL_MS = 30_000
export const SHA256_RE = /^[0-9a-f]{64}$/i
export const LOOPBACK_MIRROR_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function getGlobalUpdateState(): GlobalUpdateState {
  const g = globalThis as Record<PropertyKey, unknown>
  let state = g[GLOBAL_UPDATE_KEY] as GlobalUpdateState | undefined
  if (!state) {
    state = {}
    g[GLOBAL_UPDATE_KEY] = state
  }
  return state
}

export function resetGlobalUpdateState(): void {
  const state = getGlobalUpdateState()
  state.starting = false
  state.active = undefined
  state.bridgeSwap = undefined
  state.last = undefined
  state.drainAbort = undefined
  state.drainForceRequested = false
}

function detectRunningBridgeVersion(): string | undefined {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 7; depth += 1) {
    const candidate = join(dir, 'package.json')
    if (existsSync(candidate)) {
      try {
        const pkg = JSON.parse(readFileSync(candidate, 'utf8')) as { name?: string; version?: string }
        if (
          pkg.name === '@harryzhz/workmate' &&
          typeof pkg.version === 'string' &&
          pkg.version.trim()
        ) {
          return pkg.version.trim()
        }
      } catch {
        // Ignore unreadable parent package.json and continue walking up.
      }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

export const RUNNING_BRIDGE_VERSION = detectRunningBridgeVersion()

export interface ParsedSemver {
  readonly core: readonly [number, number, number]
  readonly pre: readonly string[]
}

export function parseSemver(raw: string | undefined): ParsedSemver | null {
  if (!raw) return null
  const match = SEMVER_RE.exec(raw.trim())
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  }
}

export function normalizeVersion(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().replace(/^v/i, '')
  return parseSemver(trimmed) ? trimmed : undefined
}

/**
 * Standard Semver comparison (> 0 means `a` is newer than `b`; null if either is invalid).
 */
export function compareSemver(a: string | undefined, b: string | undefined): number | null {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  if (!pa || !pb) return null
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i]! - pb.core[i]!
  }
  if (pa.pre.length === 0 || pb.pre.length === 0) {
    return pb.pre.length - pa.pre.length
  }
  const len = Math.max(pa.pre.length, pb.pre.length)
  for (let i = 0; i < len; i += 1) {
    const x = pa.pre[i]
    const y = pb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const nx = /^\d+$/.test(x)
    const ny = /^\d+$/.test(y)
    if (nx && ny) return Number(x) - Number(y)
    if (nx !== ny) return nx ? -1 : 1
    return x < y ? -1 : 1
  }
  return 0
}

export function isNewerVersion(installed: string | undefined, latest: string | undefined): boolean {
  const cmp = compareSemver(latest, installed)
  return cmp !== null && cmp > 0
}

export function classifySourceSpec(spec: string | undefined): {
  readonly kind: PluginSourceKind
  readonly label: string
} {
  if (!spec || !spec.trim()) {
    return { kind: 'unknown', label: '未知来源' }
  }
  const trimmed = spec.trim()
  if (trimmed.startsWith('link:')) {
    return { kind: 'local-link', label: '本地开发链接 (link:)' }
  }
  if (trimmed.startsWith('file:') || trimmed.startsWith('/') || trimmed.startsWith('.')) {
    return { kind: 'local-file', label: '本地路径 (file:)' }
  }
  if (
    /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/(?:download|latest\/download)\/.+\.tgz(?:$|[?#])/i.test(
      trimmed,
    ) ||
    (LOOPBACK_MIRROR_RE.test(trimmed) && /\.tgz(?:$|[?#])/i.test(trimmed))
  ) {
    return { kind: 'github-release', label: 'GitHub Release' }
  }
  if (/^(?:github:|git\+|git:\/\/|ssh:\/\/)/i.test(trimmed) || trimmed.endsWith('.git')) {
    return { kind: 'git', label: 'Git 仓库' }
  }
  if (/^(?:\^|~|>=|<=|>|<|=)?\d+\.\d+\.\d+/.test(trimmed) || trimmed === 'latest') {
    return { kind: 'registry', label: 'npm Registry' }
  }
  return { kind: 'unknown', label: '自定义来源' }
}

export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line)
    if (!match) continue
    const hash = match[1]!.toLowerCase()
    const fileName = match[2]!.trim().replace(/^\.\//, '')
    if (fileName) map.set(fileName, hash)
  }
  return map
}

export function atomicWriteText(filePath: string, content: string): void {
  atomicWriteTextFile(filePath, content, { mode: 0o600 })
}

export function atomicWriteJson(filePath: string, value: unknown): void {
  try {
    atomicWriteText(filePath, `${JSON.stringify(value, null, 2)}\n`)
  } catch {
    // Non-fatal status persistence failure.
  }
}

export function readPersistedOperation(filePath: string): PluginUpdateOperation | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as PluginUpdateOperation
    if (parsed && typeof parsed === 'object' && typeof parsed.operationId === 'string') {
      return parsed
    }
  } catch {
    // Ignore corrupt persisted status file.
  }
  return undefined
}

export function resolveLoopbackMirrorBase(): string | undefined {
  const raw = process.env.WORKMATE_PLUGIN_TEST_MIRROR_URL?.trim()
  if (!raw || !LOOPBACK_MIRROR_RE.test(raw)) return undefined
  return raw.replace(/\/+$/, '')
}

export function formatChangeError(result: HostChangeResultLike | undefined, fallback: string): string {
  if (!result) return fallback
  const diag = result.error?.diagnostic?.trim()
  const code = result.error?.code?.trim()
  const out = result.packageResult?.output?.trim()
  if (diag) return code ? `${diag} (${code})` : diag
  if (out) return out.split(/\r?\n/).slice(-4).join(' | ').slice(0, 400)
  if (code) return `${fallback} (${code})`
  return fallback
}

export function formatMissingIntegrityHint(rawMessage: string): string {
  return `${rawMessage}（pnpm-lock.yaml 缺少远端安装包 integrity 校验字段；若宿主机使用 pnpm 10.34.x 存在已知复现缺陷，请升级 pnpm 至 11.x 并清理 profile 锁文件后重试）`
}
