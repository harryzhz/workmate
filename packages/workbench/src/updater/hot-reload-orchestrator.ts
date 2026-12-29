import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { BridgeLifecycleStatus } from '../types.js'
import {
  formatHotReloadSuccessMessage,
  getHotReloadRecoveryReport,
  type HotReloadRecoveryReport,
} from '../hot-reload-handoff.js'
import {
  ensureProfilePnpmWorkspaceConfig,
  getHmr,
  getPluginManager,
  getProfileContext,
  holdClientModulesDuringSwap,
  isFailedOrCancelledChange,
  isMissingTarballIntegrityError,
  readLockfileBackup,
  readProfileManifest,
  recordManagedPackageMove,
  repairProfileLockfileIntegrity,
  restoreLockfileBackup,
  retryOnMissingTarballIntegrity,
} from './package-swapper.js'
import {
  TaggedUpdateError,
  atomicWriteJson,
  classifySourceSpec,
  formatChangeError,
  formatMissingIntegrityHint,
  getGlobalUpdateState,
  isNewerVersion,
  readPersistedOperation,
  type HostChangeResultLike,
  type HostPluginManagerLike,
  type InstalledProfilePackage,
  type ManagedPluginId,
  type ManagedPluginSpec,
  type PlannedUpdateTarget,
  type PluginUpdateFailureCode,
  type PluginUpdateItemResult,
  type PluginUpdateLifecycleHost,
  type PluginUpdateOperation,
  type ReleaseInfo,
  type StartPluginUpdateOptions,
} from './types.js'

export interface OrchestratorDeps {
  readonly ctx: Context
  readonly dataDir: string
  readonly statusFile: string
  readonly lifecycle: PluginUpdateLifecycleHost
  readonly plugins: readonly ManagedPluginSpec[]
  readonly resolveInstalledPackages: (force: boolean) => Promise<Map<ManagedPluginId, InstalledProfilePackage>>
  readonly invalidateInstalledPackagesCache: () => void
  readonly resolveLatestRelease: (
    spec: ManagedPluginSpec,
    options: { readonly force?: boolean; readonly version?: string },
  ) => Promise<ReleaseInfo>
  readonly verifyReleaseAsset: (release: ReleaseInfo) => Promise<{ readonly bytes: number; readonly sha256: string }>
  readonly computeVerifiedTarballIntegrity: (tarballUrl: string) => Promise<string | undefined>
}

interface PipelineRuntime {
  readonly operationId: string
  readonly dataDir: string
  readonly profileDir?: string
  readonly rootCtx: Context
  readonly pm: HostPluginManagerLike
  readonly lifecycle: PluginUpdateLifecycleHost
  readonly force: boolean
  readonly verifyReleaseAsset: (release: ReleaseInfo) => Promise<{ readonly bytes: number; readonly sha256: string }>
  readonly invalidateInstalledPackagesCache: () => void
  readonly computeVerifiedTarballIntegrity: (tarballUrl: string) => Promise<string | undefined>
  current: PluginUpdateOperation
  drainedByUs: boolean
  bridgeHotReloaded: boolean
  markedHotReloadSwap: boolean
  releaseClientModulesHold?: () => Promise<void>
  updateOp: (patch: Partial<PluginUpdateOperation>) => void
  updateItem: (index: number, patch: Partial<PluginUpdateItemResult>) => void
  resumeDrainIfNeeded: () => Promise<void>
  finishSwapMarker: (disposeDetached: boolean) => void
}

interface TargetSwapOutcome {
  readonly completed: boolean
  readonly hotReloaded: boolean
  readonly restartRequired: boolean
}

export function getPluginUpdateOperation(
  statusFile: string,
  operationId?: string,
): PluginUpdateOperation | undefined {
  const state = getGlobalUpdateState()
  if (operationId) {
    if (state.active?.operationId === operationId) return state.active
    if (state.last?.operationId === operationId) return state.last
    const persisted = readPersistedOperation(statusFile)
    return persisted?.operationId === operationId ? persisted : undefined
  }
  return state.active ?? state.last ?? readPersistedOperation(statusFile)
}

/**
 * Backfills the latest completed seamless hot-reload operation with real post-reload
 * turn continuity outcomes so `plugin-update-status.json` reflects actual reattach vs.
 * cold-resume/fallback results rather than pre-swap estimates alone.
 */
export function applyRecoveryReportToOperation(
  statusFile: string,
  report: HotReloadRecoveryReport,
): void {
  const state = getGlobalUpdateState()
  const target = state.last ?? readPersistedOperation(statusFile)
  if (
    !target ||
    target.status !== 'succeeded' ||
    !target.seamlessBridgeSwap ||
    target.restartRequired ||
    report.recordedAtMs < target.startedAtMs
  ) {
    return
  }
  const summary = target.items.map((p) => `${p.displayName} v${p.toVersion}`).join('、') || 'WorkMate'
  const updated: PluginUpdateOperation = {
    ...target,
    recoveryReport: report,
    message: formatHotReloadSuccessMessage(summary, target.preservedTurns ?? 0, report),
    updatedAtMs: Date.now(),
  }
  state.last = updated
  if (state.active?.operationId === updated.operationId) {
    state.active = updated
  }
  atomicWriteJson(statusFile, updated)
}

/**
 * Preempt an in-progress `draining` wait and proceed immediately into the hot-update swap.
 */
export function forceActiveDrainOperation(
  operationId?: string,
): { readonly forced: boolean; readonly operation?: PluginUpdateOperation } {
  const state = getGlobalUpdateState()
  const active = state.active
  if (!active) return { forced: false }
  if (operationId && active.operationId !== operationId) {
    return { forced: false, operation: active }
  }
  if (active.status !== 'draining' || !state.drainAbort) {
    return { forced: false, operation: active }
  }
  state.drainForceRequested = true
  state.drainAbort.abort()
  return { forced: true, operation: active }
}

function createOperationPublisher(statusFile: string): (next: PluginUpdateOperation) => PluginUpdateOperation {
  const state = getGlobalUpdateState()
  return (next: PluginUpdateOperation): PluginUpdateOperation => {
    const finished =
      next.status === 'succeeded' || next.status === 'failed' || next.status === 'rolled_back'
    if (finished) {
      state.active = undefined
      state.drainAbort = undefined
      state.drainForceRequested = false
      state.last = next
    } else {
      state.active = next
      state.last = next
    }
    atomicWriteJson(statusFile, next)
    return next
  }
}

export async function planUpdateTargets(
  deps: OrchestratorDeps,
  options: StartPluginUpdateOptions,
): Promise<{
  readonly pm: HostPluginManagerLike
  readonly targetSelector: ManagedPluginId | 'all'
  readonly planned: readonly PlannedUpdateTarget[]
}> {
  const pm = getPluginManager(deps.ctx)
  const hmr = getHmr(deps.ctx)
  if (!pm) {
    throw new Error('当前运行环境未提供 pluginManager 服务，无法执行在线更新')
  }
  if (!hmr && !options.allowRestartRequired) {
    throw new Error(
      '当前 Profile 未启用 HMR，无法免重启热更新（请先移除 cordis.patch.yml 中的 hmr 禁用配置并重启一次）',
    )
  }

  const targetSelector = options.target ?? 'all'
  const installedMap = await deps.resolveInstalledPackages(true)
  const selectedSpecs =
    targetSelector === 'all'
      ? deps.plugins.filter((spec) => installedMap.has(spec.id))
      : deps.plugins.filter((spec) => spec.id === targetSelector)
  if (selectedSpecs.length === 0) {
    throw new Error(`未找到目标插件：${targetSelector}`)
  }

  const planned: PlannedUpdateTarget[] = []
  for (const spec of selectedSpecs) {
    const installed = installedMap.get(spec.id)
    if (!installed?.installed) {
      if (targetSelector !== 'all') {
        throw new Error(`当前 Profile 未安装 ${spec.displayName} (${spec.packageName})`)
      }
      continue
    }
    const source = classifySourceSpec(installed.rawSpec)
    if ((source.kind === 'local-link' || source.kind === 'local-file') && !options.allowMigrateLocal) {
      if (targetSelector !== 'all') {
        throw new Error(
          `${spec.displayName} 当前为${source.label}，已拒绝直接覆盖；如需迁移为 GitHub Release 请传入 allowMigrateLocal`,
        )
      }
      continue
    }
    const release = await deps.resolveLatestRelease(spec, {
      force: true,
      ...(options.version ? { version: options.version } : {}),
    })
    const newer = isNewerVersion(installed.installedVersion, release.version)
    const allowSameVersion = Boolean(options.allowMigrateLocal) || (options.force === true && targetSelector !== 'all')
    if (!newer && !allowSameVersion) continue
    planned.push({
      spec,
      installedKey: installed.installedPackageName,
      ...(installed.rawSpec ? { previousSpec: installed.rawSpec } : {}),
      ...(installed.installedVersion ? { fromVersion: installed.installedVersion } : {}),
      wasEnabled: installed.enabled,
      release,
    })
  }

  if (planned.length === 0) {
    throw new Error('所有目标插件均已是最新版本，无需更新')
  }
  return { pm, targetSelector, planned }
}

export function createInitialUpdateOperation(
  planned: readonly PlannedUpdateTarget[],
  targetSelector: ManagedPluginId | 'all',
  force: boolean,
): PluginUpdateOperation {
  const now = Date.now()
  const operationId = `upd_${randomUUID().slice(0, 12)}`
  const items: PluginUpdateItemResult[] = planned.map((p) => ({
    id: p.spec.id,
    displayName: p.spec.displayName,
    packageName: p.spec.packageName,
    ...(p.fromVersion ? { fromVersion: p.fromVersion } : {}),
    toVersion: p.release.version,
    status: 'pending',
    hotReloaded: false,
    restartRequired: false,
  }))
  return {
    operationId,
    status: 'verifying',
    message: `正在校验 ${planned.map((p) => `${p.spec.displayName} v${p.release.version}`).join('、')} 发布包…`,
    startedAtMs: now,
    updatedAtMs: now,
    targetSelector,
    ...(force ? { forced: true } : {}),
    items,
    hotReloaded: false,
    restartRequired: false,
  }
}

async function verifyPlannedTargets(
  runtime: PipelineRuntime,
  planned: readonly PlannedUpdateTarget[],
): Promise<void> {
  for (const target of planned) {
    runtime.updateOp({
      status: 'verifying',
      currentTarget: target.spec.id,
      message: `正在下载校验 ${target.spec.displayName} v${target.release.version}（SHA256）…`,
    })
    try {
      await runtime.verifyReleaseAsset(target.release)
    } catch (err) {
      throw new TaggedUpdateError(
        err instanceof Error ? err.message : String(err),
        'verify_failed',
      )
    }
  }
}

function updateDrainReason(runtime: PipelineRuntime): string {
  return `${runtime.force ? 'plugin_hot_update_force' : 'plugin_hot_update'}:${runtime.operationId}`
}

function checkSwapAdmission(
  runtime: PipelineRuntime,
  stage: 'before' | 'paused',
  status: BridgeLifecycleStatus,
): void {
  const paused = stage === 'paused'
  if (
    !status || status.draining !== paused || status.phase !== (paused ? 'draining' : 'running') ||
    (paused && status.drainReason !== updateDrainReason(runtime))
  ) {
    throw new Error('服务正在维护或热更新排空已取消，请稍后重试')
  }

  const dispatch = runtime.lifecycle.getDreamingDispatchStatus()
  const active = status.activeDreamingCount
  if (
    !Number.isSafeInteger(active) || active < 0 || !Array.isArray(status.activeTurns) ||
    !dispatch || dispatch.paused !== paused || typeof dispatch.queued !== 'boolean'
  ) {
    throw new Error('无法确认记忆整理和接入状态，请稍后重试')
  }
  if (!runtime.force && (active > 0 || dispatch.queued)) {
    throw new Error('记忆整理正在运行或已排队，请等整理完成后重试')
  }
}

async function prepareDrainAndPreservation(
  runtime: PipelineRuntime,
  planned: readonly PlannedUpdateTarget[],
): Promise<{ readonly includesBridge: boolean; readonly preservedTurns: number }> {
  const includesBridge = planned.some((p) => p.spec.id === 'workmate')
  if (includesBridge) checkSwapAdmission(runtime, 'before', runtime.lifecycle.getLifecycleStatus())
  // Keep intake open during profile I/O. Recheck and pause without yielding in between.
  await prepareProfileForSwap(runtime)
  let preservedTurns = 0
  if (includesBridge) {
    checkSwapAdmission(runtime, 'before', runtime.lifecycle.getLifecycleStatus())
    // beginDrain can fail after partially pausing intake. Cleanup is scoped to this operation.
    runtime.drainedByUs = true
    const paused = await runtime.lifecycle.beginDrain({
      reason: updateDrainReason(runtime),
      updateId: runtime.operationId,
    })
    checkSwapAdmission(runtime, 'paused', paused)
    preservedTurns = paused.activeTurns.length
    runtime.updateOp({
      seamlessBridgeSwap: true,
      ...(preservedTurns > 0 ? { preservedTurns } : {}),
    })
  }

  const targetSummary = planned
    .map((p) => `${p.spec.displayName} ${p.fromVersion ?? '?'}→${p.release.version}`)
    .join('，')
  runtime.lifecycle.recordUpdateEvent?.(
    `开始${runtime.current.forced ? '强制' : ''}${includesBridge && preservedTurns > 0 ? '无损' : ''}免重启热更新：${targetSummary}${preservedTurns > 0 ? `（后台保活 ${preservedTurns} 个在途会话）` : ''}`,
  )
  return { includesBridge, preservedTurns }
}

async function prepareProfileForSwap(runtime: PipelineRuntime): Promise<void> {
  runtime.invalidateInstalledPackagesCache()
  if (!runtime.profileDir) return
  try {
    ensureProfilePnpmWorkspaceConfig(runtime.profileDir)
  } catch {
    // Non-fatal: continue with profile package manager defaults.
  }
  await repairProfileLockfileIntegrity(
    runtime.profileDir,
    runtime.computeVerifiedTarballIntegrity,
  ).catch(() => {})
}

async function handleRemoveFailure(
  runtime: PipelineRuntime,
  target: PlannedUpdateTarget,
  index: number,
  removeRes: HostChangeResultLike,
  lockfilePath: string | undefined,
  lockfileBackup: string | undefined,
): Promise<void> {
  const rawErrMsg = formatChangeError(removeRes, `卸载旧版 ${target.spec.displayName} 失败`)
  const errMsg = isMissingTarballIntegrityError(removeRes)
    ? formatMissingIntegrityHint(rawErrMsg)
    : rawErrMsg

  // DSH `PluginManager.removeBundle` deselects and HMR-unloads the bundle BEFORE running
  // `pnpm remove`, and does NOT re-enable it when `pnpm remove` fails. Re-enable (or
  // reinstall) automatically so the bridge never stays stranded at HTTP 404.
  const stillInstalled = runtime.profileDir
    ? Object.prototype.hasOwnProperty.call(
        readProfileManifest(runtime.profileDir).dependencies,
        target.installedKey,
      )
    : true
  if (stillInstalled) {
    restoreLockfileBackup(lockfilePath, lockfileBackup)
  }

  let restored = false
  if (target.wasEnabled) {
    runtime.updateOp({
      status: 'restoring',
      currentTarget: target.spec.id,
      message: `卸载旧版失败，正在自动恢复启用 ${target.spec.displayName}…`,
    })
    if (stillInstalled && typeof runtime.pm.setBundleEnabled === 'function') {
      const enableRes = await runtime.pm.setBundleEnabled(target.installedKey, true).catch(() => undefined)
      restored = !isFailedOrCancelledChange(enableRes)
      if (target.spec.id === 'workmate' && enableRes?.application === 'applied') {
        runtime.bridgeHotReloaded = true
      }
    }
    if (!restored && !stillInstalled && target.previousSpec) {
      const previousSpec = target.previousSpec
      const { result: reinstallRes } = await retryOnMissingTarballIntegrity(
        () => runtime.pm.installBundle(previousSpec, { enabled: true }).catch(() => undefined),
        lockfilePath,
        true,
      )
      restored = !isFailedOrCancelledChange(reinstallRes)
      if (target.spec.id === 'workmate' && reinstallRes?.application === 'applied') {
        runtime.bridgeHotReloaded = true
      }
    }
  }

  runtime.finishSwapMarker(!restored)
  await runtime.resumeDrainIfNeeded()
  runtime.updateItem(index, {
    status: restored ? 'rolled_back' : 'failed',
    error: errMsg,
    rolledBack: restored,
  })
  runtime.updateOp({
    status: restored ? 'rolled_back' : 'failed',
    failureCode: 'install_failed',
    error: errMsg,
    message: restored ? `${errMsg}（已自动恢复原版本并重新启用）` : errMsg,
    finishedAtMs: Date.now(),
    hotReloaded: false,
    restartRequired: false,
  })
}

async function handleInstallFailure(
  runtime: PipelineRuntime,
  target: PlannedUpdateTarget,
  index: number,
  installRes: HostChangeResultLike,
  lockfilePath: string | undefined,
): Promise<void> {
  const rawErrMsg = formatChangeError(
    installRes,
    `安装新版 ${target.spec.displayName} v${target.release.version} 失败`,
  )
  const errMsg = isMissingTarballIntegrityError(installRes)
    ? formatMissingIntegrityHint(rawErrMsg)
    : rawErrMsg

  let rolledBack = false
  if (target.previousSpec) {
    const previousSpec = target.previousSpec
    runtime.updateOp({
      status: 'restoring',
      currentTarget: target.spec.id,
      message: `安装新版失败，正在回滚恢复 ${target.spec.displayName}…`,
    })
    if (installRes.stage === 'enable') {
      await runtime.pm.removeBundle(target.spec.packageName).catch(() => {})
    }
    const { result: restoreRes } = await retryOnMissingTarballIntegrity(
      () => runtime.pm.installBundle(previousSpec, { enabled: target.wasEnabled }).catch(() => undefined),
      lockfilePath,
      true,
    )
    rolledBack = !isFailedOrCancelledChange(restoreRes)
    if (target.spec.id === 'workmate' && restoreRes?.application === 'applied') {
      runtime.bridgeHotReloaded = true
    }
  }

  runtime.finishSwapMarker(!rolledBack)
  await runtime.resumeDrainIfNeeded()
  runtime.updateItem(index, {
    status: rolledBack ? 'rolled_back' : 'failed',
    error: errMsg,
    rolledBack,
  })
  runtime.updateOp({
    status: rolledBack ? 'rolled_back' : 'failed',
    failureCode: 'install_failed',
    error: errMsg,
    message: rolledBack ? `${errMsg}（已自动回滚到原版本）` : errMsg,
    finishedAtMs: Date.now(),
    hotReloaded: false,
    restartRequired: false,
  })
}

function armTargetSwapGuards(
  runtime: PipelineRuntime,
  target: PlannedUpdateTarget,
): { readonly lockfilePath?: string; readonly lockfileBackup?: string } {
  if (runtime.profileDir) {
    recordManagedPackageMove(runtime.profileDir, target.installedKey, target.spec.packageName)
  }
  const lockfilePath = runtime.profileDir ? join(runtime.profileDir, 'pnpm-lock.yaml') : undefined
  const lockfileBackup = readLockfileBackup(lockfilePath)

  if (target.spec.id === 'workmate') {
    runtime.lifecycle.prepareHotReloadSwap(runtime.operationId)
    runtime.markedHotReloadSwap = true
    runtime.releaseClientModulesHold = holdClientModulesDuringSwap(runtime.rootCtx, [
      target.installedKey,
      target.spec.packageName,
    ])
  }
  return { lockfilePath, lockfileBackup }
}

async function swapSingleTarget(
  runtime: PipelineRuntime,
  target: PlannedUpdateTarget,
  index: number,
  preservedTurns: number,
): Promise<TargetSwapOutcome> {
  if (target.spec.id === 'workmate') {
    checkSwapAdmission(runtime, 'paused', runtime.lifecycle.getLifecycleStatus())
  }
  runtime.updateItem(index, { status: 'running' })
  const preserveSuffix =
    target.spec.id === 'workmate' && preservedTurns > 0
      ? `（后台保持 ${preservedTurns} 个在途会话运行，重载后自动续传）`
      : ''
  runtime.updateOp({
    status: 'removing',
    currentTarget: target.spec.id,
    message: `正在准备切换 ${target.spec.displayName} ${target.fromVersion ? `v${target.fromVersion} → ` : ''}v${target.release.version}${preserveSuffix}…`,
  })

  const { lockfilePath, lockfileBackup } = armTargetSwapGuards(runtime, target)

  const { result: removeRes, clearedLockfile: clearedOnRemove } = await retryOnMissingTarballIntegrity(
    () => runtime.pm.removeBundle(target.installedKey),
    lockfilePath,
    true,
  )
  if (isFailedOrCancelledChange(removeRes)) {
    await handleRemoveFailure(runtime, target, index, removeRes, lockfilePath, lockfileBackup)
    return { completed: false, hotReloaded: false, restartRequired: false }
  }

  runtime.updateOp({
    status: 'installing',
    currentTarget: target.spec.id,
    message: `正在安装并热重载 ${target.spec.displayName} v${target.release.version}${preserveSuffix}…`,
  })

  const { result: installRes } = await retryOnMissingTarballIntegrity(
    () =>
      runtime.pm.installBundle(target.release.tarballUrl, {
        enabled: target.wasEnabled,
        expected: { name: target.spec.packageName, version: target.release.version },
      }),
    lockfilePath,
    !clearedOnRemove,
  )
  if (isFailedOrCancelledChange(installRes)) {
    await handleInstallFailure(runtime, target, index, installRes, lockfilePath)
    return { completed: false, hotReloaded: false, restartRequired: false }
  }

  const hotReloaded = installRes.application === 'applied'
  const restartRequired = installRes.application === 'restart-required'
  if (target.spec.id === 'workmate' && hotReloaded) {
    runtime.bridgeHotReloaded = true
  } else if (target.spec.id === 'workmate') {
    runtime.finishSwapMarker(false)
  }

  runtime.updateItem(index, {
    status: 'succeeded',
    hotReloaded,
    restartRequired,
    ...(installRes.restartReason ? { restartReason: installRes.restartReason } : {}),
  })
  return { completed: true, hotReloaded, restartRequired }
}

async function finalizeSuccessfulUpdate(
  runtime: PipelineRuntime,
  planned: readonly PlannedUpdateTarget[],
  includesBridge: boolean,
  preservedTurns: number,
  allHotReloaded: boolean,
  anyRestartRequired: boolean,
): Promise<void> {
  await runtime.resumeDrainIfNeeded()
  const summary = planned.map((p) => `${p.spec.displayName} v${p.release.version}`).join('、')
  const recoveryReport = includesBridge
    ? getHotReloadRecoveryReport(runtime.dataDir, runtime.current.startedAtMs)
    : undefined
  runtime.updateOp({
    status: 'succeeded',
    currentTarget: undefined,
    hotReloaded: allHotReloaded && !anyRestartRequired,
    restartRequired: anyRestartRequired,
    ...(recoveryReport ? { recoveryReport } : {}),
    message: anyRestartRequired
      ? `已安装 ${summary}，但当前环境需要重启 WorkMate 后生效`
      : includesBridge
        ? formatHotReloadSuccessMessage(summary, preservedTurns, recoveryReport)
        : `已免重启热更新至 ${summary}`,
    finishedAtMs: Date.now(),
  })
}

async function runDetachedUpdatePipeline(
  runtime: PipelineRuntime,
  planned: readonly PlannedUpdateTarget[],
): Promise<void> {
  try {
    // Yield briefly so the 202 response flushes before any heavy work or plugin unload.
    await new Promise((r) => setTimeout(r, 150))

    await verifyPlannedTargets(runtime, planned)
    const { includesBridge, preservedTurns } = await prepareDrainAndPreservation(runtime, planned)

    let anyRestartRequired = false
    let allHotReloaded = true
    try {
      for (let i = 0; i < planned.length; i += 1) {
        const outcome = await swapSingleTarget(runtime, planned[i]!, i, preservedTurns)
        if (!outcome.completed) return
        if (outcome.restartRequired) anyRestartRequired = true
        if (!outcome.hotReloaded) allHotReloaded = false
      }
      await finalizeSuccessfulUpdate(
        runtime,
        planned,
        includesBridge,
        preservedTurns,
        allHotReloaded,
        anyRestartRequired,
      )
    } catch (stage3Err) {
      runtime.finishSwapMarker(false)
      throw stage3Err
    }
  } catch (err) {
    let message = err instanceof Error ? err.message : String(err)
    const failureCode: PluginUpdateFailureCode =
      err instanceof TaggedUpdateError ? err.failureCode : 'unknown'
    try {
      await runtime.resumeDrainIfNeeded()
    } catch (resumeError) {
      message += `。恢复接入失败：${resumeError instanceof Error ? resumeError.message : String(resumeError)}`
    }
    runtime.updateOp({
      status: 'failed',
      failureCode,
      error: message,
      message: `更新失败：${message}`,
      finishedAtMs: Date.now(),
      hotReloaded: false,
      restartRequired: false,
    })
  } finally {
    await runtime.resumeDrainIfNeeded()
    if (runtime.releaseClientModulesHold) {
      await runtime.releaseClientModulesHold().catch(() => {})
    }
  }
}

function createPipelineRuntime(
  deps: OrchestratorDeps,
  pm: HostPluginManagerLike,
  initialOp: PluginUpdateOperation,
  publishOp: (next: PluginUpdateOperation) => PluginUpdateOperation,
  force: boolean,
): PipelineRuntime {
  const runtime: PipelineRuntime = {
    operationId: initialOp.operationId,
    dataDir: deps.dataDir,
    profileDir: getProfileContext(deps.ctx)?.dir,
    rootCtx: deps.ctx,
    pm,
    lifecycle: deps.lifecycle,
    force,
    verifyReleaseAsset: deps.verifyReleaseAsset,
    invalidateInstalledPackagesCache: deps.invalidateInstalledPackagesCache,
    computeVerifiedTarballIntegrity: deps.computeVerifiedTarballIntegrity,
    current: initialOp,
    drainedByUs: false,
    bridgeHotReloaded: false,
    markedHotReloadSwap: false,
    updateOp(patch) {
      runtime.current = publishOp({
        ...runtime.current,
        ...patch,
        updatedAtMs: Date.now(),
      })
    },
    updateItem(index, patch) {
      const nextItems = runtime.current.items.map((item, idx) =>
        idx === index ? { ...item, ...patch } : item,
      )
      runtime.updateOp({ items: nextItems })
    },
    async resumeDrainIfNeeded() {
      if (runtime.drainedByUs && !runtime.bridgeHotReloaded) {
        runtime.drainedByUs = false
        await runtime.lifecycle.cancelDrain(runtime.operationId)
      }
    },
    finishSwapMarker(disposeDetached) {
      if (!runtime.markedHotReloadSwap) return
      runtime.lifecycle.finishHotReloadSwap?.(runtime.operationId, { disposeDetached })
      runtime.markedHotReloadSwap = false
    },
  }
  return runtime
}

export async function orchestratePluginUpdate(
  deps: OrchestratorDeps,
  options: StartPluginUpdateOptions = {},
): Promise<PluginUpdateOperation> {
  const state = getGlobalUpdateState()
  if (state.active) {
    throw new Error(`已有插件更新任务正在进行中 (${state.active.operationId})，请稍候`)
  }
  if (state.starting) {
    throw new Error('已有插件更新任务正在初始化中，请稍候')
  }
  state.starting = true

  const force = options.force === true
  let pm: HostPluginManagerLike
  let planned: readonly PlannedUpdateTarget[]
  let initialOp: PluginUpdateOperation
  let publishOp: (next: PluginUpdateOperation) => PluginUpdateOperation

  try {
    const plan = await planUpdateTargets(deps, options)
    pm = plan.pm
    planned = plan.planned
    initialOp = createInitialUpdateOperation(planned, plan.targetSelector, force)
    publishOp = createOperationPublisher(deps.statusFile)
    publishOp(initialOp)
  } finally {
    state.starting = false
  }

  const runtime = createPipelineRuntime(deps, pm, initialOp, publishOp, force)
  void runDetachedUpdatePipeline(runtime, planned)
  return initialOp
}
