import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB_FILENAME, tightenFileMode } from './database.js'

export interface DshMigrationCounts {
  readonly bots: number
  readonly groups: number
  readonly memories: number
  readonly reminders: number
  readonly bindings: number
}

export interface DshMigrationOptions {
  /** Source DSH home (`~/.dsh`) or direct `lark-bridge` data dir containing `bridge.db`. */
  readonly from?: string
  /** Target WorkMate home (`~/.workmate`). */
  readonly to?: string
  /** Compute plan & source counts without writing any files. */
  readonly dryRun?: boolean
  /** Overwrite existing target `bridge.db` (creates a timestamped backup first). */
  readonly force?: boolean
  /** Also migrate `~/.dsh/sessions` and `~/.dsh/storages` when source is a DSH home. Defaults to true. */
  readonly includeSessions?: boolean
  /** Mark migrated bots as disabled in target DB (safe for preview/staging without Feishu WebSocket split-brain). */
  readonly disableBots?: boolean
}

export interface DshMigrationReport {
  readonly ok: true
  readonly dryRun: boolean
  readonly sourceHome?: string
  readonly sourceDataDir: string
  readonly targetHome: string
  readonly targetDataDir: string
  readonly counts: DshMigrationCounts
  readonly copiedItems: readonly string[]
  readonly skippedItems: readonly string[]
  readonly backupPath?: string
}

const SENSITIVE_FILENAMES = new Set([
  DB_FILENAME,
  'open-platform-session.json',
  'user-oauth-tokens.json',
  'config.snapshot.json',
])

const SKIP_EPHEMERAL_ENTRIES = new Set([
  DB_FILENAME,
  `${DB_FILENAME}-wal`,
  `${DB_FILENAME}-shm`,
  'bridge.db',
  'bridge.db-wal',
  'bridge.db-shm',
  'state.db',
  'state.db-wal',
  'state.db-shm',
  'bridge.lock',
  'cli-endpoint.json',
  'operator-token',
  'plugin-update-status.json',
  'bin',
  'backups',
  'logs',
])

function expandHome(raw: string): string {
  return resolve(raw.trim().replace(/^~(?=\/|$)/, homedir()))
}

function resolveSourcePaths(rawFrom?: string): {
  readonly sourceHome?: string
  readonly sourceDataDir: string
} {
  const candidate = rawFrom?.trim()
    ? expandHome(rawFrom)
    : join(homedir(), '.dsh')

  if (existsSync(join(candidate, DB_FILENAME))) {
    return { sourceDataDir: candidate }
  }
  const nestedLark = join(candidate, 'lark-bridge')
  if (existsSync(join(nestedLark, DB_FILENAME))) {
    return { sourceHome: candidate, sourceDataDir: nestedLark }
  }
  const nestedWorkmate = join(candidate, 'workmate')
  if (existsSync(join(nestedWorkmate, DB_FILENAME))) {
    return { sourceHome: candidate, sourceDataDir: nestedWorkmate }
  }

  throw new Error(
    `未在源路径中找到 ${DB_FILENAME}（已检查 ${candidate} 与 ${nestedLark}）。请使用 --from 指定正确的源目录。`,
  )
}

function safeTableCount(db: DatabaseSync, table: string): number {
  try {
    const exists = db
      .prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(table)
    if (!exists) return 0
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c?: number } | undefined
    return Number(row?.c ?? 0)
  } catch {
    return 0
  }
}

function readDbCounts(dbPath: string): DshMigrationCounts {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return {
      bots: safeTableCount(db, 'bots'),
      groups: safeTableCount(db, 'groups'),
      memories: safeTableCount(db, 'memory_entries'),
      reminders: safeTableCount(db, 'reminders'),
      bindings: safeTableCount(db, 'session_bindings'),
    }
  } finally {
    db.close()
  }
}

function snapshotSqliteDb(srcDbPath: string, destDbPath: string): void {
  const tmpDest = `${destDbPath}.migrating.${process.pid}.${Date.now()}`
  rmSync(tmpDest, { force: true })

  let usedVacuum = false
  try {
    const db = new DatabaseSync(srcDbPath, { readOnly: true })
    try {
      const escaped = tmpDest.replaceAll("'", "''")
      db.exec(`VACUUM INTO '${escaped}'`)
      usedVacuum = true
    } finally {
      db.close()
    }
  } catch {
    // Fallback below if read-only VACUUM INTO fails on WAL without shm write permission.
    rmSync(tmpDest, { force: true })
  }

  if (!usedVacuum) {
    cpSync(srcDbPath, tmpDest, { force: true })
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${srcDbPath}${suffix}`
      if (existsSync(sidecar)) {
        cpSync(sidecar, `${tmpDest}${suffix}`, { force: true })
      }
    }
    // Checkpoint the copied temporary DB cleanly into a standalone file.
    const copied = new DatabaseSync(tmpDest)
    try {
      copied.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } finally {
      copied.close()
    }
    rmSync(`${tmpDest}-wal`, { force: true })
    rmSync(`${tmpDest}-shm`, { force: true })
  }

  // Remove stale target WAL/SHM sidecars before swapping in the clean snapshot.
  rmSync(`${destDbPath}-wal`, { force: true })
  rmSync(`${destDbPath}-shm`, { force: true })
  renameSync(tmpDest, destDbPath)
  tightenFileMode(destDbPath)
}

export function migrateFromDshHome(options: DshMigrationOptions = {}): DshMigrationReport {
  const { sourceHome, sourceDataDir } = resolveSourcePaths(options.from)
  const targetHome = options.to?.trim()
    ? expandHome(options.to)
    : expandHome(process.env.WORKMATE_HOME?.trim() || join(homedir(), '.workmate'))
  const targetDataDir = join(targetHome, 'workmate')

  if (resolve(sourceDataDir) === resolve(targetDataDir)) {
    throw new Error(`源目录与目标目录相同（${sourceDataDir}），无需迁移。`)
  }

  const srcDbPath = join(sourceDataDir, DB_FILENAME)
  const destDbPath = join(targetDataDir, DB_FILENAME)
  const dryRun = Boolean(options.dryRun)
  const force = Boolean(options.force)
  const includeSessions = options.includeSessions ?? true

  if (existsSync(destDbPath) && !force && !dryRun) {
    throw new Error(
      `目标数据库已存在：${destDbPath}。如需覆盖（会自动备份旧库），请追加 --force。`,
    )
  }

  const counts = readDbCounts(srcDbPath)
  const copiedItems: string[] = [DB_FILENAME]
  const skippedItems: string[] = []

  const companionEntries = readdirSync(sourceDataDir).sort()
  const plannedCompanions: string[] = []
  for (const entry of companionEntries) {
    if (SKIP_EPHEMERAL_ENTRIES.has(entry) || entry.includes('.migrated.')) {
      if (entry !== DB_FILENAME) skippedItems.push(entry)
      continue
    }
    plannedCompanions.push(entry)
    copiedItems.push(entry)
  }

  const homeExtraDirs: Array<{
    readonly rel: string
    readonly src: string
    readonly dest: string
    readonly sensitiveFile?: boolean
  }> = []
  if (sourceHome) {
    const extSrc = join(sourceHome, 'external-agents')
    if (existsSync(extSrc) && statSync(extSrc).isDirectory()) {
      homeExtraDirs.push({
        rel: 'external-agents',
        src: extSrc,
        dest: join(targetHome, 'external-agents'),
      })
      copiedItems.push('external-agents/')
    }
    for (const fileName of [
      '.credentials.yaml',
      'cordis.patch.yml',
      'cordis.patch.yml.arkcli-custom.json',
    ]) {
      const srcFile = join(sourceHome, fileName)
      if (existsSync(srcFile) && statSync(srcFile).isFile()) {
        homeExtraDirs.push({
          rel: fileName,
          src: srcFile,
          dest: join(targetHome, fileName),
          sensitiveFile: true,
        })
        copiedItems.push(fileName)
      }
    }
    if (includeSessions) {
      for (const dirName of ['sessions', 'storages', 'attachments']) {
        const srcDir = join(sourceHome, dirName)
        if (existsSync(srcDir) && statSync(srcDir).isDirectory()) {
          homeExtraDirs.push({
            rel: dirName,
            src: srcDir,
            dest: join(targetHome, dirName),
          })
          copiedItems.push(`${dirName}/`)
        }
      }
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      ...(sourceHome ? { sourceHome } : {}),
      sourceDataDir,
      targetHome,
      targetDataDir,
      counts,
      copiedItems,
      skippedItems,
    }
  }

  mkdirSync(targetDataDir, { recursive: true })

  let backupPath: string | undefined
  if (existsSync(destDbPath)) {
    const backupDir = join(targetDataDir, 'backups')
    mkdirSync(backupDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    backupPath = join(backupDir, `pre-migrate-${stamp}.db`)
    snapshotSqliteDb(destDbPath, backupPath)
  }

  // 1. Snapshot SQLite database atomically (strictly non-destructive to source)
  snapshotSqliteDb(srcDbPath, destDbPath)

  if (options.disableBots) {
    const targetDb = new DatabaseSync(destDbPath)
    try {
      const rows = targetDb.prepare(`SELECT id, config_json FROM bots`).all() as Array<{
        id: string
        config_json: string
      }>
      const updateStmt = targetDb.prepare(`UPDATE bots SET enabled = 0, config_json = ? WHERE id = ?`)
      for (const row of rows) {
        try {
          const cfg = JSON.parse(row.config_json) as Record<string, unknown>
          cfg.enabled = false
          updateStmt.run(JSON.stringify(cfg), row.id)
        } catch {
          updateStmt.run(row.config_json, row.id)
        }
      }
    } finally {
      targetDb.close()
    }
  }

  // 2. Copy companion directories/files (memory mirrors, media, Open Platform session, etc.)
  for (const entry of plannedCompanions) {
    const srcPath = join(sourceDataDir, entry)
    const destPath = join(targetDataDir, entry)
    cpSync(srcPath, destPath, { recursive: true, force: true })
    if (SENSITIVE_FILENAMES.has(entry) && process.platform !== 'win32') {
      try {
        chmodSync(destPath, 0o600)
      } catch {
        // Ignore chmod failure on unsupported filesystems.
      }
    }
  }

  // 3. Copy external-agents profiles, LLM credentials/config, and (optionally) session history when migrating from DSH home
  for (const item of homeExtraDirs) {
    cpSync(item.src, item.dest, { recursive: true, force: true })
    if (item.sensitiveFile && process.platform !== 'win32') {
      try {
        chmodSync(item.dest, 0o600)
      } catch {
        // Ignore chmod failure on unsupported filesystems.
      }
    }
  }

  // Verify target database is readable after migration
  const verifiedCounts = readDbCounts(destDbPath)

  return {
    ok: true,
    dryRun: false,
    ...(sourceHome ? { sourceHome } : {}),
    sourceDataDir,
    targetHome,
    targetDataDir,
    counts: verifiedCounts,
    copiedItems,
    skippedItems,
    ...(backupPath ? { backupPath } : {}),
  }
}
