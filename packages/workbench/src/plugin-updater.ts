import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { HotReloadRecoveryReport } from './hot-reload-handoff.js'
import {
  applyRecoveryReportToOperation,
  forceActiveDrainOperation,
  getPluginUpdateOperation,
  orchestratePluginUpdate,
} from './updater/hot-reload-orchestrator.js'
import {
  ProfilePackageTracker,
  clearEsmRelocatorState,
  ensureProfilePnpmWorkspaceConfig,
  findLockfileEntriesMissingTarballIntegrity,
  getHmr,
  getPluginManager,
  getProfileContext,
  holdClientModulesDuringSwap,
  isMissingTarballIntegrityError,
  patchLockfileTarballIntegrities,
  recordManagedPackageMove,
  relocateStaleModuleUrl,
  repairProfileLockfileIntegrity,
} from './updater/package-swapper.js'
import { ReleaseCatalog } from './updater/release-catalog.js'
import {
  CHECK_CACHE_TTL_MS,
  MANAGED_PLUGINS,
  RUNNING_BRIDGE_VERSION,
  UPDATE_STATUS_FILENAME,
  atomicWriteJson,
  classifySourceSpec,
  compareSemver,
  getGlobalUpdateState,
  isNewerVersion,
  normalizeVersion,
  parseSemver,
  parseSha256Sums,
  readPersistedOperation,
  resetGlobalUpdateState,
  type FetchLike,
  type HostBundleInfoLike,
  type HostChangeResultLike,
  type HostHmrLike,
  type HostPluginManagerLike,
  type HostProfileContextLike,
  type InstalledProfilePackage,
  type ManagedPluginId,
  type ManagedPluginSpec,
  type ManagedPluginStatus,
  type PluginSourceKind,
  type PluginUpdateFailureCode,
  type PluginUpdateItemResult,
  type PluginUpdateLifecycleHost,
  type PluginUpdateOpStatus,
  type PluginUpdateOperation,
  type PluginUpdateServiceOptions,
  type PluginUpdatesOverview,
  type ReleaseInfo,
  type StartPluginUpdateOptions,
} from './updater/types.js'

export {
  MANAGED_PLUGINS,
  RUNNING_BRIDGE_VERSION,
  classifySourceSpec,
  compareSemver,
  ensureProfilePnpmWorkspaceConfig,
  findLockfileEntriesMissingTarballIntegrity,
  holdClientModulesDuringSwap,
  isMissingTarballIntegrityError,
  isNewerVersion,
  normalizeVersion,
  parseSemver,
  parseSha256Sums,
  patchLockfileTarballIntegrities,
  recordManagedPackageMove,
  relocateStaleModuleUrl,
  type FetchLike,
  type HostBundleInfoLike,
  type HostChangeResultLike,
  type HostHmrLike,
  type HostPluginManagerLike,
  type HostProfileContextLike,
  type ManagedPluginId,
  type ManagedPluginSpec,
  type ManagedPluginStatus,
  type PluginSourceKind,
  type PluginUpdateFailureCode,
  type PluginUpdateItemResult,
  type PluginUpdateLifecycleHost,
  type PluginUpdateOpStatus,
  type PluginUpdateOperation,
  type PluginUpdateServiceOptions,
  type PluginUpdatesOverview,
  type ReleaseInfo,
  type StartPluginUpdateOptions,
}

export class PluginUpdateService {
  private readonly ctx: Context
  private readonly dataDir: string
  private readonly statusFile: string
  private readonly lifecycle: PluginUpdateLifecycleHost
  private readonly plugins: readonly ManagedPluginSpec[]
  private readonly runningBridgeVersion?: string
  private readonly releaseCatalog: ReleaseCatalog
  private readonly packageTracker: ProfilePackageTracker

  constructor(options: PluginUpdateServiceOptions) {
    this.ctx = options.ctx
    this.dataDir = options.dataDir
    this.statusFile = join(options.dataDir, UPDATE_STATUS_FILENAME)
    this.lifecycle = options.lifecycle
    this.plugins = options.plugins ?? MANAGED_PLUGINS
    this.runningBridgeVersion = options.runningBridgeVersion ?? RUNNING_BRIDGE_VERSION

    this.releaseCatalog = new ReleaseCatalog({
      fetchImpl: options.fetchImpl ?? ((url, init) => fetch(url, init)),
      plugins: this.plugins,
      cacheTtlMs: options.cacheTtlMs ?? CHECK_CACHE_TTL_MS,
    })
    this.packageTracker = new ProfilePackageTracker({
      ctx: this.ctx,
      plugins: this.plugins,
      ...(this.runningBridgeVersion ? { runningBridgeVersion: this.runningBridgeVersion } : {}),
    })

    // Restore last operation after a process restart or hot reload. If no active
    // in-process pipeline owns a persisted non-terminal status, the previous host
    // process exited mid-update — reconcile it to `failed` so UI/CLI never stay stuck.
    const state = getGlobalUpdateState()
    if (!state.active && !state.last) {
      const persisted = readPersistedOperation(this.statusFile)
      if (persisted) {
        const terminal =
          persisted.status === 'succeeded' ||
          persisted.status === 'failed' ||
          persisted.status === 'rolled_back'
        if (terminal) {
          state.last = persisted
        } else {
          const now = Date.now()
          const error = '在线更新因服务重启或异常退出而中断'
          const reconciled: PluginUpdateOperation = {
            ...persisted,
            status: 'failed',
            failureCode: 'unknown',
            error,
            message: `更新中断：${error}`,
            updatedAtMs: now,
            finishedAtMs: now,
            hotReloaded: false,
            restartRequired: false,
            items: persisted.items.map((item) =>
              item.status === 'running' || item.status === 'pending'
                ? { ...item, status: 'failed', error }
                : item,
            ),
          }
          state.last = reconciled
          atomicWriteJson(this.statusFile, reconciled)
        }
      }
    }
  }

  resolveLatestRelease(
    spec: ManagedPluginSpec,
    options: { readonly force?: boolean; readonly version?: string } = {},
  ): Promise<ReleaseInfo> {
    return this.releaseCatalog.resolveLatestRelease(spec, options)
  }

  verifyReleaseAsset(release: ReleaseInfo): Promise<{ readonly bytes: number; readonly sha256: string }> {
    return this.releaseCatalog.verifyReleaseAsset(release)
  }

  repairProfileLockfileIntegrity(profileDir: string): Promise<{
    readonly repairedCount: number
    readonly remainingMissing: number
  }> {
    return repairProfileLockfileIntegrity(profileDir, (url) =>
      this.releaseCatalog.computeVerifiedTarballIntegrity(url),
    )
  }

  getOperation(operationId?: string): PluginUpdateOperation | undefined {
    return getPluginUpdateOperation(this.statusFile, operationId)
  }

  applyRecoveryReport(report: HotReloadRecoveryReport): void {
    applyRecoveryReportToOperation(this.statusFile, report)
  }

  forceActiveDrain(
    operationId?: string,
  ): { readonly forced: boolean; readonly operation?: PluginUpdateOperation } {
    return forceActiveDrainOperation(operationId)
  }

  private async buildPluginStatus(
    spec: ManagedPluginSpec,
    installedPkg: InstalledProfilePackage | undefined,
    hotReloadSupported: boolean,
    hotReloadUnavailableReason: string | undefined,
    options: { readonly check?: boolean; readonly force?: boolean },
  ): Promise<ManagedPluginStatus> {
    const source = installedPkg
      ? classifySourceSpec(installedPkg.rawSpec)
      : { kind: 'not-installed' as const, label: '未安装' }

    let latest: ReleaseInfo | undefined
    let checkError: string | undefined
    let checkedAtMs: number | undefined

    if (options.check) {
      try {
        latest = await this.releaseCatalog.resolveLatestRelease(spec, { force: options.force })
        checkedAtMs = this.releaseCatalog.getCachedEntry(spec.id)?.fetchedAtMs ?? Date.now()
      } catch (err) {
        checkError = err instanceof Error ? err.message : String(err)
      }
    } else {
      const cached = this.releaseCatalog.getCachedEntry(spec.id)
      if (cached) {
        latest = cached.info
        checkedAtMs = cached.fetchedAtMs
      }
    }

    const installedVersion = installedPkg?.installedVersion
    const runningVersion = spec.id === 'workmate' ? this.runningBridgeVersion : installedVersion
    const updateAvailable = Boolean(
      installedPkg?.installed && latest && isNewerVersion(installedVersion, latest.version),
    )

    let updateBlockedReason: string | undefined
    if (!installedPkg?.installed) {
      updateBlockedReason = '当前 Profile 未安装该插件'
    } else if (source.kind === 'local-link' || source.kind === 'local-file') {
      updateBlockedReason = '当前通过本地源码路径挂载，不支持直接在线覆盖（请先切换为 GitHub Release 安装）'
    } else if (!hotReloadSupported) {
      updateBlockedReason = hotReloadUnavailableReason
    }

    return {
      id: spec.id,
      displayName: spec.displayName,
      packageName: spec.packageName,
      ...(installedPkg?.installedPackageName
        ? { installedPackageName: installedPkg.installedPackageName }
        : {}),
      githubRepo: spec.githubRepo,
      installed: Boolean(installedPkg?.installed),
      enabled: Boolean(installedPkg?.enabled),
      ...(installedVersion ? { installedVersion } : {}),
      ...(runningVersion ? { runningVersion } : {}),
      sourceKind: source.kind,
      sourceLabel: source.label,
      ...(latest ? { latest } : {}),
      updateAvailable,
      hotReloadSupported: hotReloadSupported && !updateBlockedReason,
      ...(updateBlockedReason ? { updateBlockedReason } : {}),
      ...(checkError ? { checkError } : {}),
      ...(checkedAtMs ? { checkedAtMs } : {}),
    }
  }

  async getOverview(options: { readonly check?: boolean; readonly force?: boolean } = {}): Promise<PluginUpdatesOverview> {
    const profileCtx = getProfileContext(this.ctx)
    const pluginManagerAvailable = Boolean(getPluginManager(this.ctx))
    const hmrAvailable = Boolean(getHmr(this.ctx))
    const hotReloadSupported = hmrAvailable && pluginManagerAvailable
    const hotReloadUnavailableReason = !pluginManagerAvailable
      ? '当前运行环境未提供 pluginManager 服务'
      : !hmrAvailable
        ? '当前 Profile 未启用 HMR（请确认 cordis.patch.yml 未禁用 hmr），无法免重启热更新'
        : undefined

    const installedMap = await this.packageTracker.resolveInstalledPackages(Boolean(options.force))
    const plugins = await Promise.all(
      this.plugins.map((spec) =>
        this.buildPluginStatus(
          spec,
          installedMap.get(spec.id),
          hotReloadSupported,
          hotReloadUnavailableReason,
          options,
        ),
      ),
    )

    let latestCheckedAtMs: number | undefined
    for (const plugin of plugins) {
      if (plugin.checkedAtMs && (!latestCheckedAtMs || plugin.checkedAtMs > latestCheckedAtMs)) {
        latestCheckedAtMs = plugin.checkedAtMs
      }
    }

    const op = this.getOperation()
    const lcStatus = this.lifecycle.getLifecycleStatus()
    return {
      ok: true,
      ...(profileCtx?.name ? { profileName: profileCtx.name } : {}),
      hmrAvailable,
      pluginManagerAvailable,
      hotReloadSupported,
      ...(hotReloadUnavailableReason ? { hotReloadUnavailableReason } : {}),
      ...(latestCheckedAtMs ? { checkedAtMs: latestCheckedAtMs } : {}),
      inFlightTurns: lcStatus.totalInFlight,
      activeExternalAgents: this.lifecycle.countActiveExternalAgents?.() ?? 0,
      bridgeSeamlessReload: true,
      updatableCount: plugins.filter((p) => p.updateAvailable).length,
      plugins,
      ...(op ? { operation: op } : {}),
    }
  }

  startUpdate(options: StartPluginUpdateOptions = {}): Promise<PluginUpdateOperation> {
    return orchestratePluginUpdate(
      {
        ctx: this.ctx,
        dataDir: this.dataDir,
        statusFile: this.statusFile,
        lifecycle: this.lifecycle,
        plugins: this.plugins,
        resolveInstalledPackages: (force) => this.packageTracker.resolveInstalledPackages(force),
        invalidateInstalledPackagesCache: () => this.packageTracker.invalidateCache(),
        resolveLatestRelease: (spec, opts) => this.releaseCatalog.resolveLatestRelease(spec, opts),
        verifyReleaseAsset: (release) => this.releaseCatalog.verifyReleaseAsset(release),
        computeVerifiedTarballIntegrity: (url) =>
          this.releaseCatalog.computeVerifiedTarballIntegrity(url),
      },
      options,
    )
  }
}

export function resetGlobalPluginUpdateStateForTest(): void {
  resetGlobalUpdateState()
  clearEsmRelocatorState()
}
