import { existsSync } from 'node:fs'
import { lstat, readdir, stat } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks'
import type { LarkBotStatus } from '@workmate/channel-lark'
import { assessWalBloat } from '../diagnostics.js'
import { formatClockLabel } from '../observability-event-parsers.js'
import type {
  ObservabilityPayload,
  ProcessVitalPoint,
  StorageCategoryEntry,
} from '../observability-types.js'
import { DB_FILENAME, type StorageStats } from '../storage/database.js'
import type { LarkBridgeStore } from '../store.js'
import type { BridgeLifecycleStatus } from '../types.js'
import { calcPctRate } from './payload-helpers.js'

const STORAGE_SCAN_CACHE_TTL_MS = 60_000
const STORAGE_MAX_DEPTH = 6
const STORAGE_MAX_ENTRIES_PER_ROOT = 12_000
const VITALS_SAMPLE_INTERVAL_MS = 60_000
const VITALS_MAX_POINTS = 60

interface StorageScanSnapshot {
  readonly scannedAtMs: number
  readonly totalBytes: number
  readonly bridgeBytes: number
  readonly dshBytes: number
  readonly categories: readonly StorageCategoryEntry[]
}

interface DirMeasure {
  readonly bytes: number
  readonly fileCount: number
}

export interface RuntimeVitalsScannerDeps {
  readonly dataDir: string
  readonly store: LarkBridgeStore
  readonly startedAtMs: number
  readonly isDisposed: () => boolean
  readonly listBotStatuses: () => readonly LarkBotStatus[]
  readonly getLifecycleStatus: () => BridgeLifecycleStatus
  readonly getConcurrencyStats: () => { readonly activeActors: number; readonly queuedTurns: number }
}

async function measureDirectoryAsync(
  targetPath: string,
  excludeNames?: ReadonlySet<string>,
): Promise<DirMeasure> {
  if (!existsSync(targetPath)) return { bytes: 0, fileCount: 0 }
  let bytes = 0
  let fileCount = 0
  let visited = 0

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > STORAGE_MAX_DEPTH || visited >= STORAGE_MAX_ENTRIES_PER_ROOT) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (visited >= STORAGE_MAX_ENTRIES_PER_ROOT) break
      if (depth === 0 && excludeNames?.has(entry.name)) continue
      visited += 1
      const fullPath = join(dir, entry.name)
      try {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1)
        } else if (entry.isFile()) {
          const st = await lstat(fullPath)
          bytes += st.size
          fileCount += 1
        }
      } catch {
        // Ignore transient or permission-denied entries.
      }
    }
  }

  try {
    const rootStat = await stat(targetPath)
    if (rootStat.isFile()) {
      return { bytes: rootStat.size, fileCount: 1 }
    }
    if (rootStat.isDirectory()) {
      await walk(targetPath, 0)
    }
  } catch {
    return { bytes: 0, fileCount: 0 }
  }
  return { bytes, fileCount }
}

async function safeFileSizeAsync(filePath: string): Promise<number> {
  try {
    const st = await stat(filePath)
    return st.isFile() ? st.size : 0
  } catch {
    return 0
  }
}

function buildStorageCategoryEntries(params: {
  readonly dataDirName: string
  readonly effectiveDbBytes: number
  readonly walShmBytes: number
  readonly backupsStat: DirMeasure
  readonly memoryStat: DirMeasure
  readonly dreamingStat: DirMeasure
  readonly bridgeOtherStat: DirMeasure
  readonly dshSessionsStat: DirMeasure
  readonly dshAttachmentsStat: DirMeasure
  readonly dshLogsStat: DirMeasure
  readonly dshStoragesStat: DirMeasure
}): Array<Omit<StorageCategoryEntry, 'sharePct'>> {
  const {
    dataDirName,
    effectiveDbBytes,
    walShmBytes,
    backupsStat,
    memoryStat,
    dreamingStat,
    bridgeOtherStat,
    dshSessionsStat,
    dshAttachmentsStat,
    dshLogsStat,
    dshStoragesStat,
  } = params
  return [
    {
      id: 'dsh_sessions',
      label: '会话归档',
      pathLabel: 'sessions/',
      scope: 'dsh',
      bytes: dshSessionsStat.bytes,
      fileCount: dshSessionsStat.fileCount,
    },
    {
      id: 'bridge_db',
      label: 'WorkMate 主库 (SQLite)',
      pathLabel: `${dataDirName}/${DB_FILENAME}`,
      scope: 'bridge',
      bytes: effectiveDbBytes,
      fileCount: effectiveDbBytes > 0 ? 1 : 0,
    },
    {
      id: 'bridge_wal',
      label: 'SQLite WAL / SHM',
      pathLabel: `${dataDirName}/${DB_FILENAME}-wal`,
      scope: 'bridge',
      bytes: walShmBytes,
      fileCount: walShmBytes > 0 ? 2 : 0,
    },
    {
      id: 'dsh_attachments',
      label: '媒体与附件缓存',
      pathLabel: 'attachments/',
      scope: 'dsh',
      bytes: dshAttachmentsStat.bytes,
      fileCount: dshAttachmentsStat.fileCount,
    },
    {
      id: 'bridge_backups',
      label: '历史备份',
      pathLabel: `${dataDirName}/backups/`,
      scope: 'bridge',
      bytes: backupsStat.bytes,
      fileCount: backupsStat.fileCount,
    },
    {
      id: 'dsh_logs_storages',
      label: '运行日志与状态缓存',
      pathLabel: 'logs/ & storages/',
      scope: 'dsh',
      bytes: dshLogsStat.bytes + dshStoragesStat.bytes,
      fileCount: dshLogsStat.fileCount + dshStoragesStat.fileCount,
    },
    {
      id: 'bridge_memory_dream',
      label: '记忆镜像与 Dreaming',
      pathLabel: `${dataDirName}/memory & dreaming`,
      scope: 'bridge',
      bytes: memoryStat.bytes + dreamingStat.bytes + bridgeOtherStat.bytes,
      fileCount: memoryStat.fileCount + dreamingStat.fileCount + bridgeOtherStat.fileCount,
    },
  ]
}

/**
 * Monitors event-loop delay, process vitals ring buffer, HTTP API route latency rings,
 * and cached asynchronous filesystem storage telemetry.
 */
export class ObservabilityRuntimeVitalsScanner {
  private readonly vitals: ProcessVitalPoint[] = []
  private eventLoopMonitor?: IntervalHistogram
  private vitalsTimer: ReturnType<typeof setInterval> | null = null
  private storageCache: StorageScanSnapshot | null = null
  private storageScanInFlight: Promise<StorageScanSnapshot> | null = null
  private storageStatsCache: { readonly stats: StorageStats; readonly fetchedAtMs: number } | null =
    null
  private readonly apiRouteTimings = new Map<
    string,
    { count: number; totalMs: number; maxMs: number; lastAtMs: number; ring: number[]; cursor: number }
  >()

  constructor(private readonly deps: RuntimeVitalsScannerDeps) {}

  install(enableBackgroundTimers: boolean): void {
    try {
      this.eventLoopMonitor = monitorEventLoopDelay({ resolution: 20 })
      this.eventLoopMonitor.enable()
    } catch {
      this.eventLoopMonitor = undefined
    }
    this.sampleVitalsNow()

    if (enableBackgroundTimers) {
      this.vitalsTimer = setInterval(() => {
        if (!this.deps.isDisposed()) this.sampleVitalsNow()
      }, VITALS_SAMPLE_INTERVAL_MS)
      this.vitalsTimer.unref?.()
    }
  }

  dispose(): void {
    if (this.vitalsTimer) {
      clearInterval(this.vitalsTimer)
      this.vitalsTimer = null
    }
    if (this.eventLoopMonitor) {
      try {
        this.eventLoopMonitor.disable()
      } catch {
        // Ignore.
      }
      this.eventLoopMonitor = undefined
    }
    this.storageStatsCache = null
  }

  recordApiTiming(route: string, durationMs: number): void {
    const key = route.trim()
    if (!key) return
    const ms = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0
    const now = Date.now()
    let entry = this.apiRouteTimings.get(key)
    if (!entry) {
      if (this.apiRouteTimings.size >= 40) return
      entry = { count: 0, totalMs: 0, maxMs: 0, lastAtMs: now, ring: [], cursor: 0 }
      this.apiRouteTimings.set(key, entry)
    }
    entry.count += 1
    entry.totalMs += ms
    if (ms > entry.maxMs) entry.maxMs = ms
    entry.lastAtMs = now
    if (entry.ring.length < 120) {
      entry.ring.push(ms)
    } else {
      entry.ring[entry.cursor] = ms
      entry.cursor = (entry.cursor + 1) % 120
    }
  }

  getApiPerfSnapshot() {
    const round2 = (n: number) => Math.round(n * 100) / 100
    return [...this.apiRouteTimings.entries()]
      .map(([route, s]) => {
        const sorted = [...s.ring].sort((a, b) => a - b)
        const pick = (q: number) =>
          sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * q) - 1))] ?? 0
        return {
          route,
          count: s.count,
          avgMs: round2(s.totalMs / Math.max(1, s.count)),
          p50Ms: round2(pick(0.5)),
          p95Ms: round2(pick(0.95)),
          maxMs: round2(s.maxMs),
          lastAtMs: s.lastAtMs,
        }
      })
      .sort((a, b) => b.p95Ms - a.p95Ms || b.avgMs - a.avgMs)
      .slice(0, 10)
  }

  buildRuntimeMetrics(nowMs: number): ObservabilityPayload['technical']['runtime'] {
    const lifecycle = this.deps.getLifecycleStatus()
    const concurrency = this.deps.getConcurrencyStats()
    const mem = process.memoryUsage()

    return {
      phase: lifecycle.phase,
      draining: lifecycle.draining,
      pid: process.pid,
      nodeVersion: process.version,
      platform: process.platform,
      uptimeSec: Math.max(0, Math.round((nowMs - this.deps.startedAtMs) / 1000)),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      eventLoopMeanMs: this.readHistogramMs(this.eventLoopMonitor?.mean),
      eventLoopP95Ms: this.readHistogramMs(this.eventLoopMonitor?.percentile(95)),
      eventLoopMaxMs: this.readHistogramMs(this.eventLoopMonitor?.max),
      activeTurns: lifecycle.activeTurns.length,
      activeTriageCount: lifecycle.activeTriageCount,
      activeRemindersCount: lifecycle.activeRemindersCount,
      activeDreamingCount: lifecycle.activeDreamingCount,
      persistedPendingTurns: lifecycle.persistedPendingTurns,
      activeActors: concurrency.activeActors,
      queuedTurns: concurrency.queuedTurns,
      vitalsSeries: [...this.vitals],
    }
  }

  async collectStorageTelemetry(
    refreshStorage: boolean,
  ): Promise<ObservabilityPayload['technical']['storage']> {
    const storageStats = this.getCachedStorageStats(refreshStorage)
    const storageScan = await this.getStorageScan(refreshStorage, storageStats)
    const integrity = refreshStorage
      ? this.deps.store.runIntegrityCheck({ force: true })
      : (this.deps.store.getCachedIntegrityCheck?.() ?? {
          ok: true,
          messages: [],
          foreignKeyErrors: 0,
        })
    const walCheck = assessWalBloat(storageStats)
    const tables = Object.entries(storageStats.tableCounts)
      .map(([table, rows]) => ({ table, rows: Number(rows) || 0 }))
      .sort((a, b) => b.rows - a.rows)

    return {
      scannedAtMs: storageScan.scannedAtMs,
      totalBytes: storageScan.totalBytes,
      bridgeBytes: storageScan.bridgeBytes,
      dshBytes: storageScan.dshBytes,
      dbBytes: storageStats.dbBytes,
      walBytes: storageStats.walBytes,
      shmBytes: storageStats.shmBytes,
      walBloated: walCheck.bloated,
      walDetail: walCheck.bloated
        ? walCheck.detail
        : `WAL ${walCheck.walMb} MB / 主库 ${walCheck.dbMb} MB，状态健康`,
      journalMode: storageStats.journalMode,
      schemaVersion: storageStats.schemaVersion,
      pageCount: storageStats.pageCount,
      pageSize: storageStats.pageSize,
      integrityOk: integrity.ok && integrity.foreignKeyErrors === 0,
      foreignKeyErrors: integrity.foreignKeyErrors,
      categories: storageScan.categories,
      tables,
    }
  }

  private sampleVitalsNow(): void {
    const nowMs = Date.now()
    const mem = process.memoryUsage()
    const lifecycle = this.deps.getLifecycleStatus()
    const onlineBots = this.deps.listBotStatuses().filter((s) => s.enabled && s.connected).length
    const point: ProcessVitalPoint = {
      timestampMs: nowMs,
      label: formatClockLabel(nowMs),
      rssBytes: mem.rss,
      heapUsedBytes: mem.heapUsed,
      heapTotalBytes: mem.heapTotal,
      externalBytes: mem.external,
      eventLoopP95Ms: this.readHistogramMs(this.eventLoopMonitor?.percentile(95)),
      eventLoopMeanMs: this.readHistogramMs(this.eventLoopMonitor?.mean),
      activeTurns: lifecycle.activeTurns.length,
      onlineBots,
    }
    this.vitals.push(point)
    if (this.vitals.length > VITALS_MAX_POINTS) {
      this.vitals.splice(0, this.vitals.length - VITALS_MAX_POINTS)
    }
  }

  private readHistogramMs(ns?: number): number {
    if (typeof ns !== 'number' || !Number.isFinite(ns) || ns <= 0) return 0
    return Math.round((ns / 1e6) * 10) / 10
  }

  private getCachedStorageStats(forceRefresh: boolean): StorageStats {
    const now = Date.now()
    if (
      !forceRefresh &&
      this.storageStatsCache &&
      now - this.storageStatsCache.fetchedAtMs < STORAGE_SCAN_CACHE_TTL_MS
    ) {
      return this.storageStatsCache.stats
    }
    const stats = this.deps.store.getStorageStats()
    this.storageStatsCache = { stats, fetchedAtMs: now }
    return stats
  }

  private async getStorageScan(
    forceRefresh: boolean,
    preloadedStats?: StorageStats,
  ): Promise<StorageScanSnapshot> {
    const now = Date.now()
    if (
      !forceRefresh &&
      this.storageCache &&
      now - this.storageCache.scannedAtMs < STORAGE_SCAN_CACHE_TTL_MS
    ) {
      return this.storageCache
    }
    if (this.storageScanInFlight) return this.storageScanInFlight
    this.storageScanInFlight = this.scanStorageNow(preloadedStats)
      .then((snap) => {
        this.storageCache = snap
        return snap
      })
      .finally(() => {
        this.storageScanInFlight = null
      })
    return this.storageScanInFlight
  }

  private async scanStorageNow(preloadedStats?: StorageStats): Promise<StorageScanSnapshot> {
    const dataDir = this.deps.dataDir
    const stats = preloadedStats ?? this.getCachedStorageStats(false)
    const dbBytes = stats.dbBytes
    const walShmBytes = stats.walBytes + stats.shmBytes

    // Only scan sibling home directories when dataDir follows `<home>/workmate` or legacy `<home>/lark-bridge`.
    const dataDirName = basename(dataDir)
    const hasCanonicalDshParent = dataDirName === 'workmate' || dataDirName === 'lark-bridge'
    const dshHome = hasCanonicalDshParent ? dirname(dataDir) : null

    const [
      backupsStat,
      memoryStat,
      dreamingStat,
      bridgeOtherStat,
      dshSessionsStat,
      dshAttachmentsStat,
      dshLogsStat,
      dshStoragesStat,
    ] = await Promise.all([
      measureDirectoryAsync(join(dataDir, 'backups')),
      measureDirectoryAsync(join(dataDir, 'memory')),
      measureDirectoryAsync(join(dataDir, 'dreaming')),
      measureDirectoryAsync(
        dataDir,
        new Set([
          'backups',
          'memory',
          'dreaming',
          DB_FILENAME,
          `${DB_FILENAME}-wal`,
          `${DB_FILENAME}-shm`,
        ]),
      ),
      dshHome
        ? measureDirectoryAsync(join(dshHome, 'sessions'))
        : Promise.resolve({ bytes: 0, fileCount: 0 }),
      dshHome
        ? measureDirectoryAsync(join(dshHome, 'attachments'))
        : Promise.resolve({ bytes: 0, fileCount: 0 }),
      dshHome
        ? measureDirectoryAsync(join(dshHome, 'logs'))
        : Promise.resolve({ bytes: 0, fileCount: 0 }),
      dshHome
        ? measureDirectoryAsync(join(dshHome, 'storages'))
        : Promise.resolve({ bytes: 0, fileCount: 0 }),
    ])

    // Fallback check for db file size if in-memory DB returned 0
    const effectiveDbBytes = dbBytes || (await safeFileSizeAsync(join(dataDir, DB_FILENAME)))
    const rawCategories = buildStorageCategoryEntries({
      dataDirName,
      effectiveDbBytes,
      walShmBytes,
      backupsStat,
      memoryStat,
      dreamingStat,
      bridgeOtherStat,
      dshSessionsStat,
      dshAttachmentsStat,
      dshLogsStat,
      dshStoragesStat,
    })

    const nonEmpty = rawCategories
      .filter((c) => c.bytes > 0 || c.id === 'bridge_db' || c.id === 'bridge_wal')
      .sort((a, b) => b.bytes - a.bytes)

    const bridgeBytes = rawCategories
      .filter((c) => c.scope === 'bridge')
      .reduce((sum, c) => sum + c.bytes, 0)
    const dshBytes = rawCategories
      .filter((c) => c.scope === 'dsh')
      .reduce((sum, c) => sum + c.bytes, 0)
    const totalBytes = bridgeBytes + dshBytes

    const categories: StorageCategoryEntry[] = nonEmpty.map((c) => ({
      ...c,
      sharePct: calcPctRate(c.bytes, totalBytes),
    }))

    return {
      scannedAtMs: Date.now(),
      totalBytes,
      bridgeBytes,
      dshBytes,
      categories,
    }
  }
}
